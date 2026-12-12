-- Milestone 14: periodic summary e-mails for admins through n8n (PRD §4.11.2).
-- Each admin may turn on an automatic summary (weekly or monthly, on a day and hour they choose;
-- off by default) and may send themselves a summary of a chosen period at any time. The database
-- decides who is due and computes the numbers; it posts them to the n8n webhook with pg_net and
-- a shared secret, and n8n builds and sends the e-mail through Resend. n8n never reads the app.
-- Webhook address, secret and the allowed recipients live only in Supabase Vault
-- (n8n_summary_url, n8n_summary_secret, summary_allowed_recipients); without them nothing is sent.

-- ---------------------------------------------------------------------------
-- Shared lesson counts: the reports screen and the summary count exactly the same way (ADR-18)
-- ---------------------------------------------------------------------------

create function public.lesson_counts(p_from date, p_to date, p_teacher_id uuid, p_group text)
returns table (
  group_id uuid, group_name text, scheduled_total bigint, held bigint, student_absent bigint,
  teacher_absent bigint, unreported bigint, upcoming bigint, cancelled bigint, closed_day bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  select case p_group when 'teacher' then l.teacher_id when 'lesson_type' then l.lesson_type_id end,
         case p_group when 'teacher' then t.full_name when 'lesson_type' then lt.name else 'סה״כ' end,
         count(*) filter (where l.status = 'scheduled'),
         count(*) filter (where l.status = 'scheduled' and a.status = 'held'),
         count(*) filter (where l.status = 'scheduled' and a.status = 'student_absent'),
         count(*) filter (where l.status = 'scheduled' and a.status = 'teacher_absent'),
         count(*) filter (where l.status = 'scheduled' and a.lesson_id is null and l.end_at <= now()),
         count(*) filter (where l.status = 'scheduled' and a.lesson_id is null and l.end_at > now()),
         count(*) filter (where l.status = 'cancelled'),
         count(*) filter (where l.status = 'closed_day')
  from public.lessons l
  join public.teachers t on t.id = l.teacher_id
  join public.lesson_types lt on lt.id = l.lesson_type_id
  left join public.attendance a on a.lesson_id = l.id
  where l.start_at >= public.local_ts(p_from, time '00:00')
    and l.start_at < public.local_ts(p_to + 1, time '00:00')
    and (p_teacher_id is null or l.teacher_id = p_teacher_id)
  group by 1, 2
  order by 2;
$$;

-- Same checks and same result as before; the counting itself moved to lesson_counts.
create or replace function public.report_lessons_summary(
  p_from date, p_to date, p_teacher_id uuid, p_group text
)
returns table (
  group_id uuid, group_name text, scheduled_total bigint, held bigint, student_absent bigint,
  teacher_absent bigint, unreported bigint, upcoming bigint, cancelled bigint, closed_day bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform public.require_admin();
  if p_group is null or p_group not in ('teacher', 'lesson_type', 'total')
     or p_from is null or p_to is null or p_to < p_from then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_to - p_from > 365 then
    raise exception 'range_too_large' using errcode = 'P0001';
  end if;
  return query select * from public.lesson_counts(p_from, p_to, p_teacher_id, p_group);
end;
$$;

-- ---------------------------------------------------------------------------
-- Preferences (one row per admin; no row = the defaults: off, weekly, Sunday, 1st, 08:00)
-- ---------------------------------------------------------------------------

create table public.summary_preferences (
  user_id    uuid primary key references public.profiles (id) on delete cascade,
  enabled    boolean not null default false,
  frequency  text not null default 'weekly' check (frequency in ('weekly', 'monthly')),
  weekday    smallint not null default 0 check (weekday between 0 and 6),
  month_day  smallint not null default 1 check (month_day between 1 and 31),
  hour       smallint not null default 8 check (hour between 6 and 22),
  updated_at timestamptz not null default now()
);

alter table public.summary_preferences enable row level security;
revoke all on table public.summary_preferences from anon, authenticated;
grant select on table public.summary_preferences to authenticated;

create policy summary_preferences_select_own
on public.summary_preferences for select to authenticated
using (user_id = (select auth.uid()));

create function public.save_summary_preferences(
  p_enabled boolean, p_frequency text, p_weekday integer, p_month_day integer, p_hour integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.require_admin();
  if p_enabled is null or p_frequency is null or p_frequency not in ('weekly', 'monthly')
     or p_weekday is null or p_weekday not between 0 and 6
     or p_month_day is null or p_month_day not between 1 and 31
     or p_hour is null or p_hour not between 6 and 22 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  insert into public.summary_preferences (user_id, enabled, frequency, weekday, month_day, hour, updated_at)
  values ((select auth.uid()), p_enabled, p_frequency, p_weekday, p_month_day, p_hour, now())
  on conflict (user_id) do update
  set enabled = excluded.enabled, frequency = excluded.frequency, weekday = excluded.weekday,
      month_day = excluded.month_day, hour = excluded.hour, updated_at = now();
end;
$$;

-- ---------------------------------------------------------------------------
-- The send queue
-- ---------------------------------------------------------------------------

create table public.summary_sends (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references public.profiles (id) on delete cascade,
  kind            text not null check (kind in ('weekly', 'monthly', 'on_demand')),
  period_kind     text not null check (period_kind in ('week', 'month', 'days')),
  period_start    date not null,
  period_end      date not null,
  status          text not null default 'pending'
                  check (status in ('pending', 'sending', 'sent', 'failed', 'unknown', 'expired', 'cancelled')),
  attempts        integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  locked_until    timestamptz,
  due_at          timestamptz not null default now(),
  request_id      bigint,                          -- pg_net request of the latest attempt
  last_error      text check (last_error is null or length(last_error) <= 300),
  sent_at         timestamptz,
  created_at      timestamptz not null default now(),
  check (period_end >= period_start)
);

-- One automatic summary per admin, kind and period; "send now" may repeat (rate limited).
create unique index summary_sends_scheduled_key on public.summary_sends (user_id, kind, period_start)
  where kind <> 'on_demand';
create index summary_sends_due_idx on public.summary_sends (status, next_attempt_at);
create index summary_sends_user_idx on public.summary_sends (user_id, kind, created_at);

-- Only the system functions below read or write it.
alter table public.summary_sends enable row level security;
revoke all on table public.summary_sends from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Internal helpers
-- ---------------------------------------------------------------------------

-- "*" allows everyone (Production only); otherwise a comma-separated list. Not set = nobody.
create function public.summary_recipient_allowed(p_email text, p_allowed text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when nullif(trim(coalesce(p_allowed, '')), '') is null or p_email is null then false
    when trim(p_allowed) = '*' then true
    else lower(trim(p_email)) = any (
      select lower(trim(x)) from unnest(string_to_array(p_allowed, ',')) as x where trim(x) <> '')
  end;
$$;

-- The period a summary covers, in school days. "week" and "days" end yesterday; "month" is the
-- whole previous calendar month. The label is what the e-mail shows.
create function public.summary_period(p_kind text, p_today date, p_days integer)
returns table (period_start date, period_end date, label text)
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_start date;
  v_end date;
  v_months text[] := array['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
begin
  if p_today is null or p_kind is null then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_kind = 'month' then
    v_start := (date_trunc('month', p_today) - interval '1 month')::date;
    v_end := (date_trunc('month', p_today) - interval '1 day')::date;
    return query select v_start, v_end, v_months[extract(month from v_start)::int] || ' ' || extract(year from v_start)::int;
    return;
  elsif p_kind = 'week' then
    v_start := p_today - 7;
  elsif p_kind = 'days' and p_days between 1 and 365 then
    v_start := p_today - p_days;
  else
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  v_end := p_today - 1;
  return query select v_start, v_end,
    case when extract(year from v_start) = extract(year from v_end)
         then to_char(v_start, 'DD/MM') || '–' || to_char(v_end, 'DD/MM')
         else to_char(v_start, 'DD/MM/YYYY') || '–' || to_char(v_end, 'DD/MM/YYYY') end;
end;
$$;

-- The numbers of one summary. Lesson counts come from lesson_counts (same as the reports);
-- open requests and lessons needing attention are counted at the moment of sending.
create function public.summary_counts(p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  t record;
  v_by_teacher jsonb;
  v_rate numeric;
begin
  select coalesce(sum(held), 0) as held, coalesce(sum(unreported), 0) as unreported,
         coalesce(sum(cancelled), 0) as cancelled, coalesce(sum(scheduled_total), 0) as scheduled
  into t
  from public.lesson_counts(p_from, p_to, null, 'total');

  select coalesce(jsonb_agg(jsonb_build_object('name', group_name, 'count', cancelled)
                            order by cancelled desc, group_name), '[]'::jsonb)
  into v_by_teacher
  from public.lesson_counts(p_from, p_to, null, 'teacher')
  where cancelled > 0;

  v_rate := case when t.scheduled + t.cancelled > 0
                 then round(100.0 * t.cancelled / (t.scheduled + t.cancelled)) end;

  return jsonb_build_object(
    'held', t.held,
    'unreported', t.unreported,
    'cancelled', t.cancelled,
    'total', t.scheduled + t.cancelled,
    'cancel_rate', v_rate,
    'cancellations_by_teacher', v_by_teacher,
    'open_requests', jsonb_build_object(
      'availability', (select count(*) from public.availability_requests where status = 'pending'),
      'changes', (select count(*) from public.lesson_change_requests where status = 'pending'),
      'booking', (select count(*) from public.exception_booking_requests where status = 'pending')),
    'attention', (select count(*) from public.lessons
                  where requires_attention and status = 'scheduled' and start_at > now()));
end;
$$;

-- Active admins whose automatic summary is due at this hour (school time) and whose address is
-- allowed. A monthly day that the month lacks (31 in April) falls on the month's last day.
create function public.scheduled_summary_due_admins(p_now timestamptz, p_allowed text)
returns table (user_id uuid, kind text)
language sql
stable
security definer
set search_path = ''
as $$
  with local_now as (
    select (p_now at time zone 'Asia/Jerusalem') as ts
  ), parts as (
    select extract(hour from ts)::int as hr,
           extract(dow from ts)::int as dow,
           extract(day from ts)::int as dom,
           extract(day from (date_trunc('month', ts) + interval '1 month - 1 day'))::int as last_dom
    from local_now
  )
  select p.id, sp.frequency
  from public.summary_preferences sp
  join public.profiles p on p.id = sp.user_id
  cross join parts
  where sp.enabled
    and p.role in ('admin', 'super_admin') and p.status = 'active' and p.deleted_at is null
    and sp.hour = parts.hr
    and case sp.frequency
          when 'weekly' then sp.weekday = parts.dow
          else least(sp.month_day::int, parts.last_dom) = parts.dom
        end
    and public.summary_recipient_allowed(p.email, p_allowed);
$$;

-- Queues the summaries due at p_now. A repeated run in the same hour adds nothing.
create function public.enqueue_due_summaries(p_now timestamptz, p_allowed text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
  v_today date := (p_now at time zone 'Asia/Jerusalem')::date;
begin
  insert into public.summary_sends (user_id, kind, period_kind, period_start, period_end, due_at)
  select d.user_id, d.kind, case d.kind when 'weekly' then 'week' else 'month' end,
         per.period_start, per.period_end, date_trunc('hour', p_now)
  from public.scheduled_summary_due_admins(p_now, p_allowed) d
  cross join lateral public.summary_period(case d.kind when 'weekly' then 'week' else 'month' end, v_today, null) per
  on conflict (user_id, kind, period_start) where kind <> 'on_demand' do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Stops waiting rows that must not go out any more: the admin left or was deactivated, turned the
-- automatic summary off, or is no longer an allowed recipient; or it is too late to be useful.
create function public.summary_housekeeping(p_allowed text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cancelled integer;
  v_expired integer;
  v_purged integer;
begin
  update public.summary_sends s
  set status = 'cancelled', last_error = null
  from public.profiles p
  where s.status = 'pending' and p.id = s.user_id
    and (p.role not in ('admin', 'super_admin') or p.status <> 'active' or p.deleted_at is not null
         or not public.summary_recipient_allowed(p.email, p_allowed)
         or (s.kind <> 'on_demand' and not exists (
               select 1 from public.summary_preferences sp where sp.user_id = s.user_id and sp.enabled)));
  get diagnostics v_cancelled = row_count;

  update public.summary_sends
  set status = 'expired'
  where status = 'pending'
    and ((kind <> 'on_demand' and due_at < now() - interval '12 hours')
      or (kind = 'on_demand' and created_at < now() - interval '2 hours'));
  get diagnostics v_expired = row_count;

  delete from public.summary_sends
  where status not in ('pending', 'sending') and created_at < now() - interval '90 days';
  get diagnostics v_purged = row_count;

  return jsonb_build_object('cancelled', v_cancelled, 'expired', v_expired, 'purged', v_purged);
end;
$$;

-- Posts one queued summary to n8n. The body holds the recipient address, the period and the
-- numbers only. The secret travels in a header and is never stored or logged.
create function public.post_summary(p_id uuid, p_url text, p_secret text, p_counts jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.summary_sends;
  v_email text;
  v_label text;
  v_req bigint;
begin
  select * into s from public.summary_sends where id = p_id;
  select email into v_email from public.profiles where id = s.user_id;
  if s.period_kind = 'month' then
    select label into v_label from public.summary_period('month', s.period_end + 1, null);
  else
    select label into v_label from public.summary_period('days', s.period_end + 1, s.period_end - s.period_start + 1);
  end if;

  v_req := net.http_post(
    url := p_url,
    body := jsonb_build_object(
      'to', v_email,
      'kind', s.kind,
      'period', jsonb_build_object('kind', s.period_kind, 'from', s.period_start, 'to', s.period_end, 'label', v_label),
      'counts', p_counts,
      'app_path', '/admin/requests',
      'idempotency_key', case when s.kind = 'on_demand' then 'now:' || s.id
                              else s.kind || ':' || s.period_start || ':' || s.user_id end),
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-Musicly-Secret', p_secret),
    timeout_milliseconds := 10000);

  update public.summary_sends
  set status = 'sending', attempts = attempts + 1, request_id = v_req, locked_until = now() + interval '15 minutes'
  where id = p_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Sending: every 5 minutes (automatic summaries are queued once, in the hour the admin chose)
-- ---------------------------------------------------------------------------

-- 1. reads the answers to earlier posts, 2. queues summaries that are due, 3. drops rows that
-- must not go out, 4. posts waiting rows. A timeout is never retried (the e-mail may have been
-- sent). Logs counts only, never an address, the secret or the URL.
create function public.dispatch_scheduled_summaries()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
  v_allowed text;
  e record;
  v_error text;
  v_counts jsonb := '{}'::jsonb;
  v_key text;
  v_sent integer := 0;
  v_retry integer := 0;
  v_failed integer := 0;
  v_unknown integer := 0;
  v_posted integer := 0;
  v_queued integer := 0;
  v_house jsonb;
  v_summary jsonb;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'n8n_summary_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'n8n_summary_secret';
  select decrypted_secret into v_allowed from vault.decrypted_secrets where name = 'summary_allowed_recipients';

  -- 1. Answers to earlier posts.
  for e in
    select s.id, s.kind, s.attempts, s.locked_until, r.id as resp_id, r.status_code, r.timed_out, r.error_msg
    from public.summary_sends s
    left join net._http_response r on r.id = s.request_id
    where s.status = 'sending'
    for update of s skip locked
  loop
    if e.resp_id is null then
      if e.locked_until < now() then
        update public.summary_sends set status = 'unknown', locked_until = null, last_error = 'no_response' where id = e.id;
        v_unknown := v_unknown + 1;
      end if;
    elsif e.status_code between 200 and 299 then
      update public.summary_sends set status = 'sent', sent_at = now(), locked_until = null, last_error = null where id = e.id;
      v_sent := v_sent + 1;
    elsif coalesce(e.timed_out, false) or coalesce(e.error_msg, '') ~* 'time.?out|timed out' then
      update public.summary_sends set status = 'unknown', locked_until = null, last_error = 'timeout' where id = e.id;
      v_unknown := v_unknown + 1;
    else
      v_error := case when e.status_code is not null then 'http_' || e.status_code
                      else 'connection: ' || left(coalesce(e.error_msg, 'error'), 200) end;
      if v_url is not null then
        v_error := replace(v_error, v_url, '<url>');
      end if;
      if e.attempts >= 3 then
        update public.summary_sends set status = 'failed', locked_until = null, last_error = left(v_error, 300) where id = e.id;
        v_failed := v_failed + 1;
      else
        update public.summary_sends
        set status = 'pending', locked_until = null, last_error = left(v_error, 300),
            next_attempt_at = now() + case
              when e.kind <> 'on_demand' then interval '1 hour'
              when e.attempts = 1 then interval '5 minutes'
              else interval '30 minutes' end
        where id = e.id;
        v_retry := v_retry + 1;
      end if;
    end if;
  end loop;

  -- 2. Queue what is due now (nothing at all when the recipients are not configured).
  v_queued := public.enqueue_due_summaries(now(), v_allowed);

  -- 3. Rows that must not go out.
  v_house := public.summary_housekeeping(v_allowed);

  -- 4. Post waiting rows; n8n is called only when there is something to send.
  if exists (select 1 from public.summary_sends where status = 'pending' and next_attempt_at <= now()) then
    if v_url is null or v_secret is null then
      if not exists (
        select 1 from public.job_runs
        where job = 'dispatch_scheduled_summaries' and summary ->> 'error' = 'not_configured'
          and started_at > now() - interval '1 hour') then
        perform public.job_finish('dispatch_scheduled_summaries', false, jsonb_build_object('error', 'not_configured'));
      end if;
    else
      for e in
        select s.id, s.period_start, s.period_end
        from public.summary_sends s
        where s.status = 'pending' and s.next_attempt_at <= now()
        order by s.created_at
        limit 20
        for update skip locked
      loop
        v_key := e.period_start || ':' || e.period_end;
        if not v_counts ? v_key then
          v_counts := v_counts || jsonb_build_object(v_key, public.summary_counts(e.period_start, e.period_end));
        end if;
        perform public.post_summary(e.id, v_url, v_secret, v_counts -> v_key);
        v_posted := v_posted + 1;
      end loop;
    end if;
  end if;

  v_summary := jsonb_build_object('queued', v_queued, 'posted', v_posted, 'sent', v_sent, 'retry', v_retry,
    'failed', v_failed, 'unknown', v_unknown) || v_house;
  if v_posted + v_sent + v_retry + v_failed + v_unknown + (v_house ->> 'expired')::int > 0 then
    perform public.job_finish('dispatch_scheduled_summaries', v_failed + v_unknown + v_retry = 0, v_summary);
  end if;
  return v_summary;
end;
$$;

-- ---------------------------------------------------------------------------
-- "Send me a summary now"
-- ---------------------------------------------------------------------------

-- Sends the signed-in admin a summary of the chosen period, right away and only to them.
-- Up to 5 an hour. Returns the period that was sent.
create function public.request_summary_now(p_period_kind text, p_days integer)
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
      where user_id = v_user and kind = 'on_demand' and created_at > now() - interval '1 hour') >= 5 then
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

-- ---------------------------------------------------------------------------
-- Permissions and schedule
-- ---------------------------------------------------------------------------

revoke execute on function
  public.lesson_counts(date, date, uuid, text),
  public.save_summary_preferences(boolean, text, integer, integer, integer),
  public.summary_recipient_allowed(text, text),
  public.summary_period(text, date, integer),
  public.summary_counts(date, date),
  public.scheduled_summary_due_admins(timestamptz, text),
  public.enqueue_due_summaries(timestamptz, text),
  public.summary_housekeeping(text),
  public.post_summary(uuid, text, text, jsonb),
  public.dispatch_scheduled_summaries(),
  public.request_summary_now(text, integer)
from public, anon, authenticated;

-- Admins (checked inside) save their preference and ask for a summary.
grant execute on function
  public.save_summary_preferences(boolean, text, integer, integer, integer),
  public.request_summary_now(text, integer)
to authenticated;

-- The tests run the pure parts with the secret key (no sending: post_summary is not granted).
grant execute on function
  public.summary_recipient_allowed(text, text),
  public.summary_period(text, date, integer),
  public.summary_counts(date, date),
  public.scheduled_summary_due_admins(timestamptz, text),
  public.enqueue_due_summaries(timestamptz, text),
  public.summary_housekeeping(text)
to service_role;

select cron.schedule('dispatch-scheduled-summaries', '*/5 * * * *', $$select public.dispatch_scheduled_summaries()$$);
