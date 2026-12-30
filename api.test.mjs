import test from 'node:test';
import assert from 'node:assert/strict';

// No network: the stub answers for Jev, and for the store when a test configures one.
process.env.TYPESAFE_API_KEY = 'test';
for (const name of ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) delete process.env[name];
let jevCalls = 0, storeCalls = [], jevReply = null, storeReply = () => ({ result: 0 });
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  if (String(url).startsWith('https://store.test')) { storeCalls.push(body); return json(storeReply(body)); }
  jevCalls++;
  if (jevReply) return jevReply();
  const cells = Object.keys(body.questions.shot.criteria);
  return json({ model: 'jev', answers: { shot: { type: 'choice', choice: cells[0], probabilities: Object.fromEntries(cells.map(c => [c, 1 / cells.length])) } },
    usage: { input_tokens: 3600, output_tokens: 400 } });
};
console.log = () => {};
console.error = () => {};

const { default: shot, validPosition } = await import('./api/shot.js');
const { default: event, parseEvent } = await import('./api/event.js');
const { take } = await import('./lib/store.js');
const { scoreOf } = await import('./public/score.js');
const { summarize } = await import('./stats.mjs');

const opening = { board: '.'.repeat(64), remaining: [4, 3, 3, 2] };
let address = 0;
const fresh = () => `10.0.0.${++address}`;
async function post(handler, body, { ip = fresh(), headers = { origin: 'https://game.test' }, method = 'POST' } = {}) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = JSON.parse(b); } };
  await handler({ method, body, headers: { host: 'game.test', 'x-forwarded-for': ip, ...headers } }, res);
  return res;
}

test('a shot is answered with its tokens in both directions', async () => {
  const res = await post(shot, opening);
  assert.equal(res.statusCode, 200);
  assert.deepEqual([res.body.tokens, res.body.outputTokens], [3600, 400]);
});

test('requests from other sites and from scripts never reach Jev', async () => {
  const before = jevCalls;
  for (const headers of [{ origin: 'https://evil.test' }, { origin: 'null' }, {}, { 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await post(shot, opening, { headers })).statusCode, 403);
  }
  assert.equal(jevCalls, before);
  assert.equal((await post(shot, opening, { headers: { 'sec-fetch-site': 'same-origin' } })).statusCode, 200);
});

test('only positions a real game can reach are accepted', async () => {
  const board = marks => marks + '.'.repeat(64 - marks.length);
  assert.ok(validPosition(board(''), [4, 3, 3, 2]));
  assert.ok(validPosition(board('##oxxx'), [4, 3, 3]));
  assert.ok(validPosition(board('x'.repeat(8)), [4, 3, 3, 2]));
  assert.ok(!validPosition(board('x'.repeat(9)), [4, 3, 3, 2]), 'more hits than ships still afloat can carry');
  assert.ok(!validPosition(board('##'), [4, 3, 3, 2]), 'sunk cells but no ship missing');
  assert.ok(!validPosition(board(''), [4, 3, 3]), 'a ship missing but no sunk cells');
  assert.ok(!validPosition(board(''), []));
  assert.ok(!validPosition('.'.repeat(63), [4, 3, 3, 2]));
  const before = jevCalls;
  for (const body of ['null', 'not json', { board: 'x'.repeat(63) + '.', remaining: [2] }]) assert.equal((await post(shot, body)).statusCode, 400);
  assert.equal(jevCalls, before);
});

test('an address is limited without affecting others, and is told when to come back', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const ip = fresh();
  for (let i = 0; i < 60; i++) assert.equal((await post(shot, opening, { ip })).statusCode, 200);
  const before = jevCalls, res = await post(shot, opening, { ip });
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.error, 'slow_down');
  assert.ok(res.headers['retry-after'] >= 1 && res.headers['retry-after'] <= 60);
  assert.equal(jevCalls, before);
  assert.equal((await post(shot, opening)).statusCode, 200);
});

test('retrying while blocked does not extend the block', async () => {
  const rules = [{ key: 'retry', limit: 2, seconds: 60 }], start = 6_000_000;
  const at = s => take(rules, start + s * 1000);
  assert.equal(await at(0), null);
  assert.equal(await at(1), null);
  for (let s = 2; s < 60; s++) assert.equal((await at(s)).retryAfter, 60 - s);
  assert.equal(await at(60), null);
});

