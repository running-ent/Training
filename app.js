// Training app (running plan viewer, plus an opt-in gym log).
// Loads the plan from Firebase (Firestore document plan/current, readable only by
// the signed-in owner). Works out today's
// workout, and shows the weeks and the guide. No build step, no Firebase SDK:
// it talks to Firebase's REST APIs directly.
// PRIVACY: this repository is public. The plan itself and the doc link never go
// in it; it lives in Firebase / on the phone only.
'use strict';

const APP_VERSION = 'r86'; // keep in step with VERSION in sw.js
// Firebase web config: public by design. The Firestore rules protect the data.
const FIREBASE = { apiKey: 'AIzaSyC3DjWnRYTlyKdMY_Y1tZrH0-3JNNkAg9U', projectId: 'traininghoster' };
const planDocUrl = (name) => `https://firestore.googleapis.com/v1/projects/${FIREBASE.projectId}/databases/(default)/documents/plan/${encodeURIComponent(name)}`;
// Each login reads its own plan, stored under that login's email (see auth.docName). The
// original single plan (plan/current) is the fallback, so the first login keeps working.
let planDocName = '';
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ---------- small helpers ----------
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};
const dayKey = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const fmtDate = (d) => `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}`;
const daysBetween = (a, b) => Math.round((startOfDay(b) - startOfDay(a)) / 86400000);

function today() {
  // ?today=YYYY-MM-DD lets you preview another day.
  const q = new URLSearchParams(location.search).get('today');
  if (q && /^\d{4}-\d{1,2}-\d{1,2}$/.test(q)) { const [y, m, d] = q.split('-').map(Number); return new Date(y, m - 1, d); }
  return startOfDay(new Date());
}

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), ms);
}

// A yes/no question in the app's own style (like the recipe app). Resolves true for OK.
function confirmDialog(text, okLabel, sub = '') {
  const dlg = $('#confirm');
  $('#confirm-text').textContent = text; $('#confirm-sub').textContent = sub; $('#confirm-ok').textContent = okLabel;
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
    dlg.returnValue = ''; dlg.showModal();
  });
}

