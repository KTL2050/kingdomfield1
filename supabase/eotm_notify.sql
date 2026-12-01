-- Star of the Day: when each month's points messages were sent to everyone's chat inbox.
-- Empty = not sent yet. The first device to claim it sends; nobody sends twice. Safe to run again.
alter table public.eotm_monthly_results add column if not exists notified_at timestamptz;
notify pgrst, 'reload schema';