test('a caller over their own limit does not use up the shared one', async () => {
  const rules = who => [{ key: `own:${who}`, limit: 1, seconds: 60 }, { key: 'shared', limit: 2, seconds: 60 }];
  assert.equal(await take(rules('a'), 0), null);
  for (let i = 0; i < 10; i++) assert.equal((await take(rules('a'), 0)).rule.key, 'own:a');
  assert.equal(await take(rules('b'), 0), null);
  assert.equal((await take(rules('c'), 0)).rule.key, 'shared');
});

test('with a store, limits are shared through it, addresses are hashed, and an outage falls back to local counting', async () => {
  Object.assign(process.env, { KV_REST_API_URL: 'https://store.test', KV_REST_API_TOKEN: 'secret' });
  try {
    storeReply = () => ({ result: 3 });
    const full = await post(shot, opening, { ip: '203.0.113.9' });
    assert.deepEqual([full.statusCode, full.body.error], [429, 'daily_limit']);
    assert.ok(!JSON.stringify(storeCalls).includes('203.0.113.9'));
    storeReply = () => ({ error: 'ERR down' });
    assert.equal((await post(shot, opening)).statusCode, 200);
    assert.equal((await post(event, { type: 'started', game: '0'.repeat(36), shots: 0, jevShots: 0, hits: 0, jevHits: 0, seconds: 0 })).statusCode, 502);
  } finally { delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN; storeReply = () => ({ result: 0 }); }
});

test('a long Retry-After from Jev is not waited out', async () => {
  jevReply = () => json({ error: { message: 'busy' } }, 429, { 'retry-after': '20' });
  try {
    const start = performance.now(), res = await post(shot, opening);
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.error, 'jev_unavailable');
    assert.ok(performance.now() - start < 2000);
  } finally { jevReply = null; }
});

const game = '123e4567-e89b-42d3-a456-426614174000';
test('game events are checked against the rules and scored here, not by the browser', async () => {
  const win = { type: 'finished', game, shots: 40, jevShots: 39, hits: 12, jevHits: 9, seconds: 200, score: 99999 };
  assert.deepEqual(parseEvent(win, 0), { at: '1970-01-01T00:00:00.000Z', type: 'finished', game, shots: 40, jevShots: 39, hits: 12, jevHits: 9, seconds: 200, won: true, score: 815 });
  assert.equal(parseEvent({ ...win, shots: 30, jevShots: 30, hits: 5, jevHits: 12 }).score, 125);
  for (const bad of [{ hits: 11 }, { shots: 11, jevShots: 11 }, { jevHits: 12 }, { jevShots: 41 }, { shots: 65, jevShots: 64 }, { shots: 1.5 }, { seconds: -1 },
    { game: 'x' }, { type: 'other' }, { type: 'left' }, { type: 'started' }]) assert.equal(parseEvent({ ...win, ...bad }), null, JSON.stringify(bad));
  // sendBeacon posts a plain string.
  assert.equal((await post(event, JSON.stringify(win))).statusCode, 202);
  assert.equal((await post(event, 'nonsense')).statusCode, 400);
  assert.equal((await post(event, JSON.stringify(win), { headers: {} })).statusCode, 403);
});

test('any win outscores any loss', () => {
  assert.ok(scoreOf({ shots: 64, hits: 12, jevHits: 11 }) > scoreOf({ shots: 64, hits: 11, jevHits: 12 }));
});

test('the summary counts each game once, from where it ended', () => {
  const row = (id, type, shots, more = {}) => ({ at: '2026-12-30T10:00:00.000Z', game: id, type, shots, seconds: 60, ...more });
  const { total, days } = summarize([
    row('a', 'started', 0), row('a', 'left', 5), row('a', 'finished', 30, { won: true, score: 900 }), row('a', 'left', 29),
    row('b', 'started', 0), row('b', 'left', 7), row('b', 'left', 3),
    row('c', 'started', 0), row('c', 'finished', 25, { won: false, score: 100, at: '2026-12-31T00:01:00.000Z' }),
    row('d', 'started', 0),
  ]);
  assert.deepEqual([total.started, total.finished, total.finishRate, total.playerWins, total.jevWins, total.bestScore, total.unfinished, total.medianShotWhenLeft],
    [4, 2, '50%', 1, 1, 900, 2, 7]);
  assert.deepEqual(Object.keys(days), ['2026-12-30']);
});
