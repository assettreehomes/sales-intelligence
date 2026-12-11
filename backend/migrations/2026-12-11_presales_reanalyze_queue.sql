-- 11 Dec 2026 (Gokul): calls to re-run through the presales analysis, read by backend/src/services/reanalyzeQueue.js.
-- Insert ticket_id (and a reason); the backend picks rows up, 2 at a time, highest priority first.
create table if not exists public.presales_reanalyze_queue (
    id            bigint generated always as identity primary key,
    ticket_id     uuid not null references public.tickets(id) on delete cascade,
    reason        text,
    priority      int not null default 0,
    requested_at  timestamptz not null default now(),
    started_at    timestamptz,
    done_at       timestamptz,
    tries         int not null default 0,
    result        text
);
create index if not exists presales_reanalyze_queue_todo
    on public.presales_reanalyze_queue (priority desc, requested_at) where done_at is null;
alter table public.presales_reanalyze_queue enable row level security;
-- no policies: only the backend (service role) reads or writes it
