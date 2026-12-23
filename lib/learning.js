import { createHash } from 'node:crypto';
// Tanulási kör: a napi tippek archiválása, kiértékelése a valós eredményekkel,
// és ebből összesítés (találati arány, kalibráció, megtérülés, saját csapat-/játékvezető-adatbázis).
import { readBlobJson, writeBlob, listPrefix } from './blobdata';
import { af, beginBudget, hasRoom, remainingToday } from './apifootball';
import { scoreboard as espnScoreboard, summary as espnSummary, ESPN_TIP_LEAGUES, ESPN_EXTRA_LEAGUES } from './espn';

const DAYS = 'history/days/';
const LEDGER = 'history/ledger.json';
export const TRACK = 'data/track.json';

const budapestDay = (iso) => new Date(iso || Date.now()).toLocaleDateString('sv-SE', { timeZone: 'Europe/Budapest' });
const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const frac = (p) => { const n = num(p); return n === null ? null : n > 1 ? n / 100 : n; };
const r2 = (x) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

// Szöveges magyar tipp → strukturált fogadás (ha a futás nem adott 'bet' mezőt)
const norm = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
export function parsePick(pick, home, away) {
  const p = norm(pick);
  if (!p) return null;
  const line = (() => { const m = String(pick).match(/(\d+)(?:[,.](\d+))?\s*(?:szöglet|szoglet|lap|gól|gol|corner|card|goal)/i); return m ? Number(`${m[1]}.${m[2] || 0}`) : null; })();
  const side = /(felett|folott|over|tobb mint)/.test(p) ? 'over' : /(alatt|under|kevesebb)/.test(p) ? 'under' : null;
  if (line !== null && side) {
    if (/szoglet|corner/.test(p)) return { type: 'CORNERS', sel: side, line };
    if (/lap|card/.test(p)) return { type: 'CARDS', sel: side, line };
    if (/gol|goal/.test(p)) return { type: 'OU', sel: side, line };
  }
  if (/mindket csapat|btts/.test(p)) return { type: 'BTTS', sel: /(nem|no)\b/.test(p) && !/igen/.test(p) ? 'no' : 'yes' };
  if (/\b1x\b/.test(p)) return { type: 'DC', sel: '1X' };
  if (/\bx2\b/.test(p)) return { type: 'DC', sel: 'X2' };
  if (/\b12\b/.test(p)) return { type: 'DC', sel: '12' };
  if (/dontetlen/.test(p) && !/(nem|vagy)/.test(p)) return { type: '1X2', sel: 'D' };
  const hn = norm(home), an = norm(away);
  const first = (n) => n.split(' ').filter((w) => w.length > 2)[0] || n;
  const hit = (n) => n && (p.includes(n) || p.includes(first(n)));
  if (/(gyozelem|nyer|gyoz)/.test(p) && !/vagy/.test(p)) {
    if (hit(hn) && !hit(an)) return { type: '1X2', sel: 'H' };
    if (hit(an) && !hit(hn)) return { type: '1X2', sel: 'A' };
  }
  if (/(vagy dontetlen|nem kap ki|nem veszit)/.test(p)) {
    if (hit(hn) && !hit(an)) return { type: 'DC', sel: '1X' };
    if (hit(an) && !hit(hn)) return { type: 'DC', sel: 'X2' };
  }
  return null;
}
const withBet = (t, text, home, away) => t?.bet || parsePick(text, home, away);

// --- 1) Archiválás: az ingest hívja, amikor a current dokumentum élesedik ---
export async function archiveDay(current, dayOverride) {
  const stats = (await readBlobJson('data/stats.json')) || {};
  const byId = stats.byId || {};
  const day = dayOverride || budapestDay(current.updatedAt);
  const snap = {
    day,
    savedAt: new Date().toISOString(),
    matches: (current.matches || []).map((m) => ({
      id: m.id, fixtureId: num(m.fixtureId), comp: m.comp, kickoff: m.kickoff,
      home: m.home?.name, away: m.away?.name, prob: m.prob || null,
      tip: m.tip ? { pick: m.tip.pick, conf: m.tip.conf, stake: num(m.tip.stake), bet: withBet(m.tip, m.tip.pick, m.home?.name, m.away?.name) } : null,
      corners: byId[m.id]?.corners ? { exp: num(byId[m.id].corners.exp), line: num(byId[m.id].corners.line), tip: byId[m.id].corners.tip, conf: byId[m.id].corners.conf, bet: withBet(byId[m.id].corners, byId[m.id].corners.tip, m.home?.name, m.away?.name) } : null,
      cards: byId[m.id]?.cards ? { exp: num(byId[m.id].cards.exp), line: num(byId[m.id].cards.line), tip: byId[m.id].cards.tip, conf: byId[m.id].cards.conf, bet: withBet(byId[m.id].cards, byId[m.id].cards.tip, m.home?.name, m.away?.name) } : null,
      referee: byId[m.id]?.referee?.name || null,
    })),
    slips: (current.slips || []).map((s) => ({ title: s.title, badge: s.badge, stake: num(s.stake), legs: (s.legs || []).map((l) => { const mm = (current.matches || []).find((x) => x.id === l.matchId); return { matchId: l.matchId, pick: l.pick, odds: num(l.odds), prob: frac(l.prob), bet: withBet(l, l.pick, mm?.home?.name, mm?.away?.name) }; }) })),
  };
  await writeBlob(`${DAYS}${day}.json`, JSON.stringify(snap));
  return { day, archivedMatches: snap.matches.length, withFixtureId: snap.matches.filter((m) => m.fixtureId).length };
}

