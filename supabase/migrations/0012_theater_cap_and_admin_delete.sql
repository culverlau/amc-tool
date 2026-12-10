-- Per-user cap on followed theaters (fetch_showtimes.py fetches every followed
-- theater serially, ~365 requests each, so total followed theaters drives the
-- pipeline's runtime) + admin ability to remove users.

alter table app_settings add column default_theater_cap int not null default 10;
alter table profiles add column theater_cap int not null default 10;

-- Grandfather existing users who already follow more than the default so
-- nobody is silently over their cap.
update profiles p
   set theater_cap = greatest(10, (select count(*) from user_theaters ut where ut.user_id = p.id));

create or replace function handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  cfg    app_settings%rowtype;
  actives int;
begin
  select * into cfg from app_settings limit 1;
  select count(*) into actives from profiles where status = 'active';

  insert into profiles (id, email, display_name, status, snipe_cap, theater_cap)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name'),
    case when actives < cfg.max_active_users then 'active' else 'waitlisted' end::user_status,
    cfg.default_snipe_cap,
    cfg.default_theater_cap
  );
  return new;
end;
$$;

create or replace function guard_profile_privileged_columns()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if (new.status <> old.status or new.snipe_cap <> old.snipe_cap or new.theater_cap <> old.theater_cap)
     and auth.jwt() ->> 'email' <> 'culverlau@gmail.com' then
    raise exception 'status, snipe_cap and theater_cap are not user-editable';
  end if;
  return new;
end;
$$;

create function enforce_theater_cap()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  cap     int;
  current int;
begin
  select theater_cap into cap from profiles where id = new.user_id;
  select count(*) into current from user_theaters where user_id = new.user_id;

  if current >= cap then
    raise exception 'theater limit reached (%). Unfollow a theater first.', cap
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger user_theaters_enforce_cap
  before insert on user_theaters
  for each row execute function enforce_theater_cap();

-- Admin removes a user. Deleting the auth.users row cascades to profiles and,
-- from there, to user_theaters / watchlist / wishlist / push subscriptions etc.
-- (all reference profiles on delete cascade). Deleting only the profile row
-- would leave the auth account behind and let them sign back in.
create function admin_delete_user(target uuid)
returns void language plpgsql security definer set search_path = public, auth as $$
begin
  if auth.jwt() ->> 'email' <> 'culverlau@gmail.com' then
    raise exception 'admin only';
  end if;
  if target = auth.uid() then
    raise exception 'cannot delete yourself';
  end if;
  delete from auth.users where id = target;
end;
$$;

revoke all on function admin_delete_user(uuid) from public, anon;
grant execute on function admin_delete_user(uuid) to authenticated;

-- Per-user usage counts for the Admin stats panel. Admin can't read other
-- users' user_theaters / watchlist / etc. through RLS, so this aggregates
-- server-side and returns counts only (no row contents).
create function admin_user_stats()
returns table (
  user_id        uuid,
  theaters       bigint,
  active_snipes  bigint,
  wishlist       bigint,
  alerts_30d     bigint,
  last_alert_at  timestamptz
)
language plpgsql security definer set search_path = public as $$
begin
  if auth.jwt() ->> 'email' <> 'culverlau@gmail.com' then
    raise exception 'admin only';
  end if;
  return query
    select p.id,
      (select count(*) from user_theaters ut where ut.user_id = p.id),
      (select count(*) from watchlist w where w.user_id = p.id and w.starts_at > now()),
      (select count(*) from wishlist_movies wm where wm.user_id = p.id),
      (select count(*) from notification_history nh where nh.user_id = p.id and nh.sent_at > now() - interval '30 days'),
      (select max(nh.sent_at) from notification_history nh where nh.user_id = p.id)
    from profiles p;
end;
$$;

revoke all on function admin_user_stats() from public, anon;
grant execute on function admin_user_stats() to authenticated;