// ---------- Firebase sign-in (email and password, REST API) ----------
const auth = {
  get() { try { return JSON.parse(store.get('auth') || 'null'); } catch { return null; } },
  save(a) { store.set('auth', JSON.stringify(a)); },
  email() { const a = this.get(); return a ? a.email : ''; },
  // This login's plan name: its email with every character that isn't a letter or digit turned into _.
  docName() { return this.email().toLowerCase().replace(/[^a-z0-9]/g, '_'); },
  async call(url, body, form) {
    let r;
    try {
      r = await fetch(url, form
        ? { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    } catch { throw new Error('No signal, so you couldn’t be signed in. Try again with signal.'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const code = (j.error && j.error.message) || String(r.status);
      const err = new Error(/INVALID_LOGIN|INVALID_PASSWORD|EMAIL_NOT_FOUND|INVALID_EMAIL/.test(code) ? 'That email and password don’t match.'
        : /TOO_MANY/.test(code) ? 'Too many tries. Wait a few minutes, then try again.'
        : /USER_DISABLED/.test(code) ? 'This account is turned off in Firebase.'
        : 'Sign-in error: ' + code);
      err.code = code; throw err;
    }
    return j;
  },
  async signIn(email, password) {
    const j = await this.call(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FIREBASE.apiKey}`, { email, password, returnSecureToken: true });
    planDocName = '';
    this.save({ email: j.email, idToken: j.idToken, refreshToken: j.refreshToken, exp: Date.now() + (+j.expiresIn || 3600) * 1000 });
  },
  async token() {
    const a = this.get();
    if (!a) return null;
    if (Date.now() < a.exp - 120000) return a.idToken;
    try {
      const j = await this.call(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE.apiKey}`, { grant_type: 'refresh_token', refresh_token: a.refreshToken }, true);
      this.save({ ...a, idToken: j.id_token, refreshToken: j.refresh_token, exp: Date.now() + (+j.expires_in || 3600) * 1000 });
      return j.id_token;
    } catch (e) {
      if (e.code && !/^\d+$/.test(e.code)) { this.signOut(); throw new Error('You’ve been signed out. Sign in again in Settings.'); }
      throw e;
    }
  },
  signOut() { store.del('auth'); planDocName = ''; },
  async resetPassword(email) {
    await this.call(`https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${FIREBASE.apiKey}`, { requestType: 'PASSWORD_RESET', email });
  },
};

// Reads this login's plan (plan/<email name>), else plan/current. Returns null if nothing has been synced yet.
async function fetchPlanDoc(url, tok, mask) {
  try { return await fetch(url + (mask || ''), { headers: { Authorization: 'Bearer ' + tok }, cache: 'no-store' }); } catch {
    throw new Error('No signal, so the plan couldn’t be checked for changes.');
  }
}
async function fetchFirebasePlan() {
  const tok = await auth.token();
  let r = null, missing = false;
  for (const name of [auth.docName(), 'current']) {
    r = await fetchPlanDoc(planDocUrl(name), tok);
    if (r.status === 404) { missing = true; r = null; continue; }
    if (r.status === 403) { r = null; continue; }
    planDocName = name; break;
  }
  if (!r) {
    if (missing) return null; // signed in, nothing synced yet
    throw new Error(`Firebase won’t show the plan to ${auth.email()}. The Firestore rules must allow this login to read its plan.`);
  }
  if (!r.ok) throw new Error('Firebase answered with error ' + r.status + '.');
  const j = await r.json();
  const f = j.fields || {};
  if (!f.html || typeof f.html.stringValue !== 'string') return null;
  return { html: f.html.stringValue, updatedAt: f.updatedAt ? Date.parse(f.updatedAt.timestampValue) : 0 };
}
// Asks Firebase only for the time of the last sync (a few bytes), so the app can
// check often and download the whole plan only when it has changed.
// Returns the time, 0 if nothing has been synced, or null if it couldn't tell.
async function fetchFirebaseStamp() {
  try {
    const tok = await auth.token();
    const names = planDocName ? [planDocName] : [auth.docName(), 'current'];
    for (const name of names) {
      const r = await fetchPlanDoc(planDocUrl(name), tok, '?mask.fieldPaths=updatedAt');
      if (r.status === 404 || r.status === 403) continue;
      if (!r.ok) return null;
      planDocName = name;
      const f = (await r.json()).fields || {};
      return f.updatedAt ? Date.parse(f.updatedAt.timestampValue) : 0;
    }
    return 0;
  } catch { return null; }
}
// Which login the saved copy on the phone belongs to, so a sign-out drops it.
const sourceKey = () => auth.email() + '|';

// ---------- parsing the document ----------
// Works on the doc's HTML export from Google Docs (and on any similar HTML).
function parsePlan(htmlText) {
  const doc = new DOMParser().parseFromString(htmlText, 'text/html');
  // Google Docs marks bold text with CSS classes; find them.
  const bold = new Set();
  for (const st of doc.querySelectorAll('style')) {
    for (const m of st.textContent.matchAll(/\.([\w-]+)\s*\{[^}]*font-weight\s*:\s*(700|bold)/g)) bold.add(m[1]);
  }
  const isBold = (el) => /^(STRONG|B)$/.test(el.tagName) || /font-weight\s*:\s*(700|bold)/.test(el.getAttribute('style') || '') || [...el.classList].some((c) => bold.has(c));

  function inline(node) {
    let out = '';
    for (const n of node.childNodes) {
      if (n.nodeType === 3) { out += esc(n.textContent.replace(/ /g, ' ')); continue; }
      if (n.nodeType !== 1) continue;
      const tag = n.tagName;
      if (tag === 'BR') { out += ' '; continue; }
      if (tag === 'STYLE' || tag === 'SCRIPT') continue;
      let inner = inline(n);
      if (tag === 'P' || tag === 'DIV') inner = (out ? ' ' : '') + inner;
      if (tag === 'A' && n.getAttribute('href')) {
        let href = n.getAttribute('href');
        try { const u = new URL(href, 'https://x.invalid/'); if (/google\.com$/.test(u.hostname) && u.pathname === '/url') href = u.searchParams.get('q') || href; } catch { /* keep */ }
        if (/^https?:/i.test(href)) inner = `<a href="${esc(href)}" target="_blank" rel="noopener">${inner}</a>`;
      }
      if (isBold(n) && inner.trim()) inner = `<strong>${inner}</strong>`;
      if (tag === 'EM' || tag === 'I') inner = `<em>${inner}</em>`;
      out += inner;
    }
    return out.replace(/<\/strong><strong>/g, '');
  }
  // A table cell as separate paragraphs (list items become bullet paragraphs).
  function cellParas(td) {
    const out = [];
    const kids = [...td.children].filter((k) => /^(P|DIV|UL|OL|H[1-6])$/.test(k.tagName));
    if (!kids.length) { const h = inline(td).trim(); return h ? [{ html: h }] : []; }
    for (const k of kids) {
      if (k.tagName === 'UL' || k.tagName === 'OL') {
        for (const li of k.querySelectorAll('li')) { const h = inline(li).trim(); if (h) out.push({ html: h, bullet: true }); }
      } else { const h = inline(k).trim(); if (h) out.push({ html: h }); }
    }
    return out;
  }
  const plain = (h) => { const d = document.createElement('div'); d.innerHTML = h; return d.textContent.replace(/\s+/g, ' ').trim(); };

  // Collect top-level blocks in document order.
  const blocks = [];
  (function walk(el) {
    for (const c of el.children) {
      const t = c.tagName;
      if (/^H[1-6]$/.test(t)) blocks.push({ type: 'h', level: +t[1], text: plain(inline(c)) });
      else if (t === 'P') { const h = inline(c).trim(); if (plain(h)) blocks.push({ type: 'p', html: h, title: c.classList.contains('title') }); }
      else if (t === 'UL' || t === 'OL') {
        const items = [...c.children].filter((li) => li.tagName === 'LI').map((li) => inline(li).trim()).filter((h) => plain(h));
        const prev = blocks[blocks.length - 1];
        if (prev && prev.type === 'list' && prev.ordered === (t === 'OL')) prev.items.push(...items); // Google splits lists
        else if (items.length) blocks.push({ type: 'list', ordered: t === 'OL', items });
      } else if (t === 'TABLE') {
        const trs = [...c.querySelectorAll('tr')];
        const rows = trs.map((tr) => [...tr.children].map((td) => inline(td).trim()));
        const paras = trs.map((tr) => [...tr.children].map(cellParas));
        if (rows.length) blocks.push({ type: 'table', rows, paras });
      } else if (t === 'HR') { /* ignore */ } else walk(c);
    }
  })(doc.body);

  // Group blocks into sections by heading.
  const plan = { title: 'Training', intro: [], sections: [], weeks: [], shoes: {} };
  let cur = null, parent = null, titled = false;
  for (const b of blocks) {
    if (!titled && (b.type === 'h' && b.level === 1 || b.type === 'p' && b.title)) { plan.title = b.text || plain(b.html); titled = true; continue; }
    if (b.type === 'h') {
      cur = { level: b.level, title: b.text, blocks: [], parent: null };
      if (b.level <= 2) parent = cur; else cur.parent = parent;
      plan.sections.push(cur);
      continue;
    }
    (cur ? cur.blocks : plan.intro).push(b);
  }

  // Weeks: a heading "Week N: ..." with a Day / Workout table.
  for (const s of plan.sections) {
    const m = s.title.match(/^Week\s+(-?\d+)\s*[:\-–—]\s*(.*)$/i);
    const table = s.blocks.find((b) => b.type === 'table' && /^day$/i.test(plain(b.rows[0][0] || '')));
    // Shoe rotation: a table with Week, Sun, Mon... columns.
    for (const b of s.blocks) {
      if (b.type !== 'table') continue;
      const head = b.rows[0].map(plain);
      if (/^week$/i.test(head[0]) && head.some((h) => /^sun/i.test(h))) {
        for (const r of b.rows.slice(1)) {
          const n = parseInt(plain(r[0]), 10); if (!n) continue;
          plan.shoes[n] = {};
          head.forEach((h, i) => { if (i && r[i]) plan.shoes[n][h.slice(0, 3).toLowerCase()] = plain(r[i]); });
        }
      }
    }
    if (!m || !table) continue;
    s.isWeek = true;
    const rest = m[2].trim();
    const mm = rest.match(/^(.*?)\s*\((.*)\)\s*$/);
    const week = {
      num: +m[1], heading: s.title, range: mm ? mm[1] : rest, summary: mm ? mm[2] : '',
      group: s.parent && s.parent !== s ? s.parent.title : '',
      extra: s.blocks.filter((b) => b !== table && !(b.type === 'table' && /^week$/i.test(plain(b.rows[0][0] || '')))), days: [],
    };
    table.rows.slice(1).forEach((r, ri) => {
      const label = plain(r[0] || '');
      if (!label) return;
      const parts = splitDay(table.paras[ri + 1].slice(1).flat(), plain);
      const html = parts.plan.map((x) => x.html).join(' ');
      const dm = label.match(/(\d{1,2})\/(\d{1,2})/);
      week.days.push({ label, html, text: plain(html), parts, m: dm ? +dm[1] : null, d: dm ? +dm[2] : null, week });
    });
    takeRecap(week, plain);
    plan.weeks.push(week);
  }
  for (const s of plan.sections) if (!s.isWeek && plan.sections.some((w) => w.isWeek && w.parent === s)) s.isGroup = true;

  // Work out each day's year: the first dated day is put in the year that puts it
  // closest to today, and the year goes up whenever the month goes back down.
  const dated = plan.weeks.flatMap((w) => w.days).filter((d) => d.m);
  if (dated.length) {
    const now = today();
    let year = [now.getFullYear() - 1, now.getFullYear(), now.getFullYear() + 1]
      .sort((a, b) => Math.abs(new Date(a, dated[0].m - 1, dated[0].d) - now) - Math.abs(new Date(b, dated[0].m - 1, dated[0].d) - now))[0];
    let lastM = dated[0].m;
    for (const d of dated) {
      if (d.m < lastM) year++;
      lastM = d.m;
      d.date = new Date(year, d.m - 1, d.d);
    }
  }
  for (const w of plan.weeks) {
    for (const d of w.days) {
      const doneText = d.parts.done.map((x) => plain(x.html)).join(' ');
      // The type comes from the headline only, so words in the steps ("lower half") don't count.
      const headline = (d.parts.plan.find((x) => !x.bullet) || d.parts.plan[0] || { html: '' }).html;
      d.kind = kindOf(plain(headline) || d.text);
      d.done = !!doneText || /\bdone\b/i.test(d.text);
      // Skipped: something other than rest was planned, and the Done line says it didn't happen.
      d.missed = d.kind !== 'rest' && MISSED.test(doneText);
      const ownShoe = d.parts.shoe.map((x) => plain(x.html)).join(', ');
      d.shoe = ownShoe || shoeFor(plan, w.num, d);
    }
    const ds = w.days.filter((d) => d.date);
    w.start = ds.length ? ds[0].date : null;
    w.end = ds.length ? ds[ds.length - 1].date : null;
  }
  return plan;
}

// Week recap: paragraphs under a week's table starting "Recap:" (plus any bullets
// or plain paragraphs right after it) and "Rating:". They show at the top of the week.
const RECAP = /^\s*(?:<strong>)?\s*(recap|week recap|how the week went|week review)\s*(?:<\/strong>)?\s*:\s*(?:<\/strong>)?\s*/i;
const WEEK_RATING = /^\s*(?:<strong>)?\s*(rating|week rating)\s*(?:<\/strong>)?\s*:\s*(?:<\/strong>)?\s*/i;
function takeRecap(week, plain) {
  week.recap = []; week.rating = '';
  const keep = [];
  let inRecap = false;
  for (const b of week.extra) {
    if (b.type === 'p' && WEEK_RATING.test(b.html)) { week.rating = plain(b.html.replace(WEEK_RATING, '')); inRecap = false; continue; }
    if (b.type === 'p' && RECAP.test(b.html)) {
      inRecap = true;
      const h = b.html.replace(RECAP, '').trim();
      if (plain(h)) week.recap.push({ html: h });
      continue;
    }
    if (inRecap && b.type === 'list') { week.recap.push(...b.items.map((h) => ({ html: h, bullet: true }))); continue; }
    if (inRecap && b.type === 'p' && !/^\s*(?:<strong>)?[A-Za-z][A-Za-z ]{0,24}(?:<\/strong>)?\s*:/.test(b.html)) { week.recap.push({ html: b.html }); continue; }
    inRecap = false;
    keep.push(b);
  }
  week.extra = keep;
}

// Labels a day's cell can use, one per paragraph ("Before: a light snack an hour ahead").
const LABELS = [
  ['plan', /^(plan|planned|workout)$/i],
  ['mind', /^(keep in mind|focus|notes?|tips?|cues?)$/i],
  ['before', /^(before|prep|ahead of time|the night before|pre-run)$/i],
  ['during', /^(during|fuel(ing)?|on the run)$/i],
  ['after', /^(after|recovery|post-run|stretch(es)?)$/i],
  ['done', /^(done|actual|did|result|what you did)$/i],
  ['review', /^(review|how it went|coach|take|feedback)$/i],
  ['actual', /^(steps|step by step|by step|laps|step log)$/i], // one bullet per planned step, in order: what actually happened
  ['rating', /^(rating|grade|verdict|score)$/i], // one word: Great, Good, OK, Tough
  ['shoe', /^(shoes?|wore|wearing)$/i], // overrides the shoe table for that day
];
const MISSED = /^\W*(skipped|missed|rested|didn[’']?t run|did not run|not done|rest instead)/i;
// Sorts a day's paragraphs by their labels. Unlabeled text belongs to the label
// above it (or to the plan). Older cells with "Done:" mid-sentence are split there.
function splitDay(paras, plain) {
  const parts = { plan: [], mind: [], before: [], during: [], after: [], done: [], review: [], shoe: [], rating: [], actual: [] };
  let cur = 'plan';
  for (const p0 of paras) {
    let p = { ...p0 };
    // Old style: "... (done: N mi ...)" or "... Done: m:ss, ..." inside the plan text.
    if (cur === 'plan') {
      const m = p.html.match(/\s*\(?\b(done)\s*:\s*/i);
      const lead = p.html.match(/^\s*(?:<[^>]+>\s*)*/)[0].length; // a "Done:" label at the start (even in bold) isn't mid-text
      if (m && m.index > lead) {
        const before = p.html.slice(0, m.index).trim(), after = p.html.slice(m.index + m[0].length).replace(/\)\s*$/, '').trim();
        if (plain(before)) parts.plan.push({ ...p, html: before });
        if (after) parts.done.push({ html: after });
        cur = 'done'; continue;
      }
    }
    const m = p.html.match(/^\s*(?:<strong>)?\s*([A-Za-z][A-Za-z’' -]{0,20}?)\s*(?:<\/strong>)?\s*:\s*(?:<\/strong>)?\s*/);
    const key = m && (LABELS.find(([, re]) => re.test(m[1].trim())) || [])[0];
    if (key) {
      cur = key;
      p.html = p.html.slice(m[0].length).replace(/^<\/strong>\s*/, '');
      if (!plain(p.html)) continue;
    }
    parts[cur].push(p);
  }
  return parts;
}

function kindOf(text) {
  const first = text.split(/[.:;]/)[0];
  if (/^rest\b/i.test(text)) return 'rest';
  if (/\b(race day|half|5k|10k|marathon)\b/i.test(first) && !/rehearsal|effort|fueling|shakeout/i.test(first)) return 'race';
  if (/^long(est)? run/i.test(text)) return 'long';
  if (/ladder|tempo|interval|fartlek|progression|hills|sharpener|steady|benchmark|rehearsal|cruise|\d+\s*x\s*\d/i.test(first) || /^1 mi easy,/i.test(text)) return 'workout';
  return 'easy';
}
const KIND_LABEL = { rest: 'Rest', race: 'Race', long: 'Long run', workout: 'Workout', easy: 'Easy' };

function shoeFor(plan, weekNum, day) {
  const row = plan.shoes[weekNum];
  if (!row) return '';
  const abbr = (day.label.match(/^[A-Za-z]{3}/) || [''])[0].toLowerCase();
  return row[abbr] || '';
}

// ---------- state ----------
const state = { plan: null, source: 'none', loadedAt: 0, updatedAt: 0, error: '', loading: false, waiting: false };

function usePlan(html, source, at, updatedAt) {
  const plan = parsePlan(html);
  if (!plan.weeks.length) throw new Error('No weeks found in the plan. Each week needs a heading like "Week N: dates" followed by a Day / Workout table.');
  state.plan = plan; state.source = source; state.loadedAt = at || 0; state.updatedAt = updatedAt || 0;
  return plan;
}

// Loads the plan. quiet: no messages (the update button says its own). Returns { changed, failed }.
async function refresh(manual, quiet) {
  if (!auth.get()) { state.plan = null; state.error = ''; state.waiting = false; render(); return { changed: false, failed: false }; }
  state.loading = true; setStatus();
  const hadPlan = !!state.plan, before = state.updatedAt;
  let changed = false;
  try {
    const d = await fetchFirebasePlan();
    const html = d ? d.html : null, source = 'firebase', updatedAt = d ? d.updatedAt : 0;
    state.waiting = !html;
    if (!html) { state.plan = null; state.error = ''; return; } // signed in, nothing synced yet
    usePlan(html, source, Date.now(), updatedAt);
    changed = updatedAt !== before;
    store.set('planHtml', html); store.set('planAt', String(state.loadedAt));
    store.set('planUpdated', String(updatedAt)); store.set('planKey', sourceKey());
    state.error = '';
    if (!quiet && changed && hadPlan) toast('Plan updated');
    else if (!quiet && manual) toast('Everything’s up to date');
    return { changed: changed && hadPlan, failed: false };
  } catch (e) {
    state.error = e.message || String(e);
    if (!quiet && manual) toast('Couldn’t update the plan');
    return { changed: false, failed: true };
  } finally {
    state.loading = false; render();
  }
}

// A new day: redraw (so Upcoming, the dots and the week in progress move on) and keep the place.
let shownDay = dayKey(today());
function checkNewDay() {
  if (dayKey(today()) === shownDay) return;
  shownDay = dayKey(today());
  const y = scrollY; render(); scrollTo(0, y);
  armMidnight();
}
// One timer for just after the next midnight (no constant checking).
function armMidnight() {
  clearTimeout(armMidnight.t);
  const n = new Date(), next = new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1, 0, 0, 5);
  armMidnight.t = setTimeout(checkNewDay, next - n);
}
function boot() {
  applyColor();
  store.del('docUrl'); // the old backup Google Doc link, no longer used
  const html = store.get('planHtml');
  // Only reuse the saved copy if it came from the same place.
  if (html && store.get('planKey') === sourceKey()) {
    try { usePlan(html, 'firebase', +store.get('planAt') || 0, +store.get('planUpdated') || 0); } catch { /* reload below */ }
  }
  render(); scrollForRoute();
  if (store.get('justUpdated')) { store.del('justUpdated'); setTimeout(() => toast('Up to Date!', 3000), 300); }
  refresh(false);
  if (gymOn() && gym.dirty()) gym.push(); // a gym change from last time, still waiting for signal
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    render(); // the day may have changed
    quickCheck();
  });
  // Some phones freeze an installed app without saying it went to the background, so also
  // check the date when it's focused, shown or resumed, and redraw if a new day has started.
  for (const ev of ['focus', 'pageshow']) window.addEventListener(ev, checkNewDay);
  document.addEventListener('resume', checkNewDay);
  window.addEventListener('online', quickCheck);
  setInterval(() => { checkNewDay(); if (document.visibilityState === 'visible') quickCheck(); }, 2 * 60 * 1000);
  armMidnight();
}

// Picks up a new sync soon after it happens: whenever the app comes back on screen,
// when signal returns, and every 2 minutes while it's open. Each check is tiny.
let lastQuick = 0;
async function quickCheck() {
  if (state.loading || Date.now() - lastQuick < 20000) return;
  lastQuick = Date.now();
  if (!auth.get()) return;
  if (gymOn() && gym.dirty()) gym.push(); // a gym change still waiting for signal
  if (!state.plan || state.error) { refresh(false); return; }
  const stamp = await fetchFirebaseStamp();
  if (stamp === null) return; // no signal: keep the saved copy
  if (stamp !== state.updatedAt) refresh(false);
  else { state.loadedAt = Date.now(); store.set('planAt', String(state.loadedAt)); }
}

// ---------- status pill ----------
function ago(t) {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 60 ? Math.max(m, 1) + ' min old' : m < 48 * 60 ? Math.round(m / 60) + ' h old' : Math.round(m / 1440) + ' days old';
}
function setStatus() {
  const el = $('#sync');
  let cls = 'none', txt = 'Signed out';
  if (state.loading && !state.plan) { cls = 'pending'; txt = 'Loading'; }
  else if (state.plan) { cls = state.error ? 'offline' : 'ok'; txt = state.error ? 'Saved copy' + (state.loadedAt ? ' · ' + ago(state.loadedAt) : '') : 'Synced'; }
  else if (state.error) { cls = 'error'; txt = 'Error'; }
  else if (state.waiting) { cls = 'pending'; txt = 'Waiting'; }
  // The gym log (when the Gym tab is on): a change not backed up yet, or a backup that fails.
  if (cls === 'ok' && gymOn() && auth.get()) {
    if (gym.backup === 'off') { cls = 'error'; txt = 'Gym backup is off'; }
    else if (gym.backup === 'error') { cls = 'error'; txt = 'Gym backup failed'; }
    else if (gym.backup === 'pending' && gym.dirty()) { cls = 'offline'; txt = 'Gym log not backed up yet'; }
  }
  el.className = 'sync ' + cls + (el.classList.contains('show') ? ' show' : '');
  el.querySelector('span').textContent = txt;
  el.setAttribute('aria-label', txt + '. Tap to check for updates');
  // Synced: show nothing. Anything else shows only once it has lasted a few seconds,
  // so quick checks and a moment of no signal never flash it up.
  if (cls === 'ok') { clearTimeout(setStatus.t); setStatus.t = 0; el.classList.remove('show'); return; }
  if (!el.classList.contains('show') && !setStatus.t) setStatus.t = setTimeout(() => { setStatus.t = 0; if (!$('#sync').classList.contains('ok')) $('#sync').classList.add('show'); }, 3000);
}

// ---------- finding days ----------
function allDays() { return state.plan ? state.plan.weeks.flatMap((w) => w.days).filter((d) => d.date) : []; }
function findDay(date) { const k = dayKey(date); return allDays().find((d) => dayKey(d.date) === k) || null; }
function currentWeek() {
  const t = today();
  const ws = state.plan.weeks.filter((w) => w.start);
  return ws.find((w) => t >= w.start && t <= w.end) || ws.find((w) => w.start > t) || ws[ws.length - 1] || state.plan.weeks[0];
}

// ---------- rendering ----------
function render() {
  setStatus();
  const view = $('#view');
  const route = (location.hash.replace(/^#\/?/, '') || '').split('/');
  const tab = route[0] || 'today';
  if (!(tab === 'gym' && route[2])) gym.setActive(null); // left the exercise's page: nothing is in progress
  syncGymTab();
  if (tab === 'gym' && !gymOn()) { location.replace('#/'); return; }
  document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === (tab === 'week' ? 'plan' : tab)));
  $('#back').hidden = !(tab === 'week' || (tab === 'gym' && route[1]));
  $('#gym-add-btn').hidden = !(tab === 'gym' && !route[1]);
  if (tab === 'gym') {
    const exName = route[2] ? decodeURIComponent(route[2]) : '';
    $('#title').textContent = exName || (gymGroup(route[1]) || { label: 'Gym' }).label;
    view.innerHTML = exName ? gymExerciseView(exName) : gymView(route[1]);
    bindGym();
    return;
  }
  if (!state.plan) {
    $('#title').textContent = 'Training';
    if (state.error) view.innerHTML = `<div class="card warn"><strong>Couldn’t load the plan.</strong><p>${esc(state.error)}</p><a class="btn" href="#/settings">Open Settings</a></div>`;
    else if (state.waiting) view.innerHTML = `<div class="card"><h2>Waiting for the first sync</h2><p class="muted">You’re signed in and everything is set up. Your plan appears here once Claude sends it: in Claude Code, ask it to <b>sync the plan</b>.</p></div>`;
    else if (!auth.get()) view.innerHTML = `<div class="card"><h2>Sign in to see your plan</h2><p class="muted">Use the email and password you added in Firebase.</p><a class="btn" href="#/settings">Sign in</a></div>`;
    else view.innerHTML = '<p class="loading">Loading…</p>';
    if (tab === 'settings') view.innerHTML = settingsView();
    bindSettings();
    return;
  }
  $('#title').textContent = tab === 'week' ? `Week ${route[1]}` : state.plan.title;
  document.title = state.plan.title;
  if (tab === 'plan') view.innerHTML = planView();
  else if (tab === 'week') view.innerHTML = weekView(+route[1]);
  else if (tab === 'guide') view.innerHTML = guideView();
  else if (tab === 'settings') view.innerHTML = settingsView();
  else view.innerHTML = todayView();
  bindSettings();

}

function kindBadge(kind) { return `<span class="kind k-${kind}">${KIND_LABEL[kind]}</span>`; }
function shoeChip(shoe) {
  return shoe ? `<span class="shoe"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 16.5h16.5a1.5 1.5 0 0 0 1.5-1.5c0-1.7-1.6-2.4-3.4-2.9l-3.8-1-2.3-3.6H8.4L7.8 10 5 9.5 3 13z M3 16.5V19h18v-2.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>${esc(shoe)}</span>` : '';
}

// ---------- a run's shape ----------
// A run is written as a short headline plus steps (bullets under the plan), e.g.
//   Headline, N mi  /  • N mi easy  • N x N min hard with N min jog  • N mi easy
// Older one-line plans ("Title: N mi easy, N mi at m:ss, ...") are split the same way.
const txt = (h) => { const d = document.createElement('div'); d.innerHTML = h; return d.textContent.replace(/\s+/g, ' ').trim(); };
function stepAmount(t) { // rough length in "minutes" so the bar's pieces are in proportion
  const m = t.match(/(\d+(?:\.\d+)?)\s*(?:to\s*\d+(?:\.\d+)?\s*)?(mi\b|miles?|min\b|minutes?|km\b|k\b|m\b|sec|s\b)/i);
  if (!m) { const c = t.match(/^(\d+):(\d\d)\b/); return c ? +c[1] + c[2] / 60 : 0; }
  const n = +m[1], u = m[2].toLowerCase();
  if (u.startsWith('mi')) return u === 'min' || u.startsWith('minute') ? n : n * 11;
  if (u === 'km' || u === 'k') return n * 7;
  if (u === 'm') return n / 1609 * 11;
  if (u.startsWith('s')) return n / 60;
  return n;
}
function stepEffort(t) {
  t = t.replace(/\([^)]*\)/g, ' '); // notes in brackets ("optional if rep 4 felt good") don't change the effort
  // An effort word wins, even when the step also gives a pace ("N mi easy at m:ss" is easy).
  // Only steps with no effort word are colored by how fast their pace is.
  if (/\b(walk|rest|standing|recover(y)? (jog|walk)|jog(\/walk)? between|between)\b/i.test(t)) return 'rec';
  if (/\b(warm[- ]?up|cool[- ]?down|easy|recovery|conversational|jog)\b/i.test(t)) return 'easy';
  if (/\b(fast|hard|sprint|strides?|5k pace|mile pace|max|all[- ]out|interval|rep)\b/i.test(t)) return 'hard';
  if (/\b(tempo|threshold|10k pace|race pace|cruise)\b/i.test(t)) return 'tempo';
  if (/\b(steady|progress|marathon pace|half pace|moderate)\b/i.test(t)) return 'steady';
  if (/\d{1,2}:\d\d/.test(t)) return 'pace';
  return 'easy';
}
// Where a repeat's recovery starts: "N x N mi hard with N min jog" or "N x N mi hard, N min walk between".
const RECOVERY_SPLIT = /\s+(?:with|w\/)\s+|,\s*(?=[^,]*\b(?:walk|jog|rest|recover\w*)\b[^,]*$)/i;
const BETWEEN = /\b(between (?:reps|repeats|intervals|sets|each)|between)\b/i;
const MIDWAY = /\b(half[- ]?way|mid[- ]?way|midpoint|middle)\b/i;
const EFFORT_LABEL = { easy: 'Easy', steady: 'Steady', tempo: 'Tempo', hard: 'Hard', rec: 'Recover', pace: 'At pace' };
function runShape(plan) {
  const paras = plan.filter((x) => !x.bullet), bullets = plan.filter((x) => x.bullet);
  let head = paras[0] ? paras[0].html : '', notes = paras.slice(1).map((x) => x.html), steps = bullets.map((x) => x.html);
  if (!steps.length && head) {
    const t = txt(head);
    const m = t.match(/^([^:]{3,70}?):\s*(.+)$/);
    if (m) {
      let rest = m[2], tail = '';
      const end = rest.match(/^(.*?[^\d])\.\s+([A-Z].*)$/); // "... 1 mi easy. Go easy on rep 1." → note
      if (end) { rest = end[1]; tail = end[2]; }
      const parts = rest.replace(/\s*\(([^)]*)\)\s*$/, (a, b) => { tail = (b + (tail ? '. ' + tail : '')); return ''; })
        .split(/,\s*(?:then\s+|and\s+)?|\s+then\s+/).map((x) => x.trim()).filter(Boolean);
      if (parts.length >= 2 && parts.every((x) => /^(\d|\d?x\b|warm|cool|easy)/i.test(x))) {
        head = esc(m[1]); steps = parts.map(esc); if (tail) notes.unshift(esc(tail));
      }
    }
    if (!steps.length) { // split a long one-liner into headline + note at the first sentence
      const s2 = t.match(/^(.{8,80}?[^\d\s])\.\s+([A-Z(].*)$/);
      if (s2 && paras[0].html === esc(t)) { head = esc(s2[1]); notes.unshift(esc(s2[2])); }
    }
  }
  // Steps run at a given pace get warmer colors the faster the pace (when there are several).
  const secs = (t) => { const m = t.match(/\b(\d{1,2}):(\d\d)\b/); return m ? +m[1] * 60 + +m[2] : 0; };
  const paced = [...new Set(steps.map(txt).filter((t) => stepEffort(t) === 'pace').map(secs))].sort((a, b) => b - a);
  const effort = (t) => {
    const e = stepEffort(t);
    if (e !== 'pace' || paced.length < 2) return e;
    const i = paced.indexOf(secs(t));
    return i === 0 ? 'steady' : i === paced.length - 1 ? 'hard' : 'tempo';
  };
  // Pieces of the bar: repeats like "N x N m at m:ss with m:ss jog" become N work pieces with a recovery piece between each.
  let between = null;
  const pieces = [], efforts = steps.map((h) => effort(txt(h).replace(/^\d+\s*[x×]\s*/i, '').split(RECOVERY_SPLIT)[0]));
  // A bare number (the middle ones in "a, b, c mi at m:ss") shares the effort and unit of the step it leads into.
  for (let i = efforts.length - 2; i >= 0; i--) if (/^\d+(\.\d+)?$/.test(txt(steps[i]))) efforts[i] = efforts[i + 1];
  steps.forEach((h, si) => {
    let t = txt(h);
    // "N mi at m:ss, three times" is the same as "3 x N mi at m:ss".
    const { n, base } = timesOf(t);
    if (n > 1) { for (let i = 0; i < n; i++) pieces.push({ e: efforts[si], a: stepAmount(base) || 3, rep: !!(paceIn(base) && milesIn(base)) }); return; }
    const rep = t.match(/^(\d+)\s*[x×]\s*(.+)$/i);
    if (rep) {
      const n = Math.min(+rep[1], 20), [work, rec] = rep[2].split(RECOVERY_SPLIT);
      for (let i = 0; i < n; i++) {
        pieces.push({ e: efforts[si], a: stepAmount(work) || 3 });
        if (rec && i < n - 1) pieces.push({ e: 'rec', a: stepAmount(rec) || 1.5 });
      }
    } else if (BETWEEN.test(t) && !paceIn(t)) {
      between = { e: 'rec', a: stepAmount(t) || 1.5 }; // drawn between the reps below, not where it's listed
    } else if (MIDWAY.test(t) && pieces.length) {
      // "Walk break near halfway": split the longest piece so far and put the break in the middle.
      let k = 0; pieces.forEach((x, i) => { if (x.a > pieces[k].a) k = i; });
      const half = pieces[k].a / 2;
      pieces.splice(k, 1, { ...pieces[k], a: half }, { e: efforts[si], a: stepAmount(t) || 1.5 }, { ...pieces[k], a: half });
    } else pieces.push({ e: efforts[si], a: stepAmount(/^\d+(\.\d+)?$/.test(t) ? t + ' mi' : t) || 4, rep: !!(paceIn(t) && milesIn(t)) });
  });
  // "N sec walk between reps": one recovery piece between each pair of reps.
  if (between) {
    for (let i = pieces.length - 2; i >= 0; i--) if (pieces[i].rep && pieces[i + 1].rep) pieces.splice(i + 1, 0, { ...between });
  }
  return { head, notes, steps, pieces, efforts };
}
// ---------- how long a run will take ----------
// Pace written in a step: "at m:ss" or "at m:ss to m:ss" (the middle of the range).
function paceIn(t) {
  const m = t.match(/\b(?:at|@)\s*(\d{1,2}):(\d\d)(?:\s*(?:to|-|–)\s*(\d{1,2}):(\d\d))?/i);
  if (!m) return 0;
  const a = +m[1] + m[2] / 60;
  return m[3] ? (a + +m[3] + m[4] / 60) / 2 : a;
}
// Minutes for one step, or null when it can't be told ("cool-down until HR is below N").
function stepMinutes(t) {
  const sec = t.match(/(\d+)\s*(?:sec|s)\b/i), min = t.match(/(\d+(?:\.\d+)?)\s*(?:to\s*\d+\s*)?min\b/i), clock = t.match(/^(\d{1,2}):(\d\d)\b/);
  if (min) return +min[1];
  if (clock) return +clock[1] + clock[2] / 60;
  if (sec) return sec[1] / 60;
  const mi = milesIn(t);
  return mi ? mi * (paceIn(t) || easyPace()) : null;
}
// "N mi at m:ss, three times" → { n: 3, base: "N mi at m:ss" }.
function timesOf(t) {
  const m = t.match(/,?\s*\(?(?:x\s*)?(two|three|four|five|six|seven|eight|\d+)\s*(?:times|x)\)?\s*$/i);
  if (!m || /^\d+\s*[x×]/i.test(t)) return { n: 1, base: t };
  const n = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 }[m[1].toLowerCase()] || +m[1];
  return n > 1 && n <= 20 ? { n, base: t.slice(0, m.index) } : { n: 1, base: t };
}
// Estimated time for a run written in miles, or distance for one written in minutes.
function estimate(d) { return d.done ? null : planEstimate(d); }
// Planned minutes for any day (finished or not); 0 for rests or when it can't be told.
function plannedMinutes(d) { const e = planEstimate(d); return e ? e.mins || 0 : 0; }
const fmtDur = (m) => { m = Math.round(m); return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}` : `${m} min`; };
function planEstimate(d) {
  if (d.kind === 'rest') return null;
  const steps = d.parts.plan.filter((x) => x.bullet).map((x) => txt(x.html));
  if (!steps.length) {
    const h = headlineOf(d), mi = milesIn(h), mn = minutesIn(h);
    if (mi && !mn) return { mins: mi * easyPace(), byDistance: true, extra: '' };
    if (mn && !mi) return { miles: mn / easyPace(), mins: mn, byDistance: false, extra: '' };
    return null;
  }
  const reps = steps.filter((t) => paceIn(t) && milesIn(t) && !/^\d+\s*[x×]/i.test(t)).reduce((a, t) => a + timesOf(t).n, 0);
  let mins = 0, byDistance = false, extra = '';
  for (const t of steps) {
    const rp = t.match(/^(\d+)\s*[x×]\s*(.+)$/i);
    if (rp) {
      const [work, rec] = rp[2].split(RECOVERY_SPLIT);
      const wm = stepMinutes(work), rm = rec ? stepMinutes(rec) || 0 : 0;
      if (wm !== null) mins += +rp[1] * wm + (+rp[1] - 1) * rm;
      if (milesIn(work)) byDistance = true;
      continue;
    }
    if (/\bbetween\b/i.test(t) && !paceIn(t)) { const m = stepMinutes(t); if (m) mins += m * Math.max(reps - 1, 0); continue; }
    const tm = timesOf(t);
    const m = stepMinutes(tm.base) === null ? null : stepMinutes(tm.base) * tm.n;
    if (m === null) {
      if (/cool[- ]?down/i.test(t)) extra = 'cool-down';
      else if (/warm[- ]?up/i.test(t)) extra = extra || 'warm-up';
      continue; // gels, drills and other notes take no time of their own
    }
    if (milesIn(t) && !/\bmin\b/i.test(t)) byDistance = true;
    mins += m;
  }
  if (!mins) return null;
  return byDistance ? { mins, byDistance, extra } : { miles: plannedMiles(d) || mins / easyPace(), mins, byDistance, extra };
}
function estimateHtml(d) {
  const e = estimate(d);
  if (!e) return '';
  const fmtMins = (m) => { m = Math.round(m / 5) * 5; return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60 ? String(m % 60).padStart(2, '0') + ' min' : ''}`.trim() : `${m} min`; };
  const text = e.byDistance ? `About ${fmtMins(e.mins)}${e.extra ? ' plus ' + e.extra : ''}` : `About ${r1(e.miles)} mi`;
  return `<div class="estimate"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13" r="8" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 9v4l2.5 2M9.5 3h5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>${esc(text)}</div>`;
}