// --- 2) Eredmények lekérése (lépésenként, a napi keretet kímélve) ---
const FINISHED = new Set(['FT', 'AET', 'PEN']);
const DEAD = new Set(['PST', 'CANC', 'ABD', 'AWD', 'WO']);

function slimResult(f) {
  const st = {};
  for (const t of f.statistics || []) {
    const side = t.team?.id === f.teams.home.id ? 0 : 1;
    for (const s of t.statistics || []) {
      const k = s.type === 'Corner Kicks' ? 'corners' : s.type === 'Yellow Cards' ? 'yellow' : s.type === 'Red Cards' ? 'red' : null;
      if (k) { (st[k] ||= [0, 0])[side] = Number(s.value) || 0; }
    }
  }
  const ft = f.score?.fulltime;
  return {
    fid: f.fixture.id, status: f.fixture.status?.short, date: f.fixture.date, league: f.league?.name,
    referee: f.fixture.referee || null, home: f.teams.home.name, away: f.teams.away.name,
    goals: ft && ft.home !== null ? [ft.home, ft.away] : [f.goals?.home, f.goals?.away],
    corners: st.corners || null, yellow: st.yellow || null, red: st.red || null,
    hasStats: !!(f.statistics && f.statistics.length),
  };
}

export async function loadAll() {
  const ledger = (await readBlobJson(LEDGER)) || { results: {}, tries: {} };
  const blobs = (await listPrefix(DAYS)).sort((a, b) => a.pathname.localeCompare(b.pathname));
  const days = [];
  for (const b of blobs) {
    const r = await fetch(`${b.url}?t=${Date.now()}`, { cache: 'no-store' }).catch(() => null);
    if (r?.ok) days.push(await r.json());
  }
  return { ledger, days };
}

const sameTeam = (a, b) => { const x = norm(a), y = norm(b); if (!x || !y) return false; if (x === y || x.includes(y) || y.includes(x)) return true; const wx = x.split(' ').filter((w) => w.length > 3), wy = new Set(y.split(' ').filter((w) => w.length > 3)); return wx.some((w) => wy.has(w)); };

