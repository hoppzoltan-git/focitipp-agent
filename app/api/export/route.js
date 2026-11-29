import { loadAll, paperAccount, exportToken } from '../../../lib/learning';

export const dynamic = 'force-dynamic';

// A tesztszámla fogadásai táblázatként.
//   format=excel – pontosvesszős, ékezethelyes CSV a magyar Excelhez (letöltés)
//   format=csv   – vesszős CSV (Google Táblázatok IMPORTDATA-hoz)
// Hozzáférés: a csak olvasásra jó t=<exportToken> (az oldal jelszóval védett része adja ki).

const STATE = { won: 'nyert', lost: 'vesztett', void: 'visszajár', pending: 'függőben' };

export async function GET(req) {
  const u = new URL(req.url);
  const fmt = u.searchParams.get('format') === 'csv' ? 'csv' : 'excel';
  if (!process.env.DATA_KEY || u.searchParams.get('t') !== exportToken()) return new Response('Nincs jogosultság.', { status: 401 });
  const { ledger, days } = await loadAll();
  const p = paperAccount(ledger, days);
  const bets = [...p.bets].sort((a, b) => (a.kickoff || a.day).localeCompare(b.kickoff || b.day));
  let bal = p.bankroll;
  const sep = fmt === 'csv' ? ',' : ';';
  const numf = (x) => (x === null || x === undefined || x === '' ? '' : fmt === 'csv' ? String(x) : String(x).replace('.', ','));
  const cell = (v) => { const t = String(v ?? ''); return /[",;\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const rows = [['Szelvény napja', 'Kezdés (utolsó meccs)', 'Típus', 'Meccs(ek)', 'Tipp(ek)', 'Odds', 'Tét (Ft)', 'Állapot', 'Kifizetés (Ft)', 'Nyereség (Ft)', 'Egyenleg (Ft)']];
  for (const b of bets) {
    const settled = b.state !== 'pending';
    const profit = settled ? b.payout - b.stake : '';
    if (settled) bal += profit;
    rows.push([b.day, b.kickoff ? new Date(b.kickoff).toLocaleString('hu-HU', { timeZone: 'Europe/Budapest' }) : '', b.kind, b.matches || b.title, b.legs, numf(b.odds), b.stake, STATE[b.state] || b.state, settled ? b.payout : '', profit, settled ? bal : '']);
  }
  rows.push([]);
  rows.push(['Összesítés', '', '', `Kezdő egyenleg: ${p.bankroll}`, `Lezárt tétek: ${p.staked}`, '', '', `Függő tétek: ${p.openStake}`, `Kifizetés: ${p.returned}`, `Nyereség: ${p.profit}`, `Egyenleg: ${p.balance}`]);
  const body = rows.map((r) => r.map(cell).join(sep)).join('\r\n');
  const headers = { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store' };
  if (fmt === 'excel') headers['content-disposition'] = `attachment; filename="focitipp-tesztszamla-${new Date().toISOString().slice(0, 10)}.csv"`;
  return new Response((fmt === 'excel' ? '﻿' : '') + body, { headers });
}
