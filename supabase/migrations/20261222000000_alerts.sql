-- Alerts raised by vhmon's on-device watching (noise, movement, help button…) and the browsers/phones
-- that receive web push. Metadata only: no video, audio or images. Server-only, like the other tables.

create table public.alerts (
  id          uuid primary key default gen_random_uuid(),
  camera_id   uuid not null references public.cameras (id) on delete cascade,
  owner_id    uuid not null references auth.users (id) on delete cascade,
  kind        text not null check (kind ~ '^[a-z-]{2,30}$'),
  message     text not null check (char_length(message) <= 200),
  created_at  timestamptz not null default now(),
  acked_at    timestamptz,
  acked_by    uuid references auth.users (id) on delete set null
);
create index alerts_camera_idx on public.alerts (camera_id, created_at desc);
create index alerts_owner_open_idx on public.alerts (owner_id) where acked_at is null;

create table public.push_subscriptions (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  endpoint    text not null unique check (endpoint ~ '^https://'),
  p256dh      text not null,
  auth        text not null,
  user_agent  text,
  created_at  timestamptz not null default now()
);
create index push_subscriptions_user_idx on public.push_subscriptions (user_id);

alter table public.alerts             enable row level security;
alter table public.push_subscriptions enable row level security;
revoke all on public.alerts, public.push_subscriptions from anon, authenticated;
grant select, insert, update, delete on public.alerts, public.push_subscriptions to service_role;