// ---------- heart rate per step ----------
// A step's heart-rate target: "at HR a to b", "(HR about a to b)", "HR below N", "HR about N".
function hrTarget(t) {
  let m = t.match(/\bHR\s*(?:of\s*|about\s*|around\s*)?(\d{2,3})\s*(?:to|-|–)\s*(\d{2,3})/i);
  if (m) return { lo: +m[1], hi: +m[2], label: `${m[1]}–${m[2]}` };
  m = t.match(/\bHR\s*(?:is\s*|stays?\s*)?(?:below|under)\s*(\d{2,3})/i);
  if (m) return { lo: 0, hi: +m[1], label: `under ${m[1]}` };
  m = t.match(/\bHR\s*(?:is\s*)?(?:above|over)\s*(\d{2,3})/i);
  if (m) return { lo: +m[1], hi: 999, label: `over ${m[1]}` };
  m = t.match(/\bHR\s*(?:about|around|~)\s*(\d{2,3})\b/i);
  if (m) return { lo: +m[1] - 5, hi: +m[1] + 5, label: `~${m[1]}` };
  return null;
}
// The step's text without its heart-rate phrase, when that phrase is just a target ("at HR a to b").
function withoutHr(h) {
  return h.replace(/\s*\((?:HR|heart rate)[^)]*\)/i, '').replace(/\s*(?:,\s*|\bat\s+|\bwith\s+)(?:HR|heart rate)\s*(?:of\s*|about\s*)?\d{2,3}\s*(?:to|-|–)\s*\d{2,3}(?:\s*bpm)?/i, '').trim();
}
// Actual heart rate in a step-by-step log line: "N mi in m:ss, HR N" (or "avg HR N", "N bpm").
function hrActual(t) {
  const m = t.match(/\b(?:avg\.?\s*|average\s*)?HR\s*(?:of\s*|avg\s*)?(\d{2,3})(?!\s*(?:to|-|–)\s*\d)/i) || t.match(/\b(?:avg|average)\s*(?:HR\s*)?(\d{2,3})\b/i) || t.match(/\b(\d{2,3})\s*bpm\b/i);
  return m ? +m[1] : 0;
}
// The low-to-high heart rate during a logged step: "HR avg, range low to high" or "HR avg (low-high)".
function hrRange(t) {
  const m = t.match(/\brange\s*(?:of\s*)?(\d{2,3})\s*(?:to|-|–)\s*(\d{2,3})/i) || t.match(/\(\s*(\d{2,3})\s*(?:to|-|–)\s*(\d{2,3})\s*\)/) || t.match(/\bHR\s*(\d{2,3})\s*(?:to|-|–)\s*(\d{2,3})/i);
  return m ? `${m[1]}–${m[2]}` : '';
}
const heart = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.5s-7.5-4.6-7.5-10.1A4.2 4.2 0 0 1 12 7.6a4.2 4.2 0 0 1 7.5 2.8c0 5.5-7.5 10.1-7.5 10.1z" fill="currentColor"/></svg>';
// Did the step go as planned in amount? (the same miles, or the same minutes, as planned)
function sameAmount(planT, actT) {
  const pm = milesIn(planT), am = milesIn(actT);
  if (pm && am) return Math.abs(pm - am) < 0.05;
  const pn = minutesIn(planT), an = minutesIn(actT);
  return !!(pn && an && pn === an);
}
// One step. Upcoming: its heart-rate target as a chip. Finished (with a step log): the average heart
// rate as the chip (green in range, amber out), the result only when it differs from the plan, and a
// tap to see the target and the full result.
function stepRow(h, e, actualHtml) {
  const t = txt(h), target = hrTarget(t);
  const shown = target ? withoutHr(h) : h;
  const targetChip = target && shown !== h ? `<span class="hr" title="Heart-rate target">${heart}${esc(target.label)}</span>` : '';
  if (actualHtml === undefined) {
    return `<li><i class="e-${e}" title="${EFFORT_LABEL[e]}"></i><div class="step"><div class="plan-line"><span>${shown}</span>${targetChip}</div></div></li>`;
  }
  const at = txt(actualHtml), a = hrActual(at);
  const ok = target && a ? a >= target.lo && a <= target.hi : null;
  const range = hrRange(at);
  const aText = (a ? actualHtml.replace(/\s*,?\s*range\s*(?:of\s*)?\d{2,3}\s*(?:to|-|–)\s*\d{2,3}/i, '').replace(/\s*\(\s*\d{2,3}\s*(?:to|-|–)\s*\d{2,3}\s*\)/, '').replace(/\s*,?\s*(?:avg\.?\s*|average\s*)?HR\s*(?:of\s*|avg\s*)?\d{2,3}(?!\s*(?:to|-|–)\s*\d)(?:\s*avg)?/i, '') : actualHtml).replace(/^[,;\s]+|[,;\s]+$/g, '');
  const avgChip = a ? `<span class="hr ${ok === null ? '' : ok ? 'in' : 'out'}" title="Average heart rate${ok === null ? '' : ok ? ', in the target range' : ', outside the target range'}">${heart}${a}</span>` : targetChip;
  const differs = aText && !sameAmount(t, txt(aText));
  const more = [
    range ? `<div><span>Range</span><span class="hr">${heart}${esc(range)}</span></div>` : '',
    target ? `<div><span>Target</span><span class="hr">${heart}${esc(target.label)}</span></div>` : '',
  ].join('');
  if (!more) return `<li><i class="e-${e}" title="${EFFORT_LABEL[e]}"></i><div class="step"><div class="plan-line"><span>${shown}</span>${avgChip}</div>${differs ? `<div class="actual"><span class="did">${aText}</span></div>` : ''}</div></li>`;
  return `<li class="has-actual" tabindex="0" role="button" aria-expanded="false"><i class="e-${e}" title="${EFFORT_LABEL[e]}"></i><div class="step"><div class="plan-line"><span>${shown}</span>${avgChip}</div>${more ? `<div class="step-more">${more}</div>` : ''}${differs ? `<div class="actual"><span class="did">${aText}</span></div>` : ''}</div></li>`;
}
// Tap (or Enter) on a finished step opens its target and full result.
function toggleStep(li) { const o = li.classList.toggle('open'); li.setAttribute('aria-expanded', o); }
document.addEventListener('click', (e) => { const li = e.target.closest('.steps li.has-actual'); if (li && !e.target.closest('a')) toggleStep(li); });
document.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.steps li.has-actual')) { e.preventDefault(); toggleStep(e.target); } });

function runShapeHtml(d, big, noHead) {
  const r = runShape(d.parts.plan);
  if (!r.head && !r.steps.length) return '<p class="muted">Nothing listed.</p>';
  let out = noHead ? '' : `<div class="run-head${big ? ' big' : ''}">${r.head}</div>${estimateHtml(d)}`;
  if (r.steps.length >= 2 && d.kind !== 'rest') {
    const total = r.pieces.reduce((a, x) => a + x.a, 0) || 1;
    out += `<div class="shape" aria-hidden="true">${r.pieces.map((x) => `<i class="e-${x.e}" style="flex-grow:${(x.a / total * 100).toFixed(2)}"></i>`).join('')}</div>`;
  }
  // Finished runs with a step-by-step log ("Steps:" bullets, in order) show each step's result under it.
  const log = d.done ? d.parts.actual.map((x) => x.html) : [];
  if (r.steps.length) out += `<ol class="steps${log.length ? ' with-actual' : ''}">${r.steps.map((h, i) => stepRow(h, r.efforts[i], log.length ? (log[i] ?? '') : undefined)).join('')}</ol>`;
  if (log.length > r.steps.length) out += `<ul class="notes extra-log">${log.slice(r.steps.length).map((h) => `<li>${h}</li>`).join('')}</ul>`;
  if (r.notes.length) out += `<div class="run-notes">${r.notes.map((h) => `<p>${h}</p>`).join('')}</div>`;
  return out;
}

// ---------- what you did, and the review ----------
// Splits text into sentences (not at decimals or times).
function sentences(html) {
  return html.split(/(?<=[.!?])\s+(?=[A-Z(“"])/).map((x) => x.trim()).filter(Boolean);
}
// Pulls the numbers out of a run report's first sentence: distance, time, heart rate, pace.
const SPLITS = /^\s*((?:\d{1,2}:\d\d(?:\s*\([^)]*\))?\s*,\s*){2,}(?:and\s+)?\d{1,2}:\d\d(?:\s*\([^)]*\))?)\s*[,;:]?\s*/;
const SPLITS_ANY = /((?:\d{1,2}:\d\d(?:\s*\([^)]*\))?\s*(?:,\s*(?:and\s+)?|\s+and\s+)){2,}\d{1,2}:\d\d(?:\s*\([^)]*\))?)/;
function runStats(t) {
  const st = [];
  // Splits: "m:ss, m:ss, m:ss" or "m:ss (N mi), m:ss (N), ..." at the start.
  // ...or anywhere in the sentence ("ladder of a, b and c mi at m:ss, m:ss and m:ss").
  const splits = t.match(SPLITS) || t.match(SPLITS_ANY);
  if (splits) t = t.replace(splits[0], ' ');
  const dist = t.match(/(\d+(?:\.\d+)?)\s*(mi|miles|km)\b/i);
  const time = t.match(/\b(\d{1,2}:\d\d:\d\d)\b/) || t.match(/\bin\s+(\d+(?::\d\d)?)\s*min\b/i);
  const pace = t.match(/\b(\d{1,2}:\d\d)\s*(?:\/\s*mi|per mile|min\/mi|running pace|pace|average)\b/i);
  const hr = t.match(/\bHR\s*(?:of\s*|about\s*)?(\d{2,3}(?:\s*(?:to|-|–)\s*\d{2,3})?)/i) || t.match(/(?<!(?:to|-|–)\s*)\b(\d{2,3})\s*bpm\b/i);
  const peak = t.match(/\b(?:peak(?:ed)?|max(?:imum)?)\s*(?:HR|heart rate)?\s*(?:of|at)?\s*(\d{2,3})\b/i) || t.match(/\b(?:HR|heart rate)\s*peak(?:ed|ing)?\s*(?:at)?\s*(\d{2,3})\b/i);
  // On split days a distance is usually a rep length, so only an explicit total counts.
  const total = t.match(/(\d+(?:\.\d+)?)\s*(?:mi|miles)\s*(?:total|in all|overall)\b/i) || t.match(/\btotal(?:\s*of)?\s*(\d+(?:\.\d+)?)\s*(?:mi|miles)\b/i);
  if (splits && total) st.push(['Distance', total[1], 'mi']);
  if (dist && !splits) st.push(['Distance', dist[1], dist[2].toLowerCase().startsWith('k') ? 'km' : 'mi']);
  if (time && (!splits || /^in\b/i.test(time[0]))) st.push(['Time', time[1], time[1].split(':').length === 3 ? '' : 'min']);
  if (pace && !splits) st.push(['Pace', pace[1], '/mi']);
  // Average and peak both show when both are written ("avg HR N, peak N").
  if (hr) st.push(['HR', hr[1].replace(/\s*(to|-|–)\s*/, '–'), 'bpm']);
  if (peak) st.push(['Peak HR', peak[1], 'bpm']);
  return { st, splits: splits ? splits[1].split(/\s*,\s*(?:and\s+)?|\s+and\s+/).map((x) => x.replace(/\s*\((.*)\)/, ' · $1')) : [], matched: [splits && total ? total : dist, time, pace, hr, peak, splits].filter(Boolean).map((m) => m[0]) };
}
// mode: 'tiles' (just the numbers), 'notes' (just the notes) or full.
function doneHtml(d, mode) {
  const items = d.parts.done;
  if (!items.length) return '';
  let out = '', notes = [];
  if (!d.missed) {
    const first = sentences(items[0].html);
    const r = runStats(txt(first[0] || ''));
    if (r.st.length || r.splits.length) {
      const pm = plannedMinutes(d);
      if (r.st.length) out += `<div class="stats">${r.st.map(([k, v, u]) => `<div class="stat${v.length > 5 ? ' long' : ''}"><b>${esc(v)}<small>${u}</small></b><span>${k}</span>${k === 'Time' && pm ? `<em>plan ${Math.round(pm)}</em>` : ''}</div>`).join('')}</div>`;
      if (r.splits.length) out += `<div class="splits"><span>Splits</span>${r.splits.map((x) => `<b>${esc(x)}</b>`).join('')}</div>`;
      // Drop the first sentence if it was only numbers (the tiles show them now).
      let left = txt(first[0]);
      for (const m of r.matched) left = left.replace(m, '');
      left = left.replace(/\b(in|at|about|with|and|rests?|running|pace|average|avg|HR|on|of)\b|[(),.;:–-]/gi, '').trim();
      // With splits, keep what follows them ("with m:ss rests, ...") as its own note.
      if (r.splits.length) {
        const after = first[0].replace(SPLITS, '');
        first[0] = after ? after[0].toUpperCase() + after.slice(1) : '';
        left = txt(first[0]).replace(/[(),.;:–-]/g, '').trim();
      }
      notes = (left.length > 14 ? first : first.slice(1)).concat(items.slice(1).flatMap((x) => x.bullet ? [x.html] : sentences(x.html)));
    }
  }
  if (!out) notes = items.flatMap((x) => x.bullet ? [x.html] : sentences(x.html));
  if (mode === 'tiles') {
    if (d.missed) return `<p class="missed-line">${notes[0] || 'Skipped'}</p>`;
    return out ? `<div class="p-done tiles-only">${out}</div>` : '';
  }
  if (mode === 'notes') {
    if (d.missed) notes = notes.slice(1);
    if (!notes.length) return '';
    out = '';
  }
  if (notes.length) out += notes.length > 1 ? `<ul class="notes">${notes.map((h) => `<li>${h}</li>`).join('')}</ul>` : `<p>${notes[0]}</p>`;
  return `<div class="part p-done${d.missed ? ' missed' : ''}"><h4>${d.missed ? 'Skipped' : 'What you did'}</h4>${out}</div>`;
}
// mode: 'lead' (just the verdict), 'rest' (the points after it) or full.
function reviewHtml(d, mode) {
  const items = d.parts.review;
  if (!items.length) return '';
  const all = items.flatMap((x) => x.bullet ? [{ h: x.html, b: true }] : sentences(x.html).map((h) => ({ h })));
  const [lead, ...rest] = all;
  if (mode === 'lead') return `<p class="verdict compact-verdict">${lead.h}</p>`;
  if (mode === 'rest') return rest.length ? `<div class="part p-review"><h4>Review</h4><ul class="notes">${rest.map((x) => `<li>${x.h}</li>`).join('')}</ul></div>` : '';
  return `<div class="part p-review"><h4>Review</h4><p class="verdict">${lead.h}</p>${rest.length ? `<ul class="notes">${rest.map((x) => `<li>${x.h}</li>`).join('')}</ul>` : ''}</div>`;
}
const RATING = [[/^(great|excellent|strong|perfect|awesome|crushed)/i, 'great'], [/^(good|solid|nice|fine)/i, 'good'], [/^(ok|okay|mixed|average|fair)/i, 'ok'], [/^(tough|rough|hard|poor|bad|struggle)/i, 'tough']];
function ratingPill(d) { return ratingBadge(d.parts.rating.map((x) => txt(x.html)).join(' ')); }
function ratingBadge(t) {
  t = (t || '').trim();
  if (!t) return '';
  const k = (RATING.find(([re]) => re.test(t)) || [, 'ok'])[1];
  return `<span class="rating r-${k}">${esc(t.split(/[.,;(]/)[0].slice(0, 20))}</span>`;
}

