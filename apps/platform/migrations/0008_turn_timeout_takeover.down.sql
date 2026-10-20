drop index if exists seat_takeover_requests_due_idx;
drop index if exists seat_takeover_requests_open_idx;
drop table if exists seat_takeover_requests;
alter table game_instances drop column if exists last_viewed_at;
