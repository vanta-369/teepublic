-- 0016_billing_binding_trials_reconcile.sql
-- Hardening on top of 0015 (already applied). Forward-only, idempotent, and
-- deletes nothing.
--
--   1. One free trial per person. `trial_claims` is a ledger keyed by a hash of
--      the NORMALISED email (lowercase, +tag stripped, Gmail dots ignored). It
--      has no cascade from auth.users, so deleting and re-creating an account
--      does not reset it. Both trial paths consult it:
--        * the app trial granted on approval (admin_approve_user), and
--        * a Paddle trial (paddle_apply_snapshot) - a trial that is not the
--          claimant's own is stored with trial_blocked = true and grants
--          nothing until Paddle actually charges (status -> active).
--      get_my_trial_eligibility() lets the checkout route offer a trial price
--      only to someone who has never had one.
--
--   2. Verified user binding. paddle_apply_event()'s p_user_id is now only ever
--      a user id whose checkout HMAC the webhook verified (see
--      lib/billing/paddle.ts). The SQL keeps resolving by existing binding
--      first, and a binding still never moves.
--
--   3. Reconciliation. Before, an event left unprocessed ('unmatched' /
--      'conflict') blocked any redelivery as a 'duplicate'. Now:
--        * only a PROCESSED event is a duplicate - Paddle's own retries and the
--          "replay" button in the Paddle dashboard re-run an unprocessed one;
--        * the ledger keeps the mapped snapshot (ids, status, plan, dates - no
--          customer details), so an admin can bind it to a user with
--          admin_reconcile_paddle_event() without waiting on Paddle;
--        * admin_list_unmatched_billing_events() lists what is waiting;
--        * once a subscription applies, its older unprocessed events are
--          marked superseded.
--
--   4. compute_access(): a trial_blocked trialing subscription grants nothing.

-- ===========================================================================
-- 1. trial_claims - one free trial per person
-- ===========================================================================
create table if not exists public.trial_claims (
  email_hash               text        primary key,
  user_id                  uuid        references auth.users (id) on delete set null,
  source                   text        not null check (source in ('app','paddle')),
  provider_subscription_id text,
  claimed_at               timestamptz not null default now()
);
comment on table public.trial_claims is
  'One row per person who has had a free trial (sha256 of the normalised email). Survives account deletion. Service role / definer functions only.';

-- RLS on, zero policies: only SECURITY DEFINER functions and the service role.
alter table public.trial_claims enable row level security;

-- Normalised-email hash. Lowercase, trim, drop "+tag", and for Gmail ignore
-- dots (they all reach the same inbox). NULL for anything that isn't an email.
create or replace function public.trial_email_hash(p_email text)
returns text
language plpgsql immutable set search_path = public as $$
declare
  e        text := lower(trim(coalesce(p_email, '')));
  v_local  text;
  v_domain text;
begin
  if position('@' in e) = 0 then return null; end if;
  v_local  := split_part(e, '@', 1);
  v_domain := split_part(e, '@', 2);
  if v_local = '' or v_domain = '' then return null; end if;
  v_local := split_part(v_local, '+', 1);
  if v_domain in ('gmail.com', 'googlemail.com') then
    v_local  := replace(v_local, '.', '');
    v_domain := 'gmail.com';
  end if;
  return encode(sha256(convert_to(v_local || '@' || v_domain, 'UTF8')), 'hex');
end; $$;

-- Backfill: everyone who already had the app trial, then anyone who had a
-- Paddle trial. Inserts only; the earliest claim per person wins.
insert into public.trial_claims (email_hash, user_id, source, claimed_at)
select distinct on (h) h, id, 'app', ts
from (
  select public.trial_email_hash(p.email) as h, p.id,
         coalesce(p.trial_start, p.approved_at, now()) as ts
  from public.profiles p
  where p.trial_start is not null
) x
where h is not null
order by h, ts
on conflict (email_hash) do nothing;

insert into public.trial_claims (email_hash, user_id, source, provider_subscription_id, claimed_at)
select distinct on (h) h, user_id, 'paddle', provider_subscription_id, created_at
from (
  select public.trial_email_hash(p.email) as h, s.user_id, s.provider_subscription_id, s.created_at
  from public.subscriptions s
  join public.profiles p on p.id = s.user_id
  where s.provider = 'paddle' and s.trial_end is not null
) x
where h is not null
order by h, created_at
on conflict (email_hash) do nothing;

-- ===========================================================================
-- 2. subscriptions.trial_blocked
-- ===========================================================================
alter table public.subscriptions
  add column if not exists trial_blocked boolean not null default false;
