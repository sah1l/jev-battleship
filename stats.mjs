// Reads the game log back. npm run stats -- 30
// Needs the store's KV_REST_API_URL and KV_REST_API_TOKEN in .env or .env.local.
import { hasStore, readEvents } from './lib/store.js';

const middle = a => a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : null;
const percent = (n, of) => of ? `${Math.round(n / of * 100)}%` : null;

// One row per game, from its last event. A finish outranks anything that arrives after it.
export function summarize(events) {
  const games = new Map();
  for (const e of events) {
    const known = games.get(e.game);
    if (known?.type === 'finished') continue;
    if (!known || e.type === 'finished' || e.shots >= known.shots) games.set(e.game, { ...e, day: known?.day ?? e.at.slice(0, 10) });
  }
  const count = rows => {
    const done = rows.filter(g => g.type === 'finished'), open = rows.filter(g => g.type !== 'finished');
    return {
      started: rows.length, finished: done.length, finishRate: percent(done.length, rows.length),
      playerWins: done.filter(g => g.won).length, jevWins: done.filter(g => !g.won).length,
      medianScore: middle(done.map(g => g.score)), bestScore: done.length ? Math.max(...done.map(g => g.score)) : null,
      medianMinutes: done.length ? +(middle(done.map(g => g.seconds)) / 60).toFixed(1) : null,
      // A game with no later event than its start counts as left at shot 0.
      unfinished: open.length, medianShotWhenLeft: middle(open.map(g => g.shots)),
    };
  };
  const rows = [...games.values()], days = [...new Set(rows.map(g => g.day))].sort();
  return { total: count(rows), days: Object.fromEntries(days.map(day => [day, count(rows.filter(g => g.day === day))])) };
}

if (process.argv[1]?.endsWith('stats.mjs')) {
  for (const file of ['.env.local', '.env']) try { process.loadEnvFile(file); } catch {}
  if (!hasStore()) throw new Error('Set KV_REST_API_URL and KV_REST_API_TOKEN first.');
  const days = Number(process.argv[2] || 30);
  if (!Number.isInteger(days) || days < 1 || days > 180) throw new Error('Days must be 1 to 180');
  const dates = Array.from({ length: days }, (_, k) => Date.now() - (days - 1 - k) * 86_400_000);
  const { total, days: byDay } = summarize((await Promise.all(dates.map(readEvents))).flat());
  console.log(`Games over the last ${days} days, UTC. Unfinished includes games being played right now.`);
  console.table(total);
  console.table(Object.fromEntries(Object.entries(byDay).map(([day, { started, finished, finishRate, playerWins, medianScore }]) =>
    [day, { started, finished, finishRate, playerWins, medianScore }])));
}
