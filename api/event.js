// Anonymous game log: when a game starts, when its player leaves, and how it ends.
// The browser reports these, so they are checked for consistency but cannot be proven.
import { caller, readBody, reply, sameOrigin, setting } from '../lib/request.js';
import { hasStore, saveEvent, take } from '../lib/store.js';
import { CELLS, FLEET_CELLS, scoreOf } from '../public/score.js';

const TYPES = ['started', 'left', 'finished'];
const DAY = 86_400;

// Returns the row to store, or null if no real game could have produced it.
export function parseEvent(body, now = Date.now()) {
  const { type, game, shots, jevShots, hits, jevHits, seconds } = body || {};
  if (!TYPES.includes(type) || typeof game !== 'string' || !/^[0-9a-f-]{36}$/.test(game)) return null;
  const counts = [shots, jevShots, hits, jevHits, seconds];
  if (!counts.every(n => Number.isInteger(n) && n >= 0)) return null;
  // The player fires first and Jev answers, so Jev is level or one shot behind.
  if (shots > CELLS || (jevShots !== shots && jevShots !== shots - 1)) return null;
  if (hits > Math.min(shots, FLEET_CELLS) || jevHits > Math.min(jevShots, FLEET_CELLS)) return null;
  const won = hits === FLEET_CELLS, lost = jevHits === FLEET_CELLS;
  if (type === 'started' ? shots > 0 : type === 'finished' ? won === lost : won || lost) return null;
  const event = { at: new Date(now).toISOString(), type, game, shots, jevShots, hits, jevHits, seconds: Math.min(seconds, DAY) };
  return type === 'finished' ? { ...event, won, score: scoreOf(event) } : event;
}

export default async function handler(req, res) {
  const send = reply(res);
  if (req.method !== 'POST') return send(405, { error: 'method' });
  if (!sameOrigin(req)) return send(403, { error: 'origin' });
  const blocked = await take([
    { key: `event-minute:${caller(req)}`, limit: 30, seconds: 60 },
    { key: 'event-day:all', limit: setting('LIMIT_EVENTS_PER_DAY', 20_000), seconds: DAY },
  ]);
  if (blocked) return send(429, { error: 'slow_down' }, { 'retry-after': blocked.retryAfter });

  let event = null;
  try { event = parseEvent(await readBody(req)); } catch {}
  if (!event) return send(400, { error: 'event' });
  console.log('game event', JSON.stringify(event));
  try { if (hasStore()) await saveEvent(event); }
  catch (err) { console.error('event store failed', err?.message); return send(502, { error: 'store' }); }
  send(202, { ok: true });
}