export async function apiAlive() {
  try { await af('/status'); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
}

export async function settleStep({ maxCalls = 8 } = {}) {
  const alive = await apiAlive();
  if (!alive.ok) {
    const { ledger, days } = await loadAll();
    const summary = summarize(ledger, days);
    await writeBlob(TRACK, JSON.stringify(summary));
    return { done: true, apiDown: alive.error, fetched: 0, pending: 0, errors: [alive.error], summary };
  }
  const { ledger, days } = await loadAll();
  const now = Date.now();
  ledger.dateLists ||= {};
  // Hiányzó API-Football azonosítók pótlása: dátumonként 1 kérés, csapatnév-egyeztetéssel
  const needDates = new Set();
  for (const d of days) for (const m of d.matches) if (!m.fixtureId && m.kickoff && now > Date.parse(m.kickoff) + 2.5 * 3600e3) needDates.add(budapestDay(m.kickoff));
  let resolved = 0;
  const dirty = new Set();
  if (needDates.size) await beginBudget();
  for (const date of needDates) {
    if ((!ledger.dateLists[date] || (ledger.dateLists[date].error && (ledger.dateLists[date].tries || 0) < 2)) && hasRoom(maxCalls)) {
      try {
        const r = await af('/fixtures', { date, timezone: 'Europe/Budapest' });
        ledger.dateLists[date] = (r.response || []).filter((f) => [2, 3, 848, 39, 140].includes(f.league?.id)).map((f) => ({ fid: f.fixture.id, home: f.teams.home.name, away: f.teams.away.name }));
      } catch (e) {
        ledger.dateLists[date] = { error: e.message, tries: (ledger.dateLists[date]?.tries || 0) + 1 };
        // Az ingyenes csomag dátumkorlátja miatt: sorozatonként a teljes szezon-lista (dátum nélkül), egyszer lekérve
        if (/access to this date/i.test(e.message)) {
          ledger.seasonLists ||= {};
          const season = Number(date.slice(0, 4)) - (Number(date.slice(5, 7)) < 7 ? 1 : 0);
          for (const lg of [2, 3, 848, 39, 140]) {
            const key = `${lg}|${season}`;
            if (ledger.seasonLists[key] || !hasRoom(maxCalls)) continue;
            try {
              const r = await af('/fixtures', { league: lg, season, timezone: 'Europe/Budapest' });
              ledger.seasonLists[key] = (r.response || []).map((f) => ({ fid: f.fixture.id, day: budapestDay(f.fixture.date), home: f.teams.home.name, away: f.teams.away.name }));
            } catch (e2) { ledger.seasonLists[key] = { error: e2.message }; }
          }
          const fromSeason = Object.values(ledger.seasonLists).filter(Array.isArray).flat().filter((f) => f.day === date);
          if (fromSeason.length) ledger.dateLists[date] = fromSeason;
        }
      }
    }
    const list = Array.isArray(ledger.dateLists[date]) ? ledger.dateLists[date] : [];
    for (const d of days) for (const m of d.matches) {
      if (m.fixtureId || budapestDay(m.kickoff) !== date) continue;
      const f = list.find((x) => sameTeam(x.home, m.home) && sameTeam(x.away, m.away));
      if (f) { m.fixtureId = f.fid; resolved++; dirty.add(d.day); }
    }
  }
  for (const d of days) if (dirty.has(d.day)) await writeBlob(`${DAYS}${d.day}.json`, JSON.stringify(d));
  const want = new Map();
  for (const d of days) for (const m of d.matches) {
    if (!m.fixtureId) continue;
    const res = ledger.results[m.fixtureId];
    const final = res && (DEAD.has(res.status) || (FINISHED.has(res.status) && res.hasStats));
    const ko = Date.parse(m.kickoff);
    if (!final && Number.isFinite(ko) && now > ko + 2.5 * 3600e3 && (ledger.tries[m.fixtureId] || 0) < 4) want.set(m.fixtureId, ko);
  }
  const queue = [...want.keys()];
  const errors = [];
  let fetched = 0;
  if (queue.length) {
    if (!needDates.size) await beginBudget();
    while (queue.length && hasRoom(maxCalls)) {
      const fid = queue.shift();
      ledger.tries[fid] = (ledger.tries[fid] || 0) + 1;
      try {
        const f = (await af('/fixtures', { id: fid, timezone: 'Europe/Budapest' })).response?.[0];
        if (f) { ledger.results[fid] = slimResult(f); fetched++; }
      } catch (e) {
        errors.push(`${fid}: ${e.message}`);
        if (/keret elfogyott|request limit|rateLimit|Too many/i.test(e.message)) { ledger.tries[fid]--; break; }
      }
    }
  }
  ledger.updatedAt = new Date().toISOString();
  await writeBlob(LEDGER, JSON.stringify(ledger));
  const summary = summarize(ledger, days);
  await writeBlob(TRACK, JSON.stringify(summary));
  const seasonErrors = Object.entries(ledger.seasonLists || {}).filter(([, v]) => v?.error).map(([k, v]) => `szezon ${k}: ${v.error}`);
  const dateErrors = [...seasonErrors, ...[...needDates].filter((d) => ledger.dateLists[d]?.error).map((d) => `${d}: ${ledger.dateLists[d].error}`)];
  return { done: queue.length === 0, fetched, resolvedIds: resolved, dateErrors, checkedDates: [...needDates], pending: queue.length, errors, summary };
}

// Kézi eredmény (olyan régi meccsekhez, amelyeket az ingyenes API már nem ad vissza): csak végeredmény
export async function manualResults(day, spec) {
  const { ledger, days } = await loadAll();
  const blob = days.find((d) => d.day === day);
  if (!blob) throw new Error('Nincs ilyen archivált nap.');
  const done = [];
  for (const item of String(spec).split(',')) {
    const m0 = item.match(/^([A-Za-z0-9_-]+):(\d+)-(\d+)$/);
    if (!m0) continue;
    const m = blob.matches.find((x) => x.id === m0[1]);
    if (!m) continue;
    const fid = m.fixtureId || `m-${day}-${m.id}`;
    m.fixtureId = fid;
    ledger.results[fid] = { fid, status: 'FT', date: m.kickoff, league: m.comp, referee: m.referee, home: m.home, away: m.away, goals: [Number(m0[2]), Number(m0[3])], corners: null, yellow: null, red: null, hasStats: true, manual: true };
    done.push(`${m.home} ${m0[2]}-${m0[3]} ${m.away}`);
  }
  await writeBlob(`${DAYS}${day}.json`, JSON.stringify(blob));
  await writeBlob(LEDGER, JSON.stringify(ledger));
  const summary = summarize(ledger, days);
  await writeBlob(TRACK, JSON.stringify(summary));
  return { done, summary };
}

// Kézi szelvény hozzáadása egy archivált naphoz (pl. a chatben összerakott szelvény a tesztüzembe)
export async function addSlip(day, slip) {
  const { ledger, days } = await loadAll();
  const blob = days.find((d) => d.day === day);
  if (!blob) throw new Error('Nincs ilyen archivált nap.');
  if (!slip?.legs?.length || !slip.badge) throw new Error('Hibás szelvény.');
  for (const l of slip.legs) if (!blob.matches.find((m) => m.id === l.matchId)) throw new Error(`Ismeretlen meccs: ${l.matchId}`);
  blob.slips = (blob.slips || []).filter((x) => x.title !== slip.title);
  blob.slips.push({ title: slip.title, badge: slip.badge, stake: num(slip.stake), legs: slip.legs.map((l) => ({ matchId: l.matchId, pick: l.pick, odds: num(l.odds), prob: frac(l.prob), bet: l.bet })) });
  await writeBlob(`${DAYS}${day}.json`, JSON.stringify(blob));
  const summary = summarize(ledger, days);
  await writeBlob(TRACK, JSON.stringify(summary));
  return { ok: true, slips: blob.slips.length, paper: summary.paper };
}

// --- 2/a) Tartalék kiértékelés az ESPN nyilvános adataiból ---
const ALIAS = [[/\bsahtar\b/g, 'shakhtar'], [/\bdoneck\b|\bdonyeck\b/g, 'donetsk'], [/\bszofia\b/g, 'sofia'], [/\bathen\b/g, 'athens'], [/\bolympiakosz\b/g, 'olympiacos'], [/\bpraha\b/g, 'prague'], [/\bbelgrad\b/g, 'belgrade'], [/\bkoppenhaga\b/g, 'copenhagen'], [/\blisszabon\b/g, 'lisbon'], [/\bmunchen\b/g, 'munich'], [/\bman utd\b/g, 'manchester united'], [/\bman city\b/g, 'manchester city'], [/\bspurs\b/g, 'tottenham'], [/\bwolves\b/g, 'wolverhampton'], [/\binter\b/g, 'internazionale'], [/\bbetis\b/g, 'betis'], [/\bpsg\b/g, 'paris saint germain'], [/\bfehervar\b/g, 'fehervar'], [/\bcrvena zvezda\b/g, 'red star belgrade'], [/\bkobenhavn\b/g, 'copenhagen'], [/\bplzen\b/g, 'plzen'], [/\bbodo glimt\b/g, 'bodo glimt']];
const STOP = new Set(['club', 'city', 'united', 'real', 'sporting', 'athletic', 'atletico', 'olympique', 'borussia', 'fc', 'cf', 'sc', 'ac', 'as', 'rc', 'cd', 'ud', 'sv', 'fk', 'sk', 'afc', 'de', 'la', 'del', 'the']);
const tWords = (x) => { let n = norm(x); for (const [re, to] of ALIAS) n = n.replace(re, to); return n.split(' ').filter((w) => w.length >= 3); };
function teamScore(a, bList) {
  const A = tWords(a);
  let best = 0;
  for (const b of bList) {
    const B = tWords(b);
    if (!A.length || !B.length) continue;
    if (A.join(' ') === B.join(' ')) return 10;
    let sc = 0;
    for (const w of A) for (const v of B) {
      const pre = (() => { let i = 0; while (i < w.length && i < v.length && w[i] === v[i]) i++; return i; })();
      if (w === v || pre >= 5 || (pre >= 4 && Math.min(w.length, v.length) === pre)) sc += STOP.has(w) ? 0.5 : 2;
    }
    best = Math.max(best, sc);
  }
  return best;
}
function findEvent(m, events) {
  let best = null, bestSc = 0;
  for (const e of events) {
    const h = teamScore(m.home, [e.home, ...e.homeAlt]), a = teamScore(m.away, [e.away, ...e.awayAlt]);
    if (h < 2 || a < 2) continue;
    if (h + a > bestSc) { bestSc = h + a; best = e; }
  }
  return best;
}
const utcDay = (iso) => new Date(iso).toISOString().slice(0, 10);

export async function espnSettleStep({ maxDates = 5, maxSummaries = 30 } = {}) {
  const { ledger, days } = await loadAll();
  const now = Date.now();
  ledger.espnDays ||= {};
  ledger.espnMiss ||= {};
  const isFinal = (fid) => { const r = fid && ledger.results[fid]; return r && (DEAD.has(r.status) || (FINISHED.has(r.status) && (r.hasStats || r.manual))); };
  const pend = new Map();
  for (const d of days) for (const m of d.matches) {
    const ko = Date.parse(m.kickoff);
    if (!Number.isFinite(ko) || now < ko + 2.5 * 3600e3 || isFinal(m.fixtureId)) continue;
    const key = `${utcDay(m.kickoff)}|${norm(m.home)}|${norm(m.away)}`;
    if ((ledger.espnMiss[key] || 0) >= 3) continue;
    (pend.get(utcDay(m.kickoff)) || pend.set(utcDay(m.kickoff), []).get(utcDay(m.kickoff))).push({ d, m, key });
  }
  const dates = [...pend.keys()].sort().slice(0, maxDates);
  let resolved = 0, summaries = 0;
  const dirty = new Set(), errors = [], missing = [];
  for (const date of dates) {
    let events = ledger.espnDays[date];
    const fresh = Array.isArray(events) && events.every((e) => e.completed || /POSTPONED|CANCELED/i.test(e.statusName));
    if (!fresh) {
      events = await espnScoreboard(date, ESPN_TIP_LEAGUES);
      // az ESPN a napokat amerikai idő szerint is határolhatja: a késő esti meccsekért a következő napot is megnézzük
      const next = new Date(Date.parse(date) + 86400e3).toISOString().slice(0, 10);
      events = events.concat(await espnScoreboard(next, ESPN_TIP_LEAGUES));
      ledger.espnDays[date] = events;
    }
    for (const { d, m, key } of pend.get(date)) {
      const e = findEvent(m, events);
      if (!e) { ledger.espnMiss[key] = (ledger.espnMiss[key] || 0) + 1; missing.push(`${date} ${m.home} – ${m.away}`); continue; }
      const fid = m.fixtureId || `e${e.eid}`;
      if (/POSTPONED|CANCELED/i.test(e.statusName)) {
        ledger.results[fid] = { fid, status: 'PST', date: e.date, home: e.home, away: e.away, goals: [null, null], source: 'espn' };
      } else if (e.completed) {
        if (summaries >= maxSummaries) continue;
        let st = { corners: null, yellow: null, red: null, referee: null, hasStats: false };
        try { st = await espnSummary(e.league, e.eid); summaries++; } catch (err) { errors.push(`${e.eid}: ${err.message}`); }
        ledger.results[fid] = { fid, status: 'FT', date: e.date, league: e.league, referee: st.referee, home: e.home, away: e.away, goals: e.goals, corners: st.corners, yellow: st.yellow, red: st.red, hasStats: true, noStats: !st.hasStats, source: 'espn' };
      } else continue;
      resolved++;
      // ugyanaz a meccs más napok archívumában is szerepelhet: mindenhol beírjuk az azonosítót
      for (const d2 of days) for (const m2 of d2.matches) if (!m2.fixtureId && utcDay(m2.kickoff) === date && norm(m2.home) === norm(m.home) && norm(m2.away) === norm(m.away)) { m2.fixtureId = fid; dirty.add(d2.day); }
      if (!m.fixtureId) { m.fixtureId = fid; dirty.add(d.day); }
    }
  }
  for (const d of days) if (dirty.has(d.day)) await writeBlob(`${DAYS}${d.day}.json`, JSON.stringify(d));
  ledger.updatedAt = new Date().toISOString();
  await writeBlob(LEDGER, JSON.stringify(ledger));
  const summary = summarize(ledger, days);
  await writeBlob(TRACK, JSON.stringify(summary));
  const remainingDates = [...pend.keys()].length - dates.length;
  return { done: remainingDates === 0 && summaries < maxSummaries, source: 'espn', processedDates: dates, resolved, missing, remainingDates, errors, summary };
}

// ESPN-ből a Serie A / Bundesliga / Ligue 1 tegnapi meccsei a saját adatbázisba
export async function espnExtraStep({ maxSummaries = 30 } = {}) {
  const { ledger, days } = await loadAll();
  const date = new Date(Date.now() - 86400e3).toISOString().slice(0, 10);
  const events = (await espnScoreboard(date, ESPN_EXTRA_LEAGUES)).filter((e) => e.completed);
  let fetched = 0;
  for (const e of events) {
    const fid = `e${e.eid}`;
    if (ledger.results[fid] || fetched >= maxSummaries) continue;
    try {
      const st = await espnSummary(e.league, e.eid);
      ledger.results[fid] = { fid, status: 'FT', date: e.date, league: e.league, referee: st.referee, home: e.home, away: e.away, goals: e.goals, corners: st.corners, yellow: st.yellow, red: st.red, hasStats: true, extra: true, source: 'espn' };
      fetched++;
    } catch { /* kihagyjuk */ }
  }
  await writeBlob(LEDGER, JSON.stringify(ledger));
  const summary = summarize(ledger, days);
  await writeBlob(TRACK, JSON.stringify(summary));
  return { done: true, source: 'espn', date, fetched, extraMatchesInDb: Object.values(ledger.results).filter((r) => r.extra).length, teamsInDb: Object.keys(summary.teams).length };
}

// --- 2/b) Csak statisztika: további ligák lejátszott meccsei (tipp nélkül) a saját adatbázishoz ---
export const EXTRA_LEAGUES = { 135: 'Serie A', 78: 'Bundesliga', 61: 'Ligue 1' };
const EXTRA_MIN_REMAINING = 12; // ennyi napi kérést mindig meghagyunk

export async function extraStep({ maxCalls = 8 } = {}) {
  const { ledger, days } = await loadAll();
  ledger.extraLists ||= {};
  const yesterday = budapestDay(Date.now() - 86400e3);
  await beginBudget();
  const okBudget = () => hasRoom(maxCalls) && (remainingToday() === null || remainingToday() > EXTRA_MIN_REMAINING);
  const errors = [];
  if (!Array.isArray(ledger.extraLists[yesterday]) && okBudget()) {
    try {
      const r = await af('/fixtures', { date: yesterday, timezone: 'Europe/Budapest' });
      ledger.extraLists[yesterday] = (r.response || []).filter((f) => EXTRA_LEAGUES[f.league?.id] && FINISHED.has(f.fixture?.status?.short)).map((f) => f.fixture.id);
    } catch (e) { errors.push(e.message); }
  }
  // csak a tegnapi lista dolgozható fel (az ingyenes csomag dátumkorlátja miatt); a régebbieket elengedjük
  for (const d of Object.keys(ledger.extraLists)) if (d < yesterday) delete ledger.extraLists[d];
  const queue = (ledger.extraLists[yesterday] || []).filter((fid) => !ledger.results[fid] && (ledger.tries[fid] || 0) < 2);
  let fetched = 0;
  while (queue.length && okBudget()) {
    const fid = queue.shift();
    ledger.tries[fid] = (ledger.tries[fid] || 0) + 1;
    try {
      const f = (await af('/fixtures', { id: fid, timezone: 'Europe/Budapest' })).response?.[0];
      if (f) { ledger.results[fid] = { ...slimResult(f), extra: true }; fetched++; }
    } catch (e) {
      errors.push(`${fid}: ${e.message}`);
      if (/keret elfogyott|request limit|rateLimit|Too many/i.test(e.message)) { ledger.tries[fid]--; break; }
    }
  }
  ledger.updatedAt = new Date().toISOString();
  await writeBlob(LEDGER, JSON.stringify(ledger));
  const summary = summarize(ledger, days);
  await writeBlob(TRACK, JSON.stringify(summary));
  const budgetLeft = remainingToday();
  return { done: queue.length === 0 || !(budgetLeft === null || budgetLeft > EXTRA_MIN_REMAINING), fetched, pending: queue.length, remainingToday: budgetLeft, errors, extraMatchesInDb: Object.values(ledger.results).filter((r) => r.extra).length, teamsInDb: Object.keys(summary.teams).length, refereesInDb: Object.keys(summary.referees).length };
}

// --- 3) Fogadások kiértékelése ---
// bet: { type: '1X2'|'DC'|'OU'|'BTTS'|'CORNERS'|'CARDS', sel: 'H'|'D'|'A'|'1X'|'X2'|'12'|'over'|'under'|'yes'|'no', line?, odds?, prob? }
export function evalBet(bet, r) {
  if (!bet || !r) return null;
  if (DEAD.has(r.status)) return 'void';
  if (!FINISHED.has(r.status)) return null;
  const [h, a] = r.goals || [];
  if (h === null || h === undefined) return null;
  const sel = String(bet.sel || '').toUpperCase();
  const ou = (val, line) => {
    if (val === null || line === null) return null;
    if (val === line) return 'void';
    return (sel === 'OVER' ? val > line : val < line) ? 'won' : 'lost';
  };
  switch (String(bet.type || '').toUpperCase()) {
    case '1X2': { const o = h > a ? 'H' : h < a ? 'A' : 'D'; return o === sel ? 'won' : 'lost'; }
    case 'DC': { const o = h > a ? '1' : h < a ? '2' : 'X'; return sel.includes(o) ? 'won' : 'lost'; }
    case 'OU': return ou(h + a, num(bet.line));
    case 'BTTS': { const y = h > 0 && a > 0; return (sel === 'YES') === y ? 'won' : 'lost'; }
    case 'CORNERS': return r.corners ? ou(r.corners[0] + r.corners[1], num(bet.line)) : (r.noStats || r.manual ? 'void' : null);
    case 'CARDS': {
      if (!r.yellow) return r.noStats || r.manual ? 'void' : null;
      const c = r.yellow[0] + r.yellow[1] + (r.red ? r.red[0] + r.red[1] : 0);
      return ou(c, num(bet.line));
    }
    default: return null;
  }
}

const TYPE_HU = { '1X2': '1X2 (győztes)', DC: 'Dupla esély', OU: 'Gólszám (alá/fölé)', BTTS: 'Mindkét csapat gól', CORNERS: 'Szöglet', CARDS: 'Lapok' };

function agg() { return { n: 0, won: 0, lost: 0, void: 0, pSum: 0, pN: 0, stake: 0, ret: 0 }; }
function add(a, outcome, prob, odds) {
  if (outcome === 'void') { a.void++; return; }
  a.n++; if (outcome === 'won') a.won++; else a.lost++;
  if (prob !== null) { a.pSum += prob; a.pN++; }
  if (odds) { a.stake++; if (outcome === 'won') a.ret += odds; }
}
function fin(a) {
  return {
    n: a.n, won: a.won, lost: a.lost, void: a.void,
    hitRate: a.n ? r2(a.won / a.n) : null,
    expected: a.pN ? r2(a.pSum / a.pN) : null,
    roi: a.stake ? r2((a.ret - a.stake) / a.stake) : null,
  };
}

// --- 4) Tesztüzem: képzeletbeli számla (2026-11-29 – 2026-12-31) ---
export const PAPER = {
  id: 'test', name: 'Tesztüzem (2026. nov. 29. – dec. 31.)',
  start: '2026-11-29', end: '2026-12-31', bankroll: 100000,
  stakes: { '10-es szorzó': 1500, 'kisebb kockázat': 1500, 'max. nyereség': 500 },
  singleStake: 500,
};
// 2027: profitmaximáló üzem – a téteket a napi futás számolja (tört Kelly), a szelvény/tipp `stake` mezőjében
export const LIVE = {
  id: '2027', name: 'Kihívás 2027: 5 000 → 1 000 000 Ft',
  start: '2027-01-01', end: '2027-12-31', bankroll: Number(process.env.BANKROLL_2027) || 5000, target: 1000000,
  stakes: {}, singleStake: 0, stakeFromData: true,
};
export const activePeriod = (today = budapestDay()) => (today >= LIVE.start ? LIVE : PAPER);

function slipState(s, ledger) {
  let state = 'won', odds = 1;
  for (const l of s.legs) {
    const fid = s.matchToFid[l.matchId];
    const out = evalBet(l.bet, fid && ledger.results[fid]);
    if (!out) { if (state !== 'lost') state = 'pending'; continue; }
    if (out === 'lost') state = 'lost';
    if (out === 'won') odds *= l.odds || 1;
  }
  return { state, odds };
}

export function latestTips(days) {
  const latest = new Map();
  for (const d of days) for (const m of d.matches) if (m.fixtureId) latest.set(m.fixtureId, { ...m, day: d.day });
  return latest;
}

export function paperAccount(ledger, days, latest = latestTips(days), P = PAPER) {
  const inRange = (d) => d >= P.start && d <= P.end;
  const bets = [];
  const seenSlips = new Set();
  for (const d of days) {
    if (!inRange(d.day)) continue;
    const matchToFid = Object.fromEntries(d.matches.filter((m) => m.fixtureId).map((m) => [m.id, m.fixtureId]));
    for (const s of d.slips || []) {
      if (!s.legs?.length) continue;
      const sk = `${s.badge}|` + s.legs.map((l) => { const b = l.bet || {}; return `${norm((d.matches.find((x) => x.id === l.matchId) || {}).home || l.matchId)}:${b.type || ''}:${b.sel || ''}:${b.line ?? ''}:${b.type ? '' : norm(l.pick)}`; }).sort().join('|');
      if (seenSlips.has(sk)) continue; seenSlips.add(sk);
      const stake = Number(s.stake) || P.stakes[s.badge] || (P.stakeFromData ? 0 : 1000);
      if (!stake) continue;
      const { state, odds } = slipState({ ...s, matchToFid }, ledger);
      const totalOdds = s.legs.reduce((a, l) => a * (l.odds || 1), 1);
      const names = s.legs.map((l) => { const mm = d.matches.find((x) => x.id === l.matchId); return mm ? `${mm.home} – ${mm.away}` : l.matchId; });
      const lastKo = s.legs.map((l) => d.matches.find((x) => x.id === l.matchId)?.kickoff).filter(Boolean).sort().pop() || null;
      const legDetail = s.legs.map((l, i) => { const mm = d.matches.find((x) => x.id === l.matchId); const fid = mm?.fixtureId; const r = fid && ledger.results[fid]; return { match: names[i], kickoff: mm?.kickoff || null, pick: l.pick, odds: l.odds, out: evalBet(l.bet, r) || 'pending', score: r && FINISHED.has(r.status) ? `${r.goals[0]}–${r.goals[1]}` : '' }; });
      bets.push({ day: d.day, kind: s.badge || 'szelvény', title: s.title, matches: names.join(' | '), kickoff: lastKo, stake, odds: r2(totalOdds), state, payout: state === 'won' ? Math.round(stake * odds) : 0, legs: s.legs.map((l) => l.pick).join(' + '), legDetail });
    }
  }
  // Egyes fő tippek (ahol van odds), tippenként fix tét – a legutolsó tipp számít
  for (const [fid, m] of latest) {
    if (!inRange(m.day) || !m.tip?.bet || !(Number(m.tip.conf) >= 1)) continue;
    const odds = num(m.tip.bet.odds);
    if (!odds) continue;
    const sStake = P.stakeFromData ? num(m.tip.stake) : P.singleStake;
    if (!sStake) continue;
    const out = evalBet(m.tip.bet, ledger.results[fid]);
    const state = out || 'pending';
    const r = ledger.results[fid];
    bets.push({ day: m.day, kind: 'egyes tipp', title: `${m.home} – ${m.away}`, matches: `${m.home} – ${m.away}`, score: r && FINISHED.has(r.status) ? `${r.goals[0]}–${r.goals[1]}` : '', kickoff: m.kickoff, stake: sStake, odds, state, payout: state === 'won' ? Math.round(sStake * odds) : state === 'void' ? sStake : 0, legs: m.tip.pick });
  }
  const kinds = {};
  let staked = 0, returned = 0, open = 0;
  const byDay = {};
  for (const b of bets) {
    const k = (kinds[b.kind] ||= { n: 0, won: 0, lost: 0, open: 0, staked: 0, returned: 0 });
    if (b.state === 'pending') { k.open++; open += b.stake; continue; }
    k.n++; if (b.state === 'won') k.won++; else if (b.state === 'lost') k.lost++;
    k.staked += b.stake; k.returned += b.payout; staked += b.stake; returned += b.payout;
    byDay[b.day] = (byDay[b.day] || 0) + b.payout - b.stake;
  }
  let bal = P.bankroll;
  const curve = Object.keys(byDay).sort().map((d) => ({ day: d, balance: (bal += byDay[d]) }));
  const profit = returned - staked;
  return {
    ...P,
    balance: P.bankroll + profit,
    available: P.bankroll + profit - open,
    maxDrawdown: (() => { let pk = P.bankroll, dd = 0; for (const c of curve) { pk = Math.max(pk, c.balance); dd = Math.max(dd, pk - c.balance); } return dd; })(),
    profit, staked, returned, openStake: open,
    roi: staked ? r2(profit / staked) : null,
    kinds: Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k, { ...v, profit: v.returned - v.staked, roi: v.staked ? r2((v.returned - v.staked) / v.staked) : null }])),
    curve,
    recent: bets.filter((b) => b.state !== 'pending').slice(-15).reverse(),
    bets,
    openBets: bets.filter((b) => b.state === 'pending'),
  };
}

