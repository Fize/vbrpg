-- The turn clock. `updated_at` moves on every write, including the ones the platform makes while
-- dealing with a late seat, so it cannot say when the current waiting point began. This one only
-- moves when the waiting point itself changes.
alter table game_instances add column turn_started_at timestamptz not null default now();
