-- Admin (superuser) page: account status, device limits, last-seen times, and anonymous button-click counts.
-- Server-only, like the other tables.

alter table public.profiles
  add column is_admin        boolean not null default false,
  add column status          text    not null default 'active' check (status in ('active', 'paused', 'blocked')),
  add column can_add_devices boolean not null default true,
  add column device_limit    integer check (device_limit between 0 and 1000); -- null = the default limit

alter table public.cameras add column last_seen_at timestamptz; -- when the phone was last connected

-- App-wide settings the admin can change (e.g. default_device_limit).
create table public.app_settings (
  key        text primary key check (key ~ '^[a-z_]{2,40}$'),
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
insert into public.app_settings (key, value) values ('default_device_limit', '1') on conflict do nothing;

-- Which buttons get clicked, per day. No user, no device, no page URL: just a button name and a count.
create table public.ui_clicks (
  day    date not null,
  button text not null check (char_length(button) between 1 and 60),
  n      integer not null default 0,
  primary key (day, button)
);
create or replace function public.track_clicks(p_day date, p_button text, p_n integer)
returns void language sql security definer set search_path = public as $$
  insert into public.ui_clicks (day, button, n) values (p_day, p_button, p_n)
  on conflict (day, button) do update set n = public.ui_clicks.n + excluded.n;
$$;

alter table public.app_settings enable row level security;
alter table public.ui_clicks    enable row level security;
revoke all on public.app_settings, public.ui_clicks from anon, authenticated;
revoke execute on function public.track_clicks(date, text, integer) from public, anon, authenticated;
grant select, insert, update, delete on public.app_settings, public.ui_clicks to service_role;
grant execute on function public.track_clicks(date, text, integer) to service_role;