comment on column public.subscriptions.trial_blocked is
  'A trialing subscription for someone whose free trial was already used. Grants no access while trialing.';

-- ===========================================================================
-- 3. App trial on approval respects the ledger
-- ===========================================================================
-- Same signature and audit action as 0005. Differences: the trial is granted
-- only if this person never had one (claim recorded atomically), and a
-- re-approval resolves the stored status from the real trial/plan instead of
-- forcing 'trialing'. compute_access() still decides effective access.
create or replace function public.admin_approve_user(target uuid, trial_days int default 7)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_email text;
  v_start timestamptz;
  v_plan  text;
  v_hash  text;
  v_grant boolean;
begin
  if not public.is_admin() then raise exception 'not authorized' using errcode = '42501'; end if;

  select p.email, p.trial_start, p.plan into v_email, v_start, v_plan
    from public.profiles p where p.id = target for update;
  if not found then return; end if;

  v_hash  := public.trial_email_hash(v_email);
  v_grant := v_start is null
         and v_plan not in ('pro_monthly','pro_quarterly','pro_yearly')
         and (v_hash is null
              or not exists (select 1 from public.trial_claims c where c.email_hash = v_hash));

  if v_grant then
    if v_hash is not null then
      insert into public.trial_claims (email_hash, user_id, source)
      values (v_hash, target, 'app')
      on conflict (email_hash) do nothing;
    end if;
    update public.profiles p set
      approved       = true,
      approved_at    = coalesce(p.approved_at, now()),
      trial_start    = now(),
      trial_end      = now() + make_interval(days => trial_days),
      plan           = case when p.plan = 'none' then 'trial' else p.plan end,
      account_status = 'trialing'
    where p.id = target;
  else
    update public.profiles p set
      approved       = true,
      approved_at    = coalesce(p.approved_at, now()),
      account_status = case
        when p.plan in ('pro_monthly','pro_quarterly','pro_yearly')  then 'active'
        when p.plan = 'trial' and p.trial_end > now()               then 'trialing'
        else 'expired'
      end
    where p.id = target;
  end if;

  perform public.log_activity(target, 'admin.approve',
    jsonb_build_object('trial_days', trial_days, 'trial_granted', v_grant));
end; $$;

-- For the checkout route: may this signed-in user be offered a trial price?
create or replace function public.get_my_trial_eligibility()
returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((
    select p.trial_start is null
       and not exists (select 1 from public.trial_claims c
                        where c.email_hash = public.trial_email_hash(p.email))
       and not exists (select 1 from public.subscriptions s
                        where s.user_id = p.id and s.trial_end is not null)
    from public.profiles p
    where p.id = auth.uid()
  ), false);
$$;
grant execute on function public.get_my_trial_eligibility() to authenticated;

-- ===========================================================================
-- 4. paddle_apply_snapshot() - apply one mapped subscription state to a
--    KNOWN user. Shared by the webhook and admin reconciliation. Internal:
--    service role only (definer functions call it as their owner).
-- ===========================================================================
create or replace function public.paddle_apply_snapshot(
  p_event_id             text,
  p_event_type           text,
  p_occurred_at          timestamptz,
  p_subscription_id      text,
  p_customer_id          text,
  p_user                 uuid,
  p_price_id             text,
  p_plan                 text,
  p_status               text,
  p_period_start         timestamptz,
  p_period_end           timestamptz,
  p_trial_end            timestamptz,
  p_cancel_at_period_end boolean,
  p_canceled_at          timestamptz
)
returns text
language plpgsql security definer set search_path = public as $$
declare
  v_rows        int;
  v_hash        text;
  v_claim_sub   text;
  v_blocked     boolean := false;
  v_best_plan   text;
  v_best_status text;
