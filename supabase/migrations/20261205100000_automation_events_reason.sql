-- Milestone 13 follow-up: the Telegram alert shows the reason typed for a cancellation or for a
-- teacher's change request, when one was given. It is appended to "detail" so the n8n workflow
-- stays unchanged.

create or replace function public.automation_with_reason(p_detail text, p_reason text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case when nullif(trim(p_reason), '') is null then coalesce(p_detail, '')
              else concat_ws(E'\n', nullif(p_detail, ''), 'סיבה: ' || trim(p_reason)) end;
$$;

create or replace function public.lesson_change_requests_automation()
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
      'detail', public.automation_with_reason(
        case new.kind when 'cancel' then 'ביטול שיעור' else 'שינוי שיעור' end, new.reason),
      'when', coalesce(public.automation_when(v_start), ''),
      'path', '/admin/requests?section=changes'),
      'tg:cr:' || new.id);
  end if;
  return null;
end;
$$;

-- A lesson cancelled, by any path, less than 24 hours before it starts.
create or replace function public.lessons_automation()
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
      'detail', public.automation_with_reason(case new.cancel_source
        when 'admin' then 'בוטל בידי מנהל'
        when 'teacher_request' then 'בוטל לפי בקשת המורה'
        when 'student_inactive' then 'התלמיד הושבת'
        when 'series_stopped' then 'הסדרה הופסקה'
        when 'closure_removed' then 'יום הסגירה בוטל והשיעור לא שוחזר'
        else '' end, new.cancel_reason),
      'when', public.automation_when(new.start_at),
      'path', '/admin/calendar?view=day&date=' || to_char(new.start_at at time zone 'Asia/Jerusalem', 'YYYY-MM-DD')),
      'tg:lc:' || new.id || ':' || floor(extract(epoch from coalesce(new.cancelled_at, now())))::bigint);
  end if;
  return null;
end;
$$;

revoke all on function public.automation_with_reason(text, text) from public, anon, authenticated;
