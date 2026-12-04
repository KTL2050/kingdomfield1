/* ════════════════════════════════════════════════════════════════════════
   KTL-EOTM — "Star of the Day" recognition module
   Drop-in script, loaded the same way as ktl-stock.js / ktl-leave.js:
     <script src="ktl-eotm.js"></script>

   WHAT IT DOES
   • Adds a vertical ribbon tab pinned to the right edge of the screen
     (a floating round button on mobile), same interaction pattern as the
     "Special Offers" reference: badge circle, vertical label, slide-in
     panel. Visual language (colors, card style, inputs) is pulled from
     clockin.html's own CSS variables and existing classes, not invented.
   • Clicking it slides in a panel where the signed-in user picks ONE
     teammate they think stood out today, and writes a short reason.
   • That submission earns the nominee 10 points for the current month.
   • Department targets (ktl-kpis.js): each person with at least 1 vote whose
     department achieved every KPI that month gets +50 points on top.
   • Each person can vote once per calendar day. No self-votes.
   • Nobody — including managers/admins — sees any running tally. The
     panel never queries or displays this month's point totals. The
     *previous* month's winner is revealed automatically once the new
     month starts, and stays visible after that, but the current month
     always stays a mystery.

   DATA MODEL (see eotm_schema.sql)
   • eotm_votes            — one row per vote (voter, nominee, reason, day)
   • eotm_monthly_results  — one row per month, written once that month
                              is over, holding the computed leaderboard.

   A HONEST NOTE ON "hidden until reveal"
   This app's Supabase client (`sb`, defined in clockin.html) is created
   with a key whose JWT payload decodes to role:"service_role" — that
   role bypasses Row-Level Security entirely, for every table, app-wide.
   That's already true for the rest of the app today (e.g. any signed-in
   user's browser could already call sb.from('users').delete(...)), so
   this module doesn't newly introduce that trust model — but it does
   mean RLS policies can't be the thing enforcing "no one sees the
   leaderboard early" the way they normally would. This module enforces
   it the same way the rest of the app enforces things: the client code
   simply never fetches or renders current-month totals, only ever the
   viewer's own vote and already-finalized past months. That stops
   everyone using the app normally, but not someone deliberately opening
   dev tools and querying eotm_votes directly. If that matters for this
   feature, the real fix is switching clockin.html to the project's
   *anon* key and adding real RLS policies — a bigger change than this
   drop-in file, flagged here rather than silently assumed away.
   ════════════════════════════════════════════════════════════════════════ */
