-- KTLSALES: Star of the Day missed-vote alert (Zoho Cliq DMs).
-- Run AFTER deploying the eotm-missed-votes Edge Function and adding the
-- 'eotm_cron_secret' Vault secret (see setup steps). Safe to run again.

-- 1. Public holidays: no voting, not counted. Edit or add rows any time.
create table if not exists public.public_holidays (
  day  date primary key,
  name text not null
);
insert into public.public_holidays (day, name) values
  ('2026-12-25', 'Christmas Day'),
  ('2026-12-26', 'Boxing Day'),
  ('2027-01-01', 'New Year''s Day'),
  ('2027-01-26', 'Liberation Day'),
  ('2027-02-16', 'Archbishop Janani Luwum Day'),
  ('2027-03-08', 'International Women''s Day'),
  ('2027-03-10', 'Eid al-Fitr (date set by government — check)'),
  ('2027-03-26', 'Good Friday'),
  ('2027-03-29', 'Easter Monday'),
  ('2027-05-01', 'Labour Day'),
  ('2027-05-17', 'Eid al-Adha (date set by government — check)'),
  ('2027-06-03', 'Martyrs'' Day'),
  ('2027-06-09', 'National Heroes'' Day'),
  ('2027-10-09', 'Independence Day'),
  ('2027-12-25', 'Christmas Day'),
  ('2027-12-26', 'Boxing Day')
on conflict (day) do nothing;

-- 2. Run the check every weekday at 05:00 UTC = 8:00 am Kampala
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.unschedule('eotm-missed-votes')
where exists (select 1 from cron.job where jobname = 'eotm-missed-votes');
select cron.schedule('eotm-missed-votes', '0 5 * * 1-5', $job$
  select net.http_post(
    url     := 'https://bccqhwsbhgssoapiqljy.supabase.co/functions/v1/eotm-missed-votes',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'eotm_cron_secret')),
    body    := '{}'::jsonb
  );
$job$);