// One day, with everything the doc says about it. Days that haven't happened
// show how to get ready; finished days show the plan next to what happened,
// then the review.
const PART_TITLE = { mind: 'Keep in mind', before: 'Before', during: 'During', after: 'After', done: 'What you did', review: 'Review' };
function paraList(items) {
  let out = '', ul = '';
  for (const x of items) {
    if (x.bullet) { ul += `<li>${x.html}</li>`; continue; }
    if (ul) { out += `<ul>${ul}</ul>`; ul = ''; }
    out += `<p>${x.html}</p>`;
  }
  return out + (ul ? `<ul>${ul}</ul>` : '');
}
function dayCard(d, opts = {}) {
  const t = today();
  const isToday = d.date && dayKey(d.date) === dayKey(t);
  const past = d.date && d.date < t && !isToday;
  const cls = ['day', 'k-' + d.kind];
  if (isToday) cls.push('is-today');
  if (d.done) cls.push('is-done');
  if (d.missed) cls.push('is-missed');
  const p = d.parts;
  const section = (key, extra = '') => p[key].length ? `<div class="part p-${key}${extra}"><h4>${PART_TITLE[key]}</h4>${paraList(p[key])}</div>` : '';
  let body = `<div class="part p-plan">${d.done || past ? '<h4>Planned</h4>' : ''}<div class="workout">${runShapeHtml(d, opts.big)}</div></div>`;
  if (d.done) {
    body += doneHtml(d) + reviewHtml(d);
  } else if (!past) {
    body += section('mind') + section('before') + section('during') + section('after');
  } else body += reviewHtml(d);
  const status = d.missed ? '<span class="status missed">Skipped</span>' : d.done ? '<span class="status ok">✓ Done</span>' : '';
  const head = `<div class="day-head"><div class="day-when">${d.date ? `<span class="dow">${DAY_NAMES[d.date.getDay()]}</span><span class="dt">${MONTHS[d.date.getMonth()]} ${d.date.getDate()}</span>` : `<span class="dow">${esc(d.label)}</span>`}</div><div class="badges">${status}${ratingPill(d)}${kindBadge(d.kind)}</div></div>`;
  // Finished days in a week's list: just the headline, the numbers and the verdict; tap for the rest.
  if (opts.compact && past) {
    const r = runShape(p.plan);
    const more = `<div class="part p-plan"><h4>${d.done && p.actual.length ? 'Planned vs actual' : 'Planned'}</h4><div class="workout">${runShapeHtml(d, false, true)}</div></div>` + (d.done ? doneHtml(d, 'notes') + reviewHtml(d, 'rest') : reviewHtml(d)) + shoeChip(d.shoe);
    return `<details class="${cls.join(' ')} compact"><summary>${head}
      <div class="run-head">${r.head || '<span class="muted">Nothing listed</span>'}</div>
      ${d.done ? doneHtml(d, 'tiles') + reviewHtml(d, 'lead') : ''}${gymDayHtml(d)}
      <span class="more"><span class="m-open">Details</span><span class="m-close">Hide details</span></span></summary>${more}</details>`;
  }
  return `<div class="${cls.join(' ')}">
    ${head}
    ${body}${gymDayHtml(d)}
    ${shoeChip(d.shoe)}
  </div>`;
}

// The gym exercises logged on a plan day (only with the Gym tab on): name, weight, short sets, result.
function gymDayHtml(d) {
  if (!d.date || !gymOn()) return '';
  const k = isoDay(d.date);
  const list = gym.data().entries.filter((e) => e.date === k).sort((a, b) => (a.at || 0) - (b.at || 0));
  if (!list.length) return '';
  const rows = list.map((e) => {
    const bits = [e.weight != null ? fmtEntryW(e) : '', gymSetsShort(e), e.warmup ? 'warm-up' : ''].filter(Boolean).join(' · ');
    return `<li><span class="gd-main"><b>${esc(e.ex)}</b>${bits ? `<span>${esc(bits)}</span>` : ''}</span>${e.result ? gymResultChip(e.result) : ''}</li>`;
  }).join('');
  return `<div class="part p-gym"><h4>Gym</h4><ul class="gym-dayl">${rows}</ul></div>`;
}

// Upcoming: today and tomorrow, in full.
function todayView() {
  const t = today();
  const tm = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1);
  const days = allDays();
  const d = findDay(t), n = findDay(tm);
  let out = '';
  if (!days.length) return '<p class="empty">No days in the plan yet.</p>';
  if (t < days[0].date) {
    out += `<div class="card"><p class="eyebrow">Not started yet</p><h2>The plan starts ${esc(fmtDate(days[0].date))}</h2><p class="muted">${daysBetween(t, days[0].date)} days to go.</p></div>`;
  } else if (t > days[days.length - 1].date) {
    return `<div class="card"><p class="eyebrow">Plan complete</p><h2>The last day in the plan was ${esc(fmtDate(days[days.length - 1].date))}</h2><p class="muted">Ask Claude for the next block and update the doc.</p></div>`;
  }
  out += '<h3 class="section-label">Today</h3>';
  out += d ? `<div class="hero">${dayCard(d, { big: true })}</div>` : `<div class="card"><p class="muted">Nothing listed for ${esc(fmtDate(t))}.</p></div>`;
  out += '<h3 class="section-label">Tomorrow</h3>';
  out += n ? dayCard(n) : `<div class="card"><p class="muted">Nothing listed for ${esc(fmtDate(tm))}.</p></div>`;
  const w = d ? d.week : currentWeek();
  if (w) out += `<a class="btn wide" href="#/week/${w.num}">See all of Week ${w.num}</a>`;
  return out;
}

function weekStatus(w) {
  const t = today();
  if (!w.start) return '';
  if (t > w.end) return 'past';
  if (t >= w.start) return 'now';
  return 'next';
}

// A week's numbers, in miles and in time: done, still to run, planned, and how far finished
// runs came in over or under their plan.
function weekNumbers(w) {
  const t = today();
  const behindDays = w.days.filter((d) => d.done || (d.date && d.date < t));
  const aheadDays = w.days.filter((d) => d.date && d.date >= t && !d.done);
  const finished = w.days.filter((d) => d.done && !d.missed);
  const any = finished.length > 0;
  // Miles: the app's day estimates are scaled to add up to the week heading's total (they rarely agree
  // exactly, since minutes are turned into miles at the typical easy pace).
  const mi = weekMiles(w);
  const mBehind = behindDays.reduce((a, d) => a + plannedMiles(d), 0), mAhead = aheadDays.reduce((a, d) => a + plannedMiles(d), 0);
  const mPlanned = +r1(mi.planned || mBehind + mAhead), scale = mBehind + mAhead ? mPlanned / (mBehind + mAhead) : 1;
  const mDone = +r1(mi.done || 0);
  // Time: each finished run's own time, or its planned time when the report has none.
  const tBehind = behindDays.reduce((a, d) => a + plannedMinutes(d), 0), tAhead = aheadDays.reduce((a, d) => a + plannedMinutes(d), 0);
  const tDone = finished.reduce((a, d) => { const n = runNumbers(d); return a + ((n && n.mins) || plannedMinutes(d)); }, 0);
  return {
    any,
    miles: { done: mDone, toGo: +r1(mAhead * scale), planned: mPlanned, off: +r1(mDone - mBehind * scale) },
    time: { done: tDone, toGo: tAhead, planned: tBehind + tAhead, off: tDone - tBehind },
  };
}
// The week in progress: miles and time done, to go and planned, with a bar and an on-track note.
function weekProgressHtml(w, small) {
  if (weekStatus(w) !== 'now') return '';
  const { miles: m, time: tm } = weekNumbers(w);
  const pct = (v) => Math.max(0, Math.min(100, (v / Math.max(m.planned, m.done + m.toGo, 1)) * 100)).toFixed(1);
  const cell = (mv, tv, label) => `<div><b>${r1(mv)}<small>mi</small></b><em>${fmtDur(tv)}</em><span>${label}</span></div>`;
  const notes = [];
  if (Math.abs(m.off) >= 0.5) notes.push(`${r1(Math.abs(m.off))} mi ${m.off < 0 ? 'under' : 'over'}`);
  if (Math.abs(tm.off) >= 5) notes.push(`${fmtDur(Math.abs(tm.off))} ${tm.off < 0 ? 'under' : 'over'}`);
  const note = !small && notes.length ? `<p class="wp-note">On track for ${r1(m.done + m.toGo)} mi and ${fmtDur(tm.done + tm.toGo)}: ${notes.join(', ')} the plan so far.</p>` : '';
  return `<div class="wk-progress${small ? ' small' : ''}">
    <div class="wp-nums">${cell(m.done, tm.done, 'done')}${cell(m.toGo, tm.toGo, 'to go')}${cell(m.planned, tm.planned, 'planned')}</div>
    <div class="wp-bar" role="img" aria-label="${r1(m.done)} of ${r1(m.planned)} miles done, ${r1(m.toGo)} still to run"><i class="wp-done" style="width:${pct(m.done)}%"></i><i class="wp-togo" style="width:${pct(m.toGo)}%"></i></div>${note}
  </div>`;
}
// Past and coming weeks: one line with miles and time.
function weekTotalsHtml(w) {
  if (weekStatus(w) === 'now') return '';
  const { any, miles: m, time: tm } = weekNumbers(w);
  if (!m.planned && !tm.planned) return '';
  const txt2 = any
    ? `<b>${r1(m.done)}</b> of ${r1(m.planned)} mi · <b>${fmtDur(tm.done)}</b> of ${fmtDur(tm.planned)}`
    : `${r1(m.planned)} mi · about ${fmtDur(tm.planned)} planned`;
  return `<p class="wk-miles">${txt2}</p>`;
}
// The week heading's words without its mileage ("about N mi planned, N done, peak week" → "Peak week").
function summaryRest(w) {
  const parts = (w.summary || '').split(/\s*,\s*/).filter((x) => x && !/^(about\s+)?\d+(\.\d+)?\s*(mi|miles)?\s*(planned|done|completed|total|run)?$/i.test(x.trim()));
  return parts.join(', ').trim();
}
// A week's seven dots. A rest counts as done once its day has passed (rests rarely get a Done line).
function weekDots(w) {
  const t = today();
  return w.days.map((d) => `<i class="dot k-${d.kind}${d.missed ? ' missed' : d.done || (d.kind === 'rest' && d.date && d.date < t) ? ' done' : ''}" title="${esc(d.label)}${d.missed ? ': skipped' : ''}"></i>`).join('');
}
function planView() {
  let out = mileageChart(), lastGroup = null;
  for (const w of state.plan.weeks) {
    if (w.group !== lastGroup) {
      if (w.group) {
        const g = state.plan.sections.find((s) => s.title === w.group);
        out += `<h3 class="group">${esc(w.group)}</h3>`;
        if (g && g.blocks.length) out += `<details class="card note"><summary>About these weeks</summary>${renderBlocks(g.blocks)}</details>`;
      }
      lastGroup = w.group;
    }
    const st = weekStatus(w);
    const dots = weekDots(w);
    out += `<a class="card week-card ${st}" id="wk-${w.num}" href="#/week/${w.num}">
      <div class="wk-top"><span class="wk-title">Week ${w.num}</span>${st === 'now' ? '<span class="pill">This week</span>' : ''}${ratingBadge(w.rating)}</div>
      <div class="wk-range">${esc(w.range)}</div>
      ${(() => { const rest = summaryRest(w); return rest ? `<div class="muted">${esc(rest[0].toUpperCase() + rest.slice(1))}</div>` : ''; })()}
      ${st === 'now' ? weekProgressHtml(w, true) : weekTotalsHtml(w)}
      <div class="dots">${dots}</div>
    </a>`;
  }
  return out;
}

function weekView(num) {
  const ws = state.plan.weeks;
  const i = ws.findIndex((w) => w.num === num);
  if (i < 0) return '<p class="empty">That week isn’t in the plan.</p>';
  const w = ws[i];
  const mi = weekMiles(w);
  let out = `<div class="week-head">${w.group ? `<p class="eyebrow">${esc(w.group)}</p>` : ''}<h2>${esc(w.range)}</h2>${weekTotalsHtml(w)}${weekProgressHtml(w)}<div class="dots">${weekDots(w)}</div>${(() => { const rest = summaryRest(w); return rest ? `<p class="muted">${esc(rest[0].toUpperCase() + rest.slice(1))}</p>` : ''; })()}</div>`;
  if (w.recap.length || w.rating) {
    const [lead, ...rest] = w.recap.flatMap((x) => x.bullet ? [{ h: x.html, b: true }] : sentences(x.html).map((h) => ({ h })));
    out += `<div class="card recap"><div class="recap-head"><h3>How the week went</h3>${ratingBadge(w.rating)}</div>${lead ? `<p class="verdict">${lead.h}</p>` : ''}${rest.length ? `<ul class="notes">${rest.map((x) => `<li>${x.h}</li>`).join('')}</ul>` : ''}</div>`;
  }
  out += w.days.map((d) => dayCard(d, { compact: true })).join('');
  if (w.extra.length) out += `<div class="card">${renderBlocks(w.extra)}</div>`;
  out += '<div class="row-btns">';
  out += i > 0 ? `<a class="btn ghost" href="#/week/${ws[i - 1].num}">‹ Week ${ws[i - 1].num}</a>` : '<span></span>';
  out += i < ws.length - 1 ? `<a class="btn ghost" href="#/week/${ws[i + 1].num}">Week ${ws[i + 1].num} ›</a>` : '<span></span>';
  return out + '</div>';
}

