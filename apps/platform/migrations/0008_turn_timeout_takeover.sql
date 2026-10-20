-- A seat that stops acting has to be dealt with: the platform asks the people at the table whether
-- an AI may take it over. `last_viewed_at` is the only presence signal, and it is written by reads.
alter table game_instances add column last_viewed_at timestamptz;

create table seat_takeover_requests (
  id text primary key,
  instance_id text not null references game_instances (id) on delete cascade,
  -- The seat that stopped acting. Null when nobody is at the table any more and the question is
  -- simply whether an AI-only match is still worth playing.
  participant_id text references game_participants (id) on delete cascade,
  -- Who is being asked: the humans at the table, or the people watching when there are none.
  audience text not null check (audience in ('players', 'spectators')),
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'rejected', 'expired', 'applied')),
  created_at timestamptz not null default now(),
  -- Silence is not consent: an unanswered request ends the match when this passes.
  deadline_at timestamptz not null,
  accepted_by_user_id text references users (id) on delete set null,
  rejected_by_user_id text references users (id) on delete set null,
  decided_at timestamptz
);

-- One open question per match: a second timeout while the first is still being asked would put two
-- dialogs on one table.
create unique index seat_takeover_requests_open_idx
  on seat_takeover_requests (instance_id)
  where status in ('pending', 'accepted');

create index seat_takeover_requests_due_idx
  on seat_takeover_requests (deadline_at)
  where status in ('pending', 'accepted');