begin
  if p_user is null or p_subscription_id is null or p_occurred_at is null then
    raise exception 'paddle_apply_snapshot: user, subscription and occurred_at are required';
  end if;
  if p_status not in ('trialing','active','past_due','canceled','paused') then
    raise exception 'paddle_apply_snapshot: unknown status %', p_status;
  end if;
  if p_plan not in ('pro_monthly','pro_quarterly','pro_yearly') then
    raise exception 'paddle_apply_snapshot: unknown plan %', p_plan;
  end if;

  -- A binding never moves.
  if exists (select 1 from public.subscriptions s
              where s.provider = 'paddle' and s.provider_subscription_id = p_subscription_id
                and s.user_id <> p_user) then
    raise exception 'paddle_apply_snapshot: subscription % is bound to another user', p_subscription_id;
  end if;

  -- One free trial per person: by normalised email, and by Paddle customer.
  if p_status = 'trialing' then
    v_hash := public.trial_email_hash((select email from public.profiles where id = p_user));
    if v_hash is not null then
      insert into public.trial_claims (email_hash, user_id, source, provider_subscription_id)
      values (v_hash, p_user, 'paddle', p_subscription_id)
      on conflict (email_hash) do nothing;
      select c.provider_subscription_id into v_claim_sub
        from public.trial_claims c where c.email_hash = v_hash;
      v_blocked := v_claim_sub is distinct from p_subscription_id;
    end if;
    if not v_blocked and p_customer_id is not null and exists (
      select 1 from public.subscriptions s
       where s.provider = 'paddle' and s.provider_customer_id = p_customer_id
         and s.provider_subscription_id <> p_subscription_id
         and s.trial_end is not null) then
      v_blocked := true;
    end if;
  end if;

  insert into public.subscriptions as s (
    user_id, provider, provider_customer_id, provider_subscription_id,
    provider_price_id, plan, status, current_period_start, current_period_end,
    cancel_at_period_end, canceled_at, trial_end, trial_blocked, last_event_at)
  values (
    p_user, 'paddle', p_customer_id, p_subscription_id,
    p_price_id, p_plan, p_status, p_period_start, p_period_end,
    coalesce(p_cancel_at_period_end, false), p_canceled_at, p_trial_end, v_blocked, p_occurred_at)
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
    trial_blocked        = excluded.trial_blocked,
    last_event_at        = excluded.last_event_at
  where s.last_event_at is null or s.last_event_at <= excluded.last_event_at;
  get diagnostics v_rows = row_count;

  if v_rows = 0 then
    update public.billing_events set processed_at = now()
      where provider = 'paddle' and event_id = p_event_id;
    return 'stale';
  end if;

  -- Profile sync (stored intent; compute_access() decides). Never overrides
  -- suspended / cancelled or the approval gate.
  select s.plan, s.status into v_best_plan, v_best_status
    from public.subscriptions s
    where s.user_id = p_user
      and s.status in ('active','trialing')
      and not (s.status = 'trialing' and s.trial_blocked)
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
    where p.id = p_user;
  else
    update public.profiles p set account_status = 'expired'
    where p.id = p_user
      and p.plan in ('pro_monthly','pro_quarterly','pro_yearly')
      and p.account_status in ('active','trialing');
  end if;

  perform public.log_activity(p_user, 'billing.' || p_event_type, jsonb_build_object(
    'provider', 'paddle', 'subscription_id', p_subscription_id,
    'status', p_status, 'plan', p_plan, 'trial_blocked', v_blocked));

  update public.billing_events set processed_at = now()
    where provider = 'paddle' and event_id = p_event_id;
  -- Older events for this subscription that were waiting on a user are now moot.
  update public.billing_events
    set processed_at = now(),
        payload      = payload || jsonb_build_object('superseded_by', p_event_id)
    where provider = 'paddle'
      and processed_at is null
      and payload ->> 'subscription_id' = p_subscription_id
      and (payload ->> 'occurred_at')::timestamptz <= p_occurred_at;

  return 'applied';
end; $$;

revoke all on function public.paddle_apply_snapshot(
  text, text, timestamptz, text, text, uuid, text, text, text,
  timestamptz, timestamptz, timestamptz, boolean, timestamptz)
  from public, anon, authenticated;
grant execute on function public.paddle_apply_snapshot(
  text, text, timestamptz, text, text, uuid, text, text, text,
  timestamptz, timestamptz, timestamptz, boolean, timestamptz)
  to service_role;

-- ===========================================================================
-- 5. paddle_apply_event() - the webhook entry point (same signature as 0015)
-- ===========================================================================
-- p_user_id MUST be a user id whose checkout binding the caller verified
-- (HMAC in custom_data - lib/billing/paddle.ts). Unverified ids are never
-- passed. Resolution: existing binding -> verified checkout user -> owner of
-- the same Paddle customer.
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
  v_processed     timestamptz;
  v_snapshot      jsonb;
  v_user          uuid;
  v_bound_user    uuid;
  v_customer_user uuid;
