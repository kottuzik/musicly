-- Milestone 13: instant Telegram alerts for admins through n8n (PRD §4.11.1, ADR-23).
-- Business events are queued in automation_events by triggers, in the same transaction as the
-- action. Every minute pg_cron posts waiting events to the n8n webhook with pg_net, sending the
-- shared secret in a header. The webhook address and the secret live only in Supabase Vault
-- (n8n_events_url, n8n_events_secret); without them events simply wait. Queuing never fails the
-- business action, and the existing in-app / e-mail notifications are untouched.

create type public.automation_event_status as enum
  ('pending', 'sending', 'sent', 'failed', 'unknown', 'skipped_test', 'expired');

create table public.automation_events (
  id              uuid primary key default gen_random_uuid(),
  kind            text not null check (kind in ('request_new', 'lesson_cancelled_late', 'cannot_schedule')),
  payload         jsonb not null default '{}'::jsonb,
  dedupe_key      text not null unique,
  is_test         boolean not null default false,  -- the teacher is a test account (e-mail ending in .test)
  status          public.automation_event_status not null default 'pending',
  attempts        integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  locked_until    timestamptz,
  request_id      bigint,                          -- pg_net request of the latest attempt
  last_error      text check (last_error is null or length(last_error) <= 300),
  sent_at         timestamptz,
  created_at      timestamptz not null default now()
);

create index automation_events_due_idx on public.automation_events (status, next_attempt_at);
create index automation_events_created_idx on public.automation_events (created_at);

-- Only the system functions below read or write it.
alter table public.automation_events enable row level security;
revoke all on table public.automation_events from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Internal helpers
-- ---------------------------------------------------------------------------

-- "יום שלישי, 15/12/2026 · 16:00" in school time.
create function public.automation_when(p_at timestamptz)
returns text
language sql
stable
set search_path = ''
as $$
  select 'יום ' || (array['ראשון','שני','שלישי','רביעי','חמישי','שישי','שבת'])[extract(dow from p_at at time zone 'Asia/Jerusalem')::int + 1]
    || ', ' || to_char(p_at at time zone 'Asia/Jerusalem', 'DD/MM/YYYY · HH24:MI');
$$;

