-- 0015_paddle_billing.sql
-- Paddle Billing webhooks -> subscriptions -> compute_access().
--
-- 0005 already built the provider-agnostic pieces: `subscriptions` (normalised
-- billing state, written only by the service role / admin RPCs) and
-- `billing_events` (idempotency ledger, no RLS policies). This migration adds
-- only what Paddle needs on top:
--
--   1. A 3-month plan ('pro_quarterly') next to monthly and yearly.
--   2. subscriptions.last_event_at - the Paddle `occurred_at` of the event that
--      last wrote the row, so an older event arriving late can never overwrite
--      a newer state (out-of-order delivery).
--   3. paddle_apply_event() - the ONE write path for the webhook. Dedupe, the
--      out-of-order check, user association, the subscription upsert and the
--      profile sync all happen in a single transaction: if any step fails the
--      ledger row rolls back too, so Paddle's retry processes it again.
--      Executable by the service role only.
--   4. compute_access() - a current Paddle trial resolves to 'trialing'; a
--      provider subscription needs a real period end (a missing one never
--      grants), with a 2-hour grace so a renewal webhook that lands a few
--      minutes after the period boundary does not lock a paying user out.
--
-- Nothing here stores listing content, artwork or customer PII: the ledger
-- keeps ids, a status and a timestamp, never Paddle's raw payload.
--
-- Idempotent + forward-only. Run in Supabase SQL Editor, or `supabase db push`.

-- ===========================================================================
-- 1. The 3-month plan
-- ===========================================================================
alter table public.profiles drop constraint if exists profiles_plan_chk;
alter table public.profiles
  add constraint profiles_plan_chk check (plan in (
    'none','trial','pro_monthly','pro_quarterly','pro_yearly'));

-- 0005 declared this one inline, so Postgres named it <table>_<column>_check.
alter table public.subscriptions drop constraint if exists subscriptions_plan_check;
alter table public.subscriptions
  add constraint subscriptions_plan_check check (plan in (
    'none','trial','pro_monthly','pro_quarterly','pro_yearly'));

-- ===========================================================================
-- 2. Out-of-order protection
-- ===========================================================================
alter table public.subscriptions
  add column if not exists last_event_at timestamptz;

comment on column public.subscriptions.last_event_at is
  'Provider occurred_at of the event that last wrote this row. Older events are ignored.';

-- ===========================================================================
-- 3. paddle_apply_event() - the webhook's only write path
-- ===========================================================================
-- Returns one of:
--   'duplicate'  event_id already processed - nothing done
--   'recorded'   not a subscription snapshot (e.g. transaction.*) - ledger only
--   'unmatched'  no user could be resolved - ledger row left unprocessed
--   'conflict'   custom_data names a different user than the one who owns this
--                Paddle customer - ledger row left unprocessed, nothing applied
--   'stale'      an event newer than this one already wrote the subscription
--   'applied'    subscription + profile updated
--
-- User association, in order of trust:
--   a. the user this subscription is ALREADY bound to (binding never moves);
--   b. custom_data.user_id from checkout, if that profile exists;
--   c. the user who owns this Paddle customer id from an earlier subscription.
create or replace function public.paddle_apply_event(
  p_event_id             text,
  p_event_type           text,
  p_occurred_at          timestamptz,
  p_subscription_id      text        default null,
  p_customer_id          text        default null,
  p_user_id              uuid        default null,
  p_price_id             text        default null,
  p_plan                 text        default null,
  p_status               text        default null,
  p_period_start         timestamptz default null,
  p_period_end           timestamptz default null,
  p_trial_end            timestamptz default null,
  p_cancel_at_period_end boolean     default false,
  p_canceled_at          timestamptz default null
)
returns text
language plpgsql security definer set search_path = public as $$
declare
  v_rows          int;
  v_user          uuid;
  v_bound_user    uuid;
  v_customer_user uuid;
  v_best_plan     text;
  v_best_status   text;
