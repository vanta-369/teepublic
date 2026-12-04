-- 0017_admin_billing_controls.sql
-- Paddle owns the free trial; admins get manual access controls that are kept
-- SEPARATE from Paddle billing state. Forward-only, idempotent, deletes nothing.
--
--   1. No automatic trial on approval. The only free trial is Paddle's 7-day
--      trial (payment details collected up front), offered once per person by
--      get_my_trial_eligibility() / trial_claims (0016). Users already on the
--      old app trial keep it until it ends.
--
--   2. Manual access = rows in `subscriptions` with provider = 'manual'.
--      Admin functions here only ever write provider = 'manual' rows; Paddle
--      rows are written ONLY by the webhook (paddle_apply_event). Real billing
--      changes (cancel / pause / resume / trial end) go to Paddle's API from
--      app/api/admin/billing and come back through the webhook.
--        metadata.kind = 'free_access'   - free access until a date (plan 'none')
--        metadata.kind = 'complimentary' - a comp plan until a date
--
--   3. compute_access(): ANY current subscription row grants access - Paddle
--      or manual - independent of profiles.plan (which was the coupling that
--      let one source clobber the other). Same signature and return shape.
--
--   4. admin_revoke_access() no longer touches Paddle rows (it used to mark
--      them canceled locally while Paddle kept billing).
--
--   5. admin_list_users() adds a billing summary; admin_set_legacy_trial_end()
--      manages the old app trial; admin_log_billing_action() audits the
--      Paddle actions the server route performs.

-- ===========================================================================
-- 1. Approval grants no trial
-- ===========================================================================
create or replace function public.admin_approve_user(target uuid, trial_days int default 7)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not authorized' using errcode = '42501'; end if;
  -- trial_days is kept for signature compatibility and ignored: the free
  -- trial is Paddle's now. Stored status is intent only; compute_access()
  -- resolves the effective one (a current subscription row -> active).
  update public.profiles p set
    approved       = true,
    approved_at    = coalesce(p.approved_at, now()),
    account_status = case
      when p.account_status in ('suspended','cancelled')       then p.account_status
      when p.plan = 'trial' and p.trial_end > now()            then 'trialing'
      else 'expired'
    end
  where p.id = target;
  perform public.log_activity(target, 'admin.approve', jsonb_build_object('trial_granted', false));
end; $$;

-- ===========================================================================
-- 2. Manual access (provider = 'manual' only)
-- ===========================================================================
create or replace function public.admin_grant_manual_access(
  target  uuid,
  p_kind  text,
  p_until timestamptz,
  p_plan  text default 'none',
  p_note  text default null
)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_id   uuid;
  v_plan text := coalesce(p_plan, 'none');
begin
  if not public.is_admin() then raise exception 'not authorized' using errcode = '42501'; end if;
  if p_kind not in ('free_access','complimentary') then
    raise exception 'kind must be free_access or complimentary';
  end if;
  if p_until is null or p_until <= now() then
    raise exception 'end date must be in the future';
  end if;
  if p_kind = 'complimentary' and v_plan not in ('pro_monthly','pro_quarterly','pro_yearly') then
    raise exception 'a complimentary grant needs a pro plan';
  end if;
  if p_kind = 'free_access' then v_plan := 'none'; end if;
  if not exists (select 1 from public.profiles where id = target) then
    raise exception 'no such user %', target;
  end if;

  insert into public.subscriptions
    (user_id, provider, plan, status, current_period_start, current_period_end, metadata)
  values
    (target, 'manual', v_plan, 'active', now(), p_until,
     jsonb_build_object('kind', p_kind, 'note', p_note, 'granted_by', auth.uid()))
  returning id into v_id;

  perform public.log_activity(target, 'admin.grant_manual_access', jsonb_build_object(
    'subscription', v_id, 'kind', p_kind, 'plan', v_plan, 'until', p_until));
  return v_id;
end; $$;

-- Move a manual grant's end date. A date in the past (or now) ends it.
create or replace function public.admin_set_manual_access_end(p_subscription uuid, p_until timestamptz)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_user uuid;
begin
  if not public.is_admin() then raise exception 'not authorized' using errcode = '42501'; end if;
  if p_until is null then raise exception 'end date required'; end if;

  select s.user_id into v_user from public.subscriptions s
    where s.id = p_subscription and s.provider = 'manual'
    for update;
  if not found then raise exception 'no manual grant %', p_subscription; end if;

  if p_until <= now() then
    update public.subscriptions set
      status = 'canceled', canceled_at = now(), current_period_end = now()
    where id = p_subscription and provider = 'manual';
  else
    update public.subscriptions set
      status = 'active', canceled_at = null, current_period_end = p_until
    where id = p_subscription and provider = 'manual';
  end if;

  perform public.log_activity(v_user, 'admin.set_manual_access_end', jsonb_build_object(
    'subscription', p_subscription, 'until', p_until));
