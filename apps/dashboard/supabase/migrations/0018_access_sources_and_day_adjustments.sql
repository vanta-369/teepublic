-- 0018: keep Paddle status separate from manual access; audited day adjustments.
--
-- Forward-only and idempotent. Changes NO data: it replaces one function and
-- adds one. Existing subscriptions, trial history and grants are untouched.
--
-- THE BUG (0017's compute_access): when a user had BOTH a current Paddle row
-- and a current manual grant, the row reported was chosen by
--   order by (status = 'active') desc, (provider <> 'manual') desc, ...
-- A manual grant is always stored 'active', so it outranked a Paddle
-- 'trialing' row: the account was reported as 'active', plan 'none', no trial
-- end - although Paddle (and our Paddle row) still said 'trialing'. Nothing
-- was overwritten and access itself was correct (any current row grants);
-- only the REPORTED status/plan/trial end were wrong.
--
-- THE FIX: the reported status/plan/trial end come from the Paddle (non-manual)
-- row whenever one is current; a manual grant is reported only when no Paddle
-- row is current. Access is still granted by ANY current row, so a shorter
-- manual grant can never shorten a Paddle trial or a paid period, and a
-- manual grant still keeps access after a Paddle subscription lapses.
--
-- NEW: admin_adjust_manual_access() - the "Manage days" action for MANUAL
-- access. It only ever touches provider = 'manual' rows (never Paddle rows,
-- never profiles.plan / trial dates) and writes one audit entry with the
-- before/after dates. Paddle trial changes go through Paddle's API instead
-- (app/api/admin/billing, audited by admin_log_billing_action).

-- ===========================================================================
-- 1. compute_access(): Paddle first for what is REPORTED; any row grants.
--    Keeps 0012's rules and 0016's blocked trial unchanged.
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
  sub_plan      text;
  sub_trial_end timestamptz;
begin
  select (u.email_confirmed_at is not null) into verified
  from auth.users u where u.id = p.id;

  select s.status, s.plan, s.trial_end into sub_status, sub_plan, sub_trial_end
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
  -- Paddle (real billing) is what we report while it is current; a manual
  -- grant only when no Paddle row is. Every row here grants access either way.
  order by (s.provider <> 'manual') desc, (s.status = 'active') desc,
           s.current_period_end desc nulls first
  limit 1;
  paid_ok := sub_status is not null;

  eff := case
    when p.account_status = 'suspended'                                                 then 'suspended'
    when p.account_status = 'cancelled'                                                 then 'cancelled'
    when coalesce(verified, false) = false                                              then 'pending_verification'
    when p.approved is not true                                                         then 'pending_approval'
    when paid_ok and sub_status = 'trialing'                                            then 'trialing'
    when paid_ok                                                                        then 'active'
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
    'plan',           case when paid_ok and sub_plan <> 'none' then sub_plan else p.plan end,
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

-- ===========================================================================
-- 2. admin_adjust_manual_access(): set the user's MANUAL access end date.
--    p_until <= now()  -> every current manual grant ends now.
--    a current grant   -> the latest one moves to p_until; any other current
--                         grants end, so manual access ends exactly at p_until.
--    no current grant  -> a new free_access grant until p_until.
--    Touches provider = 'manual' rows only. Returns { before, after }.
-- ===========================================================================
create or replace function public.admin_adjust_manual_access(
  target    uuid,
  p_until   timestamptz,
  p_op      text    default 'set_date',
  p_days    numeric default null,
  p_reason  text    default null
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_before   timestamptz;
  v_had      boolean;
  v_keep     uuid;
  v_after    timestamptz;
begin
  if not public.is_admin() then raise exception 'not authorized' using errcode = '42501'; end if;
  if p_until is null then raise exception 'end date required'; end if;
  if p_op not in ('add','subtract','set_remaining','set_date','end_now') then
    raise exception 'bad operation %', p_op;
  end if;
  if p_reason is not null and length(p_reason) > 200 then raise exception 'reason too long'; end if;
  if not exists (select 1 from public.profiles where id = target) then
    raise exception 'no such user %', target;
  end if;

  -- Lock this user's current manual grants.
  perform 1 from public.subscriptions s
    where s.user_id = target and s.provider = 'manual' and s.status = 'active'
      and (s.current_period_end is null or s.current_period_end > now())
    for update;

  select max(coalesce(s.current_period_end, 'infinity'::timestamptz)), count(*) > 0
    into v_before, v_had
  from public.subscriptions s
  where s.user_id = target and s.provider = 'manual' and s.status = 'active'
    and (s.current_period_end is null or s.current_period_end > now());

  if p_until <= now() then
    update public.subscriptions s set
      status = 'canceled', canceled_at = now(), current_period_end = now()
    where s.user_id = target and s.provider = 'manual' and s.status = 'active'
      and (s.current_period_end is null or s.current_period_end > now());
    v_after := null;
  elsif v_had then
    select s.id into v_keep from public.subscriptions s
    where s.user_id = target and s.provider = 'manual' and s.status = 'active'
      and (s.current_period_end is null or s.current_period_end > now())
    order by s.current_period_end desc nulls first, s.created_at desc
    limit 1;

    update public.subscriptions set current_period_end = p_until, canceled_at = null
    where id = v_keep and provider = 'manual';

    update public.subscriptions s set
      status = 'canceled', canceled_at = now(), current_period_end = now()
    where s.user_id = target and s.provider = 'manual' and s.status = 'active'
      and s.id <> v_keep
      and (s.current_period_end is null or s.current_period_end > now());
    v_after := p_until;
  else
    insert into public.subscriptions
      (user_id, provider, plan, status, current_period_start, current_period_end, metadata)
    values
      (target, 'manual', 'none', 'active', now(), p_until,
       jsonb_build_object('kind', 'free_access', 'note', p_reason, 'granted_by', auth.uid()));
    v_after := p_until;
  end if;

  perform public.log_activity(target, 'admin.adjust_access', jsonb_build_object(
    'source', 'manual',
    'op',     p_op,
    'days',   p_days,
    'before', case when v_had then v_before end,
    'after',  v_after,
    'reason', p_reason));

  return jsonb_build_object('before', case when v_had then v_before end, 'after', v_after);
end; $$;

grant execute on function public.admin_adjust_manual_access(uuid, timestamptz, text, numeric, text)
to authenticated;   -- body enforces is_admin(); non-admins get 42501.