export function summarize(ledger, days) {
  // Ugyanaz a meccs több napi futásban is szerepelhet: a legutolsó (kezdéshez legközelebbi) tipp számít.
  const latest = new Map();
  const slipList = [];
  for (const d of days) {
    for (const m of d.matches) if (m.fixtureId) latest.set(m.fixtureId, { ...m, day: d.day });
    for (const s of d.slips || []) slipList.push({ day: d.day, ...s, matchToFid: Object.fromEntries(d.matches.filter((m) => m.fixtureId).map((m) => [m.id, m.fixtureId])) });
  }
  const byType = {}, byConf = {}, calib = { '<40%': agg(), '40–55%': agg(), '55–70%': agg(), '70%+': agg() };
  const recent = [];
  const errs = { corners: [], cards: [], goals: [] };
  let brier = 0, brierN = 0;
  for (const [fid, m] of latest) {
    const r = ledger.results[fid];
    if (!r || !FINISHED.has(r.status)) continue;
    const [h, a] = r.goals;
    // 1X2 valószínűségek kalibrációja (Brier-pontszám)
    if (m.prob) {
      const p = [frac(m.prob.h), frac(m.prob.d), frac(m.prob.a)];
      if (p.every((x) => x !== null)) {
        const o = [h > a, h === a, h < a].map(Number);
        brier += p.reduce((s, x, i) => s + (x - o[i]) ** 2, 0); brierN++;
      }
    }
    if (m.corners?.exp !== null && m.corners?.exp !== undefined && r.corners) errs.corners.push(r.corners[0] + r.corners[1] - m.corners.exp);
    if (m.cards?.exp !== null && m.cards?.exp !== undefined && r.yellow) errs.cards.push(r.yellow[0] + r.yellow[1] + (r.red ? r.red[0] + r.red[1] : 0) - m.cards.exp);
    for (const [src, t] of [['fő tipp', m.tip], ['szöglet', m.corners], ['lap', m.cards]]) {
      if (!t?.bet || Number(t.conf) === 0) continue;
      const out = evalBet(t.bet, r);
      if (!out) continue;
      const type = String(t.bet.type).toUpperCase();
      const odds = num(t.bet.odds);
      let prob = frac(t.bet.prob);
      if (prob === null && m.prob && src === 'fő tipp') {
        const P = { H: frac(m.prob.h), D: frac(m.prob.d), A: frac(m.prob.a) }, sel = String(t.bet.sel).toUpperCase();
        if (type === '1X2') prob = P[sel] ?? null;
        if (type === 'DC' && sel.length === 2) prob = [...sel].reduce((x, c) => x + (P[c === '1' ? 'H' : c === '2' ? 'A' : 'D'] ?? NaN), 0) || null;
      }
      add((byType[type] ||= agg()), out, prob, odds);
      add((byConf[`conf ${t.conf}`] ||= agg()), out, prob, odds);
      if (prob !== null && out !== 'void') add(calib[prob < 0.4 ? '<40%' : prob < 0.55 ? '40–55%' : prob < 0.7 ? '55–70%' : '70%+'], out, prob, odds);
      recent.push({ day: m.day, match: `${r.home} ${h}–${a} ${r.away}`, src, pick: t.pick || t.tip, out });
    }
  }
  // Szelvények
  const slipAgg = {};
  const slipRecent = [];
  const legAgg = agg(), legSeen = new Set();
  // azonos szelvény több napi futásban: csak egyszer számoljuk (nap + cím + tételek)
  const slipSeen = new Set();
  for (const s of slipList) {
    if (!s.legs?.length) continue;
    let state = 'won', odds = 1;
    for (const l of s.legs) {
      const fid = s.matchToFid[l.matchId];
      const out = evalBet(l.bet, fid && ledger.results[fid]);
      if (!out) { state = state === 'lost' ? 'lost' : 'pending'; continue; }
      const lk = `${fid}|${JSON.stringify(l.bet)}`;
      if (!legSeen.has(lk)) { legSeen.add(lk); add(legAgg, out, l.prob, l.odds); if (l.prob !== null && out !== 'void') add(calib[l.prob < 0.4 ? '<40%' : l.prob < 0.55 ? '40–55%' : l.prob < 0.7 ? '55–70%' : '70%+'], out, l.prob, l.odds); }
      if (out === 'lost') state = 'lost';
      if (out === 'won') odds *= l.odds || 1;
    }
    if (state === 'pending') continue;
    const sk = JSON.stringify(s.legs.map((l) => [s.matchToFid[l.matchId], l.bet]));
    if (slipSeen.has(sk)) continue; slipSeen.add(sk);
    const k = s.badge || s.title;
    const a = (slipAgg[k] ||= { n: 0, won: 0, stake: 0, ret: 0 });
    a.n++; a.stake++; if (state === 'won') { a.won++; a.ret += odds; }
    slipRecent.push({ day: s.day, title: s.title, out: state, odds: r2(odds) });
  }
  // Saját adatbázis a lejátszott meccsekből: csapatok és játékvezetők
  const teams = {}, refs = {};
  for (const r of Object.values(ledger.results)) {
    if (!FINISHED.has(r.status) || !r.corners) continue;
    const cards = r.yellow ? [r.yellow[0] + (r.red?.[0] || 0), r.yellow[1] + (r.red?.[1] || 0)] : null;
    [[r.home, 0], [r.away, 1]].forEach(([name, i]) => {
      const t = (teams[name] ||= { n: 0, gf: 0, ga: 0, cf: 0, ca: 0, cards: 0 });
      t.n++; t.gf += r.goals[i]; t.ga += r.goals[1 - i]; t.cf += r.corners[i]; t.ca += r.corners[1 - i]; if (cards) t.cards += cards[i];
    });
    if (r.referee && cards) {
      const name = r.referee.split(',')[0].trim();
      const f = (refs[name] ||= { n: 0, cards: 0 });
      f.n++; f.cards += cards[0] + cards[1];
    }
  }
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  const mae = (a) => (a.length ? a.reduce((s, x) => s + Math.abs(x), 0) / a.length : null);
  const all = agg();
  for (const a of Object.values(byType)) { all.n += a.n; all.won += a.won; all.lost += a.lost; all.void += a.void; all.pSum += a.pSum; all.pN += a.pN; all.stake += a.stake; all.ret += a.ret; }
  const settled = Object.values(ledger.results).filter((r) => FINISHED.has(r.status)).length;
  return {
    updatedAt: new Date().toISOString(),
    firstDay: days[0]?.day || null,
    daysArchived: days.length,
    matchesSettled: settled,
    overall: fin(all),
    byType: Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, { label: TYPE_HU[k] || k, ...fin(v) }])),
    byConf: Object.fromEntries(Object.entries(byConf).sort().map(([k, v]) => [k, fin(v)])),
    calibration: Object.fromEntries(Object.entries(calib).map(([k, v]) => [k, fin(v)])),
    brier1x2: brierN ? { n: brierN, score: r2(brier / brierN), note: 'Alacsonyabb = jobb; a 3 kimenetes véletlen tipp kb. 0,67.' } : null,
    corners: errs.corners.length ? { n: errs.corners.length, bias: r2(mean(errs.corners)), mae: r2(mae(errs.corners)), note: 'bias > 0: a valós szögletszám a becslés fölött volt (alábecsültük).' } : null,
    cards: errs.cards.length ? { n: errs.cards.length, bias: r2(mean(errs.cards)), mae: r2(mae(errs.cards)), note: 'bias > 0: a valós lapszám a becslés fölött volt (alábecsültük).' } : null,
    slipLegs: fin(legAgg),
    slips: Object.fromEntries(Object.entries(slipAgg).map(([k, v]) => [k, { n: v.n, won: v.won, roi: v.stake ? r2((v.ret - v.stake) / v.stake) : null }])),
    recentBets: recent.slice(-30).reverse(),
    recentSlips: slipRecent.slice(-10).reverse(),
    teams: Object.fromEntries(Object.entries(teams).sort((a, b) => b[1].n - a[1].n).slice(0, 250).map(([k, t]) => [k, { n: t.n, goalsFor: r2(t.gf / t.n), goalsAgainst: r2(t.ga / t.n), cornersFor: r2(t.cf / t.n), cornersAgainst: r2(t.ca / t.n), cards: r2(t.cards / t.n) }])),
    referees: Object.fromEntries(Object.entries(refs).sort((a, b) => b[1].n - a[1].n).slice(0, 200).map(([k, f]) => [k, { n: f.n, cardsPerMatch: r2(f.cards / f.n) }])),
    paper: (({ bets, ...rest }) => rest)(paperAccount(ledger, days, latest, activePeriod())),
    paperTest: activePeriod().id === 'test' ? undefined : (({ bets, recent, openBets, ...rest }) => rest)(paperAccount(ledger, days, latest, PAPER)),
    sampleWarning: all.n < 50 ? `Még csak ${all.n} kiértékelt tipp – a korrekciók kb. 50–100 tipp után megbízhatók.` : null,
  };
}

// Csak olvasásra jó token a táblázat-exporthoz (a DATA_KEY-ből származtatva, abból nem visszafejthető)
export const exportToken = () => createHash('sha256').update(`${process.env.DATA_KEY || ''}|export`).digest('hex').slice(0, 24);
