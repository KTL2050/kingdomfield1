// Supabase Edge Function: eotm-missed-votes
// Weekdays at 8:00 am Kampala time: finds Uganda staff (everyone except admins) who did NOT
// vote for Star of the Day on either of the last 2 voting days — weekends and public holidays
// don't count, and anyone on leave on either day is left out — then sends ONE summary as a
// Zoho Cliq direct message from Denis's account to each recipient.
//
// Secrets (Supabase → Edge Functions → Secrets) — never put these in a file:
//   ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN  Zoho "Self Client" (scope ZohoCliq.Webhooks.CREATE)
//   ZOHO_DC          Zoho data centre ending, e.g. com  (cliq.zoho.com / accounts.zoho.com)
//   CLIQ_RECIPIENTS  comma-separated emails, e.g. ambrose@…,raymond@…
//   CRON_SECRET      shared secret the daily schedule sends, so nobody else can trigger this
// Add ?dry=1 to the URL to see who would be listed, without sending anything.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const DAY = 86400000;
// Never listed in the missed-votes alert (matched by full name, capitals/spaces ignored)
const EXCLUDE = ['Try System', 'Martin Barungi'];
const nameKey = (n: unknown) => String(n || '').trim().replace(/\s+/g, ' ').toLowerCase();
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const isWeekend = (d: Date) => d.getUTCDay() === 0 || d.getUTCDay() === 6;
const label = (d: Date) => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o, null, 1), { status, headers: { 'Content-Type': 'application/json' } });

// Today's date in Kampala (UTC+3, no daylight saving), as a UTC-midnight Date
function kampalaToday(): Date {
  const n = new Date(Date.now() + 3 * 3600000);
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate()));
}

async function zohoAccessToken(dc: string): Promise<string> {
  const p = new URLSearchParams({
    refresh_token: Deno.env.get('ZOHO_REFRESH_TOKEN')!, client_id: Deno.env.get('ZOHO_CLIENT_ID')!,
    client_secret: Deno.env.get('ZOHO_CLIENT_SECRET')!, grant_type: 'refresh_token',
  });
  const r = await fetch(`https://accounts.zoho.${dc}/oauth/v2/token?${p}`, { method: 'POST' });
  const d = await r.json();
  if (!d.access_token) throw new Error('Zoho token refresh failed: ' + (d.error || r.status));
  return d.access_token;
}

Deno.serve(async (req) => {
  if (!Deno.env.get('CRON_SECRET') || req.headers.get('x-cron-secret') !== Deno.env.get('CRON_SECRET')) {
    return json({ error: 'forbidden' }, 403);
  }
  const dry = new URL(req.url).searchParams.get('dry') === '1';
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

  // Voting days: weekdays that aren't public holidays
  const { data: hol, error: he } = await sb.from('public_holidays').select('day');
  if (he) return json({ error: 'public_holidays: ' + he.message }, 500);
  const holidays = new Set((hol || []).map((h: { day: string }) => h.day));
  const isVotingDay = (d: Date) => !isWeekend(d) && !holidays.has(ymd(d));

  const today = kampalaToday();
  if (!isVotingDay(today)) return json({ skipped: 'today is not a voting day', today: ymd(today) });

  const days: Date[] = [];
  for (let d = today, i = 0; days.length < 2 && i < 30; i++) {
    d = new Date(d.getTime() - DAY);
    if (isVotingDay(d)) days.push(d);
  }
  const keys = days.map(ymd);   // [most recent, the one before]

  const { data: people, error: pe } = await sb.from('users').select('id,full_name,department')
    .eq('country', 'UG').eq('status', 'approved').eq('is_active', true).neq('role', 'admin');
  if (pe) return json({ error: 'users: ' + pe.message }, 500);

  // On leave (approved or pending) on either day → not checked
  const { data: leave, error: le } = await sb.from('leave_requests').select('employee_id,start_date,end_date')
    .in('status', ['approved', 'pending']).lte('start_date', keys[0]).gte('end_date', keys[1]);
  if (le) return json({ error: 'leave_requests: ' + le.message }, 500);
  const onLeave = new Set((leave || [])
    .filter((l: any) => keys.some(k => l.start_date <= k && l.end_date >= k))
    .map((l: any) => String(l.employee_id)));

  const { data: votes, error: ve } = await sb.from('eotm_votes').select('voter_id').in('vote_date', keys);
  if (ve) return json({ error: 'eotm_votes: ' + ve.message }, 500);
  const voted = new Set((votes || []).map((v: any) => String(v.voter_id)));

  const missed = (people || [])
    .filter((p: any) => !onLeave.has(String(p.id)) && !voted.has(String(p.id))
                     && !EXCLUDE.some(x => nameKey(x) === nameKey(p.full_name)))
    .sort((a: any, b: any) => String(a.full_name).localeCompare(String(b.full_name)));

  const result = { days: keys, checked: (people || []).length - onLeave.size, on_leave: onLeave.size,
                   missed: missed.map((p: any) => p.full_name) };
  if (!missed.length) return json({ ...result, sent: 0, note: 'everyone voted — no message sent' });

  const text = `⭐ Star of the Day — missed votes (${label(days[1])} & ${label(days[0])})\n` +
    missed.map((p: any) => `• ${p.full_name}${p.department ? ' — ' + p.department : ''}`).join('\n') +
    `\n\n${missed.length} ${missed.length === 1 ? "person didn't" : "people didn't"} vote on either day.`;
  if (dry) return json({ ...result, dry_run: true, message: text });

  const dc = Deno.env.get('ZOHO_DC') || 'com';
  const recipients = (Deno.env.get('CLIQ_RECIPIENTS') || '').split(',').map(s => s.trim()).filter(Boolean);
  const token = await zohoAccessToken(dc);
  const sent: Record<string, string> = {};
  for (const email of recipients) {
    const r = await fetch(`https://cliq.zoho.${dc}/api/v2/buddies/${encodeURIComponent(email)}/message`, {
      method: 'POST',
      headers: { 'Authorization': `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    sent[email] = r.ok ? 'sent' : `failed (${r.status}: ${(await r.text()).slice(0, 200)})`;
  }
  return json({ ...result, sent });
});