-- Adds one event; a repeated dedupe key is ignored. Any error is only a warning, so a problem here
-- can never undo the business action that triggered it.
create function public.enqueue_automation_event(p_kind text, p_teacher uuid, p_payload jsonb, p_dedupe text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  t public.teachers;
begin
  begin
    select * into t from public.teachers where id = p_teacher;
    insert into public.automation_events (kind, payload, dedupe_key, is_test)
    values (
      p_kind,
      coalesce(p_payload, '{}'::jsonb) || jsonb_build_object('teacher', coalesce(t.full_name, '')),
      p_dedupe,
      coalesce(lower(t.email) like '%.test', false))
    on conflict (dedupe_key) do nothing;
  exception when others then
    raise warning 'automation event not queued: %', sqlerrm;
  end;
end;
$$;

-- ---------------------------------------------------------------------------
-- Triggers (separate from the in-app notification triggers)
-- ---------------------------------------------------------------------------

-- A teacher's availability request waiting for an admin.
create function public.availability_requests_automation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'pending' then
    perform public.enqueue_automation_event('request_new', new.teacher_id, jsonb_build_object(
      'title', 'בקשה חדשה בתור הבקשות',
      'detail', case new.kind
        when 'remove_weekly' then 'הסרת זמינות קבועה'
        when 'remove_once' then 'הסרת זמינות חד־פעמית'
        else 'היעדרות' end,
      'when', to_char(new.start_date, 'DD/MM/YYYY')
        || case when new.end_date is not null and new.end_date <> new.start_date
             then '–' || to_char(new.end_date, 'DD/MM/YYYY') else '' end
        || case when new.start_time is not null
             then ' · ' || to_char(new.start_time, 'HH24:MI') || '–' || to_char(new.end_time, 'HH24:MI') else '' end,
      'path', '/admin/requests'),
      'tg:ar:' || new.id);
  end if;
  return null;
end;
$$;

create trigger availability_requests_automation
after insert on public.availability_requests
for each row execute function public.availability_requests_automation();

-- A teacher's request to change or cancel a lesson.
create function public.lesson_change_requests_automation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_start timestamptz;
begin
  if new.status = 'pending' then
    select start_at into v_start from public.lessons where id = new.lesson_id;
    perform public.enqueue_automation_event('request_new', new.teacher_id, jsonb_build_object(
      'title', 'בקשה חדשה בתור הבקשות',
      'detail', case new.kind when 'cancel' then 'ביטול שיעור' else 'שינוי שיעור' end,
      'when', coalesce(public.automation_when(v_start), ''),
      'path', '/admin/requests?section=changes'),
      'tg:cr:' || new.id);
  end if;
  return null;
end;
$$;

create trigger lesson_change_requests_automation
after insert on public.lesson_change_requests
for each row execute function public.lesson_change_requests_automation();

-- An approval request closed because the time was taken before the teacher answered.
create function public.exception_booking_requests_automation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status = 'pending' and new.status = 'cannot_schedule' then
    perform public.enqueue_automation_event('cannot_schedule', new.teacher_id, jsonb_build_object(
      'title', 'לא ניתן לשבץ: המועד נתפס לפני שהמורה ענה',
      'detail', '',
      'when', public.automation_when(new.first_start_at),
      'path', '/admin/requests?section=booking&tab=handled'),
      'tg:er:' || new.id);
  end if;
  return null;
end;
$$;

create trigger exception_booking_requests_automation
after update of status on public.exception_booking_requests
for each row when (old.status is distinct from new.status)
execute function public.exception_booking_requests_automation();

-- A lesson cancelled, by any path, less than 24 hours before it starts. Only the fixed reason is
-- sent, never a typed note.
create function public.lessons_automation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'cancelled' and old.status is distinct from 'cancelled'
     and new.start_at > now() and new.start_at <= now() + interval '24 hours' then
    perform public.enqueue_automation_event('lesson_cancelled_late', new.teacher_id, jsonb_build_object(
      'title', 'שיעור בוטל ברגע האחרון',
      'detail', case new.cancel_source
        when 'admin' then 'בוטל בידי מנהל'
        when 'teacher_request' then 'בוטל לפי בקשת המורה'
        when 'student_inactive' then 'התלמיד הושבת'
        when 'series_stopped' then 'הסדרה הופסקה'
        when 'closure_removed' then 'יום הסגירה בוטל והשיעור לא שוחזר'
        else '' end,
      'when', public.automation_when(new.start_at),
      'path', '/admin/calendar?view=day&date=' || to_char(new.start_at at time zone 'Asia/Jerusalem', 'YYYY-MM-DD')),
      'tg:lc:' || new.id || ':' || floor(extract(epoch from coalesce(new.cancelled_at, now())))::bigint);
  end if;
  return null;
end;
$$;

create trigger lessons_automation
after update of status on public.lessons
for each row when (old.status is distinct from new.status)
execute function public.lessons_automation();

-- ---------------------------------------------------------------------------
-- Sending: every minute
-- ---------------------------------------------------------------------------

-- 1. reads the answers to earlier posts, 2. skips test and stale events, 3. posts waiting events
-- to n8n, 4. purges old rows. A timeout is never retried (the message may have been sent), so a
-- message is sent at most once. Logs counts only, never the address or the secret.
create function public.dispatch_automation_events()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
  e record;
  v_req bigint;
  v_error text;
  v_sent integer := 0;
  v_retry integer := 0;
  v_failed integer := 0;
  v_unknown integer := 0;
  v_posted integer := 0;
  v_skipped integer := 0;
  v_expired integer := 0;
  v_purged integer := 0;
  v_summary jsonb;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'n8n_events_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'n8n_events_secret';

  -- 1. Answers to earlier posts.
  for e in
    select a.id, a.attempts, a.locked_until, r.id as resp_id, r.status_code, r.timed_out, r.error_msg
    from public.automation_events a
    left join net._http_response r on r.id = a.request_id
    where a.status = 'sending'
    for update of a skip locked
  loop
    if e.resp_id is null then
      -- No answer at all within 15 minutes: unknown whether it arrived, so it is not sent again.
      if e.locked_until < now() then
        update public.automation_events set status = 'unknown', locked_until = null, last_error = 'no_response'
        where id = e.id;
        v_unknown := v_unknown + 1;
      end if;
    elsif e.status_code between 200 and 299 then
      update public.automation_events set status = 'sent', sent_at = now(), locked_until = null, last_error = null
      where id = e.id;
      v_sent := v_sent + 1;
    elsif coalesce(e.timed_out, false) or coalesce(e.error_msg, '') ~* 'time.?out|timed out' then
      update public.automation_events set status = 'unknown', locked_until = null, last_error = 'timeout'
      where id = e.id;
      v_unknown := v_unknown + 1;
    else
      v_error := case when e.status_code is not null then 'http_' || e.status_code
                      else 'connection: ' || left(coalesce(e.error_msg, 'error'), 200) end;
      if v_url is not null then
        v_error := replace(v_error, v_url, '<url>');
      end if;
      if e.attempts >= 3 then
        update public.automation_events set status = 'failed', locked_until = null, last_error = left(v_error, 300)
        where id = e.id;
        v_failed := v_failed + 1;
      else
        update public.automation_events
        set status = 'pending', locked_until = null, last_error = left(v_error, 300),
            next_attempt_at = now() + case e.attempts when 1 then interval '5 minutes' else interval '30 minutes' end
        where id = e.id;
        v_retry := v_retry + 1;
      end if;
    end if;
  end loop;

  -- 2. Test data never reaches Telegram; an "instant" alert a day late only confuses.
  update public.automation_events set status = 'skipped_test'
  where status = 'pending' and is_test;
  get diagnostics v_skipped = row_count;

  update public.automation_events set status = 'expired'
  where status = 'pending' and created_at < now() - interval '24 hours';
  get diagnostics v_expired = row_count;

  -- 4 (first, so it also runs when not configured). Finished rows are kept for 30 days.
  delete from public.automation_events
  where status not in ('pending', 'sending') and created_at < now() - interval '30 days';
  get diagnostics v_purged = row_count;

  -- 3. Post waiting events.
  if v_url is null or v_secret is null then
    if exists (select 1 from public.automation_events where status = 'pending')
       and not exists (
         select 1 from public.job_runs
         where job = 'dispatch_automation_events' and summary ->> 'error' = 'not_configured'
           and started_at > now() - interval '1 hour') then
      perform public.job_finish('dispatch_automation_events', false, jsonb_build_object('error', 'not_configured'));
    end if;
  else
    for e in
      select a.id, a.kind, a.payload
      from public.automation_events a
      where a.status = 'pending' and a.next_attempt_at <= now()
      order by a.created_at
      limit 20
      for update skip locked
    loop
      v_req := net.http_post(
        url := v_url,
        body := e.payload || jsonb_build_object('event_id', e.id, 'kind', e.kind),
        headers := jsonb_build_object('Content-Type', 'application/json', 'X-Musicly-Secret', v_secret),
        timeout_milliseconds := 10000);
      update public.automation_events
      set status = 'sending', attempts = attempts + 1, request_id = v_req, locked_until = now() + interval '15 minutes'
      where id = e.id;
      v_posted := v_posted + 1;
    end loop;
  end if;

  v_summary := jsonb_build_object('posted', v_posted, 'sent', v_sent, 'retry', v_retry, 'failed', v_failed,
    'unknown', v_unknown, 'skipped_test', v_skipped, 'expired', v_expired, 'purged', v_purged);
  if v_posted + v_sent + v_retry + v_failed + v_unknown + v_expired > 0 then
    perform public.job_finish('dispatch_automation_events', v_failed + v_unknown + v_retry = 0, v_summary);
  end if;
  return v_summary;
end;
$$;

revoke execute on function
  public.automation_when(timestamptz),
  public.enqueue_automation_event(text, uuid, jsonb, text),
  public.availability_requests_automation(),
  public.lesson_change_requests_automation(),
  public.exception_booking_requests_automation(),
  public.lessons_automation(),
  public.dispatch_automation_events()
from public, anon, authenticated;

-- The tests run the dispatcher with the secret key.
grant execute on function public.dispatch_automation_events() to service_role;

select cron.schedule('dispatch-automation-events', '* * * * *', $$select public.dispatch_automation_events()$$);
