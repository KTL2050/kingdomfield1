-- KTLSALES: listings an admin adds for a rep who couldn't list in time (e.g. system down).
-- Records which admin added it and why. Safe to run again.
alter table public.orders add column if not exists admin_added_by uuid;
alter table public.orders add column if not exists admin_reason text;
notify pgrst, 'reload schema';
