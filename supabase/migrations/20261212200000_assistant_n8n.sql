-- Milestone 16: the admin assistant runs in n8n (ADR-25).
-- The app checks the admin and the rate limit, then issues a short-lived ticket for one question.
-- n8n calls assistant_tool with that ticket (and only the publishable key). The function runs the
-- same read-only lookups as the in-app assistant (src/lib/assistant/tools.ts), as the admin who
-- asked, and returns names, subjects, dates, times, location and status only. Nothing here writes
-- school data. Suggested slots are kept with the ticket, so the app shows them from tool data and
-- not from the model's wording.

create table public.assistant_tickets (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '2 minutes',
  calls      integer not null default 0,
  slots      jsonb not null default '[]'::jsonb
);
create index assistant_tickets_expires_idx on public.assistant_tickets (expires_at);

-- No direct access: only the functions below touch it.
alter table public.assistant_tickets enable row level security;
revoke all on table public.assistant_tickets from anon, authenticated;

-- A ticket for one question of the signed-in admin.
create function public.assistant_issue_ticket()
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  perform public.require_admin();
  delete from public.assistant_tickets where expires_at < now() - interval '1 day';
  insert into public.assistant_tickets (user_id) values ((select auth.uid())) returning id into v_id;
  return v_id;
end;
$$;

