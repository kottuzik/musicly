-- An admin removing a teacher's availability that the teacher already asked to remove used to be
-- refused ("removal_pending"). Now the admin's removal approves that waiting request: the
-- teacher's request becomes approved (with the admin's date, and the admin's reason if one was
-- typed), the removal is applied and affected lessons are flagged, like an approval in the queue.
-- A teacher asking twice is still refused, and so is removing a date that is already removed.

create or replace function public.remove_availability(
  p_availability_id uuid,
  p_kind public.availability_request_kind,
  p_date date,
  p_reason text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.teacher_availability;
  v_admin boolean := public.is_admin();
  v_pending uuid;
  v_id uuid;
begin
  select * into s from public.teacher_availability where id = p_availability_id;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if not v_admin and s.teacher_id is distinct from public.current_teacher_id() then
    raise exception 'not_allowed' using errcode = 'P0001';
  end if;
  if p_kind = 'absence' or p_date is null then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_date < public.school_today() then
    raise exception 'date_past' using errcode = 'P0001';
  end if;

  if p_kind = 'remove_weekly' then
    select id into v_pending from public.availability_requests
    where availability_id = s.id and kind = 'remove_weekly' and status = 'pending'
    order by created_at limit 1;
  else
    if extract(dow from p_date)::smallint <> s.day_of_week then
      raise exception 'date_not_matching_day' using errcode = 'P0001';
    end if;
    if p_date < s.valid_from or (s.valid_to is not null and p_date > s.valid_to) then
      raise exception 'slot_not_valid_on_date' using errcode = 'P0001';
    end if;
    if exists (
      select 1 from public.availability_requests
      where availability_id = s.id and kind = 'remove_once' and start_date = p_date and status = 'approved'
    ) then
      raise exception 'removal_pending' using errcode = 'P0001';
    end if;
    select id into v_pending from public.availability_requests
    where availability_id = s.id and kind = 'remove_once' and start_date = p_date and status = 'pending'
    limit 1;
  end if;

  if v_pending is not null then
    if not v_admin then
      raise exception 'removal_pending' using errcode = 'P0001';
    end if;
    update public.availability_requests
    set status = 'approved', start_date = p_date,
        reason = coalesce(nullif(trim(coalesce(p_reason, '')), ''), reason),
        decided_by = (select auth.uid()), decided_at = now()
    where id = v_pending
    returning id into v_id;
  else
    insert into public.availability_requests (
      teacher_id, kind, availability_id, day_of_week, start_date, start_time, end_time, reason,
      status, requested_by, decided_by, decided_at
    )
    values (
      s.teacher_id, p_kind, s.id, s.day_of_week, p_date, s.start_time, s.end_time,
      nullif(trim(coalesce(p_reason, '')), ''),
      case when v_admin then 'approved'::public.request_status else 'pending'::public.request_status end,
      (select auth.uid()),
      case when v_admin then (select auth.uid()) end,
      case when v_admin then now() end
    )
    returning id into v_id;
  end if;

  if v_admin then
    perform public.apply_availability_request(v_id);
    perform public.flag_availability_impact(v_id);
  end if;
  return v_id;
end;
$$;