begin
  if p_event_id is null or p_event_type is null or p_occurred_at is null then
    raise exception 'paddle_apply_event: event id, type and occurred_at are required';
  end if;

  -- (1) Idempotency. UNIQUE(provider, event_id) from 0005.
  insert into public.billing_events (provider, event_id, type, payload)
  values ('paddle', p_event_id, p_event_type, jsonb_build_object(
    'subscription_id', p_subscription_id,
    'customer_id',     p_customer_id,
    'status',          p_status,
    'occurred_at',     p_occurred_at))
  on conflict (provider, event_id) do nothing;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then
    return 'duplicate';
  end if;

  -- (2) Not a subscription snapshot: keep the ledger entry, change nothing.
  if p_subscription_id is null or p_status is null then
    update public.billing_events set processed_at = now()
      where provider = 'paddle' and event_id = p_event_id;
    return 'recorded';
  end if;

  if p_status not in ('trialing','active','past_due','canceled','paused') then
    raise exception 'paddle_apply_event: unknown status %', p_status;
  end if;
  if p_plan not in ('pro_monthly','pro_quarterly','pro_yearly') then
    raise exception 'paddle_apply_event: unknown plan %', p_plan;
  end if;

  -- (3) Resolve the user. Lock an existing row so two concurrent events for
  --     the same subscription apply one after the other.
  select s.user_id into v_bound_user
    from public.subscriptions s
    where s.provider = 'paddle' and s.provider_subscription_id = p_subscription_id
    for update;

  if p_customer_id is not null then
    select s.user_id into v_customer_user
      from public.subscriptions s
      where s.provider = 'paddle' and s.provider_customer_id = p_customer_id
      order by s.created_at
      limit 1;
  end if;

  if v_bound_user is not null then
    v_user := v_bound_user;
  elsif p_user_id is not null and exists (select 1 from public.profiles where id = p_user_id) then
    if v_customer_user is not null and v_customer_user <> p_user_id then
      update public.billing_events
        set payload = payload || jsonb_build_object('error', 'customer belongs to another user')
        where provider = 'paddle' and event_id = p_event_id;
      return 'conflict';
    end if;
    v_user := p_user_id;
  else
    v_user := v_customer_user;
  end if;

  if v_user is null then
    update public.billing_events
      set payload = payload || jsonb_build_object('error', 'no matching user')
      where provider = 'paddle' and event_id = p_event_id;
    return 'unmatched';
  end if;

  -- (4) Upsert. The WHERE on the conflict branch drops events older than the
  --     one that last wrote the row. user_id is never changed on conflict.
  insert into public.subscriptions as s (
    user_id, provider, provider_customer_id, provider_subscription_id,
    provider_price_id, plan, status, current_period_start, current_period_end,
    cancel_at_period_end, canceled_at, trial_end, last_event_at)
  values (
    v_user, 'paddle', p_customer_id, p_subscription_id,
    p_price_id, p_plan, p_status, p_period_start, p_period_end,
    coalesce(p_cancel_at_period_end, false), p_canceled_at, p_trial_end, p_occurred_at)
  on conflict (provider, provider_subscription_id) do update set
    provider_customer_id = coalesce(excluded.provider_customer_id, s.provider_customer_id),
    provider_price_id    = coalesce(excluded.provider_price_id, s.provider_price_id),
    plan                 = excluded.plan,
    status               = excluded.status,
    current_period_start = excluded.current_period_start,
    current_period_end   = excluded.current_period_end,
    cancel_at_period_end = excluded.cancel_at_period_end,
    canceled_at          = excluded.canceled_at,
    trial_end            = excluded.trial_end,
    last_event_at        = excluded.last_event_at
  where s.last_event_at is null or s.last_event_at <= excluded.last_event_at;
  get diagnostics v_rows = row_count;

  if v_rows = 0 then
    update public.billing_events set processed_at = now()
      where provider = 'paddle' and event_id = p_event_id;
    return 'stale';
  end if;

  -- (5) Profile sync. Stored intent only - compute_access() decides real
  --     access from the subscription rows. Admin decisions (suspended /
  --     cancelled) and the approval gate are never overridden here.
  select s.plan, s.status into v_best_plan, v_best_status
    from public.subscriptions s
    where s.user_id = v_user
      and s.status in ('active','trialing')
      and s.current_period_end > now()
      and s.plan in ('pro_monthly','pro_quarterly','pro_yearly')
    order by (s.status = 'active') desc, s.current_period_end desc
    limit 1;

  if v_best_plan is not null then
    update public.profiles p set
      plan           = v_best_plan,
      account_status = case
        when p.account_status in ('suspended','cancelled') then p.account_status
        when p.approved is not true                        then p.account_status
        when v_best_status = 'trialing'                    then 'trialing'
        else 'active'
      end
    where p.id = v_user;
  else
    update public.profiles p set account_status = 'expired'
    where p.id = v_user
      and p.plan in ('pro_monthly','pro_quarterly','pro_yearly')
      and p.account_status in ('active','trialing');
  end if;

  perform public.log_activity(v_user, 'billing.' || p_event_type, jsonb_build_object(
    'provider', 'paddle', 'subscription_id', p_subscription_id,
    'status', p_status, 'plan', p_plan));

  update public.billing_events set processed_at = now()
    where provider = 'paddle' and event_id = p_event_id;
  return 'applied';
