-- Share links: a time-limited link to one camera that works without an account (watch, listen, talk,
-- turn the camera on). Only a hash of the link's secret is stored. Server-only, like the other tables.

create table public.share_links (
  id          uuid primary key default gen_random_uuid(),
  camera_id   uuid not null references public.cameras (id) on delete cascade,
  owner_id    uuid not null references auth.users (id) on delete cascade,
  token_hash  text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  label       text check (char_length(label) <= 60),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  check (expires_at > created_at)
);
create index share_links_camera_idx on public.share_links (camera_id, expires_at desc);

alter table public.share_links enable row level security;
revoke all on public.share_links from anon, authenticated;
grant select, insert, update, delete on public.share_links to service_role;