function renderBlocks(blocks) {
  return blocks.map((b) => {
    if (b.type === 'h') return `<h4>${esc(b.text)}</h4>`;
    if (b.type === 'p') return `<p>${b.html}</p>`;
    if (b.type === 'list') { const t = b.ordered ? 'ol' : 'ul'; return `<${t}>${b.items.map((x) => `<li>${x}</li>`).join('')}</${t}>`; }
    if (b.type === 'table') {
      const [head, ...rows] = b.rows;
      return `<div class="table-wrap"><table><thead><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    }
    return '';
  }).join('');
}

// Guide: just the short sections. Everything else in the doc stays there for
// Claude's own use and isn't shown.
const GUIDE = [/^(summary|overview|in short|breakdown)\b/i, /^highlights?\b/i, /^goals?\b/i];
function guideView() {
  const secs = state.plan.sections.filter((s) => !s.isWeek && !s.isGroup);
  const body = (s) => renderBlocks(s.blocks) + secs.filter((x) => x.parent === s).map((x) => `<h4>${esc(x.title)}</h4>${renderBlocks(x.blocks)}`).join('');
  let out = '';
  GUIDE.forEach((re, gi) => {
    if (gi === 2) out += progressChart(); // between Highlights and Goals
    const s = secs.find((x) => re.test(x.title));
    if (!s) return;
    if (gi === 0) out += `<div class="card guide g-summary"><h2>${esc(s.title)}</h2>${glanceHtml()}<div class="guide-body">${body(s)}</div></div>`;
    else if (gi === 1) out += `<div class="card guide g-highlights"><h2>${esc(s.title)}</h2>${highlightsHtml(s) || `<div class="guide-body">${body(s)}</div>`}</div>`;
    else out += `<div class="card guide g-goals"><h2>${esc(s.title)}</h2>${goalsHtml(s) || `<div class="guide-body">${body(s)}</div>`}</div>`;
  });
  return out.trim() ? out : '<div class="card"><p class="muted">Nothing here yet. The Guide shows the doc’s <b>Summary</b>, <b>Highlights</b> and <b>Goals and odds</b> sections.</p></div>';
}
// At a glance (worked out by the app): next race, which week, miles and runs done.
function glanceHtml() {
  const t = today(), days = allDays();
  const race = days.find((d) => d.kind === 'race' && d.date >= t);
  const ws = state.plan.weeks, cur = currentWeek();
  const fin = days.filter((d) => d.done && !d.missed);
  const miles = ws.reduce((a, w) => a + (weekMiles(w).done || 0), 0);
  const tiles = [];
  if (race) {
    const n = daysBetween(t, race.date), name = headlineOf(race).split(/[,:(]/)[0].trim();
    tiles.push(`<div class="gl gl-race"><b>${n === 0 ? 'Today' : n}</b><span>${n === 0 ? '' : n === 1 ? 'day to ' : 'days to '}${esc(name)}</span></div>`);
  }
  if (cur && cur.num > 0) tiles.push(`<div class="gl gl-week"><b>${cur.num}<small>/${ws.filter((w) => w.num > 0).length}</small></b><span>week of the plan</span></div>`);
  if (fin.length) tiles.push(`<div class="gl gl-miles"><b>${r1(miles)}</b><span>miles in ${fin.length} runs</span></div>`);
  return tiles.length ? `<div class="glance">${tiles.join('')}</div>` : '';
}
// Highlights: each bullet as a small card with an icon picked from its topic, its label in bold
// ("Label: the rest") and numbers made to stand out.
const HL_TOPICS = [
  ['race', /\b(race|5k|10k|half|marathon|pr)\b/i, '<path d="M5 21V4h11l-2 4 2 4H5" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>'],
  ['workout', /\b(ladder|tempo|interval|rep|progression|fartlek|hill|cruise|speed)\b/i, '<path d="M13 2 4 14h7l-1 8 9-12h-7z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>'],
  ['heart', /\b(hr|bpm|heart|pace)\b/i, '<path d="M12 20.5s-7.5-4.6-7.5-10.1A4.2 4.2 0 0 1 12 7.6a4.2 4.2 0 0 1 7.5 2.8c0 5.5-7.5 10.1-7.5 10.1z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>'],
  ['long', /\b(long run|longest|long)\b/i, '<path d="M4 19c4 0 4-6 8-6s4 6 8 6M4 11c4 0 4-6 8-6s4 6 8 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>'],
  ['shoe', /\b(shoes?|sneakers?|trainers?|brooks|asics|saucony|adidas|nike|hoka|new balance|on running|puma|mizuno)\b/i, '<path d="M3 16.5h16.5a1.5 1.5 0 0 0 1.5-1.5c0-1.7-1.6-2.4-3.4-2.9l-3.8-1-2.3-3.6H8.4L7.8 10 5 9.5 3 13zM3 16.5V19h18v-2.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>'],
  ['fitness', /\b(vo2|garmin|fitness|threshold|watch)\b/i, '<path d="M4 18 9 12l4 3 7-9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'],
];
function emphasizeNumbers(h) {
  // Only outside tags: times, decimals and whole numbers (with a unit when there is one).
  return h.split(/(<[^>]+>)/).map((part) => part.startsWith('<') ? part
    : part.replace(/(\d{1,2}:\d\d(?:\s*(?:to|–|-)\s*\d{1,2}:\d\d)?|\d+(?:\.\d+)?(?:\s*(?:to|–|-)\s*\d+(?:\.\d+)?)?\s*(?:mi|miles|min|bpm|%|k)?\b)/gi, (m) => /\d/.test(m) ? `<b class="num">${m.trim()}</b>${/\s$/.test(m) ? ' ' : ''}` : m)).join('');
}
function highlightsHtml(s) {
  const items = s.blocks.filter((b) => b.type === 'list').flatMap((b) => b.items);
  if (!items.length) return '';
  const extra = s.blocks.filter((b) => b.type !== 'list');
  return `<ul class="hl">${items.map((h) => {
    const t = txt(h), m = h.match(/^(.{2,60}?):\s*(.*)$/s);
    const [key, , icon] = HL_TOPICS.find(([, re]) => re.test(m ? txt(m[1]) : t)) || HL_TOPICS.find(([, re]) => re.test(t)) || ['other', null, '<circle cx="12" cy="12" r="4" fill="currentColor"/>'];
    return `<li class="hl-${key}"><i><svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg></i><div>${m ? `<strong>${m[1]}</strong>` : ''}<span>${emphasizeNumbers(m ? m[2] : h)}</span></div></li>`;
  }).join('')}</ul>${extra.length ? `<div class="guide-body">${renderBlocks(extra)}</div>` : ''}`;
}
// Goals and odds: a table with a chance column becomes goal cards with a bar for the chance.
function goalsHtml(s) {
  const ti = s.blocks.findIndex((b) => b.type === 'table' && b.rows.length > 1 && b.rows[0].some((c) => /chance|odds|probab|likel/i.test(txt(c))));
  if (ti < 0) return '';
  const tb = s.blocks[ti], head = tb.rows[0].map(txt);
  const ci = head.findIndex((c) => /chance|odds|probab|likel/i.test(c));
  const pct = (t) => { const n = (t.match(/\d+(?:\.\d+)?/g) || []).map(Number).filter((x) => x <= 100); return n.length ? n.reduce((a, b) => a + b, 0) / n.length : null; };
  const cards = tb.rows.slice(1).map((r) => {
    const cells = r.map(txt), chance = cells[ci] || '', p = pct(chance);
    const others = cells.map((c, k) => ({ c, k })).filter(({ k }) => k !== 0 && k !== ci);
    const [main, ...rest] = others;
    const level = p === null ? '' : p >= 70 ? 'hi' : p >= 30 ? 'mid' : 'lo';
    return `<div class="goal ${level}">
      <div class="goal-top"><span class="goal-badge">${esc(cells[0])}</span><div class="goal-main">${main ? `<b>${esc(main.c)}</b>` : ''}${rest.map(({ c }) => `<span>${esc(c)}</span>`).join('')}</div></div>
      ${chance ? `<div class="goal-chance"><span>${esc(chance)}</span><div class="goal-bar"><i style="width:${p === null ? 0 : Math.max(3, Math.min(100, p))}%"></i></div></div>` : ''}
    </div>`;
  }).join('');
  // Anything after the table (like when the odds get updated) stays in the doc and isn't shown.
  const before = s.blocks.slice(0, ti);
  return `${before.length ? `<div class="guide-body">${renderBlocks(before)}</div>` : ''}<div class="goals">${cards}</div>`;
}

// ---------- charts ----------
// Miles in a piece of text ("N mi", "N miles", "N km").
function milesIn(t) {
  t = t || '';
  const m = t.match(/(\d+(?:\.\d+)?)\s*(mi\b|miles?|km\b|k\b)/i);
  if (m) return +m[1] * (/^k/i.test(m[2]) ? 0.621 : 1);
  if (/\bhalf(?:[- ]marathon)?\b/i.test(t) && /\b(race|half marathon|half\b)/i.test(t) && !/\b(first|second|lower|upper) half\b/i.test(t)) return 13.1;
  if (/\bmarathon\b/i.test(t)) return 26.2;
  return 0;
}
function minutesIn(t) { const m = (t || '').match(/(\d+)\s*(?:to\s*\d+\s*)?min\b/i); return m ? +m[1] : 0; }
// Your typical easy pace (minutes per mile), to turn "N min" into miles.
function easyPace() {
  if (state.plan._pace) return state.plan._pace;
  const ps = allDays().filter((d) => d.kind === 'easy' || d.kind === 'long').map(runNumbers).filter((n) => n && n.pace > 6 && n.pace < 20).map((n) => n.pace).sort((a, b) => a - b);
  return (state.plan._pace = ps.length ? ps[Math.floor(ps.length / 2)] : 12);
}
function headlineOf(d) { return txt((d.parts.plan.find((x) => !x.bullet) || { html: '' }).html); }
// A finished run's numbers: from the start of its Done line, with pace worked out
// from distance and time when it isn't given.
function runNumbers(d) {
  if (!d.done || d.missed || !d.parts.done.length) return null;
  const first = sentences(d.parts.done[0].html)[0] || '';
  const r = runStats(txt(first));
  const get = (k) => (r.st.find((x) => x[0] === k) || [])[1];
  let miles = get('Distance') ? +get('Distance') : 0;
  if (miles && r.st.find((x) => x[0] === 'Distance')[2] === 'km') miles *= 0.621;
  const tm = get('Time');
  const mins = tm ? (tm.includes(':') ? tm.split(':').reduce((a, x) => a * 60 + +x, 0) / (tm.split(':').length === 3 ? 60 : 1) : +tm) : 0;
  const p = get('Pace');
  const pace = p ? +p.split(':')[0] + p.split(':')[1] / 60 : (miles && mins ? mins / miles : 0);
  // The average heart rate, from the first sentence or, failing that, anywhere in the Done notes.
  let hrv = get('HR');
  if (!hrv) { const all = runStats(d.parts.done.map((x) => txt(x.html)).join(' ')); hrv = (all.st.find((x) => x[0] === 'HR') || [])[1]; }
  const hr = hrv ? parseInt(hrv, 10) : 0;
  return { miles, mins, pace, hr };
}
// A day's planned miles: the steps added up (repeats counted), or the headline's distance.
function plannedMiles(d) {
  if (d.kind === 'rest') return 0;
  let sum = 0;
  for (const x of d.parts.plan.filter((p) => p.bullet)) {
    const t = txt(x.html), rep = t.match(/^(\d+)\s*[x×]\s*(.+)$/i);
    sum += rep ? +rep[1] * milesIn(rep[2].split(RECOVERY_SPLIT)[0]) : milesIn(t.split(RECOVERY_SPLIT)[0]);
  }
  const head = headlineOf(d);
  const miles = Math.max(sum, milesIn(head.replace(/^[^,]*:\s*[\d.,\sand]+mi\b/i, '')));
  if (miles) return miles;
  // Only minutes given: estimate with the typical easy pace.
  let mins = 0;
  for (const x of d.parts.plan.filter((p) => p.bullet)) mins += minutesIn(txt(x.html));
  return (mins || minutesIn(head)) / easyPace();
}
function weekMiles(w) {
  const sm = (w.summary || '').match(/(\d+(?:\.\d+)?)\s*mi\b/i); // only an explicit "about 27 mi"
  const planned = sm ? +sm[1] : w.days.reduce((a, d) => a + plannedMiles(d), 0);
  let done = 0, any = false;
  for (const d of w.days) {
    if (!d.done || d.missed) continue;
    any = true;
    const n = runNumbers(d);
    done += (n && n.miles) || plannedMiles(d); // splits-only reports: count the planned distance
  }
  return { planned, done: any ? done : null };
}
const fmtPace = (v) => { const m = Math.floor(v), s = Math.round((v - m) * 60); return s === 60 ? `${m + 1}:00` : `${m}:${String(s).padStart(2, '0')}`; };
const r1 = (v) => (Math.round(v * 10) / 10).toString();
function niceMax(v) { const steps = [5, 10, 15, 20, 25, 30, 40, 50, 60, 80, 100]; return steps.find((x) => x >= v) || Math.ceil(v / 50) * 50; }

// A race's short name for the chart: 5K, 10K, Half, Marathon (or Race).
function raceShort(d) {
  const t = headlineOf(d);
  if (/\bhalf\b/i.test(t)) return 'Half';
  if (/\bmarathon\b/i.test(t)) return 'Full';
  const m = t.match(/\b(\d{1,2})\s*k\b/i);
  return m ? m[1] + 'K' : 'Race';
}
function mileageChart() {
  const ws = state.plan.weeks;
  const data = ws.map((w) => ({ w, ...weekMiles(w) }));
  if (data.filter((x) => x.planned).length < 2) return '';
  const W = 360, H = 162, L = 26, B = 18, T = 24, n = data.length; // room at the top for race flags
  const max = niceMax(Math.max(...data.map((x) => Math.max(x.planned, x.done || 0))));
  const slot = (W - L) / n, bw = Math.min(16, slot - 2);
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const bar = (x, v, cls) => {
    if (!v) return '';
    const top = y(v), h = H - B - top, r = Math.min(4, h);
    return `<path class="${cls}" d="M${x},${H - B}V${top + r}q0,-${r} ${r},-${r}h${bw - 2 * r}q${r},0 ${r},${r}V${H - B}z"/>`;
  };
  const cur = currentWeek();
  let g = '';
  for (const v of [0, max / 2, max]) g += `<line class="grid" x1="${L}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text class="ax" x="${L - 5}" y="${y(v) + 3.5}" text-anchor="end">${r1(v)}</text>`;
  data.forEach((x, i) => {
    const bx = L + i * slot + (slot - bw) / 2;
    const race = x.w.days.find((d) => d.kind === 'race');
    const tip = `Week ${x.w.num} · ${x.planned ? r1(x.planned) + ' mi planned' : 'no total planned'}${x.done !== null ? ' · ' + r1(x.done) + ' mi done' : ''}${race ? ' · ' + headlineOf(race).split(/[,:(]/)[0].trim() : ''}`;
    g += `<g class="hit" data-tip="${esc(tip)}" data-week="${x.w.num}"><rect x="${L + i * slot}" y="0" width="${slot}" height="${H}" fill="transparent"/>`;
    g += bar(bx, x.planned, 'b-plan') + bar(bx, x.done, 'b-done');
    // Race weeks: a small gold flag above the bar with a short label (5K, 10K, Half, ...).
    const races = x.w.days.filter((d) => d.kind === 'race');
    if (races.length) {
      const top = y(Math.max(x.planned, x.done || 0)) - 3, cx = bx + bw / 2;
      g += `<g class="race-flag"><path d="M${cx - 1.5},${top}V${top - 12}l7,2.5-7,2.5" /><text x="${cx}" y="${top - 15}" text-anchor="middle">${esc(raceShort(races[0]))}</text></g>`;
    }
    g += `<text class="ax${x.w === cur ? ' cur' : ''}" x="${bx + bw / 2}" y="${H - 5}" text-anchor="middle">${x.w.num}</text></g>`;
  });
  const lastDone = [...data].reverse().find((x) => x.done !== null);
  const head = lastDone ? `Week ${lastDone.w.num}: ${r1(lastDone.done)} of ${r1(lastDone.planned)} mi` : 'Planned miles per week';
  return `<div class="card chart">
    <div class="chart-head"><h3>Weekly miles</h3><div class="legend"><span><i class="sw b-plan"></i>Planned</span><span><i class="sw b-done"></i>Done</span><span><svg class="sw-flag" viewBox="0 0 12 14" aria-hidden="true"><path d="M2,13V1l8,3-8,3"/></svg>Race</span></div></div>
    <p class="readout muted">${esc(head)}. Tap a bar for details.</p>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Planned and done miles for each week">${g}</svg>
  </div>`;
}

// A run done (or planned) on a treadmill: the word appears in its plan or its Done line.
function isTreadmill(d) {
  return /\btread(mill)?\b/i.test([...d.parts.plan, ...d.parts.done].map((x) => txt(x.html)).join(' '));
}
// Easy-run pace and heart rate over time: two small charts sharing the same dates.
function progressChart() {
  // Recovery runs are slow on purpose, and treadmill runs aren't comparable, so both are left out.
  const pts = allDays().filter((d) => (d.kind === 'easy' || d.kind === 'long') && d.date <= today() && !/recovery/i.test(headlineOf(d)) && !isTreadmill(d))
    .map((d) => ({ d, n: runNumbers(d) })).filter((x) => x.n && (x.n.pace || x.n.hr));
  const pace = pts.filter((x) => x.n.pace > 4 && x.n.pace < 25), hr = pts.filter((x) => x.n.hr);
  if (pace.length < 3 && hr.length < 3) return '';
  const t0 = pts[0].d.date, t1 = pts[pts.length - 1].d.date;
  const span = Math.max(1, t1 - t0);
  const W = 360, H = 120, L = 34, R = 10, T = 12, B = 18;
  const x = (dt) => L + (W - L - R) * ((dt - t0) / span);
  function chart(list, val, fmt, invert, label, unit, minSpan) {
    if (list.length < 3) return '';
    const vs = list.map(val);
    let lo = Math.min(...vs), hi = Math.max(...vs);
    if (hi - lo < minSpan) { const mid = (hi + lo) / 2; lo = mid - minSpan / 2; hi = mid + minSpan / 2; } // keep small changes looking small
    const pad = (hi - lo) * 0.2 || 1; lo -= pad; hi += pad;
    const y = (v) => T + (H - T - B) * (invert ? (v - lo) / (hi - lo) : 1 - (v - lo) / (hi - lo));
    let g = '';
    // Round tick values inside the range: the smallest step that gives at most 3.
    const step = [0.25, 0.5, 1, 2, 5, 10, 20, 50].find((st) => Math.floor(hi / st) - Math.ceil(lo / st) + 1 <= 3) || 100;
    const ticks = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) ticks.push(v);
    for (const v of ticks) g += `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="ax" x="${L - 5}" y="${y(v) + 3.5}" text-anchor="end">${fmt(v)}</text>`;
    g += `<text class="ax" x="${L}" y="${H - 4}">${esc(fmtDate(t0).slice(4))}</text><text class="ax" x="${W - R}" y="${H - 4}" text-anchor="end">${esc(fmtDate(t1).slice(4))}</text>`;
    g += `<polyline class="ln" points="${list.map((p) => `${x(p.d.date).toFixed(1)},${y(val(p)).toFixed(1)}`).join(' ')}"/>`;
    list.forEach((p, i) => {
      const cx = x(p.d.date), cy = y(val(p));
      const tip = `${fmtDate(p.d.date)} · ${fmt(val(p))} ${unit}`;
      g += `<g class="hit" data-tip="${esc(tip)}" data-week="${p.d.week.num}"><circle cx="${cx}" cy="${cy}" r="22" fill="transparent"/><circle class="pt${i === list.length - 1 ? ' last' : ''}" cx="${cx}" cy="${cy}" r="4"/></g>`;
    });
    const last = list[list.length - 1], first = list[0];
    return `<div class="sub"><p class="sub-head"><b>${label}</b> <span class="muted">${fmt(val(first))} → ${fmt(val(last))} ${unit}</span></p>
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)} over time">${g}</svg></div>`;
  }
  return `<div class="card chart">
    <div class="chart-head"><h3>Progress</h3></div>
    <p class="readout muted">Easy and long runs outdoors. Tap a dot for details.</p>
    ${chart(pace, (p) => p.n.pace, fmtPace, true, 'Pace', 'per mi', 1.5)}
    ${chart(hr, (p) => p.n.hr, (v) => String(Math.round(v)), false, 'Average heart rate', 'bpm', 25)}
  </div>`;
}
// Tapping a bar or dot shows its numbers; tapping the same one again opens its week.
document.addEventListener('click', (e) => {
  const h = e.target.closest('.chart .hit');
  if (!h) return;
  const card = h.closest('.chart');
  if (h.classList.contains('on')) { location.hash = '#/week/' + h.dataset.week; return; }
  card.querySelectorAll('.hit.on').forEach((x) => x.classList.remove('on'));
  h.classList.add('on');
  card.querySelector('.readout').innerHTML = `<b>${esc(h.dataset.tip)}</b> · <a href="#/week/${h.dataset.week}">Open week</a>`;
});

// ---------- Gym (opt in: Settings → Gym) ----------
// Four days (Chest, Back, Legs, Other), each with its exercises. Tap an exercise to start
// it, then set the weight and say how it went. Saved on the phone right away and backed
// up to Firestore gym/<login id> (only that login can read or write it) when the rules
// allow and there's signal. Each entry has an id, so the phone and the backup merge
// without losing anything; deletions are remembered too.
const GYM_RESULTS = [
  { key: 'fail', label: 'Couldn’t', short: 'Couldn’t' },
  { key: 'almost', label: 'Almost', short: 'Almost' },
  { key: 'barely', label: 'Barely', short: 'Barely' },
  { key: 'easy', label: 'No Problem', short: 'No Problem' },
];
const GYM_GROUPS = [
  { key: 'chest', label: 'Chest day' },
  { key: 'back', label: 'Back day' },
  { key: 'legs', label: 'Legs day' },
  { key: 'other', label: 'Other' },
];
// [group, sets x reps, name, hidden search words]
const GYM_DEFAULTS = [
  ['chest', '4x6', 'Bench Press'], ['chest', '3x8', 'Overhead Press', ['ohp']], ['chest', '3x8', 'Tricep Extension'],
  ['chest', '4x5', 'Incline Bench'], ['chest', '3x8', 'Seated Fly'], ['chest', '3x8', 'Dumbbell Press'],
  ['back', '4x5', 'Pendlay Row'], ['back', '3x8', 'Seated Row'], ['back', '3x8', 'Curl Machine'],
  ['back', '3x8', 'Lat Pulldown'], ['back', '4x4', 'Deadlift'], ['back', '3x8', 'Assisted Pull Ups'],
  ['legs', '4x5', 'Squat'], ['legs', '3x6', 'Linear Leg Press'], ['legs', '3x8', 'Leg Extension'],
  ['legs', '3x8', 'Leg Curl'], ['legs', '3x8', 'Hip Adduction (Compress)'], ['legs', '3x8', 'Hip Abduction (Out)'], ['legs', '', 'Split Squats'], ['legs', '', 'Hip Thrusts'],
  ['other', '', 'Chin Up'], ['other', '', 'Dip Machine'],
  ['other', '', 'Bicep Curl'], ['other', '', 'Lumberjack'], ['other', '', 'Crunch Machine'],
  ['other', '3x12', 'Lateral Raises'],
].map(([group, scheme, name, tags]) => ({ group, scheme, name, tags: tags || [] }));
// Names used by the first version of the tab, so its entries land on the right exercise.
const GYM_ALIASES = { bench: 'Bench Press', ohp: 'Overhead Press', 'pendlay row': 'Pendlay Row', squat: 'Squat', deadlift: 'Deadlift', curl: 'Curl Machine', biceps: 'Bicep Curl', 'seated leg curl 312': 'Leg Curl', 'seated leg curl': 'Leg Curl' };
// How an exercise's weight is written: per side of a 45 lb bar (the total is worked out),
// per dumbbell, or the total (machines, cables). Each exercise has a default, changeable on its page.
const GYM_BAR = 45;
const GYM_WTYPES = {
  bar: { label: 'Barbell', input: 'Weight on each side', unit: 'lb a side', step: 2.5 },
  each: { label: 'Dumbbells', input: 'Weight of each dumbbell', unit: 'lb each', step: 2.5 },
  total: { label: 'Machine / total', input: 'Weight', unit: 'lb', step: 2.5 },
};
function gymDefaultWType(name) {
  const n = name.toLowerCase();
  if (/leg curl|machine|cable/.test(n)) return 'total';
  if (/^(bench press|incline bench|overhead press|squat|deadlift|pendlay row|hip thrusts?)$|barbell/.test(n)) return 'bar';
  if (/dumbbell|curl|bicep|split squat|lunge|lateral raise/.test(n)) return 'each';
  return 'total';
}
const gymWType = (name) => gymDefaultWType(name);
const barTotal = (side) => Math.round((2 * side + GYM_BAR) * 10) / 10;
// A logged weight, written for its type: "225 lb (90 a side)", "25 lb each", "120 lb".
function fmtEntryW(e) {
  if (e.wtype === 'bar' && e.side != null) return `${fmtW(e.weight)} (${Math.round(e.side * 10) / 10} a side)`;
  if (e.wtype === 'each') return `${fmtW(e.weight)} each`;
  return fmtW(e.weight);
}
// A logged entry's weight in the units the page asks for now.
function gymInputFrom(e, type) {
  if (type === 'bar') return e.side != null ? e.side : Math.max(0, (e.weight - GYM_BAR) / 2);
  return e.weight;
}
const gymResult = (k) => GYM_RESULTS.find((r) => r.key === k) || GYM_RESULTS[3];
const gymGroup = (k) => GYM_GROUPS.find((g) => g.key === k);
const gymOn = () => store.get('gymOn') === '1';
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fromIso = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const fmtW = (w) => (Math.round(w * 10) / 10) + ' lb';
const fmtScheme = (s) => (s || '').replace(/x/i, '×');
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
// "3x8 Cable Row" → { scheme: '3x8', name: 'Cable Row' }
function parseExercise(text) {
  const m = text.trim().replace(/\s+/g, ' ').match(/^(\d+\s*[x×]\s*\d+)\s+(.+)$/i);
  return m ? { scheme: m[1].replace(/\s/g, '').replace('×', 'x').toLowerCase(), name: m[2] } : { scheme: '', name: text.trim().replace(/\s+/g, ' ') };
}

const gym = {
  backup: 'unknown', // 'ok' | 'off' (rules don't allow it yet) | 'pending' (no signal) | 'unknown'
  pulledAt: 0,
  key() { return 'gym:' + (auth.docName() || 'local'); },
  empty() { return { custom: [], removed: [], entries: [], deleted: [], order: {}, notes: {} }; },
  note(name) { return ((this.data().notes || {})[name.toLowerCase()] || {}).text || ''; },
  setNote(name, text) {
    const d = this.data();
    d.notes = { ...(d.notes || {}), [name.toLowerCase()]: { text, at: Date.now() } };
    this.save();
    clearTimeout(this.noteT); this.noteT = setTimeout(() => this.push(), 1500); // back it up once typing pauses
  },
  // Brings data from the first version (a plain list of names) up to date.
  tidy(d) {
    const out = { ...this.empty(), ...(d || {}) };
    if (Array.isArray(out.exercises)) {
      for (const n of out.exercises) {
        if (GYM_ALIASES[n.toLowerCase()] || GYM_DEFAULTS.some((x) => sameName(x.name, n)) || out.custom.some((x) => sameName(x.name, n))) continue;
        out.custom.push({ group: 'other', scheme: '', name: n });
      }
      delete out.exercises;
    }
    out.removed = out.removed.filter((n) => !GYM_ALIASES[n.toLowerCase()]);
    out.entries = out.entries.map((e) => (GYM_ALIASES[e.ex.toLowerCase()] && e.ex !== GYM_ALIASES[e.ex.toLowerCase()] ? { ...e, ex: GYM_ALIASES[e.ex.toLowerCase()] } : e));
    // Renamed exercises keep their place in a day's order; their weight type starts from the new default.
    const ren = (n) => GYM_ALIASES[n.toLowerCase()] || n;
    out.order = Object.fromEntries(Object.entries(out.order || {}).map(([k, v]) => [k, { ...v, names: (v.names || []).map(ren) }]));
    out.wtype = Object.fromEntries(Object.entries(out.wtype || {}).filter(([k]) => !GYM_ALIASES[k]));
    out.notes = Object.fromEntries(Object.entries(out.notes || {}).map(([k, v]) => [ren(k).toLowerCase(), v]));
    return out;
  },
  data() {
    if (this._d && this._k === this.key()) return this._d;
    let d = null;
    try { d = JSON.parse(store.get(this.key()) || 'null'); } catch { d = null; }
    this._k = this.key(); this._d = this.tidy(d);
    return this._d;
  },
  save() { store.set(this.key(), JSON.stringify(this._d)); },
  active() { try { return JSON.parse(store.get('gymActive:' + this.key()) || 'null'); } catch { return null; } },
  setActive(a) { if (a) store.set('gymActive:' + this.key(), JSON.stringify(a)); else store.del('gymActive:' + this.key()); },
  exercises(group) {
    const d = this.data();
    const list = [...GYM_DEFAULTS, ...d.custom].filter((x) => !d.removed.some((n) => sameName(n, x.name)));
    // Anything logged under a name no longer listed still shows (under Other), so nothing is lost.
    for (const e of d.entries) if (!list.some((x) => sameName(x.name, e.ex))) list.push({ group: 'other', scheme: e.scheme || '', name: e.ex });
    if (!group) return list;
    // The day's own order (set by holding and dragging); anything new goes at the end.
    const mine = list.filter((x) => x.group === group), ord = ((d.order || {})[group] || {}).names || [];
    const pos = (x) => { const i = ord.findIndex((n) => sameName(n, x.name)); return i < 0 ? 1e6 + mine.indexOf(x) : i; };
    return mine.sort((x, y) => pos(x) - pos(y));
  },
  setOrder(group, names) {
    const d = this.data();
    d.order = { ...(d.order || {}), [group]: { names, at: Date.now() } };
    this.save(); this.push();
  },
  find(name) { return this.exercises().find((x) => sameName(x.name, name)); },
  history(name) { return this.data().entries.filter((e) => sameName(e.ex, name)).sort((a, b) => b.at - a.at); },
  add(entry) { const d = this.data(); d.entries.push(entry); this.save(); this.push(); },
  remove(id) { const d = this.data(); d.entries = d.entries.filter((e) => e.id !== id); if (!d.deleted.includes(id)) d.deleted.push(id); this.save(); this.push(); },
  addExercise(group, text) {
    const x = parseExercise(text), d = this.data();
    d.removed = d.removed.filter((n) => !sameName(n, x.name));
    d.custom = d.custom.filter((c) => !sameName(c.name, x.name));
    if (!GYM_DEFAULTS.some((c) => sameName(c.name, x.name) && c.group === group && c.scheme === x.scheme)) d.custom.push({ group, ...x });
    this.save(); this.push();
    return x.name;
  },
  removeExercise(name) {
    const d = this.data();
    d.custom = d.custom.filter((c) => !sameName(c.name, name));
    if (!d.removed.some((n) => sameName(n, name))) d.removed.push(name);
    this.save(); this.push();
  },
  merge(r) {
    const d = this.data(); r = this.tidy(r);
    const deleted = [...new Set([...d.deleted, ...r.deleted])];
    const byId = new Map();
    for (const e of [...r.entries, ...d.entries]) if (!deleted.includes(e.id)) byId.set(e.id, e);
    const custom = [...d.custom];
    for (const c of r.custom) if (!custom.some((x) => sameName(x.name, c.name))) custom.push(c);
    const removed = [...new Set([...d.removed, ...r.removed])];
    // Each day's order: whichever was changed last wins.
    const order = { ...(r.order || {}) };
    let newerHere = false;
    for (const [k, v] of Object.entries(d.order || {})) if (!order[k] || v.at > order[k].at) { order[k] = v; newerHere = newerHere || !r.order || !r.order[k] || v.at !== r.order[k].at; }
    const missing = newerHere || notesHere || Object.entries(d.wtype || {}).some(([k, v]) => !r.wtype || r.wtype[k] !== v) || byId.size !== r.entries.length || deleted.length !== r.deleted.length || custom.length !== r.custom.length || removed.length !== r.removed.length;
    const wtype = { ...(r.wtype || {}), ...(d.wtype || {}) };
    const notes = { ...(r.notes || {}) };
    let notesHere = false;
    for (const [k, v] of Object.entries(d.notes || {})) if (!notes[k] || v.at > notes[k].at) { notes[k] = v; notesHere = notesHere || !r.notes || !r.notes[k] || v.at !== r.notes[k].at; }
    this._d = { custom, removed, entries: [...byId.values()], deleted, order, wtype, notes };
    this.save();
    return missing; // the backup is missing something this phone has
  },
  async url() {
    const tok = await auth.token();
    if (!tok) return null;
    let uid = '';
    try { uid = JSON.parse(atob(tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).user_id; } catch { /* ignore */ }
    return uid ? { tok, url: `https://firestore.googleapis.com/v1/projects/${FIREBASE.projectId}/databases/(default)/documents/gym/${encodeURIComponent(uid)}` } : null;
  },
  // Starting weights: numbers with no date, kept in Firestore gymstart/<email name> (written by
  // Claude's sync login, readable only by this login). Used when an exercise has no sessions yet.
  starts() { try { return JSON.parse(store.get('gymStart:' + this.key()) || '{}'); } catch { return {}; } },
  start(name) { const s = this.starts(); const k = Object.keys(s).find((n) => sameName(n, name) || sameName(GYM_ALIASES[n.toLowerCase()] || n, name)); return k ? s[k] : null; },
  async pullStarts() {
    try {
      const tok = await auth.token(); if (!tok || !auth.docName()) return;
      const r = await fetch(`https://firestore.googleapis.com/v1/projects/${FIREBASE.projectId}/databases/(default)/documents/gymstart/${encodeURIComponent(auth.docName())}`, { headers: { Authorization: 'Bearer ' + tok }, cache: 'no-store' });
      if (r.status === 404) { store.del('gymStart:' + this.key()); return; }
      if (!r.ok) return; // not allowed (no starting weights for this login) or no signal: keep what's saved
      const f = (await r.json()).fields || {};
      const list = JSON.parse((f.start && f.start.stringValue) || '[]');
      store.set('gymStart:' + this.key(), JSON.stringify(Object.fromEntries(list.map((e) => [e.ex, e]))));
    } catch { /* keep what's saved */ }
  },
  async pull() {
    if (!auth.get()) { this.backup = 'unknown'; return; }
    this.pulledAt = Date.now();
    this.pullStarts();
    try {
      const u = await this.url(); if (!u) return;
      const r = await fetch(u.url, { headers: { Authorization: 'Bearer ' + u.tok }, cache: 'no-store' });
      if (r.status === 403) { this.backup = 'off'; return; }
      if (r.status === 404) { await this.push(); return; }
      if (!r.ok) { this.backup = 'error'; this.err = 'Firebase answered ' + r.status; return; }
      const f = (await r.json()).fields || {};
      let remote = {};
      try { remote = JSON.parse((f.log && f.log.stringValue) || '{}'); } catch { remote = {}; }
      const missing = this.merge(remote);
      this.backup = 'ok';
      if (missing || this.dirty()) await this.push();
    } catch { this.backup = 'pending'; }
    finally { setStatus(); }
  },
  dirty() { return !!store.get('gymDirty:' + this.key()); },
  async push() {
    if (!auth.get()) return;
    store.set('gymDirty:' + this.key(), '1');
    try {
      const u = await this.url(); if (!u) return;
      const fields = { log: { stringValue: JSON.stringify(this.data()) }, updatedAt: { timestampValue: new Date().toISOString() } };
      const r = await fetch(u.url + '?updateMask.fieldPaths=log&updateMask.fieldPaths=updatedAt', {
        method: 'PATCH', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + u.tok }, body: JSON.stringify({ fields }),
      });
      if (r.status === 403) { this.backup = 'off'; return; }
      if (!r.ok) { this.backup = 'error'; this.err = 'Firebase answered ' + r.status; return; }
      store.del('gymDirty:' + this.key()); this.backup = 'ok'; this.err = '';
    } catch { this.backup = 'pending'; }
    finally { setStatus(); }
  },
};

function gymResultChip(k) { const r = gymResult(k); return `<span class="gres g-${r.key}">${r.short}</span>`; }
const gymScheme = (s) => (s ? `<span class="gscheme">${esc(fmtScheme(s))}</span>` : '');
// The weight to start from: last time's, or a step up after a "no problem".
// (In the units the page asks for: per side, per dumbbell or total. A step up is 2.5 lb a side on a bar.)
function gymSuggest(name) {
  const last = gym.history(name)[0];
  if (!last) {
    const st = gym.start(name);
    return st ? { w: gymInputFrom(st, gymWType(name)), note: '' } : { w: '', note: 'First time logging this one.' };
  }
  const when = fmtDate(new Date(last.at)), type = gymWType(name), t = GYM_WTYPES[type], base = gymInputFrom(last, type);
  if (last.result === 'easy') return { w: base + t.step, note: `Last time (${when}): ${fmtEntryW(last)}, no problem, so it’s set ${t.step} ${t.unit} higher.` };
  return { w: base, note: `Last time (${when}): ${fmtEntryW(last)}, ${gymResult(last.result).label.toLowerCase()}.` };
}
// "Today", "1 day ago", "6 days ago", then "Over a week" (counted in calendar days).
function daysSince(at) { const n = daysBetween(new Date(at), today()); return n <= 0 ? 'Today' : n === 1 ? '1 day ago' : n <= 7 ? `${n} days ago` : 'Over a week'; }
const lastDone = (list) => list.reduce((m, e) => (e.at > m ? e.at : m), 0);

// How many sets an exercise has: "4x5" → 4. Without sets x reps, 3.
const gymSetsPlanned = (scheme) => { const m = (scheme || '').match(/^(\d+)x(\d+)$/i); return m ? +m[1] : 3; };
// A logged entry's sets, written short, only when not all were finished ("3 of 4 sets").
// (Entries from the version with a button per set kept each set's reps: "5 5 5 2".)
// Finished sets on the page: "3 of 4"; with bonus sets the number turns green ("5 of 4").
const gymDoneHtml = (a) => `<span${a.done > a.of ? ' class="gbonus"' : ''}>${a.done}</span> <span class="muted">of ${a.of}</span>`;
function gymSetsShort(e) {
  if (e.done != null) return e.done < e.of ? `${e.done} of ${e.of} sets` : e.done > e.of ? `${e.done} sets (+${e.done - e.of} bonus)` : '';
  const s = Array.isArray(e.sets) ? e.sets : [];
  if (!s.length) return '';
  const full = s.every((v) => v === true || (e.reps && v >= e.reps));
  return full ? '' : s.map((v) => (v === null || v === undefined ? '–' : v === true ? '✓' : v)).join(' ');
}

// One exercise, on its own page, sized to fit the screen: weight (and the bar total), warm-up,
// finished sets, how it went, "Don't log this", and its past sessions folded at the bottom.
// Opening it starts it; Back (or the phone's Back) leaves it.
function gymExerciseView(name) {
  let a = gym.active();
  if (!a || !sameName(a.ex, name)) { a = gymStart(name); }
  if ((a.w === '' || a.w == null) && !gym.history(a.ex).length && gym.start(a.ex)) { Object.assign(a, (({ w, note }) => ({ w, note }))(gymSuggest(a.ex))); gym.setActive(a); } // starting weight arrived after it was opened
  if (a.of == null) { a.of = gymSetsPlanned(a.scheme); a.done = a.of; a.warmup = false; gym.setActive(a); } // started on an older version
  const h = gym.history(a.ex);
  const rows = h.slice(0, 20).map((e) => { const ss = gymSetsShort(e); return `<li><span class="gh-main"><span class="gh-date">${fmtDate(new Date(e.at))}${ss ? ' · ' + esc(ss) : ''}${e.warmup ? ' · warm-up' : ''}</span><b>${fmtEntryW(e)}</b></span>${gymResultChip(e.result)}<button class="gym-x" data-gym="del" data-id="${esc(e.id)}" aria-label="Delete this entry">×</button></li>`; }).join('');
  const type = gymWType(a.ex), wt = GYM_WTYPES[type];
  return `<div class="card gym-now">
    ${a.scheme ? `<p class="eyebrow">${esc(fmtScheme(a.scheme))}</p>` : ''}
    ${a.note ? `<p class="muted gym-note">${esc(a.note)}</p>` : ''}
    <label class="gym-w-label" for="gym-w">${wt.input}</label>
    <div class="gym-w">
      <button class="btn ghost" data-gym="minus" aria-label="${wt.step} lb less">−${wt.step}</button>
      <input id="gym-w" type="number" inputmode="decimal" step="any" min="0" value="${esc(a.w)}" placeholder="0">
      <span class="muted gym-unit">${wt.unit}</span>
      <button class="btn ghost" data-gym="plus" aria-label="${wt.step} lb more">+${wt.step}</button>
    </div>
    <p class="gym-total" id="gym-total">${gymTotalHtml(a.w, a.ex)}</p>
    <div class="gym-row">
      <label class="gym-warm"><input type="checkbox" id="gym-warm"${a.warmup ? ' checked' : ''}><span>Warm-up</span></label>
      <div class="gym-count" role="group" aria-label="Finished sets">
        <span class="gym-count-label">Finished sets</span>
        <button class="btn ghost" data-gym="setminus" aria-label="One set fewer">−</button>
        <b id="gym-done">${gymDoneHtml(a)}</b>
        <button class="btn ghost" data-gym="setplus" aria-label="One set more">+</button>
      </div>
    </div>
    <p class="gym-q">How did it go?</p>
    <div class="gym-res">${GYM_RESULTS.map((r) => `<button class="btn g-${r.key}" data-gym="log" data-res="${r.key}">${r.label}</button>`).join('')}</div>
    <button class="btn ghost wide gym-cancel" data-gym="cancel">Cancel</button>
    <label class="gym-notes-label" for="gym-notes">Notes</label>
    <textarea id="gym-notes" class="gym-notes" rows="2" placeholder="Anything to remember for this one: seat height, grip, form cues…">${esc(gym.note(a.ex))}</textarea>
    ${h.length ? `<details class="gym-past"><summary>Past sessions (${h.length})</summary><ul class="gym-hist">${rows}</ul></details>` : ''}
  </div>`;
}
// Under the weight: the bar's total, and the change from last session (or the starting weight
// when there's no session yet), green for more and red for less, in the same terms as the log
// (the bar's total, one dumbbell, or the machine total).
function gymTotalHtml(w, name) {
  const v = parseFloat(w), type = gymWType(name), now = v >= 0 ? (type === 'bar' ? barTotal(v) : v) : null;
  const base = gym.history(name)[0] || gym.start(name);
  let delta = '';
  if (now !== null && base) {
    const d = Math.round((now - base.weight) * 10) / 10;
    delta = d > 0 ? `<span class="gdelta up">+${d} lb</span>` : d < 0 ? `<span class="gdelta down">−${-d} lb</span>` : '<span class="gdelta same">no change</span>';
  }
  return (type === 'bar' ? `Total <b>${now !== null ? fmtW(now) : '–'}</b>` : '') + delta;
}
function gymStart(name) {
  const x = gym.find(name) || { name, scheme: '' }, s = gymSuggest(x.name), of = gymSetsPlanned(x.scheme);
  const a = { ex: x.name, scheme: x.scheme, at: Date.now(), w: s.w, note: s.note, of, done: of, warmup: false };
  gym.setActive(a); syncGymTab();
  return a;
}
const gymExUrl = (name) => `#/gym/${(gym.find(name) || { group: 'other' }).group}/${encodeURIComponent(name)}`;
// Leaves an exercise's page: back where it was opened from, or its day.
function gymLeave(name) {
  if (navInApp) history.back(); else location.replace('#/gym/' + (gym.find(name) || { group: 'other' }).group);
}

// Line icons in the app's tab-bar style (one path, round ends), for the days and exercises.
const GIC = (d) => `<svg class="gic" viewBox="0 0 24 24" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
// One drawing per exercise (by name); only near-twins look alike. Exercises added in the app
// get a general one picked from the name (barbell, dumbbell, cable, machine, kettlebell).
const GYM_ICONS = {
  "bench press": "M2.5 7h19M5.5 4.5v5M18.5 4.5v5M4 15.5h16M7 15.5v4.5M17 15.5v4.5",
  "incline bench": "M3 5h18M6 2.5v5M18 2.5v5M4 19.5l9-7h7M7.5 17v3.5M17 12.5v8",
  "overhead press": "M2.5 3.5h19M5.5 1.5v4M18.5 1.5v4M8 3.5l1.5 6.5H12M16 3.5l-1.5 6.5H12M12 12.5V16M12 16l-3 5.5M12 16l3 5.5M10.4 9.2a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0 -3.2 0",
  "tricep extension": "M17.1 3.5a1.4 1.4 0 1 0 2.8 0 1.4 1.4 0 1 0 -2.8 0M17.6 4.6L15 13.5M8.4 5a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0 -3.2 0M10 6.6V14M10 14l-1.5 6.5M10 14l1.5 6.5M10 8.5l1.5 3.5 3.5 1.5M18 15.5v4.5M16.5 18.5l1.5 1.5 1.5-1.5",
  "seated fly": "M10.4 4.5a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0 -3.2 0M12 6.1V13M2.5 8h19M2.5 6.5v3M21.5 6.5v3M8.5 13.5h7M10 13.5v7M14 13.5v7M4 11.5h3M5.5 10L7 11.5 5.5 13M20 11.5h-3M18.5 10L17 11.5l1.5 1.5",
  "dumbbell press": "M3.5 6.5h7M4.5 5v3M9.5 5v3M13.5 6.5h7M14.5 5v3M19.5 5v3M4 14.5h16M7 14.5v5M17 14.5v5",
  "pendlay row": "M2.5 18h19M5 15v6M8 13.5v9M16 13.5v9M19 15v6M12 11V3M9 6l3-3 3 3",
  "seated row": "M2.5 4v16.5M2.5 10.5H11M11 9v3M13.4 5.5a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0 -3.2 0M15 7.2V14M15 9.3l2.5 2.2-6.5-1M15 14H9l-2 3M11.5 17h7.5M15.5 17v3.5",
  "curl machine": "M5.4 4.5a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0 -3.2 0M7 6.2V14M4 14h6.5M7.5 14v6.5M7.3 8.3l5.7 4 2.3-5.8M14 5.8h3M9.2 11l5.3 3.7M14.5 14.7v5.8",
  "lat pulldown": "M2.5 5h19M5 5l3 5.5M19 5l-3 5.5M12 2v3M12 15v3M8 20.5h8M10.2 13a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0 -3.6 0",
  "deadlift": "M12 6v6.5M12 12.5l-2.5 8M12 12.5l2.5 8M9.5 8l-1 4M14.5 8l1 4M2.5 12h19M5 9.5v5M19 9.5v5M10.4 4.2a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0 -3.2 0",
  "assisted pull ups": "M3 3.5h18M8 3.5l2.3 6M16 3.5l-2.3 6M12 9.8V15M12 15l-2.5 3.5M12 15l2.5 3.5M7 20.5h10M10.2 8a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0 -3.6 0",
  "squat": "M2.5 7.5h19M5 5.5v4M19 5.5v4M12 9V13M12 10L8.5 7.5M12 10l3.5-2.5M12 13l-4 2.5 1 5M12 13l4 2.5-1 5M10.4 4.3a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0 -3.2 0",
  "linear leg press": "M2.5 11.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0 -3 0M5.2 12.8L9 17.5l3.5-5.5L17 13.5M15.5 10.5l3 5M2.5 15l7 4.5h5M19.5 9.5L22 7M22 9.5V7h-2.5",
  "leg extension": "M3 6.5v9h9M3 15.5v5M11 15.5v5M5.4 4.3a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0 -3.2 0M6.6 6.2L6 13h7M6.3 8.8l3 2.4M13 13l1 6.5M16.5 20.5c3 0 4.5-2.2 4.5-5.5M19.8 17l1.2-2 1.2 2",
  "leg curl": "M3 6.5v9h9M3 15.5v5M11 15.5v5M5.4 4.3a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0 -3.2 0M6.6 6.2L6 13h7M6.3 8.8l3 2.4M13 13h7.5M20.5 15c0 3-2 5-5 5.3M17.5 19.1l-2 1.2 2 1.2",
  "hip adduction (compress)": "M8 4.5v15M16 4.5v15M2.5 12h3.5M21.5 12H18M4 10l2 2-2 2M20 10l-2 2 2 2",
  "hip abduction (out)": "M10 4.5v15M14 4.5v15M2.5 12h4.5M17 12h4.5M4.5 10l-2 2 2 2M19.5 10l2 2-2 2",
  "chin up": "M3 4h18M7 4l3 7h4l3-7M12 11v5.5M12 16.5l-2 4.5M12 16.5l2 4.5M10.4 8a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0 -3.2 0",
  "dip machine": "M3 10h5M16 10h5M5.5 10v10.5M18.5 10v10.5M9 10l3-1.5 3 1.5M12 8.5V14M12 14l-2 5M12 14l2 5M10.2 5.3a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0 -3.6 0",
  "hip thrusts": "M2.5 12.5h5M4 12.5v8M3.0999999999999996 10.3a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0 -3 0M6.3 11.5L11.5 14.5l4.5-2.5 1 8.5h2.5M11.5 11.5V5.5M9.5 7.5l2-2 2 2",
  "split squats": "M9.4 3.8a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0 -3.2 0M11 5.4V12M11 12l3.5 1v7.5h2.5M11 12l-2.5 4.5L4.5 14M1.5 14h4.5M3.5 14v6.5M11 7.5l1 4.5",
  "bicep curl": "M10.5 3.8a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0 -3 0M12 5.3V13M7.5 13h9M9 13v7.5M15 13v7.5M12 7.5L8.5 11 5.5 8.5M12 7.5l3.5 3.5 3-2.5M3.5 8.5h4M4.2 7.3v2.4M6.8 7.3v2.4M16.5 8.5h4M17.2 7.3v2.4M19.8 7.3v2.4",
  "lumberjack": "M18.6 3.5a1.4 1.4 0 1 0 2.8 0 1.4 1.4 0 1 0 -2.8 0M19 4.5l-3 2.5M7.9 6.5a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0 -3.2 0M9.5 8.1L10 15M10 15l-2.5 5.5M10 15l2.5 5.5M10 9.5L16 7M16.5 10.5a9 9 0 0 1-10 8.5M8.5 17.5L6.5 19l2 1.2",
  "crunch machine": "M6 5.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0 -3 0M7.5 7V13.5h6l.5 5M5 14h6M7.5 14v6.5M7.7 8.2L10.5 6 10 2.3M8.8 2.3h2.6M14.5 18.8a1.3 1.3 0 1 0 2.6 0 1.3 1.3 0 1 0 -2.6 0M12.5 7.5l2.3 2.3M15 7.6v2.4h-2.4M19.5 15.5V11.5M18 13l1.5-1.5L21 13",
  "barbell": "M2.5 12h19M5 8.5v7M8 6.5v11M16 6.5v11M19 8.5v7",
  "dumbbell": "M9 12h6M5.5 9.5v5M8.5 7.5v9M15.5 7.5v9M18.5 9.5v5",
  "cable": "M10 4.5a2 2 0 1 0 4 0 2 2 0 1 0 -4 0M12 6.5V15M6 15h12M6 15l1.5 3M18 15l-1.5 3",
  "machine": "M6 4v10h7M6 14v6M13 14v6M17.5 4v16M15.5 7.5h4M15.5 10.5h4M15.5 13.5h4",
  "kettlebell": "M9 10V8.5a3 3 0 0 1 6 0V10M12 20.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11z",
};
GYM_ICONS['legs day'] = "M2.5 7.5h19M5 5.5v4M19 5.5v4M12 8.5V15M12 15l-2.5 6M12 15l2.5 6M8.5 7.5l1.5 3.5 2-1.5M15.5 7.5l-1.5 3.5-2-1.5M10.4 4.3a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0 -3.2 0"; // standing with the bar on the shoulders
// The lifts whose last session dates each day's button (Other shows no date).
const GYM_DAY_KEY_LIFTS = { chest: ['bench press'], back: ['pendlay row', 'deadlift'], legs: ['squat', 'linear leg press'], other: [] };
const GYM_DAY_ICONS = { chest: 'bench press', back: 'deadlift', legs: 'legs day', other: 'kettlebell' };
function gymIcon(name) {
  const n = name.toLowerCase();
  if (GYM_ICONS[n]) return GIC(GYM_ICONS[n]);
  const k = /pulldown|row|fountain|lumberjack|cable|face pull|rope/.test(n) ? 'cable'
    : /leg |hip a|fly|crunch|machine|extension/.test(n) ? 'machine'
    : /pull ?up|chin|dip/.test(n) ? 'chin up'
    : /curl|bicep|tricep|dumbbell|raise/.test(n) ? 'dumbbell'
    : /bench|press|squat|deadlift|thrust|clean|lunge|barbell/.test(n) ? 'barbell'
    : 'kettlebell';
  return GIC(GYM_ICONS[k]);
}
let gymFilter = '';

function gymTile(x, a, showDay) {
  const last = gym.history(x.name)[0];
  return `<button class="gym-tile" data-gym="start" data-ex="${esc(x.name)}">
    ${gymIcon(x.name)}
    <b class="gym-tile-name">${esc(x.name)}</b>
    <span class="gym-tile-when">${gymScheme(x.scheme)}<span>${[last ? fmtDate(new Date(last.at)) : '', showDay ? gymGroup(x.group).label : ''].filter(Boolean).join(' · ')}</span></span>
  </button>`;
}
// The top level below the search box: the four days, or the exercises matching the search.
function gymBodyHtml() {
  const a = gym.active(), q = gymFilter.trim().toLowerCase();
  if (q) {
    const hits = gym.exercises().filter((x) => x.name.toLowerCase().includes(q) || (x.tags || []).some((t) => t.includes(q)));
    return hits.length ? `<div class="gym-list gym-found">${hits.map((x) => gymTile(x, a, true)).join('')}</div>`
      : `<p class="empty">No exercise called “${esc(gymFilter.trim())}”. You can add it below.</p>`;
  }
  return `<div class="gym-groups">${GYM_GROUPS.map((x) => {
    const names = GYM_DAY_KEY_LIFTS[x.key];
    const last = lastDone(gym.data().entries.filter((e) => names.includes(e.ex.toLowerCase())));
    return `<a class="gym-group gg-${x.key}" href="#/gym/${x.key}">${GIC(GYM_ICONS[GYM_DAY_ICONS[x.key]])}<b>${x.label}</b><span>${last ? daysSince(last) : ''}</span></a>`;
  }).join('')}</div>`;
}

function gymView(groupKey) {
  const a = gym.active(), g = gymGroup(groupKey);
  let out = '';
  if (g) return out + `<div class="gym-list gym-day-list" data-group="${g.key}">${gym.exercises(g.key).map((x) => gymTile(x, a, false)).join('')}</div>`;
  out += `<div class="gym-search"><input id="gym-q" type="search" placeholder="Find an exercise" autocomplete="off" value="${esc(gymFilter)}"><button class="gym-x" id="gym-q-clear" aria-label="Clear"${gymFilter ? '' : ' hidden'}>×</button></div>
    <div id="gym-body">${gymBodyHtml()}</div>`;
  return out;
}

// The four day buttons share whatever height is left on screen, so the page never scrolls.
function fitGym() {
  // A day's page: three rows of exercises fill the screen, so up to six fit without
  // scrolling; more than six scroll.
  const l = $('.gym-day-list');
  if (l) {
    const top = l.getBoundingClientRect().top + window.scrollY, gap = 10;
    let avail = innerHeight - top - $('#tabs').offsetHeight - 14;
    const rowH = (h) => Math.max(96, Math.floor((h - 2 * gap) / 3));
    l.style.gridAutoRows = rowH(avail) + 'px';
    if (l.children.length <= 6) { // take off the page's own bottom padding, as for the four days
      const over = document.documentElement.scrollHeight - innerHeight;
      if (over > 0) l.style.gridAutoRows = rowH(avail - over - 3) + 'px';
    }
  }
  const g = $('.gym-groups');
  if (!g) return;
  const top = g.getBoundingClientRect().top + window.scrollY;
  let h = innerHeight - top - $('#tabs').offsetHeight - 14;
  g.style.height = Math.max(240, h) + 'px';
  const over = document.documentElement.scrollHeight - innerHeight; // the page's own bottom padding
  if (over > 0) g.style.height = Math.max(240, h - over) + 'px';
}
window.addEventListener('resize', fitGym);
// "Add exercise" in the header (top of the Gym tab) opens a small form: the name and the day.
$('#gym-add-btn').addEventListener('click', () => {
  $('#gym-new').value = '';
  $('#gym-new-day').innerHTML = GYM_GROUPS.map((x) => `<option value="${x.key}"${x.key === 'other' ? ' selected' : ''}>${x.label}</option>`).join('');
  $('#gym-dlg').showModal();
  $('#gym-new').focus();
});
$('#gym-add-cancel').addEventListener('click', () => $('#gym-dlg').close());
$('#gym-add').addEventListener('submit', (e) => {
  e.preventDefault();
  const t = $('#gym-new').value.trim(), day = $('#gym-new-day').value;
  if (!t) return;
  $('#gym-dlg').close();
  toast(`${gym.addExercise(day, t)} added to ${gymGroup(day).label}`);
  gymFilter = ''; render();
});

function bindGym() {
  fitGym();
  const q = $('#gym-q');
  if (q) q.oninput = () => {
    gymFilter = q.value;
    $('#gym-body').innerHTML = gymBodyHtml();
    $('#gym-q-clear').hidden = !gymFilter;
    fitGym();
  };
  const qc = $('#gym-q-clear');
  if (qc) qc.onclick = (e) => { e.preventDefault(); q.value = ''; q.oninput(); q.focus(); };
  const wu = $('#gym-warm');
  if (wu) wu.onchange = () => { const a = gym.active(); if (a) { a.warmup = wu.checked; gym.setActive(a); } };
  const nt = $('#gym-notes');
  if (nt) {
    const grow = () => { nt.style.height = 'auto'; nt.style.height = nt.scrollHeight + 2 + 'px'; };
    grow();
    nt.oninput = () => { const a = gym.active(); if (a) gym.setNote(a.ex, nt.value); grow(); };
  }
  const w = $('#gym-w');
  if (w) w.oninput = () => { const a = gym.active(); if (a) { a.w = w.value; gym.setActive(a); } const t = $('#gym-total'); if (t) t.innerHTML = gymTotalHtml(w.value, a ? a.ex : ''); };
  if (location.hash.startsWith('#/gym') && Date.now() - gym.pulledAt > 60000) gym.pull().then(() => { if (location.hash.startsWith('#/gym') && !document.activeElement?.matches('input')) render(); });
}

$('#view').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-gym]');
  if (!b) return;
  e.preventDefault();
  const act = b.dataset.gym;
  if (act === 'start') {
    if (Date.now() - gymDrag.justDropped < 600) return; // the end of a drag, not a tap
    gymFilter = '';
    location.hash = gymExUrl(b.dataset.ex); // opening its page starts it (or carries on with it)
  } else if (act === 'setplus' || act === 'setminus') {
    const a = gym.active();
    if (!a) return;
    a.done = Math.max(0, Math.min(20, a.done + (act === 'setplus' ? 1 : -1))); // above the plan = bonus sets
    gym.setActive(a);
    $('#gym-done').innerHTML = gymDoneHtml(a);
  } else if (act === 'plus' || act === 'minus') {
    const a = gym.active(), step = GYM_WTYPES[gymWType(a ? a.ex : '')].step;
    const w = $('#gym-w'), v = Math.max(0, (parseFloat(w.value) || 0) + (act === 'plus' ? step : -step));
    w.value = Math.round(v * 10) / 10; w.oninput();
  } else if (act === 'cancel') {
    const a = gym.active();
    gym.setActive(null); syncGymTab(); gymLeave(a ? a.ex : '');
  } else if (act === 'log') {
    const a = gym.active(), v = parseFloat($('#gym-w').value);
    if (!a) return;
    if (!(v >= 0)) { toast('Type the weight first'); $('#gym-w').focus(); return; }
    const res = b.dataset.res, wtype = gymWType(a.ex);
    const entry = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), ex: a.ex, scheme: a.scheme || '', date: isoDay(today()), at: Date.now(),
      weight: wtype === 'bar' ? barTotal(v) : v, wtype, ...(wtype === 'bar' ? { side: v } : {}), done: a.done, of: a.of, warmup: !!a.warmup, result: res };
    gym.add(entry);
    gym.setActive(null); syncGymTab();
    toast(`${a.ex}: ${fmtEntryW(entry)}, ${entry.done} of ${entry.of} sets, ${gymResult(res).label.toLowerCase()}`);
    gymLeave(a.ex);
  } else if (act === 'del') {
    const en = gym.data().entries.find((x) => x.id === b.dataset.id);
    if (!en || !await confirmDialog('Delete this entry?', 'Delete', `${en.ex}, ${fmtEntryW(en)} on ${fmtDate(new Date(en.at))}.`)) return;
    gym.remove(en.id); render();
  }
});
// On a day's page, hold an exercise (about half a second) and drag it to move it.
// A quick swipe still scrolls; the hold is what starts a drag.
const gymDrag = { timer: 0, tile: null, on: false, x: 0, y: 0, justDropped: 0 };
$('#view').addEventListener('touchstart', (e) => {
  const tile = e.target.closest('.gym-day-list .gym-tile');
  if (!tile || e.touches.length !== 1) return;
  gymDrag.tile = tile; gymDrag.on = false; gymDrag.x = e.touches[0].clientX; gymDrag.y = e.touches[0].clientY;
  clearTimeout(gymDrag.timer);
  gymDrag.timer = setTimeout(() => {
    gymDrag.on = true; tile.classList.add('dragging'); tile.closest('.gym-list').classList.add('sorting');
    try { navigator.vibrate && navigator.vibrate(20); } catch { /* not supported */ }
  }, 450);
}, { passive: true });
$('#view').addEventListener('touchmove', (e) => {
  if (!gymDrag.tile) return;
  const t = e.touches[0];
  if (!gymDrag.on) { // moved before the hold finished: it's a scroll
    if (Math.hypot(t.clientX - gymDrag.x, t.clientY - gymDrag.y) > 10) { clearTimeout(gymDrag.timer); gymDrag.tile = null; }
    return;
  }
  e.preventDefault(); // dragging, not scrolling
  if (t.clientY > innerHeight - 110) window.scrollBy(0, 10); else if (t.clientY < 130) window.scrollBy(0, -10);
  const over = document.elementFromPoint(t.clientX, t.clientY)?.closest('.gym-tile');
  const list = gymDrag.tile.parentNode;
  if (!over || over === gymDrag.tile || over.parentNode !== list) return;
  const tiles = [...list.children];
  list.insertBefore(gymDrag.tile, tiles.indexOf(over) > tiles.indexOf(gymDrag.tile) ? over.nextSibling : over);
}, { passive: false });
function gymDragEnd(e) {
  clearTimeout(gymDrag.timer);
  const { tile, on } = gymDrag;
  gymDrag.tile = null; gymDrag.on = false;
  if (!tile || !on) return;
  if (e.cancelable) e.preventDefault(); // no tap after a drag
  gymDrag.justDropped = Date.now();
  const list = tile.parentNode;
  tile.classList.remove('dragging'); list.classList.remove('sorting');
  gym.setOrder(list.dataset.group, [...list.querySelectorAll('.gym-tile')].map((x) => x.dataset.ex));
}
$('#view').addEventListener('touchend', gymDragEnd);
$('#view').addEventListener('touchcancel', gymDragEnd);
$('#view').addEventListener('contextmenu', (e) => { if (e.target.closest('.gym-tile')) e.preventDefault(); });

// Shows or hides the Gym tab to match the setting.
function syncGymTab() {
  const t = $('#tabs a[data-tab=gym]');
  t.hidden = !gymOn();

}

// Color themes: chosen per phone in Settings (stored on the phone only), like the recipe app.
// index.html applies the choice before the page draws.
const THEMES = [['ocean', 'Ocean', '#1f6f8b'], ['teal', 'Teal', '#1f6e68'], ['rust', 'Rust', '#b8472a'], ['blueberry', 'Blueberry', '#2f4f8f'], ['plum', 'Plum', '#7a3b6e'], ['forest', 'Forest', '#2f6b3a'], ['slate', 'Slate', '#44525e'], ['pink', 'Hot Pink', '#d6336c'], ['violet', 'Violet', '#7c3aed']];
function applyColor() {
  const c = store.get('colorTheme') || 'ocean';
  if (c !== 'ocean' && THEMES.some((t) => t[0] === c)) document.documentElement.dataset.color = c; else delete document.documentElement.dataset.color;
  const bar = $('.topbar'), meta = document.querySelector('meta[name="theme-color"]');
  if (bar && meta) meta.content = getComputedStyle(bar).backgroundColor; // the phone's status bar matches the header
}
try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyColor); } catch { /* old browser */ }
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-colortheme]');
  if (!b) return;
  store.set('colorTheme', b.dataset.colortheme); applyColor(); render();
});

function settingsView() {
  const email = auth.email();
  const signIn = email
    ? `<div class="set-row"><span class="set-who">Signed in as <b>${esc(email)}</b></span><button class="btn ghost" id="signout">Sign out</button></div>`
    : `<form id="signin">
        <input id="email" type="email" autocomplete="username" placeholder="Email" required>
        <input id="password" type="password" autocomplete="current-password" placeholder="Password" required>
        <div class="row-btns"><button class="btn" type="submit">Sign in</button><button class="linkbtn" type="button" id="forgot">Forgot password?</button></div>
      </form>`;
  return `
  <div class="card">
    ${email ? '' : '<h2>Your account</h2>'}
    ${signIn}
  </div>
  <div class="card">
    <h2>Color</h2>
    <div class="swatches">${THEMES.map(([id, name, sw]) => { const on = id === (store.get('colorTheme') || 'ocean'); return `<button class="swatch${on ? ' on' : ''}" data-colortheme="${id}" aria-pressed="${on}"><i style="background:${sw}"></i>${name}</button>`; }).join('')}</div>
  </div>
  <div class="card card-tight">
    <label class="switch"><span>Show the Gym tab</span><input type="checkbox" id="gym-on"${gymOn() ? ' checked' : ''}></label>
  </div>
  <div class="card">
    ${state.error ? `<p class="warn-text">${esc(state.error)}</p>` : ''}
    <div class="set-row"><span class="muted">Version ${APP_VERSION}</span><button class="btn" id="update"${state.loading ? ' disabled' : ''}>${state.loading ? 'Checking…' : 'Check for updates'}</button></div>
  </div>`;
}

function bindSettings() {
  const si = $('#signin');
  if (si) si.onsubmit = async (e) => {
    e.preventDefault();
    const btn = si.querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = 'Signing in…';
    try {
      await auth.signIn($('#email').value.trim(), $('#password').value);
      store.del('planHtml'); state.plan = null; state.error = '';
      toast('Signed in');
      location.hash = '#/';
      refresh(false);
    } catch (err) { toast(err.message); btn.disabled = false; btn.textContent = 'Sign in'; }
  };
  const fg = $('#forgot');
  if (fg) fg.onclick = async () => {
    const em = $('#email').value.trim();
    if (!em) { toast('Type your email first'); return; }
    try { await auth.resetPassword(em); toast('Check your email for a reset link'); } catch (err) { toast(err.message); }
  };
  const so = $('#signout');
  if (so) so.onclick = async () => {
    if (!await confirmDialog('Sign out?', 'Sign out', 'You’ll need your email and password to sign back in, and the saved copy of the plan on this phone is cleared.')) return;
    auth.signOut(); store.del('planHtml'); state.plan = null; state.error = '';
    toast('Signed out'); refresh(false);
  };
  // One button: checks the plan for changes, and the app itself for a new version
  // (a new version installs and the page reloads into it by itself).
  const u = $('#update'); if (u) u.onclick = () => checkForUpdates(u);
  const g = $('#gym-on'); if (g) g.onchange = () => { store.set('gymOn', g.checked ? '1' : '0'); syncGymTab(); toast(g.checked ? 'Gym tab is on' : 'Gym tab is off'); };
}

// Check for updates (Settings button and the status pill), worded like the recipe app:
// "Updating…" while it looks, then "Already Up to Date", or "Up to Date!" when the plan changed,
// or a reload into the new version, which then says "Up to Date!".
let updating = false;
async function checkForUpdates(btn) {
  if (updating) return;
  updating = true;
  const done = () => { updating = false; if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = 'Check for updates'; } };
  if (btn) { btn.disabled = true; btn.textContent = 'Updating…'; }
  toast('Updating…', 30000);
  const plan = auth.get() ? await refresh(false, true) : { changed: false, failed: false };
  if (auth.get() && gymOn()) await gym.pull(); // and the gym log's backup
  btn = $('#update') || btn; // the page was redrawn
  if (btn) { btn.disabled = true; btn.textContent = 'Updating…'; }
  try {
    const r = await fetch('sw.js', { cache: 'no-store' });
    const v = ((await r.text()).match(/VERSION = '([^']+)'/) || [])[1];
    if (!v) throw new Error('no version');
    if (v === APP_VERSION) {
      toast(plan.failed ? 'Couldn’t update. Check your connection.' : plan.changed ? 'Up to Date!' : 'Already Up to Date', 3000);
      done();
      return;
    }
    store.set('justUpdated', '1'); // the reloaded app says "Up to Date!"
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) {
      await reg.update();
      const sw = reg.installing || reg.waiting;
      if (sw && sw.state !== 'activated') await new Promise((res) => { sw.addEventListener('statechange', () => sw.state === 'activated' && res()); setTimeout(res, 15000); });
    }
    location.reload();
  } catch {
    toast('Couldn’t update. Check your connection.', 3500);
    done();
  }
}
$('#sync').addEventListener('click', () => checkForUpdates());

// Pull down from the top of any page to check for updates, the same as the Settings button.
// (Installed apps don't get the browser's own pull-to-refresh, so the app has its own.)
const ptr = { y: 0, x: 0, d: 0, on: false };
const PTR_GO = 70;
function ptrShow(d, spin) {
  const el = $('#ptr');
  el.style.transform = `translate(-50%, ${Math.min(d, 90) - 50}px) rotate(${spin ? 0 : d * 3}deg)`;
  el.style.opacity = d > 8 ? Math.min(1, d / PTR_GO) : 0;
  el.classList.toggle('ready', d >= PTR_GO); el.classList.toggle('spin', !!spin);
}
document.addEventListener('touchstart', (e) => {
  ptr.on = window.scrollY <= 0 && e.touches.length === 1 && !document.querySelector('dialog[open]') && !e.target.closest('input, textarea, select');
  if (ptr.on) { ptr.y = e.touches[0].clientY; ptr.x = e.touches[0].clientX; ptr.d = 0; }
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  if (!ptr.on || updating) return;
  if (gymDrag.on || window.scrollY > 0) { ptr.on = false; ptrShow(0); return; }
  const dy = e.touches[0].clientY - ptr.y, dx = e.touches[0].clientX - ptr.x;
  if (dy < 0 || Math.abs(dx) > Math.abs(dy)) { ptr.d = 0; ptrShow(0); return; }
  ptr.d = dy * 0.5; ptrShow(ptr.d);
}, { passive: true });
document.addEventListener('touchend', async () => {
  if (!ptr.on) return;
  ptr.on = false;
  if (ptr.d < PTR_GO || updating) { ptrShow(0); return; }
  ptrShow(PTR_GO, true);
  await checkForUpdates($('#update'));
  ptrShow(0);
});

// ---------- start ----------
// Where a page opens: the Plan tab at this week, a week at today, everything else at the top.
function scrollForRoute() {
  window.scrollTo(0, 0);
  const tab = (location.hash.replace(/^#\/?/, '') || '').split('/')[0];
  let el = null;
  if (tab === 'plan' && state.plan) { const w = currentWeek(); el = w && $('#wk-' + w.num); }
  if (tab === 'week') el = $('#view .day.is-today');
  if (!el) return;
  const top = el.getBoundingClientRect().top - $('.topbar').offsetHeight - 12;
  if (tab === 'plan' && top < innerHeight * 0.55) return; // already in view (the first weeks): keep the chart showing
  window.scrollTo(0, tab === 'week' ? top - innerHeight * 0.15 : top);
}
window.addEventListener('hashchange', () => {
  render(); scrollForRoute();
  if (swipeDir) { const v = $('#view'); v.classList.remove('slide-l', 'slide-r'); void v.offsetWidth; v.classList.add(swipeDir > 0 ? 'slide-l' : 'slide-r'); swipeDir = 0; }
});

// On a week's page, swipe left for the next week and right for the one before.
// Swipes that start on something that scrolls sideways (a table) are left alone.
let swipeDir = 0, touch = null;
$('#view').addEventListener('touchstart', (e) => {
  touch = null;
  if (!location.hash.startsWith('#/week/') || e.touches.length !== 1 || e.target.closest('.table-wrap, input, textarea')) return;
  touch = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() };
}, { passive: true });
$('#view').addEventListener('touchend', (e) => {
  if (!touch || !state.plan) return;
  const dx = e.changedTouches[0].clientX - touch.x, dy = e.changedTouches[0].clientY - touch.y;
  const quick = Date.now() - touch.t < 800;
  touch = null;
  if (!quick || Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
  const ws = state.plan.weeks, i = ws.findIndex((w) => w.num === +location.hash.split('/')[2]);
  const next = ws[i + (dx < 0 ? 1 : -1)];
  if (i < 0 || !next) return;
  swipeDir = dx < 0 ? 1 : -1;
  location.replace('#/week/' + next.num); // replace, so Back still returns to the Plan tab
}, { passive: true });
// Back: the page before, if it was in this app; otherwise one level up.
let navInApp = false;
window.addEventListener('hashchange', () => { navInApp = true; });
$('#back').addEventListener('click', () => {
  if (navInApp) { history.back(); return; }
  const r = location.hash.replace(/^#\/?/, '').split('/');
  location.replace(r[0] === 'gym' ? (r[2] ? '#/gym/' + r[1] : '#/gym') : '#/plan');
});
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  // A new version took over: reload once to show it (not on the very first install).
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !reloaded) { reloaded = true; location.reload(); } });
}
boot();