end; $$;

-- The old app trial (plan = 'trial'): change or end its expiry.
create or replace function public.admin_set_legacy_trial_end(target uuid, p_until timestamptz)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not authorized' using errcode = '42501'; end if;
  if p_until is null then raise exception 'end date required'; end if;
  update public.profiles p set
    trial_end      = p_until,
    account_status = case
      when p.account_status in ('suspended','cancelled') then p.account_status
      when p_until > now() then 'trialing' else 'expired' end
  where p.id = target and p.plan = 'trial';
  if not found then raise exception 'user is not on an app trial'; end if;
  perform public.log_activity(target, 'admin.set_trial_end', jsonb_build_object('until', p_until));
end; $$;

-- Revoke: blocks the account and ends MANUAL grants. Paddle rows are left as
-- Paddle reports them - cancel the Paddle subscription to stop billing.
create or replace function public.admin_revoke_access(target uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not authorized' using errcode = '42501'; end if;
  update public.profiles set account_status = 'cancelled', plan = 'none' where id = target;
  update public.subscriptions set status = 'canceled', canceled_at = now()
    where user_id = target and provider = 'manual' and status in ('active','trialing');
  perform public.log_activity(target, 'admin.revoke', '{}'::jsonb);
end; $$;

-- Audit trail for the Paddle actions app/api/admin/billing performs.
create or replace function public.admin_log_billing_action(target uuid, p_action text, p_details jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not authorized' using errcode = '42501'; end if;
  if p_action !~ '^[a-z_]{1,40}$' then raise exception 'bad action'; end if;
  perform public.log_activity(target, 'admin.billing.' || p_action, coalesce(p_details, '{}'::jsonb));
end; $$;

grant execute on function
  public.admin_grant_manual_access(uuid, text, timestamptz, text, text),
  public.admin_set_manual_access_end(uuid, timestamptz),
  public.admin_set_legacy_trial_end(uuid, timestamptz),
  public.admin_log_billing_action(uuid, text, jsonb)
to authenticated;   -- bodies enforce is_admin(); non-admins get 42501.

-- ===========================================================================
-- 3. Admin listing with a billing summary (keys from 0006 unchanged)
-- ===========================================================================
create or replace function public.admin_list_users()
returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  return (
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id',               p.id,
          'email',            p.email,
          'full_name',        p.full_name,
          'is_admin',         p.is_admin,
          'approved',         p.approved,
          'approved_at',      p.approved_at,
          'plan',             p.plan,
          'account_status',   p.account_status,
          'effective_status', public.compute_access(p) ->> 'status',
          'trial_end',        p.trial_end,
          'suspended_at',     p.suspended_at,
          'created_at',       p.created_at,
          'paddle_status',          pd.status,
          'paddle_plan',            pd.plan,
          'paddle_period_end',      pd.current_period_end,
          'paddle_cancel_scheduled', pd.cancel_at_period_end,
          'paddle_trial_blocked',   pd.trial_blocked,
          'manual_until',           mn.until,
          'manual_kind',            mn.kind
        )
        order by p.created_at desc
      ),
      '[]'::jsonb
    )
    from public.profiles p
    left join lateral (
      select s.status, s.plan, s.current_period_end, s.cancel_at_period_end, s.trial_blocked
      from public.subscriptions s
      where s.user_id = p.id and s.provider = 'paddle'
      order by (s.status <> 'canceled') desc, s.last_event_at desc nulls last, s.created_at desc
      limit 1
    ) pd on true
    left join lateral (
      select s.current_period_end as until, s.metadata ->> 'kind' as kind
      from public.subscriptions s
      where s.user_id = p.id and s.provider = 'manual' and s.status = 'active'
        and (s.current_period_end is null or s.current_period_end > now())
      order by s.current_period_end desc nulls first
      limit 1
    ) mn on true
  );
end; $$;

-- ===========================================================================
-- 4. compute_access(): any current subscription row grants, whatever
--    profiles.plan says. Keeps 0012's rules (no grant from the stored status;
--    a pro plan without a current period is expired) and 0016's blocked trial.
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
  order by (s.status = 'active') desc, (s.provider <> 'manual') desc,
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
