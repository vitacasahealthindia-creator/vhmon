-- Give the vhmon server (service_role: the secret key) explicit access.
-- Newer Supabase projects don't grant new public tables to any API role automatically, and the
-- first migration revoked the function from PUBLIC, so without this the server gets
-- "permission denied". anon/authenticated (browsers) stay locked out.

grant usage on schema public to service_role;
grant select, insert, update, delete on public.profiles, public.cameras, public.pair_codes to service_role;
grant execute on function public.redeem_pair_code(text, text, boolean) to service_role;

-- Belt and braces: make sure browser roles still have nothing.
revoke all on public.profiles, public.cameras, public.pair_codes from anon, authenticated;
revoke execute on function public.redeem_pair_code(text, text, boolean) from public, anon, authenticated;