(function () {
  if (window.__eotmLoaded) return;
  window.__eotmLoaded = true;

  // ── small helpers ─────────────────────────────────────────────────────
  function eotmEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }
  function eotmPad(n) { return n < 10 ? '0' + n : '' + n; }
  function eotmTodayISO(d) {
    d = d || new Date();
    return `${d.getFullYear()}-${eotmPad(d.getMonth() + 1)}-${eotmPad(d.getDate())}`;
  }
  function eotmMonthKey(d) {
    d = d || new Date();
    return `${d.getFullYear()}-${eotmPad(d.getMonth() + 1)}`;
  }
  function eotmPrevMonthKey(d) {
    d = d || new Date();
    const y = d.getMonth() === 0 ? d.getFullYear() - 1 : d.getFullYear();
    const m = d.getMonth() === 0 ? 12 : d.getMonth();
    return `${y}-${eotmPad(m)}`;
  }
  const EOTM_DEPT_BONUS = 50;
  // Voting for the current day opens at 3:00 pm (yesterday's make-up vote works all day)
  const EOTM_OPEN_HOUR  = 15;
  const EOTM_OPEN_LABEL = '3:00 pm';
  const eotmTodayOpen = () => new Date().getHours() >= EOTM_OPEN_HOUR;
  // People who can't be voted for and never appear on the Employee of the Month board
  // (they can still vote). Matched by full name, ignoring capitals and extra spaces.
  const EOTM_NOT_VOTABLE = ['Ambrose Odokonyero', 'Raymond Mpamizo', 'Ivan Byamukama'];
  const eotmNameKey = n => String(n || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const eotmNotVotable = n => EOTM_NOT_VOTABLE.some(x => eotmNameKey(x) === eotmNameKey(n));
  function eotmDaysUntilReveal() {
    const now = new Date();
    const firstOfNext = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    return Math.max(1, Math.ceil((firstOfNext - now) / 86400000));
  }
  function eotmMonthLabel(monthKey) {
    const [y, m] = monthKey.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  }

  // Plain outline icon — deliberately not a colored avatar-with-initials;
  // the reference list style is a flat card with a single muted-line icon.
  const EOTM_ICON_PERSON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.3"/><path d="M5 19.5c0-3.6 3.1-6 7-6s7 2.4 7 6"/></svg>`;
  const EOTM_ICON_TROPHY = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4h10v4a5 5 0 0 1-10 0V4z"/><path d="M7 5H4v1a4 4 0 0 0 3.6 4"/><path d="M17 5h3v1a4 4 0 0 1-3.6 4"/><path d="M12 13v3M9 20h6M9 20a3 3 0 0 1 3-3 3 3 0 0 1 3 3"/></svg>`;

  // ── styles ───────────────────────────────────────────────────────────
  // Typography + interaction chrome for just this module. Colors, card
  // radii and spacing lean on clockin.html's own tokens (--royal, --gold,
  // --bg2, --brd, --txt, --txt2, --txt3) rather than new ones, so this
  // reads as part of the app, not a bolted-on widget.
  const EOTM_CSS = `
#eotm-tab,.eotm-panel{font-family:'Instrument Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;}
#eotm-tab{position:fixed;top:50%;right:0;transform:translateY(-50%);z-index:150;
  width:44px;padding:34px 0 14px;background:linear-gradient(180deg,#E24B4A,#A32D2D);
  border-radius:9px 0 0 9px;box-shadow:-2px 2px 10px rgba(0,0,0,.18);cursor:pointer;
  display:flex;justify-content:center;transition:width .15s,box-shadow .15s;user-select:none;}
#eotm-tab:hover{width:48px;box-shadow:-3px 3px 14px rgba(0,0,0,.24);}
#eotm-tab.eotm-attn{animation:eotmAttnPulse 1.1s ease-out infinite;}
@keyframes eotmAttnPulse{
  0%{box-shadow:-2px 2px 10px rgba(0,0,0,.18),0 0 0 0 rgba(226,75,74,.55);}
  70%{box-shadow:-2px 2px 10px rgba(0,0,0,.18),0 0 0 14px rgba(226,75,74,0);}
  100%{box-shadow:-2px 2px 10px rgba(0,0,0,.18),0 0 0 0 rgba(226,75,74,0);}
}
@media(prefers-reduced-motion:reduce){#eotm-tab.eotm-attn{animation:none;}}
.eotm-tab-badge{position:absolute;top:-15px;left:50%;transform:translateX(-50%);width:30px;height:30px;
  border-radius:50%;background:#fff;color:#A32D2D;display:flex;align-items:center;justify-content:center;
  box-shadow:0 2px 6px rgba(0,0,0,.25);}
.eotm-tab-badge svg{width:15px;height:15px;}
.eotm-tab-badge .eotm-dot{position:absolute;top:-2px;right:-2px;width:10px;height:10px;border-radius:50%;
  background:#E24B4A;border:2px solid #fff;animation:eotmPulse 1.8s infinite;}
.eotm-tab-badge .eotm-dot.hidden{display:none;}
@keyframes eotmPulse{0%,100%{transform:scale(1);opacity:1;}50%{transform:scale(1.3);opacity:.65;}}
.eotm-tab-text{writing-mode:vertical-rl;color:#fff;font-size:11px;font-weight:700;letter-spacing:.07em;
  text-transform:uppercase;}
@media (max-width:700px){
  #eotm-tab{width:50px;height:50px;padding:0;border-radius:50%;top:auto;bottom:84px;right:14px;
    transform:none;display:flex;align-items:center;justify-content:center;box-shadow:0 3px 14px rgba(0,0,0,.28);}
  #eotm-tab:hover{width:50px;}
  .eotm-tab-badge{position:static;transform:none;box-shadow:none;background:transparent;color:#fff;width:22px;height:22px;}
  .eotm-tab-badge svg{width:22px;height:22px;}
  .eotm-tab-badge .eotm-dot{top:-1px;right:-1px;}
  .eotm-tab-text{display:none;}
}
.eotm-ov{display:none;position:fixed;inset:0;background:rgba(10,16,28,.45);z-index:400;backdrop-filter:blur(2px);}
.eotm-ov.open{display:block;}
.eotm-panel{position:fixed;top:0;right:-420px;width:400px;max-width:92vw;height:100vh;
  background:var(--bg);z-index:401;box-shadow:-10px 0 36px rgba(0,0,0,.2);
  transition:right .28s cubic-bezier(.4,0,.2,1);display:flex;flex-direction:column;}
.eotm-panel.open{right:0;}
.eotm-hdr-band{background:var(--royal);color:#fff;font-size:12.5px;font-weight:500;text-align:center;
  padding:11px 14px;letter-spacing:.01em;flex-shrink:0;}
.eotm-hdr-top{padding:22px 24px 16px;display:flex;align-items:center;justify-content:space-between;
  gap:10px;flex-shrink:0;}
.eotm-hdr-title{font-size:22px;font-weight:700;letter-spacing:-.02em;color:var(--txt);}
.eotm-close{width:34px;height:34px;border-radius:50%;border:none;background:var(--bg2);
  color:var(--txt2);font-size:19px;cursor:pointer;display:flex;align-items:center;justify-content:center;
  flex-shrink:0;transition:all .12s;}
.eotm-close:hover{background:var(--bg3);color:var(--txt);}
.eotm-hdr-rule{border:none;border-top:.5px solid var(--brd);margin:0;flex-shrink:0;}
.eotm-body{flex:1;overflow-y:auto;padding:20px 24px 24px;}
.eotm-note{font-size:11.5px;color:var(--txt3);line-height:1.5;margin-bottom:16px;}
.eotm-search.f-inp{margin-bottom:14px;}
.eotm-row{display:flex;align-items:center;gap:13px;padding:14px 16px;border-radius:14px;
  background:var(--bg2);margin-bottom:10px;transition:background .15s;}
.eotm-row:hover{background:var(--bg3);}
.eotm-row-icon{width:22px;height:22px;flex-shrink:0;color:var(--txt2);}
.eotm-row-text{flex:1;min-width:0;}
.eotm-row-name{font-weight:600;font-size:14.5px;color:var(--txt);letter-spacing:-.01em;}
.eotm-row-role{font-size:12px;color:var(--txt3);text-transform:capitalize;margin-top:1px;}
.eotm-row-btn{flex-shrink:0;padding:9px 18px;border-radius:999px;border:none;
  background:var(--royal);color:#fff;font-size:12px;font-weight:700;cursor:pointer;
  font-family:inherit;transition:background .15s;}
.eotm-row-btn:hover{background:#0f2550;}
.eotm-row.eotm-row-off{opacity:.55;}
.eotm-row-leave{flex-shrink:0;padding:6px 12px;border-radius:999px;background:var(--bg2);
  color:var(--txt3);font-size:11.5px;font-weight:600;}
.eotm-reason-who{display:flex;align-items:center;gap:13px;padding:14px 16px;border-radius:14px;
  background:var(--bg2);margin-bottom:16px;}
.eotm-back{background:none;border:none;color:var(--txt3);font-size:12px;cursor:pointer;
  padding:0;margin-bottom:14px;font-family:inherit;display:flex;align-items:center;gap:4px;}
.eotm-back:hover{color:var(--royal);}
.eotm-reason-label{font-size:12.5px;font-weight:600;color:var(--txt);display:block;margin-bottom:7px;}
.eotm-reason-textarea.f-inp{min-height:96px;resize:vertical;margin-bottom:0;}
.eotm-char-count{font-size:10.5px;color:var(--txt3);text-align:right;margin-top:5px;}
.eotm-values{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:16px;}
.eotm-value-chip{padding:8px 14px;border-radius:999px;border:1px solid var(--brd);background:var(--bg);
  color:var(--txt2);font-size:12.5px;font-weight:600;cursor:pointer;font-family:inherit;transition:all .15s;}
.eotm-value-chip.on{background:var(--royal);border-color:var(--royal);color:#fff;}
.eotm-value-tags{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0 8px;}
.eotm-value-tag{padding:3px 10px;border-radius:999px;background:var(--royal);color:#fff;font-size:11px;font-weight:600;}
.eotm-submit-btn{width:100%;padding:12px;border-radius:9px;background:var(--royal);color:#fff;
  border:none;font-weight:700;font-size:13.5px;cursor:pointer;margin-top:14px;font-family:inherit;
  transition:background .15s;}
.eotm-submit-btn:hover{background:#0f2550;}
.eotm-submit-btn:disabled{opacity:.5;cursor:not-allowed;}
.eotm-submit-btn.incomplete{opacity:.5;}
.eotm-err{background:#FCEBEB;color:#A32D2D;border:.5px solid #F7C1C1;border-radius:8px;
  padding:8px 11px;font-size:11.5px;margin-top:10px;}
.eotm-done-title{font-size:16px;font-weight:700;color:var(--txt);margin-bottom:14px;}
.eotm-makeup{background:#FFF7E6;border:1px solid #F6D7AE;color:#7A4B05;border-radius:12px;padding:12px 14px;font-size:12.5px;line-height:1.5;margin-bottom:14px;}
.eotm-makeup-acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;}
.eotm-makeup-btn{padding:7px 14px;border-radius:999px;border:1px solid var(--royal);background:var(--royal);color:#fff;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;}
.eotm-makeup-btn.ghost{background:transparent;color:var(--royal);}
#eotm-toast{position:fixed;top:14px;left:50%;transform:translate(-50%,-160%);z-index:1200;width:min(520px,calc(100% - 24px));
  background:#FFF7E6;border:1px solid #F6D7AE;color:#7A4B05;border-radius:14px;padding:12px 14px;box-shadow:0 12px 32px rgba(0,0,0,.18);
  display:flex;align-items:center;gap:12px;font-size:13px;line-height:1.45;transition:transform .35s ease;}
#eotm-toast.show{transform:translate(-50%,0);}
#eotm-toast .t-txt{flex:1;min-width:0;}
#eotm-toast .t-x{background:none;border:none;font-size:20px;line-height:1;color:#7A4B05;cursor:pointer;padding:2px 4px;}
.eotm-done-card{background:var(--bg2);border-radius:14px;padding:16px;font-size:12.5px;
  color:var(--txt2);line-height:1.55;}
.eotm-done-card b{color:var(--txt);}
.eotm-countdown{margin-top:16px;font-size:11px;color:var(--txt3);}
.eotm-hof{background:var(--bg);border:.5px solid var(--brd);border-radius:12px;padding:14px 16px;
  margin-bottom:18px;display:flex;align-items:flex-start;gap:12px;position:relative;overflow:hidden;}
.eotm-hof::before{content:'';position:absolute;top:0;left:0;right:0;height:3px;
  background:linear-gradient(90deg,var(--gold-mid),var(--gold));opacity:.5;}
.eotm-hof-icon{width:34px;height:34px;border-radius:50%;background:var(--gold-light);color:var(--gold-mid);
  display:flex;align-items:center;justify-content:center;flex-shrink:0;margin-top:1px;}
.eotm-hof-icon svg{width:17px;height:17px;}
.eotm-hof-eyebrow{font-size:10px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--txt3);}
.eotm-hof-name{font-size:14px;font-weight:700;color:var(--txt);margin-top:2px;letter-spacing:-.01em;}
.eotm-hof-summary{font-size:11.5px;color:var(--txt2);line-height:1.5;margin-top:6px;}
.eotm-hof-runners{margin-top:10px;padding-top:8px;border-top:.5px solid var(--brd);}
.eotm-hof-runner{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--txt2);padding:3px 0;}
.eotm-hof-place{flex-shrink:0;min-width:74px;color:var(--txt3);}
.eotm-hof-rname{flex:1;min-width:0;color:var(--txt);font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.eotm-hof-rpts{flex-shrink:0;color:var(--txt3);}
.eotm-hof-break{font-size:11px;color:var(--txt3);margin-top:2px;}
.eotm-empty{text-align:center;padding:24px 10px;color:var(--txt3);font-size:12px;}
.eotm-tabs{display:flex;gap:6px;padding:0 20px 12px;}
.eotm-tabs.hidden,.eotm-body.hidden{display:none;}
.eotm-tabbtn{flex:1;padding:8px 10px;border-radius:999px;border:1px solid var(--brd);background:var(--bg);
  color:var(--txt2);font-size:12.5px;font-weight:600;cursor:pointer;font-family:inherit;}
.eotm-tabbtn.on{background:var(--royal);border-color:var(--royal);color:#fff;}
`;

  // ── markup ───────────────────────────────────────────────────────────
  const EOTM_HTML = `
<div id="eotm-tab" onclick="eotmOpen()">
  <div class="eotm-tab-badge">${EOTM_ICON_TROPHY}<span class="eotm-dot hidden" id="eotm-dot"></span></div>
  <div class="eotm-tab-text">RECOGNIZE A TEAMMATE</div>
</div>
<div class="eotm-ov" id="eotm-ov" onclick="eotmClose()"></div>
<div class="eotm-panel" id="eotm-panel">
  <div class="eotm-hdr-band">🏆 One shout-out a day — standings stay secret until month-end</div>
  <div class="eotm-hdr-top">
    <div class="eotm-hdr-title">Star of the Day</div>
    <button class="eotm-close" onclick="eotmClose()">&times;</button>
  </div>
  <hr class="eotm-hdr-rule"/>
  <div class="eotm-tabs hidden" id="eotm-tabs">
    <button class="eotm-tabbtn on" id="eotm-tabbtn-star" onclick="eotmShowTab('star')">Star of the Day</button>
    <button class="eotm-tabbtn" id="eotm-tabbtn-kpi" onclick="eotmShowTab('kpi')">My Department KPIs</button>
  </div>
  <div class="eotm-body" id="eotm-body">
    <div class="eotm-empty">Loading…</div>
  </div>
  <div class="eotm-body hidden" id="eotm-kpi-body"></div>
</div>`;

  function eotmInjectFont() {
    if (document.getElementById('eotm-font-link')) return;
    const preconnect = document.createElement('link');
    preconnect.rel = 'preconnect';
    preconnect.href = 'https://fonts.googleapis.com';
    const link = document.createElement('link');
    link.id = 'eotm-font-link';
    link.rel = 'stylesheet';
    link.href = 'https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600;700&display=swap';
    document.head.appendChild(preconnect);
    document.head.appendChild(link);
  }

  function eotmInjectOnce() {
    eotmInjectFont();
    if (!document.getElementById('eotm-styles')) {
      const style = document.createElement('style');
      style.id = 'eotm-styles';
      style.textContent = EOTM_CSS;
      document.head.appendChild(style);
    }
    if (!document.getElementById('eotm-tab')) {
      const wrap = document.createElement('div');
      wrap.innerHTML = EOTM_HTML;
      while (wrap.firstChild) document.body.appendChild(wrap.firstChild);
    }
  }

  // ── state ────────────────────────────────────────────────────────────
  const eotmState = {
    voteFor: 'today',   // 'today' | 'yesterday' (make-up vote)
    makeup: null,       // { date, monthKey, label, onLeave } when yesterday can still be voted for
    users: [],
    selected: null, // {id, name}
    step: 'loading', // loading | list | reason | done | error
    todayVote: null,
    hof: null, // previous month's finalized result row, if any
    busy: false,
  };

  // ── open / close ─────────────────────────────────────────────────────
  window.eotmOpen = async function () {
    document.getElementById('eotm-ov').classList.add('open');
    document.getElementById('eotm-panel').classList.add('open');
    const staffKpis = eotmCountry() === 'UG' && !!(window.KPIs && window.KPIs.renderInto && window.KPIs.usesPanel && window.KPIs.usesPanel());
    document.getElementById('eotm-tabs').classList.toggle('hidden', !staffKpis);
    eotmShowTab('star');
    eotmState.voteFor = 'today';
    await eotmLoadState();
  };
  // Staff: their department's KPIs live in this panel (drawn by ktl-kpis.js)
  window.eotmShowTab = function (tab) {
    const kpi = tab === 'kpi';
    document.getElementById('eotm-body').classList.toggle('hidden', kpi);
    document.getElementById('eotm-kpi-body').classList.toggle('hidden', !kpi);
    document.getElementById('eotm-tabbtn-star').classList.toggle('on', !kpi);
    document.getElementById('eotm-tabbtn-kpi').classList.toggle('on', kpi);
    if (kpi && window.KPIs && window.KPIs.renderInto) window.KPIs.renderInto(document.getElementById('eotm-kpi-body'));
  };
  window.eotmClose = function () {
    document.getElementById('eotm-ov').classList.remove('open');
    document.getElementById('eotm-panel').classList.remove('open');
  };

  // ── data loading ─────────────────────────────────────────────────────
  // Who is on leave today: approved or pending leave whose dates include today.
  // If this read fails, nobody is treated as on leave, so voting still works.
  async function eotmOnLeaveIds(day) {
    const today = day || eotmTodayISO();
    try {
      const { data, error } = await sb.from('leave_requests').select('employee_id')
        .in('status', ['approved', 'pending']).lte('start_date', today).gte('end_date', today);
      if (error) throw error;
      return new Set((data || []).map(r => String(r.employee_id)));
    } catch (e) {
      console.warn('EOTM leave check failed', e);
      return new Set();
    }
  }

  // ── Make-up vote: someone who missed yesterday can still vote for it today ──
  // Only yesterday, never on the 1st (last month's results are already out), and not if they
  // were on leave yesterday. Saved with yesterday's date, so it counts as that day's vote.
  const eotmDayLabel = d => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  async function eotmVoteStatus() {
    const me = String(currentUser.id);
    const now = new Date(), y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const today = eotmTodayISO(now), yesterday = eotmTodayISO(y);
    const canMakeUp = now.getDate() !== 1;
    const [{ data: votes, error }, leaveToday, leaveYesterday] = await Promise.all([
      sb.from('eotm_votes').select('id,nominee_id,reason,core_values,created_at,vote_date')
        .eq('voter_id', currentUser.id).in('vote_date', canMakeUp ? [today, yesterday] : [today]),
      eotmOnLeaveIds(today),
      canMakeUp ? eotmOnLeaveIds(yesterday) : Promise.resolve(new Set()),
    ]);
    if (error) throw error;
    const todayVote = (votes || []).find(v => v.vote_date === today) || null;
    const votedYesterday = (votes || []).some(v => v.vote_date === yesterday);
    const makeup = canMakeUp && !votedYesterday && !leaveYesterday.has(me)
      ? { date: yesterday, monthKey: eotmMonthKey(y), label: eotmDayLabel(y), onLeave: leaveYesterday } : null;
    return { todayVote, leaveToday, onLeaveToday: leaveToday.has(me), makeup };
  }
  async function eotmLoadUsers() {
    const { data: users, error } = await sb.from('users').select('id,full_name,role')
      .eq('is_active', true).eq('status', 'approved').eq('country', eotmCountry()).order('full_name');
    if (error) throw error;
    eotmState.users = (users || []).filter(u => u.id !== currentUser.id && !eotmNotVotable(u.full_name));
  }
  // Not 3 in a row: nobody can be picked if that would make three of your votes in a row
  // (in voting-day order) for the same person — for today's vote or a vote for yesterday.
  async function eotmBlockedNominees(dateISO) {
    const { data, error } = await sb.from('eotm_votes').select('nominee_id,vote_date')
      .eq('voter_id', currentUser.id).order('vote_date', { ascending: false }).limit(10);
    if (error) { console.warn('EOTM streak check failed', error); return new Set(); }
    const before = (data || []).filter(v => v.vote_date < dateISO).map(v => String(v.nominee_id));            // newest first
    const after  = (data || []).filter(v => v.vote_date > dateISO).map(v => String(v.nominee_id)).reverse();  // oldest first
    const out = new Set();
    if (before[0] && before[0] === before[1]) out.add(before[0]);   // last two were them
    if (before[0] && before[0] === after[0])  out.add(before[0]);   // the day before AND the day after were them
    if (after[0]  && after[0]  === after[1])  out.add(after[0]);    // the next two were them
    return out;
  }
  function eotmMakeupBanner() {
    const m = eotmState.makeup; if (!m) return '';
    if (eotmState.voteFor === 'yesterday') return `<div class="eotm-makeup"><div>🕐 <b>Recognising for yesterday — ${eotmEsc(m.label)}</b></div>
      <div class="eotm-makeup-acts"><button class="eotm-makeup-btn ghost" onclick="eotmVoteFor('today')">Back to today</button></div></div>`;
    return `<div class="eotm-makeup"><div>🕐 <b>You didn't recognise anyone yesterday (${eotmEsc(m.label)}).</b> You can still do it today.</div>
      <div class="eotm-makeup-acts"><button class="eotm-makeup-btn" onclick="eotmVoteFor('yesterday')">Vote for yesterday</button>
      ${eotmState.step === 'list' ? `<button class="eotm-makeup-btn ghost" onclick="eotmVoteFor('today')">Vote for today</button>` : ''}</div></div>`;
  }
  window.eotmVoteFor = function (which) {
    eotmState.voteFor = which === 'yesterday' && eotmState.makeup ? 'yesterday' : 'today';
    eotmLoadState();
  };

  // ── Make-up reminder pop-up: slides down when the app opens, if yesterday can still be voted for ──
  let eotmToastTimer = null;
  function eotmShowMakeupToast(makeup) {
    if (!makeup || document.getElementById('eotm-toast')) return;
    const t = document.createElement('div');
    t.id = 'eotm-toast'; t.setAttribute('role', 'status');
    t.innerHTML = `<div class="t-txt">🕐 <b>You didn't recognise anyone yesterday (${eotmEsc(makeup.label)}).</b> You can still do it today.</div>
      <button class="eotm-makeup-btn" onclick="eotmToastVote()">Vote now</button>
      <button class="t-x" onclick="eotmHideToast()" aria-label="Close">&times;</button>`;
    document.body.appendChild(t);
    requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add('show')));   // slide down
    eotmToastTimer = setTimeout(window.eotmHideToast, 60000);                           // gone after 1 minute
  }
  window.eotmHideToast = function () {
    clearTimeout(eotmToastTimer);
    const t = document.getElementById('eotm-toast'); if (!t) return;
    t.classList.remove('show'); setTimeout(() => t.remove(), 400);
  };
  window.eotmToastVote = async function () {
    window.eotmHideToast();
    await window.eotmOpen();
    if (eotmState.makeup) window.eotmVoteFor('yesterday');   // straight to yesterday's vote
  };

  async function eotmLoadState() {
    eotmRenderLoading();
    try {
      await eotmEnsurePreviousMonthComputed();
      // Send each person their points for last month (once, in the background)
      eotmSendMonthlyMessages(eotmCountry(), eotmPrevMonthKey(), eotmState.hof).catch(e => console.warn('EOTM messages:', e));

      const st = await eotmVoteStatus();
      eotmState.makeup = st.makeup;
      if (!st.makeup) eotmState.voteFor = 'today';
      eotmSetDotVisible((!st.todayVote && !st.onLeaveToday) || !!st.makeup);

      if (eotmState.voteFor === 'yesterday') {          // make-up vote chosen from the banner
        eotmState.onLeave = st.makeup.onLeave;            // yesterday's leave
        await eotmLoadUsers();
        eotmState.blocked = await eotmBlockedNominees(st.makeup.date);
        eotmState.step = 'list'; eotmState.selected = null;
        eotmRenderList('');
        return;
      }
      const myVote = st.todayVote;
      if (myVote) {
        let nomineeName = '—';
        const { data: nomineeRow } = await sb.from('users').select('full_name').eq('id', myVote.nominee_id).maybeSingle();
        if (nomineeRow) nomineeName = nomineeRow.full_name;
        eotmState.todayVote = { ...myVote, nomineeName };
        eotmState.step = 'done';
        eotmRenderDone();
        return;
      }
      eotmState.onLeave = st.leaveToday;
      if (st.onLeaveToday) {
        eotmState.step = 'onleave';
        document.getElementById('eotm-body').innerHTML = `
          ${eotmMakeupBanner()}
          <div class="eotm-done-title">You're on leave today</div>
          <div class="eotm-done-card">Star of the Day is paused for you while you're away. Enjoy your time off 🌴</div>`;
        return;
      }
      if (!eotmTodayOpen()) {                            // today's voting opens at 3:00 pm
        eotmState.step = 'closed';
        document.getElementById('eotm-body').innerHTML = `
          ${eotmHofBlock()}${eotmMakeupBanner()}
          <div class="eotm-done-title">🕒 Today's Star of the Day voting opens at ${EOTM_OPEN_LABEL}.</div>
          <div class="eotm-done-card">Come back after ${EOTM_OPEN_LABEL} to recognise a teammate.</div>`;
        return;
      }
      await eotmLoadUsers();
      eotmState.blocked = await eotmBlockedNominees(eotmTodayISO());
      eotmState.step = 'list';
      eotmState.selected = null;
      eotmRenderList('');
    } catch (err) {
      console.error('EOTM load error', err);
      eotmState.step = 'error';
      eotmRenderError(err);
    }
  }

  // Star of the Day runs separately per country: you nominate people in your
  // own country, and each country gets its own monthly winner.
  // Follows the country being viewed: a Ugandan admin/manager in Kenya view recognises Kenyans
  function eotmCountry() { try { return viewCountry(); } catch (e) { return currentUser?.country || 'UG'; } }

  async function eotmEnsurePreviousMonthComputed() {
    const prevKey = eotmPrevMonthKey();
    const country = eotmCountry();
    const { data: existing } = await sb
      .from('eotm_monthly_results').select('*').eq('month_key', prevKey).eq('country', country).maybeSingle();
    if (existing) { eotmState.hof = existing; return; }

    // Not computed yet — aggregate this once and store it. Idempotent:
    // an upsert on (month_key, country) means a near-simultaneous second computation
    // from another device just overwrites with the same deterministic result.
    const { data: people } = await sb.from('users').select('id,department').eq('country', country);
    const { data: votes, error } = await sb
      .from('eotm_votes').select('nominee_id,reason').eq('month_key', prevKey)
      .in('nominee_id', (people || []).map(p => p.id));
    if (error || !votes || votes.length === 0) { eotmState.hof = null; return; }

    // Department targets: +50 for each voted person whose department achieved every KPI.
    // If that can't be read right now, try again later instead of saving without it.
    let achievedDepts = new Set();
    if (window.KPIs && typeof window.KPIs.achievedDepartments === 'function') {
      try { achievedDepts = await window.KPIs.achievedDepartments(country, prevKey); }
      catch (e) { console.warn('EOTM: department targets unavailable — will retry', e); eotmState.hof = null; return; }
    }
    const deptOf = {}; (people || []).forEach(p => { deptOf[p.id] = p.department || null; });

    const tally = {};
    votes.forEach(v => {
      if (!tally[v.nominee_id]) tally[v.nominee_id] = { votes: 0, reasons: [] };
      tally[v.nominee_id].votes += 1;
      if (v.reason) tally[v.nominee_id].reasons.push(v.reason);
    });
    const nomineeIds = Object.keys(tally);
    const { data: nomineeUsers } = await sb.from('users').select('id,full_name').in('id', nomineeIds);
    const nameOf = {}; (nomineeUsers || []).forEach(u => { nameOf[u.id] = u.full_name; });

    const leaderboard = nomineeIds.filter(id => !eotmNotVotable(nameOf[id])).map(id => {
      const dept = deptOf[id];
      const bonus = dept && achievedDepts.has(dept) ? EOTM_DEPT_BONUS : 0;
      return {
        employee_id: id,
        full_name: nameOf[id] || 'Unknown',
        points: tally[id].votes * 10 + bonus,
        vote_count: tally[id].votes,
        dept_bonus: bonus,
        department: bonus ? dept : null,
        reasons: tally[id].reasons.slice(0, 3),
      };
    }).sort((a, b) => b.points - a.points);

    const winner = leaderboard[0] || null;
    let winnerSummary = null;
    if (winner) {
      // The leaderboard entry above only keeps a 3-reason sample; the
      // summary needs every reason the winner actually received this month.
      const allWinnerReasons = tally[winner.employee_id].reasons;
      winnerSummary = await eotmFetchWinnerSummary(winner.full_name, allWinnerReasons);
    }
    const payload = {
      month_key: prevKey,
      country,
      winner_id: winner ? winner.employee_id : null,
      winner_name: winner ? winner.full_name : null,
      winner_points: winner ? winner.points : 0,
      winner_summary: winnerSummary,
      leaderboard,
    };
    const { data: saved, error: saveErr } = await sb
      .from('eotm_monthly_results').upsert(payload, { onConflict: 'month_key,country' }).select().maybeSingle();
    eotmState.hof = saveErr ? payload : saved;
  }

  // Turns every reason the winner received that month into one genuine
  // summary paragraph, via a Supabase Edge Function that holds the
  // Anthropic key server-side (see eotm-summarize/index.ts) — this file
  // never calls api.anthropic.com directly, which would mean shipping an
  // API key to every browser that loads the app. If the function isn't
  // deployed yet, or the call fails for any reason, this just returns
  // null: the reveal still shows the name and points, it simply doesn't
  // have a summary line, rather than breaking the whole reveal.
  async function eotmFetchWinnerSummary(winnerName, reasons) {
    try {
      const { data, error } = await sb.functions.invoke('eotm-summarize', {
        body: { winnerName, reasons }
      });
      if (error) { console.warn('eotm-summarize:', error.message || error); return null; }
      if (!data || !data.summary) return null;
      // The prompt asks for ~100 characters, but models don't count
      // precisely — this is the hard backstop so the card never shows
      // something absurdly long even if it overshoots.
      let s = String(data.summary).trim();
      if (s.length > 100) s = s.slice(0, 99).trim() + '…';
      return s;
    } catch (err) {
      console.warn('eotm-summarize unreachable:', err);
      return null;
    }
  }

  // ── Monthly points messages (chat, from "KTL Recognition") ─────────────
  // When a month's result exists, everyone in that country gets a private chat message with
  // their vote points and what colleagues said. notified_at is claimed first (only an empty one
  // can be set), so only one device ever sends a month's messages.
  const EOTM_SYSTEM_ID = '00000000-0000-4000-8000-00000000c0de';   // "KTL Recognition" (see ktl-chat.js)
  async function eotmSendMonthlyMessages(country, monthKey, hof) {
    if (!hof || hof.pending || hof.month_key !== monthKey || hof.notified_at) return;
    const { data: claimed, error } = await sb.from('eotm_monthly_results')
      .update({ notified_at: new Date().toISOString() })
      .eq('month_key', monthKey).eq('country', country).is('notified_at', null).select('month_key');
    if (error || !claimed || !claimed.length) return;   // not set up yet, or another device already sent
    try {
      const { data: people, error: pe } = await sb.from('users').select('id,full_name')
        .eq('country', country).eq('is_active', true).eq('status', 'approved');
      if (pe) throw pe;
      const staff = (people || []).filter(p => !eotmNotVotable(p.full_name));
      const reasonsOf = {}, votesOf = {};
      for (let from = 0; ; from += 1000) {
        const { data: votes, error: ve } = await sb.from('eotm_votes').select('nominee_id,reason,created_at')
          .eq('month_key', monthKey).in('nominee_id', staff.map(p => p.id))
          .order('created_at', { ascending: false }).range(from, from + 999);
        if (ve) throw ve;
        (votes || []).forEach(v => {
          votesOf[v.nominee_id] = (votesOf[v.nominee_id] || 0) + 1;
          const r = (v.reason || '').trim(); if (r) (reasonsOf[v.nominee_id] = reasonsOf[v.nominee_id] || []).push(r);
        });
        if (!votes || votes.length < 1000) break;
      }
      const label = eotmMonthLabel(monthKey);
      const rows = staff.map(p => {
        const v = votesOf[p.id] || 0, pts = v * 10;          // vote points only (department points not shown)
        const lines = [`🏆 Your Star of the Day points — ${label}`, ''];
        if (pts > 0) {
          lines.push(`You earned ${pts} points from ${v} vote${v === 1 ? '' : 's'}.`);
          const rs = reasonsOf[p.id] || [];
          if (rs.length) {
            lines.push('', 'What colleagues said about you:');
            rs.slice(0, 15).forEach(r => lines.push(`• "${r}"`));
            if (rs.length > 15) lines.push(`+${rs.length - 15} more`);
          }
        } else {
          lines.push(`You didn't receive any Star of the Day votes in ${label}, so you have 0 points this month. Recognise a teammate every day — they may recognise you too!`);
        }
        const [x, y] = [EOTM_SYSTEM_ID, String(p.id)].sort();
        return { conversation: `dm:${x}:${y}`, sender_id: EOTM_SYSTEM_ID, sender_name: 'KTL Recognition',
                 recipient_id: p.id, body: lines.join('\n') };
      });
      for (let i = 0; i < rows.length; i += 100) {
        const { error: ie } = await sb.from('chat_messages').insert(rows.slice(i, i + 100));
        if (ie) throw ie;
      }
    } catch (e) {
      // Nothing (or not everything) went out: release the claim so it's tried again next time
      await sb.from('eotm_monthly_results').update({ notified_at: null }).eq('month_key', monthKey).eq('country', country);
      throw e;
    }
  }

  function eotmHofBlock() {
    if (!eotmState.hof || !eotmState.hof.winner_name) return '';
    if (new Date().getDate() > 3) return '';      // reveal last month's winners on the first 3 days of the month
    const h = eotmState.hof;
    const brk = p => p.dept_bonus ? `${p.vote_count} vote${p.vote_count === 1 ? '' : 's'} + ${p.dept_bonus} ${eotmEsc(p.department)} target` : '';
    // Top 3: rank by points; equal points share the place (1, 2, 2, 4 …); show everyone placed 1st–3rd
    const board = (Array.isArray(h.leaderboard) && h.leaderboard.length ? h.leaderboard : [{ full_name: h.winner_name, points: h.winner_points }])
      .slice().sort((a, b) => b.points - a.points);
    const ranked = board.map(p => ({ ...p, place: board.findIndex(q => q.points === p.points) + 1 }));
    const top = ranked.filter(p => p.place <= 3);
    const stars = top.filter(p => p.place === 1);        // one Star, or joint Stars
    const others = top.filter(p => p.place > 1);         // 🥈 / 🥉 rows
    const joint = n => top.filter(p => p.place === n).length > 1;
    const runnerRow = p => `<div class="eotm-hof-runner">
        <span class="eotm-hof-place">${p.place === 2 ? '🥈' : '🥉'} ${joint(p.place) ? 'Joint ' : ''}${p.place === 2 ? '2nd' : '3rd'}</span>
        <span class="eotm-hof-rname">${eotmEsc(p.full_name)}</span>
        <span class="eotm-hof-rpts">${p.points} pts</span></div>
        ${brk(p) ? `<div class="eotm-hof-break" style="margin:-2px 0 3px 82px;">${brk(p)}</div>` : ''}`;
    return `
      <div class="eotm-hof">
        <div class="eotm-hof-icon">${EOTM_ICON_TROPHY}</div>
        <div style="flex:1;min-width:0;">
          <div class="eotm-hof-eyebrow">${eotmEsc(eotmMonthLabel(h.month_key))} ${stars.length > 1 ? 'Joint Stars' : 'Star'}</div>
          <div class="eotm-hof-name">${stars.map(s => eotmEsc(s.full_name)).join(' & ')} — ${stars[0].points} pts</div>
          ${stars.filter(s => s.dept_bonus).map(s => `<div class="eotm-hof-break">${stars.length > 1 ? eotmEsc(s.full_name) + ': ' : ''}${brk(s)}</div>`).join('')}
          ${stars.length === 1 && h.winner_summary ? `<div class="eotm-hof-summary">${eotmEsc(h.winner_summary)}</div>` : ''}
          ${others.length ? `<div class="eotm-hof-runners">${others.map(runnerRow).join('')}</div>` : ''}
        </div>
      </div>`;
  }

  // ── renders ──────────────────────────────────────────────────────────
  function eotmRenderLoading() {
    document.getElementById('eotm-body').innerHTML = `<div class="eotm-empty">Loading…</div>`;
  }

  function eotmRenderError(err) {
    document.getElementById('eotm-body').innerHTML = `
      <div class="eotm-empty">Couldn't load this right now.</div>
      <div class="eotm-err">${eotmEsc(err?.message || 'Unknown error')}</div>`;
  }

  function eotmRenderList(filterText) {
    const q = (filterText || '').toLowerCase();
    const rows = eotmState.users.filter(u => u.full_name.toLowerCase().includes(q));
    document.getElementById('eotm-body').innerHTML = `
      ${eotmHofBlock()}${eotmMakeupBanner()}
      <div class="eotm-note">Pick the teammate who stood out today and say why — they earn 10 points. You can't pick the same person three times in a row. Everyone in a department that achieves all its KPIs for the month also gets 50 points toward Employee of the Month. Nothing is shown until the winners are announced on the 1st (shown for the first 3 days of the month).</div>
      <input class="eotm-search f-inp" id="eotm-search" placeholder="Search teammates…" oninput="eotmFilterList(this.value)" value="${eotmEsc(filterText || '')}"/>
      <div id="eotm-list">
        ${rows.length === 0 ? '<div class="eotm-empty">No matching teammates.</div>' : rows.map(u => `
          <div class="eotm-row${eotmState.onLeave?.has(String(u.id)) || eotmState.blocked?.has(String(u.id)) ? ' eotm-row-off' : ''}">
            <span class="eotm-row-icon">${EOTM_ICON_PERSON}</span>
            <div class="eotm-row-text">
              <div class="eotm-row-name">${eotmEsc(u.full_name)}</div>
              <div class="eotm-row-role">${eotmEsc((u.role || '').replace('_', ' '))}</div>
            </div>
            ${eotmState.onLeave?.has(String(u.id))
              ? `<span class="eotm-row-leave">On leave</span>`
              : eotmState.blocked?.has(String(u.id))
              ? `<span class="eotm-row-leave">Picked last 2 times</span>`
              : `<button class="eotm-row-btn" onclick="eotmSelectNominee('${u.id}','${eotmEsc(u.full_name).replace(/'/g, "\\'")}')">Recognize</button>`}
          </div>`).join('')}
      </div>`;
  }

  window.eotmFilterList = function (val) { eotmRenderList(val); };

  const EOTM_CORE_VALUES = ['Customer Focus', 'Excellence', 'Performance', 'Collaboration', 'Innovation'];

  window.eotmSelectNominee = function (id, name) {
    if (eotmState.blocked?.has(String(id))) return;
    eotmState.selected = { id, name };
    eotmState.values = [];
    eotmState.step = 'reason';
    eotmRenderReasonStep();
  };

  window.eotmBackToList = function () {
    eotmState.step = 'list';
    eotmState.selected = null;
    eotmRenderList('');
  };

  function eotmRenderReasonStep() {
    document.getElementById('eotm-body').innerHTML = `
      <button class="eotm-back" onclick="eotmBackToList()">‹ Choose someone else</button>
      ${eotmState.voteFor === 'yesterday' ? eotmMakeupBanner() : ''}
      <div class="eotm-reason-who">
        <span class="eotm-row-icon">${EOTM_ICON_PERSON}</span>
        <div class="eotm-row-text">
          <div class="eotm-row-name">${eotmEsc(eotmState.selected.name)}</div>
          <div class="eotm-row-role">Earns 10 points if you submit</div>
        </div>
      </div>
      <label class="eotm-reason-label">1. Which value did they show ${eotmState.voteFor === 'yesterday' ? 'yesterday' : 'today'}? <span style="font-weight:400;color:var(--txt3)">(pick one or more)</span></label>
      <div class="eotm-values">
        ${EOTM_CORE_VALUES.map(v => `<button type="button" class="eotm-value-chip" onclick="eotmToggleValue(this,'${v}')">${v}</button>`).join('')}
      </div>
      <label class="eotm-reason-label">2. What did they do well ${eotmState.voteFor === 'yesterday' ? 'yesterday' : 'today'}?</label>
      <textarea class="eotm-reason-textarea f-inp" id="eotm-reason" maxlength="175" placeholder="e.g. Closed a tricky order and helped a teammate hit their target too."></textarea>
      <div class="eotm-char-count"><span id="eotm-char-count">0</span>/175</div>
      <button class="eotm-submit-btn incomplete" id="eotm-submit-btn" onclick="eotmSubmitVote()">Submit recognition</button>
      <div id="eotm-submit-err"></div>`;
    const ta = document.getElementById('eotm-reason');
    ta.addEventListener('input', () => {
      if (ta.value.length > 175) ta.value = ta.value.slice(0, 175);
      document.getElementById('eotm-char-count').textContent = ta.value.length;
      eotmUpdateSubmitLook();
    });
    ta.focus();
  }

  window.eotmToggleValue = function (btn, v) {
    const i = eotmState.values.indexOf(v);
    if (i >= 0) eotmState.values.splice(i, 1); else eotmState.values.push(v);
    btn.classList.toggle('on', i < 0);
    eotmUpdateSubmitLook();
  };

  function eotmUpdateSubmitLook() {
    const ok = eotmState.values.length > 0 && document.getElementById('eotm-reason').value.trim().length > 0;
    document.getElementById('eotm-submit-btn').classList.toggle('incomplete', !ok);
  }

  window.eotmSubmitVote = async function () {
    if (eotmState.busy) return;
    const ta = document.getElementById('eotm-reason');
    const reason = (ta.value || '').trim();
    const errEl = document.getElementById('eotm-submit-err');
    errEl.innerHTML = '';
    if (eotmState.values.length === 0) {
      errEl.innerHTML = `<div class="eotm-err">Pick at least one value they showed today.</div>`;
      return;
    }
    if (!reason) {
      errEl.innerHTML = `<div class="eotm-err">Write a short reason — what did they do well today?</div>`;
      return;
    }
    if (reason.length > 175) {
      errEl.innerHTML = `<div class="eotm-err">Keep it to 175 characters or fewer (you have ${reason.length}).</div>`;
      return;
    }
    if (!(eotmState.voteFor === 'yesterday' && eotmState.makeup) && !eotmTodayOpen()) {
      errEl.innerHTML = `<div class="eotm-err">Voting for today opens at ${EOTM_OPEN_LABEL}.</div>`;
      return;
    }
    eotmState.busy = true;
    const btn = document.getElementById('eotm-submit-btn');
    btn.disabled = true; btn.textContent = 'Submitting…';
    try {
      const today = eotmTodayISO();
      const forY = eotmState.voteFor === 'yesterday' && eotmState.makeup;
      const { error } = await sb.from('eotm_votes').insert({
        voter_id: currentUser.id,
        nominee_id: eotmState.selected.id,
        reason,
        core_values: EOTM_CORE_VALUES.filter(v => eotmState.values.includes(v)),
        vote_date: forY ? eotmState.makeup.date : today,
        month_key: forY ? eotmState.makeup.monthKey : eotmMonthKey(),
      });
      eotmState.voteFor = 'today';                        // after either vote, back to the normal view
      if (error) {
        if (error.code === '23505') {
          // Someone else on this account already voted today (race / second tab) —
          // just reload state rather than showing a confusing error.
          await eotmLoadState();
          return;
        }
        throw error;
      }
      await eotmLoadState();
    } catch (err) {
      console.error('EOTM submit error', err);
      errEl.innerHTML = `<div class="eotm-err">Couldn't submit — ${eotmEsc(err?.message || 'try again')}.</div>`;
      btn.disabled = false; btn.textContent = 'Submit recognition';
    } finally {
      eotmState.busy = false;
    }
  };

  function eotmRenderDone() {
    const v = eotmState.todayVote;
    const days = eotmDaysUntilReveal();
    document.getElementById('eotm-body').innerHTML = `
      ${eotmHofBlock()}${eotmMakeupBanner()}
      <div class="eotm-done-title">You've recognized someone today</div>
      <div class="eotm-done-card">
        You picked <b>${eotmEsc(v.nomineeName)}</b>:
        ${(v.core_values || []).length ? `<div class="eotm-value-tags">${v.core_values.map(c => `<span class="eotm-value-tag">${eotmEsc(c)}</span>`).join('')}</div>` : '<br/>'}
        "${eotmEsc(v.reason)}"
      </div>
      <div class="eotm-countdown">🔒 Standings stay hidden — the winners are revealed in ${days} day${days === 1 ? '' : 's'}, on the 1st (shown for 3 days). Come back tomorrow for another shout-out.</div>`;
  }

  function eotmSetDotVisible(visible) {
    const dot = document.getElementById('eotm-dot');
    if (dot) dot.classList.toggle('hidden', !visible);
    const tab = document.getElementById('eotm-tab');
    if (tab) tab.classList.toggle('eotm-attn', visible);
  }

  // ── boot ─────────────────────────────────────────────────────────────
  // Mirrors the other ktl-*.js modules: wait for login to complete before
  // injecting anything.
  //
  // NOTE: currentUser/sb are declared with let/const in clockin.html's
  // inline script, so they are NOT window.currentUser / window.sb —
  // let/const never attach to window the way var does. They ARE reachable
  // as bare identifiers here because this file loads as a second <script>
  // tag sharing the same top-level scope, so that's what we check instead.
  const eotmReadyPoll = setInterval(() => {
    const appEl = document.getElementById('app');
    const hasUser = typeof currentUser !== 'undefined' && currentUser;
    const hasSb = typeof sb !== 'undefined' && sb;
    if (hasUser && appEl && !appEl.classList.contains('hidden') && hasSb) {
      clearInterval(eotmReadyPoll);
      eotmInjectOnce();
      // Quietly check today's vote status up front so the reminder dot
      // is accurate before the user ever opens the panel.
      eotmVoteStatus()
        .then(st => { eotmSetDotVisible((!st.todayVote && !st.onLeaveToday) || !!st.makeup); eotmShowMakeupToast(st.makeup); })
        .catch(() => {});
    }
  }, 300);
})();
