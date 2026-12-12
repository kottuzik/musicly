-- Milestone 14 follow-up: "send me a summary now" allows 20 requests an hour per admin (was 5),
-- so admins can try several periods while testing. Only the limit changes.

-- Sends the signed-in admin a summary of the chosen period, right away and only to them.
-- Up to 20 an hour. Returns the period that was sent.
create or replace function public.request_summary_now(p_period_kind text, p_days integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_email text;
  v_url text;
  v_secret text;
  v_allowed text;
  v_today date := (now() at time zone 'Asia/Jerusalem')::date;
  per record;
  v_id uuid;
begin
  perform public.require_admin();
  if p_period_kind is null or p_period_kind not in ('week', 'month', 'days')
     or (p_period_kind = 'days' and (p_days is null or p_days not between 1 and 365)) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;

  -- One admin at a time, so two quick clicks cannot pass the limit together.
  perform pg_advisory_xact_lock(hashtext('summary_now:' || v_user));
  if (select count(*) from public.summary_sends
      where user_id = v_user and kind = 'on_demand' and created_at > now() - interval '1 hour') >= 20 then
    raise exception 'rate_limited' using errcode = 'P0001';
  end if;

  select email into v_email from public.profiles where id = v_user;
  select decrypted_secret into v_allowed from vault.decrypted_secrets where name = 'summary_allowed_recipients';
  if not public.summary_recipient_allowed(v_email, v_allowed) then
    raise exception 'recipient_not_allowed' using errcode = 'P0001';
  end if;

  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'n8n_summary_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'n8n_summary_secret';
  if v_url is null or v_secret is null then
    raise exception 'not_configured' using errcode = 'P0001';
  end if;

  select * into per from public.summary_period(p_period_kind, v_today, p_days);
  insert into public.summary_sends (user_id, kind, period_kind, period_start, period_end)
  values (v_user, 'on_demand', p_period_kind, per.period_start, per.period_end)
  returning id into v_id;

  perform public.post_summary(v_id, v_url, v_secret, public.summary_counts(per.period_start, per.period_end));

  return jsonb_build_object('from', per.period_start, 'to', per.period_end, 'label', per.label);
end;
$$;
