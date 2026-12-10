-- Admin view of who follows which theater (RLS only lets each user see their
-- own user_theaters rows). Returns one row per follow.
create function admin_theater_follows()
returns table (
  user_id uuid,
  amc_id  int,
  name    text,
  city    text,
  state   text
)
language plpgsql security definer set search_path = public as $$
begin
  if auth.jwt() ->> 'email' <> 'culverlau@gmail.com' then
    raise exception 'admin only';
  end if;
  return query
    select ut.user_id, ut.amc_id, t.name, t.city, t.state
      from user_theaters ut
      join theaters t on t.amc_id = ut.amc_id
     order by t.name;
end;
$$;

revoke all on function admin_theater_follows() from public, anon;
grant execute on function admin_theater_follows() to authenticated;
