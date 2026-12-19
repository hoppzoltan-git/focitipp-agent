import { settleStep, espnSettleStep, espnExtraStep, apiAlive, extraStep, archiveDay, manualResults, addSlip, TRACK } from '../../../lib/learning';
import { readBlobJson } from '../../../lib/blobdata';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Tanulási kör (?key=<DATA_KEY>):
//   step=1                      – a lejátszott meccsek eredményeinek lekérése (legfeljebb 8 kérés), összesítés frissítése
//   archive=blob|repo&day=NAP   – egy meglévő current dokumentum utólagos archiválása (pl. visszamenőleges kiértékeléshez)
//   manual=id:2-1,id2:0-0&day=NAP – kézi végeredmény régi meccsekhez
//   extra=1                     – csak statisztika: Serie A / Bundesliga / Ligue 1 tegnapi meccsei a saját adatbázisba
//   (semmi)                     – az utolsó összesítés (találati arányok, kalibráció, saját adatbázis)
export async function GET(req) {
  const u = new URL(req.url);
  if (!process.env.DATA_KEY || u.searchParams.get('key') !== process.env.DATA_KEY) return Response.json({ error: 'Nincs jogosultság.' }, { status: 401 });
  try {
    const arch = u.searchParams.get('archive');
    if (arch) {
      const day = u.searchParams.get('day') || undefined;
      if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return Response.json({ error: 'Hibás nap.' }, { status: 400 });
      const cur = arch === 'repo'
        ? await fetch(new URL('/data/current.json', u.origin), { cache: 'no-store', headers: { authorization: 'Basic ' + Buffer.from('x:' + (process.env.APP_PASSWORD || '').trim(), 'utf8').toString('base64') } }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
        : await readBlobJson('data/current.json');
      if (!cur?.matches) return Response.json({ error: 'Nincs archiválható current dokumentum.' }, { status: 404 });
      return Response.json({ ok: true, ...(await archiveDay(cur, day)) });
    }
    const show = u.searchParams.get('show');
    if (show) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(show)) return Response.json({ error: 'Hibás nap.' }, { status: 400 });
      const [d, ledger] = await Promise.all([readBlobJson(`history/days/${show}.json`), readBlobJson('history/ledger.json')]);
      if (!d) return Response.json({ error: 'Nincs ilyen archivált nap.' }, { status: 404 });
      return Response.json({ ...d, results: Object.fromEntries(d.matches.filter((m) => m.fixtureId && ledger?.results?.[m.fixtureId]).map((m) => [m.id, ledger.results[m.fixtureId]])) });
    }
    if (u.searchParams.get('addslip')) {
      const day = u.searchParams.get('addslip');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return Response.json({ error: 'Hibás nap.' }, { status: 400 });
      return Response.json(await addSlip(day, JSON.parse(u.searchParams.get('slip') || '{}')));
    }
    if (u.searchParams.get('manual')) {
      const day = u.searchParams.get('day') || '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return Response.json({ error: 'Hibás nap.' }, { status: 400 });
      return Response.json(await manualResults(day, u.searchParams.get('manual')));
    }
    if (u.searchParams.get('espn')) {
      const out = await espnSettleStep();
      return Response.json({ ...out, nextCallAfterSeconds: out.done ? 0 : 5 });
    }
    if (u.searchParams.get('extra')) {
      const alive = await apiAlive();
      const out = alive.ok ? await extraStep() : await espnExtraStep();
      return Response.json({ ...out, nextCallAfterSeconds: out.done ? 0 : 65 });
    }
    if (u.searchParams.get('step')) {
      // előbb API-Football (ha él), utána a még függő meccsekre az ESPN-tartalék
      const api = await settleStep();
      const esp = await espnSettleStep();
      const out = { ...esp, done: api.done && esp.done, apiDown: api.apiDown || null, apiFetched: api.fetched, errors: [...(api.errors || []), ...(esp.errors || [])] };
      return Response.json({ ...out, nextCallAfterSeconds: out.done ? 0 : 65 });
    }
    return Response.json((await readBlobJson(TRACK)) || { error: 'Még nincs összesítés.' });
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}
