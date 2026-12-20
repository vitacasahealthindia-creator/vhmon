-- vhmon accounts: users (Supabase Auth) own cameras; each camera has a URL /<handle>/<slug>.
-- Only the vhmon server (secret key) touches these tables. RLS is on with no policies,
-- so browsers holding the publishable key can read or write nothing here.

create table public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  handle      text not null unique
              check (handle ~ '^[a-z0-9][a-z0-9-]{2,29}$'),
  created_at  timestamptz not null default now()
);

create table public.cameras (
  id                uuid primary key default gen_random_uuid(),
  owner_id          uuid not null references auth.users (id) on delete cascade,
  slug              text not null check (slug ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  name              text not null check (char_length(name) between 1 and 60),
  persona_type      text not null default 'other'
                    check (persona_type in ('baby', 'patient', 'elder', 'pet', 'other')),
  persona_name      text check (char_length(persona_name) <= 60),
  settings          jsonb not null default '{}'::jsonb,
  device_token_hash text,                       -- sha256 of the paired phone's token; null = not paired
  full_control      boolean not null default false, -- consent given on the phone at pairing
  paired_at         timestamptz,
  created_at        timestamptz not null default now(),
  unique (owner_id, slug)
);
create index cameras_owner_idx on public.cameras (owner_id);

create table public.pair_codes (
  code        text primary key check (code ~ '^[0-9]{6}$'),
  camera_id   uuid not null references public.cameras (id) on delete cascade,
  expires_at  timestamptz not null
);
create index pair_codes_camera_idx on public.pair_codes (camera_id);

alter table public.profiles   enable row level security;
alter table public.cameras    enable row level security;
alter table public.pair_codes enable row level security;
revoke all on public.profiles, public.cameras, public.pair_codes from anon, authenticated;

-- Redeem a pairing code atomically: single use, not expired. Returns the camera row.
create or replace function public.redeem_pair_code(p_code text, p_token_hash text, p_full_control boolean)
returns setof public.cameras
language plpgsql security definer set search_path = public as $$
declare cam_id uuid;
begin
  delete from pair_codes where code = p_code and expires_at > now() returning camera_id into cam_id;
  if cam_id is null then return; end if;
  return query
    update cameras set device_token_hash = p_token_hash, full_control = p_full_control, paired_at = now()
    where id = cam_id returning *;
end $$;
revoke execute on function public.redeem_pair_code(text, text, boolean) from public, anon, authenticated;
