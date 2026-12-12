-- Milestone 16: through n8n the model often sends "" for an optional field it does not use.
-- Treat an empty text argument as missing, as the in-app assistant effectively does.
create or replace function public.assistant_text(p_args jsonb, p_key text, p_required boolean, p_max integer default 80)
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
  v := nullif(trim(p_args ->> p_key), '');
  if v is null and p_required then
    perform public.assistant_fail('Invalid arguments: ' || p_key || ' is required');
  end if;
  if length(v) > p_max then
    perform public.assistant_fail('Invalid arguments: ' || p_key || ' is too long');
  end if;
  return v;
end;
$$;

revoke execute on function public.assistant_text(jsonb, text, boolean, integer) from public, anon, authenticated;
