import { loadAll, paperAccount, exportToken, PAPER, LIVE, activePeriod, latestTips } from '../../../lib/learning';

export const dynamic = 'force-dynamic';

// A tesztszámla fogadásai táblázatként. Szelvényeknél a fejléc-sor után minden tétel külön sorban.
//   format=excel – pontosvesszős CSV a magyar Excelhez (letöltés)
//   format=csv   – vesszős CSV a Google Táblázatok IMPORTDATA-jához (tizedesvessző idézőjelben)
// Hozzáférés: a csak olvasásra jó t=<exportToken> (az oldal jelszóval védett része adja ki).
const STATE = { won: 'NYERT', lost: 'VESZTETT', void: 'visszajár', pending: 'függőben' };
const LEG = { won: '✓ bejött', lost: '✗ nem jött be', void: 'visszajár', pending: 'függőben' };
const KIND = { 'egyes tipp': 'Egyes tipp', '10-es szorzó': 'Szelvény – 10-es szorzó', 'kisebb kockázat': 'Szelvény – biztonságos', 'max. nyereség': 'Szelvény – max. nyereség' };

const when = (iso) => (iso ? new Date(iso).toLocaleString('hu-HU', { timeZone: 'Europe/Budapest', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');

export async function GET(req) {
  const u = new URL(req.url);
  const fmt = u.searchParams.get('format') === 'csv' ? 'csv' : 'excel';
  if (!process.env.DATA_KEY || u.searchParams.get('t') !== exportToken()) return new Response('Nincs jogosultság.', { status: 401 });
  const { ledger, days } = await loadAll();
  const per = u.searchParams.get('period');
  const P = per === 'test' ? PAPER : per === '2027' ? LIVE : activePeriod();
  const p = paperAccount(ledger, days, latestTips(days), P);
  const bets = [...p.bets].sort((a, b) => (a.kickoff || a.day).localeCompare(b.kickoff || b.day));
  const sep = fmt === 'csv' ? ',' : ';';
  const dec = (x, d = 2) => (x === null || x === undefined || x === '' ? '' : Number(x).toFixed(d).replace('.', ','));
  const cell = (v) => { const t = String(v ?? ''); return /[",;\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const rows = [['#', 'Kezdés', 'Típus', 'Meccs', 'Tipp', 'Odds', 'Eredmény', 'Tét (Ft)', 'Állapot', 'Nyereség (Ft)', 'Egyenleg (Ft)']];
  let bal = p.bankroll, n = 0;
  rows.push(['', '', p.name, '', '', '', '', '', '', '', '']);
  rows.push(['', '', 'Kezdő egyenleg', '', '', '', '', '', '', '', p.bankroll]);
  for (const b of bets) {
    n++;
    const settled = b.state !== 'pending';
    const profit = settled ? b.payout - b.stake : '';
    if (settled) bal += profit;
    if (b.legDetail) {
      rows.push([n, when(b.kickoff), KIND[b.kind] || b.kind, `${b.legDetail.length} tételes szelvény`, '', dec(b.odds), '', b.stake, STATE[b.state], profit, settled ? bal : '']);
      for (const l of b.legDetail) rows.push(['', when(l.kickoff), '   tétel', l.match, l.pick, dec(l.odds), l.score ? `${l.score} · ${LEG[l.out]}` : LEG[l.out], '', '', '', '']);
    } else {
      rows.push([n, when(b.kickoff), KIND[b.kind] || b.kind, b.matches, b.legs, dec(b.odds), b.score || '', b.stake, STATE[b.state], profit, settled ? bal : '']);
    }
  }
  rows.push([]);
  rows.push(['', '', 'ÖSSZESÍTÉS', '', '', '', '', 'Lezárt tét', 'Függő tét', 'Nyereség', 'Egyenleg']);
  rows.push(['', '', '', '', '', '', '', p.staked, p.openStake, p.profit, p.balance]);
  const body = rows.map((r) => r.map(cell).join(sep)).join('\r\n');
  const headers = { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store' };
  if (fmt === 'excel') headers['content-disposition'] = `attachment; filename="focitipp-${P.id}-szamla-${new Date().toISOString().slice(0, 10)}.csv"`;
  return new Response((fmt === 'excel' ? '﻿' : '') + body, { headers });
}