-- The suggested slots found while answering, for the admin who asked. Ends the ticket.
create function public.assistant_ticket_slots(p_ticket uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_slots jsonb;
begin
  perform public.require_admin();
  update public.assistant_tickets
  set expires_at = least(expires_at, now())
  where id = p_ticket and user_id = (select auth.uid())
  returning slots into v_slots;
  return coalesce(v_slots, '[]'::jsonb);
end;
$$;

-- Helpers (not callable from outside).

create function public.assistant_weekday(p_date date)
returns text
language sql
immutable
set search_path = ''
as $$
  select (array['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'])[extract(dow from p_date)::integer + 1];
$$;

-- A failure the model should read (same wording as tools.ts).
create function public.assistant_fail(p_message text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  raise exception using errcode = 'MU001', message = p_message;
end;
$$;

-- Optional text argument: null when missing; longer than p_max is refused.
create function public.assistant_text(p_args jsonb, p_key text, p_required boolean, p_max integer default 80)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v text;
begin
  if p_args ? p_key and jsonb_typeof(p_args -> p_key) not in ('string', 'null') then
    perform public.assistant_fail('Invalid arguments: ' || p_key || ' must be text');
  end if;
  v := trim(p_args ->> p_key);
  if v = '' and p_required then v := null; end if;
  if v is null and p_required then
    perform public.assistant_fail('Invalid arguments: ' || p_key || ' is required');
  end if;
  if length(v) > p_max then
    perform public.assistant_fail('Invalid arguments: ' || p_key || ' is too long');
  end if;
  return v;
end;
$$;

create function public.assistant_date(p_args jsonb, p_key text)
returns date
language plpgsql
stable
set search_path = ''
as $$
declare
  v text := p_args ->> p_key;
begin
  if v is null or v !~ '^\d{4}-\d{2}-\d{2}$' then
    perform public.assistant_fail('Invalid arguments: ' || p_key || ' must be YYYY-MM-DD');
  end if;
  return v::date;
exception
  when datetime_field_overflow or invalid_datetime_format then
    perform public.assistant_fail('Invalid arguments: ' || p_key || ' must be YYYY-MM-DD');
    return null;
end;
$$;

create function public.assistant_time(p_args jsonb, p_key text)
returns time
language plpgsql
stable
set search_path = ''
as $$
declare
  v text := p_args ->> p_key;
begin
  if v is null or v !~ '^([01]\d|2[0-3]):[0-5]\d$' then
    perform public.assistant_fail('Invalid arguments: ' || p_key || ' must be HH:MM');
  end if;
  return v::time;
end;
$$;

-- Subject name -> id: exact match, else partial; none or several is a message for the model.
create function public.assistant_lesson_type(p_input text, out id uuid, out name text)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_needle text := lower(trim(p_input));
  v_count integer;
  v_list text;
begin
  select count(*) into v_count from public.lesson_types lt where lower(lt.name) = v_needle;
  if v_count = 0 then
    select count(*), string_agg(lt.name, ', ' order by lt.name) into v_count, v_list
    from public.lesson_types lt where strpos(lower(lt.name), v_needle) > 0;
    if v_count = 0 then
      select string_agg(lt.name, ', ' order by lt.name) into v_list from public.lesson_types lt;
      perform public.assistant_fail(format('No subject matches "%s". Subjects: %s', p_input, coalesce(v_list, '')));
    elsif v_count > 1 then
      perform public.assistant_fail(format('Several subjects match "%s": %s. Ask which.', p_input, v_list));
    end if;
    select lt.id, lt.name into id, name from public.lesson_types lt where strpos(lower(lt.name), v_needle) > 0;
  elsif v_count > 1 then
    select string_agg(lt.name, ', ' order by lt.name) into v_list from public.lesson_types lt where lower(lt.name) = v_needle;
    perform public.assistant_fail(format('Several subjects match "%s": %s. Ask which.', p_input, v_list));
  else
    select lt.id, lt.name into id, name from public.lesson_types lt where lower(lt.name) = v_needle;
  end if;
end;
$$;

-- Person name -> id, through ai_find_people (deleted people are not found).
create function public.assistant_person(p_kind text, p_input text, out id uuid, out name text)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_ids uuid[];
  v_names text[];
  v_exact integer[];
begin
  select coalesce(array_agg(p.id order by p.name), '{}'), coalesce(array_agg(p.name order by p.name), '{}')
  into v_ids, v_names
  from public.ai_find_people(p_kind, p_input, null) p;
  select coalesce(array_agg(i), '{}') into v_exact
  from generate_subscripts(v_names, 1) i where lower(v_names[i]) = lower(trim(p_input));
  if cardinality(v_exact) = 1 then
    id := v_ids[v_exact[1]];
    name := v_names[v_exact[1]];
  elsif cardinality(v_ids) = 0 then
    perform public.assistant_fail(format('No %s matches "%s".', p_kind, p_input));
  elsif cardinality(v_ids) > 1 then
    perform public.assistant_fail(format('Several %ss match "%s": %s. Ask which.', p_kind, p_input, array_to_string(v_names, ', ')));
  else
    id := v_ids[1];
    name := v_names[1];
  end if;
end;
$$;

-- One tool call from n8n. Refuses a missing, expired or used-up ticket, or one whose admin is no
-- longer active. Up to 16 calls per ticket.
create function public.assistant_tool(p_ticket uuid, p_tool text, p_args jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ticket public.assistant_tickets;
  a jsonb := coalesce(p_args, '{}'::jsonb);
  v_result jsonb;
  v_lt_id uuid;
  v_lt_name text;
  v_teacher_id uuid;
  v_student_id uuid;
  v_student_name text;
  v_from date;
  v_to date;
  v_text text;
  v_slots jsonb;
  v_total integer;
  v_duration integer;
begin
  update public.assistant_tickets
  set calls = calls + 1
  where id = p_ticket and expires_at > now() and calls < 16
  returning * into v_ticket;
  if v_ticket.id is null then
    raise exception 'ticket_invalid' using errcode = 'P0001';
  end if;

  -- Run the lookups as the admin who asked: the existing functions check the role with auth.uid().
  perform set_config('request.jwt.claim.sub', v_ticket.user_id::text, true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', v_ticket.user_id, 'role', 'authenticated')::text, true);
  if public.current_user_role() is distinct from 'admin' and public.current_user_role() is distinct from 'super_admin' then
    raise exception 'ticket_invalid' using errcode = 'P0001';
  end if;
  if jsonb_typeof(a) <> 'object' then
    return jsonb_build_object('error', 'Invalid arguments: expected an object');
  end if;

  begin
    case p_tool
    when 'find_people' then
      v_text := a ->> 'kind';
      if v_text is null or v_text not in ('student', 'teacher') then
        perform public.assistant_fail('Invalid arguments: kind must be student or teacher');
      end if;
      select coalesce(jsonb_agg(jsonb_build_object('name', p.name, 'status', p.status, 'subjects', p.subjects)), '[]'::jsonb)
      into v_result
      from public.ai_find_people(v_text, coalesce(public.assistant_text(a, 'query', false), ''),
                                 public.assistant_text(a, 'lesson_type', false)) p;
      return jsonb_build_object('people', v_result);

    when 'find_available_teachers' then
      v_text := public.assistant_text(a, 'lesson_type', true);
      v_from := public.assistant_date(a, 'date');
      select t.id, t.name into v_lt_id, v_lt_name from public.assistant_lesson_type(v_text) t;
      select coalesce(jsonb_agg(jsonb_build_object(
               'teacher', f.teacher_name, 'from', to_char(f.free_from, 'HH24:MI'), 'to', to_char(f.free_to, 'HH24:MI'))), '[]'::jsonb)
      into v_result
      from public.ai_find_available_teachers(v_lt_id, v_from, public.assistant_time(a, 'from_time'), public.assistant_time(a, 'to_time')) f;
      return jsonb_build_object('subject', v_lt_name, 'date', v_from, 'weekday', public.assistant_weekday(v_from), 'free', v_result)
        || case when jsonb_array_length(v_result) = 0
                then jsonb_build_object('note', 'No teacher of this subject is free in that window (or the school is closed).')
                else '{}'::jsonb end;

    when 'find_lessons' then
      v_from := public.assistant_date(a, 'from');
      v_to := public.assistant_date(a, 'to');
      if v_to < v_from or v_to - v_from > 30 then
        perform public.assistant_fail('Range must be between 1 and 31 days.');
      end if;
      if public.assistant_text(a, 'teacher_name', false) is not null then
        select t.id into v_teacher_id from public.assistant_person('teacher', public.assistant_text(a, 'teacher_name', false)) t;
      end if;
      if public.assistant_text(a, 'student_name', false) is not null then
        select t.id, t.name into v_student_id, v_student_name from public.assistant_person('student', public.assistant_text(a, 'student_name', false)) t;
      end if;
      if public.assistant_text(a, 'lesson_type', false) is not null then
        select t.id, t.name into v_lt_id, v_lt_name from public.assistant_lesson_type(public.assistant_text(a, 'lesson_type', false)) t;
      end if;
      if a ? 'include_cancelled' and jsonb_typeof(a -> 'include_cancelled') not in ('boolean', 'null') then
        perform public.assistant_fail('Invalid arguments: include_cancelled must be true or false');
      end if;

      with l as (
        select * from public.list_calendar_lessons(
          public.local_ts(v_from, time '00:00'), public.local_ts(v_to + 1, time '00:00'),
          v_teacher_id, v_student_id, v_lt_id, coalesce((a ->> 'include_cancelled')::boolean, false), false)
      ),
      numbered as (select l.*, row_number() over (order by l.start_at) as rn, count(*) over () as total from l)
      select coalesce(max(n.total), 0)::integer,
             coalesce(jsonb_agg(jsonb_build_object(
               'date', (n.start_at at time zone 'Asia/Jerusalem')::date,
               'weekday', public.assistant_weekday((n.start_at at time zone 'Asia/Jerusalem')::date),
               'start', to_char(n.start_at at time zone 'Asia/Jerusalem', 'HH24:MI'),
               'end', to_char(n.end_at at time zone 'Asia/Jerusalem', 'HH24:MI'),
               'student', n.student_name,
               'teacher', n.teacher_name,
               'subject', n.lesson_type_name,
               'location', case n.location when 'school' then 'בבית הספר' when 'zoom' then 'בזום' end,
               'status', case n.status when 'scheduled' then 'מתוכנן' when 'cancelled' then 'בוטל'
                                       when 'closed_day' then 'לא מתקיים – יום סגירה' end,
               'attendance', case n.attendance_status when 'held' then 'התקיים' when 'student_absent' then 'התלמיד לא הגיע'
                                                     when 'teacher_absent' then 'המורה לא הגיע' end
             ) order by n.start_at) filter (where n.rn <= 40), '[]'::jsonb)
      into v_total, v_result
      from numbered n;
      return jsonb_build_object('total', v_total, 'shown', least(v_total, 40), 'lessons', v_result);

    when 'suggest_alternative_slots' then
      v_from := public.assistant_date(a, 'from');
      v_to := public.assistant_date(a, 'to');
      if v_to < v_from or v_to - v_from > 13 then
        perform public.assistant_fail('Range must be between 1 and 14 days.');
      end if;
      if a ? 'duration_minutes' and a -> 'duration_minutes' <> 'null'::jsonb then
        if jsonb_typeof(a -> 'duration_minutes') <> 'number'
           or (a ->> 'duration_minutes')::numeric <> trunc((a ->> 'duration_minutes')::numeric)
           or (a ->> 'duration_minutes')::numeric not between 5 and 240 then
          perform public.assistant_fail('Invalid arguments: duration_minutes must be a whole number between 5 and 240');
        end if;
        v_duration := (a ->> 'duration_minutes')::integer;
      end if;
      select t.id, t.name into v_student_id, v_student_name from public.assistant_person('student', public.assistant_text(a, 'student_name', true)) t;
      select t.id, t.name into v_lt_id, v_lt_name from public.assistant_lesson_type(public.assistant_text(a, 'lesson_type', true)) t;
      if public.assistant_text(a, 'teacher_name', false) is not null then
        select t.id into v_teacher_id from public.assistant_person('teacher', public.assistant_text(a, 'teacher_name', false)) t;
      end if;

      select coalesce(jsonb_agg(jsonb_build_object(
               'date', s.slot_date, 'weekday', public.assistant_weekday(s.slot_date),
               'start', to_char(s.start_time, 'HH24:MI'), 'end', to_char(s.end_time, 'HH24:MI'),
               'teacher', s.teacher_name, 'student', v_student_name, 'subject', v_lt_name)
             order by s.slot_date, s.start_time), '[]'::jsonb)
      into v_slots
      from public.ai_suggest_slots(v_student_id, v_lt_id, v_teacher_id, v_from, v_to, v_duration, 8) s;

      -- Keep them for the app, without duplicates.
      update public.assistant_tickets t
      set slots = t.slots || coalesce((
        select jsonb_agg(x) from jsonb_array_elements(v_slots) x where not t.slots @> jsonb_build_array(x)), '[]'::jsonb)
      where t.id = v_ticket.id;

      return jsonb_build_object('slots', v_slots)
        || case when jsonb_array_length(v_slots) = 0 then jsonb_build_object('note', 'No free time found in that range.') else '{}'::jsonb end;

    when 'school_summary' then
      v_from := public.assistant_date(a, 'from');
      v_to := public.assistant_date(a, 'to');
      if public.assistant_text(a, 'teacher_name', false) is not null then
        select t.id into v_teacher_id from public.assistant_person('teacher', public.assistant_text(a, 'teacher_name', false)) t;
      end if;
      select jsonb_build_object(
               'scheduled', r.scheduled_total, 'held', r.held, 'studentAbsent', r.student_absent,
               'teacherAbsent', r.teacher_absent, 'waitingForReport', r.unreported, 'upcoming', r.upcoming,
               'cancelled', r.cancelled, 'closedDay', r.closed_day)
      into v_result
      from public.report_lessons_summary(v_from, v_to, v_teacher_id, 'total') r
      limit 1;
      return coalesce(v_result, jsonb_build_object('scheduled', 0, 'held', 0, 'note', 'No lessons in that period.'));

    else
      return jsonb_build_object('error', 'Unknown tool.');
    end case;
  exception
    when sqlstate 'MU001' then
      return jsonb_build_object('error', sqlerrm);
    when sqlstate 'P0001' then
      -- Errors of the read functions (e.g. a student not enrolled in the subject, or a range the
      -- report refuses) are short codes; the model gets them as they are.
      return jsonb_build_object('error', sqlerrm);
    when others then
      return jsonb_build_object('error', 'The lookup failed.');
  end;
end;
$$;

revoke execute on function
  public.assistant_issue_ticket(),
  public.assistant_ticket_slots(uuid),
  public.assistant_weekday(date),
  public.assistant_fail(text),
  public.assistant_text(jsonb, text, boolean, integer),
  public.assistant_date(jsonb, text),
  public.assistant_time(jsonb, text),
  public.assistant_lesson_type(text),
  public.assistant_person(text, text),
  public.assistant_tool(uuid, text, jsonb)
from public, anon, authenticated;

grant execute on function public.assistant_issue_ticket(), public.assistant_ticket_slots(uuid) to authenticated;
-- n8n calls this one with the publishable key only; the ticket is the permission.
grant execute on function public.assistant_tool(uuid, text, jsonb) to anon, authenticated;
