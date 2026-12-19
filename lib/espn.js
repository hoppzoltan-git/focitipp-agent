// Tartalék eredményforrás: az ESPN nyilvános (kulcs nélküli) foci-adatai.
// Akkor használjuk, ha az API-Football nem elérhető (pl. felfüggesztett fiók), vagy a dátumkorlát miatt.
const BASE = 'https://site.api.espn.com/apis/site/v2/sports/soccer';
export const ESPN_TIP_LEAGUES = ['uefa.champions', 'uefa.europa', 'uefa.europa.conf', 'eng.1', 'esp.1'];
export const ESPN_EXTRA_LEAGUES = ['ita.1', 'ger.1', 'fra.1'];

async function getJson(url) {
  const r = await fetch(url, { cache: 'no-store', headers: { 'user-agent': 'Mozilla/5.0 focitipp-agent' } });
  if (!r.ok) throw new Error(`ESPN HTTP ${r.status}`);
  return r.json();
}

const ymd = (d) => d.replace(/-/g, '');

// Egy nap összes meccse a megadott sorozatokban: [{eid, league, date, home, away, completed, goals:[h,a]}]
export async function scoreboard(date, leagues = ESPN_TIP_LEAGUES) {
  const out = [];
  await Promise.all(leagues.map(async (lg) => {
    try {
      const j = await getJson(`${BASE}/${lg}/scoreboard?dates=${ymd(date)}`);
      for (const ev of j.events || []) {
        const c = ev.competitions?.[0];
        const h = c?.competitors?.find((x) => x.homeAway === 'home');
        const a = c?.competitors?.find((x) => x.homeAway === 'away');
        if (!h || !a) continue;
        out.push({
          eid: ev.id, league: lg, date: ev.date,
          home: h.team?.displayName || h.team?.name, away: a.team?.displayName || a.team?.name,
          homeAlt: [h.team?.shortDisplayName, h.team?.name, h.team?.abbreviation].filter(Boolean),
          awayAlt: [a.team?.shortDisplayName, a.team?.name, a.team?.abbreviation].filter(Boolean),
          completed: !!(ev.status?.type?.completed || c?.status?.type?.completed),
          statusName: ev.status?.type?.name || '',
          goals: [Number(h.score), Number(a.score)],
        });
      }
    } catch { /* egy sorozat hibája nem állítja meg a többit */ }
  }));
  return out;
}

// Részletes statisztika egy meccshez: szöglet, sárga, piros lap, játékvezető
export async function summary(league, eid) {
  const j = await getJson(`${BASE}/${league}/summary?event=${eid}`);
  const teams = j.boxscore?.teams || [];
  const comp = j.header?.competitions?.[0];
  const homeId = comp?.competitors?.find((x) => x.homeAway === 'home')?.team?.id;
  const st = { corners: [0, 0], yellow: [0, 0], red: [0, 0] };
  let found = false;
  for (const t of teams) {
    const i = String(t.team?.id) === String(homeId) ? 0 : 1;
    for (const s of t.statistics || []) {
      const v = Number(s.displayValue ?? s.value);
      if (!Number.isFinite(v)) continue;
      if (s.name === 'wonCorners') { st.corners[i] = v; found = true; }
      if (s.name === 'yellowCards') { st.yellow[i] = v; found = true; }
      if (s.name === 'redCards') { st.red[i] = v; found = true; }
    }
  }
  const off = j.gameInfo?.officials || [];
  const ref = off.find((o) => /referee/i.test(o.position?.name || o.position?.displayName || '') && !/assistant|var|fourth/i.test(o.position?.name || ''))?.displayName || off[0]?.displayName || null;
  return { ...(found ? st : { corners: null, yellow: null, red: null }), referee: ref, hasStats: found };
}
