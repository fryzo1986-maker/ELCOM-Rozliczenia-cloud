create table if not exists public.elcom_state (
  id text primary key,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.elcom_state enable row level security;

drop policy if exists "ELCOM read shared state" on public.elcom_state;
drop policy if exists "ELCOM insert shared state" on public.elcom_state;
drop policy if exists "ELCOM update shared state" on public.elcom_state;

create policy "ELCOM read shared state"
on public.elcom_state
for select
to anon
using (true);

create policy "ELCOM insert shared state"
on public.elcom_state
for insert
to anon
with check (true);

create policy "ELCOM update shared state"
on public.elcom_state
for update
to anon
using (true)
with check (true);