begin
  if p_event_id is null or p_event_type is null or p_occurred_at is null then
    raise exception 'paddle_apply_event: event id, type and occurred_at are required';
  end if;

  -- The mapped snapshot: ids, status, plan, dates. No customer details.
  v_snapshot := jsonb_build_object(
    'subscription_id',      p_subscription_id,
    'customer_id',          p_customer_id,
    'status',               p_status,
    'plan',                 p_plan,
    'price_id',             p_price_id,
    'occurred_at',          p_occurred_at,
    'period_start',         p_period_start,
    'period_end',           p_period_end,
    'trial_end',            p_trial_end,
    'cancel_at_period_end', coalesce(p_cancel_at_period_end, false),
    'canceled_at',          p_canceled_at);

  -- (1) Idempotency: only a PROCESSED event is a duplicate.
  insert into public.billing_events (provider, event_id, type, payload)
  values ('paddle', p_event_id, p_event_type, v_snapshot)
  on conflict (provider, event_id) do nothing;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then
    select processed_at into v_processed
      from public.billing_events
      where provider = 'paddle' and event_id = p_event_id
      for update;
    if v_processed is not null then
      return 'duplicate';
    end if;
    -- Left unprocessed earlier (unmatched / conflict): try again, fresh snapshot.
    update public.billing_events set payload = v_snapshot
      where provider = 'paddle' and event_id = p_event_id;
  end if;

  -- (2) Not a subscription snapshot: ledger only.
  if p_subscription_id is null or p_status is null then
    update public.billing_events set processed_at = now()
      where provider = 'paddle' and event_id = p_event_id;
    return 'recorded';
  end if;

  -- (3) Resolve the user.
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

  return public.paddle_apply_snapshot(
    p_event_id, p_event_type, p_occurred_at, p_subscription_id, p_customer_id,
    v_user, p_price_id, p_plan, p_status, p_period_start, p_period_end,
    p_trial_end, p_cancel_at_period_end, p_canceled_at);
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
-- 6. Admin reconciliation (admin JWT; body checks is_admin(), like 0005)
-- ===========================================================================
create or replace function public.admin_list_unmatched_billing_events()
returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not authorized' using errcode = '42501'; end if;
  return (
    select coalesce(jsonb_agg(
      jsonb_build_object('event_id', e.event_id, 'type', e.type, 'received_at', e.created_at)
        || e.payload
      order by e.created_at desc), '[]'::jsonb)
    from public.billing_events e
    where e.provider = 'paddle' and e.processed_at is null
  );
end; $$;

-- Bind an unprocessed event's subscription to `target` and apply it. The
-- binding is permanent: later webhooks for that subscription resolve to target.
create or replace function public.admin_reconcile_paddle_event(p_event_id text, target uuid)
returns text
language plpgsql security definer set search_path = public as $$
declare
  v_type   text;
  v_p      jsonb;
  v_result text;
begin
  if not public.is_admin() then raise exception 'not authorized' using errcode = '42501'; end if;

  select e.type, e.payload into v_type, v_p
    from public.billing_events e
    where e.provider = 'paddle' and e.event_id = p_event_id and e.processed_at is null
    for update;
  if not found then
    raise exception 'no unprocessed Paddle event %', p_event_id;
  end if;
  if v_p ->> 'subscription_id' is null or v_p ->> 'plan' is null or v_p ->> 'status' is null then
    raise exception 'event % has no subscription snapshot - replay it from the Paddle dashboard', p_event_id;
  end if;
  if not exists (select 1 from public.profiles where id = target) then
    raise exception 'no such user %', target;
  end if;

  v_result := public.paddle_apply_snapshot(
    p_event_id, v_type,
    (v_p ->> 'occurred_at')::timestamptz,
    v_p ->> 'subscription_id',
    v_p ->> 'customer_id',
    target,
    v_p ->> 'price_id',
    v_p ->> 'plan',
    v_p ->> 'status',
    (v_p ->> 'period_start')::timestamptz,
    (v_p ->> 'period_end')::timestamptz,
    (v_p ->> 'trial_end')::timestamptz,
    coalesce((v_p ->> 'cancel_at_period_end')::boolean, false),
    (v_p ->> 'canceled_at')::timestamptz);

  update public.billing_events
    set payload = payload || jsonb_build_object('reconciled_by', auth.uid(), 'reconciled_user', target)
    where provider = 'paddle' and event_id = p_event_id;

  perform public.log_activity(target, 'admin.reconcile_billing', jsonb_build_object(
    'event_id', p_event_id, 'subscription_id', v_p ->> 'subscription_id', 'result', v_result));
  return v_result;
end; $$;

grant execute on function
  public.admin_list_unmatched_billing_events(),
  public.admin_reconcile_paddle_event(text, uuid)
to authenticated;   -- bodies enforce is_admin(); non-admins get 42501.

-- ===========================================================================
-- 7. compute_access() - a blocked trial grants nothing. Otherwise as 0015.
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

  select s.status, s.trial_end into sub_status, sub_trial_end
  from public.subscriptions s
  where s.user_id = p.id
    and s.status in ('active','trialing')
    and not (s.status = 'trialing' and s.trial_blocked)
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