end; $$;

revoke all on function public.paddle_apply_event(
  text, text, timestamptz, text, text, uuid, text, text, text,
  timestamptz, timestamptz, timestamptz, boolean, timestamptz)
  from public, anon, authenticated;
grant execute on function public.paddle_apply_event(
  text, text, timestamptz, text, text, uuid, text, text, text,
  timestamptz, timestamptz, timestamptz, boolean, timestamptz)
  to service_role;

-- ===========================================================================
-- 4. compute_access() - Paddle-aware. Same signature and return shape
--    (AccessState in packages/shared/src/access.ts); keeps 0012's two rules.
-- ===========================================================================
create or replace function public.compute_access(p public.profiles)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  now_ts        timestamptz := now();
  verified      boolean;
  eff           text;
  paid_ok       boolean;
  sub_status    text;
  sub_trial_end timestamptz;
begin
  select (u.email_confirmed_at is not null) into verified
  from auth.users u where u.id = p.id;

  -- The best current subscription. Manual grants may be open-ended (null end);
  -- a provider subscription must carry a real period end to grant anything.
  select s.status, s.trial_end into sub_status, sub_trial_end
  from public.subscriptions s
  where s.user_id = p.id
    and s.status in ('active','trialing')
    and (
      (s.provider = 'manual'
        and (s.current_period_end is null or s.current_period_end > now_ts))
      or
      (s.provider <> 'manual'
        and s.current_period_end is not null
        and s.current_period_end + interval '2 hours' > now_ts)
    )
  order by (s.status = 'active') desc, s.current_period_end desc nulls first
  limit 1;
  paid_ok := sub_status is not null;

  eff := case
    when p.account_status = 'suspended'                                                 then 'suspended'
    when p.account_status = 'cancelled'                                                 then 'cancelled'
    when coalesce(verified, false) = false                                              then 'pending_verification'
    when p.approved is not true                                                         then 'pending_approval'
    when p.plan in ('pro_monthly','pro_quarterly','pro_yearly') and paid_ok
         and sub_status = 'trialing'                                                    then 'trialing'
    when p.plan in ('pro_monthly','pro_quarterly','pro_yearly') and paid_ok             then 'active'
    when p.plan in ('pro_monthly','pro_quarterly','pro_yearly')                         then 'expired'
    when p.plan = 'trial' and p.trial_end > now_ts                                      then 'trialing'
    when p.plan = 'trial'                                                               then 'expired'
    -- Never grant from the stored column alone (0012 rule 2).
    when p.account_status in ('active','trialing')                                      then 'expired'
    else coalesce(nullif(p.account_status,''), 'pending_approval')
  end;

  return jsonb_build_object(
    'user_id',        p.id,
    'email',          p.email,
    'status',         eff,
    'plan',           p.plan,
    'can_access',     eff in ('trialing','active'),
    'is_admin',       p.is_admin,
    'email_verified', coalesce(verified, false),
    'approved',       p.approved,
    'trial_end',      case when sub_status = 'trialing'
                           then coalesce(sub_trial_end, p.trial_end)
                           else p.trial_end end,
    'checked_at',     now_ts
  );
end; $$;
