-- Both tables are reachable only by the server function (service role).
-- Row-level security is on with no policies, and the public API roles have no grants.
create table public.team_members (
  handle text primary key check (handle ~ '^[a-f0-9]{10}$'),
  data jsonb not null check (pg_column_size(data) <= 65536),
  seen timestamptz not null default now()
);

-- Wrong-password attempts, used to lock out guessing. Only a hash of the address is kept.
create table public.auth_failures (
  id bigint generated always as identity primary key,
  ip_hash text not null,
  at timestamptz not null default now()
);
create index auth_failures_ip_at on public.auth_failures (ip_hash, at);

alter table public.team_members enable row level security;
alter table public.auth_failures enable row level security;

revoke all on table public.team_members, public.auth_failures from public, anon, authenticated;
grant select, insert, update, delete on table public.team_members, public.auth_failures to service_role;
