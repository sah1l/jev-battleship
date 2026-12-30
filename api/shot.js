import { TypeSafeClient, choice } from '@typesafe-ai/sdk';
import { caller, readBody, reply, sameOrigin, setting } from '../lib/request.js';
import { take } from '../lib/store.js';
const N = 8;

const FLEET = [4, 3, 3, 2];
const ROWS = 'ABCDEFGH';
const label = i => ROWS[Math.floor(i / N)] + (i % N + 1);

// Two 4 s attempts and at most 1 s between them stay inside the function's maxDuration.
// Without the cap the SDK sleeps for as long as a Retry-After header asks, up to a minute.
let client;
const getClient = () => client ??= new TypeSafeClient({ timeout: 4000, retry: { maxRetries: 1, maxRetryAfterMs: 1000 } });

// One player fires at most about 26 times a minute. The first two limits are per address and leave
// room for people sharing one. The last is for everyone together and bounds the daily bill.
const DAY = 86_400;
const limits = who => [
  { key: `shot-minute:${who}`, limit: setting('LIMIT_SHOTS_PER_MINUTE', 60), seconds: 60, error: 'slow_down' },
  { key: `shot-day:${who}`, limit: setting('LIMIT_SHOTS_PER_DAY', 1500), seconds: DAY, error: 'daily_limit' },
  { key: 'shot-day:all', limit: setting('LIMIT_SHOTS_PER_DAY_ALL', 20_000), seconds: DAY, error: 'daily_limit' },
];

function validRemaining(remaining) {
  if (!Array.isArray(remaining) || !remaining.length || remaining.length > FLEET.length) return false;
  const pool = [...FLEET];
  for (const len of remaining) {
    const at = pool.indexOf(len);
    if (at < 0) return false;
    pool.splice(at, 1);
  }
  return true;
}

// Only a position a real game can reach is worth a paid call.
export function validPosition(board, remaining) {
  if (typeof board !== 'string' || !/^[.ox#]{64}$/.test(board) || !board.includes('.') || !validRemaining(remaining)) return false;
  const count = ch => board.split(ch).length - 1, sum = a => a.reduce((x, y) => x + y, 0);
  const afloat = sum(remaining);
  // Every sunk ship is fully marked, and every ship still afloat has at least one cell not hit.
  return count('#') === sum(FLEET) - afloat && count('x') <= afloat - remaining.length;
}

// Jev decides every shot. Local code only presents the observed board and keeps the move legal.
export function buildRequest(board, remaining, { random = Math.random } = {}) {
  const states = { '.': 'need-to-check', o: 'miss', x: 'hit', '#': 'sunk' };
  const grid = Object.fromEntries(Array.from({ length: N }, (_, r) =>
    [ROWS[r], Array.from({ length: N }, (_, c) => states[board[r * N + c]])]));
  const at = (r, c) => r < 0 || r >= N || c < 0 || c >= N ? 'edge' : states[board[r * N + c]];
  // Observed surroundings of a cell, as facts: no fit counts, scores or preferred targets.
  const describe = i => {
    const r = Math.floor(i / N), c = i % N;
    return `${label(i)}. Neighbours: up ${at(r - 1, c)}, down ${at(r + 1, c)}, left ${at(r, c - 1)}, right ${at(r, c + 1)}. ` +
      `One further: up ${at(r - 2, c)}, down ${at(r + 2, c)}, left ${at(r, c - 2)}, right ${at(r, c + 2)}.`;
  };
  // Legality only: a fired cell is not a valid answer, so it is not offered.
  const all = Array.from({ length: N * N }, (_, i) => i), open = all.filter(i => board[i] === '.');
  // A choice needs two labels, so the final untested cell is offered alongside the fired ones.
  const options = (open.length < 2 ? all : open).map(i => [label(i), describe(i)]);
  // Change presentation order only; every option retains the same text.
  for (let i = options.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [options[i], options[j]] = [options[j], options[i]];
  }
  const criteria = Object.fromEntries(options);
  return {
    state: {
      board_size: '8 rows A-H, 8 columns 1-8. A1 is top left; H8 is bottom right.',
      initial_ship_lengths: FLEET,
      remaining_ship_lengths: remaining,
      cell_states: {
        'need-to-check': 'Not fired at yet. May contain a remaining ship. This is the only selectable state.',
        miss: 'Already fired at: empty water. Cannot contain a ship. Do not select.',
        hit: 'Already fired at: part of a ship still afloat. Find its other cells. Do not select this cell again.',
        sunk: 'Already fired at: part of a destroyed ship. That ship is finished and excluded from remaining_ship_lengths. Do not select.',
      },
      rules: 'Each ship is a straight, consecutive horizontal or vertical line of its stated length. Ships cannot overlap but may touch. Remaining ships cannot pass through miss or sunk cells. A ship is sunk only when all its cells are hit.',
      grid,
      grid_order: 'Each row lists columns 1 through 8, left to right.',
    },
    questions: {
      shot: choice('Battleship: choose the next cell to fire at, to sink all remaining ships in as few shots as possible. Each option lists the state of its four neighbours, then the state of the cells one further in the same four directions. ' +
        'If any option has a hit neighbour, choose one of those. Best is an option where the same direction is hit both as neighbour and one further, for example "down hit" in both lists: it continues a line of hits. ' +
        'Otherwise choose an option whose neighbours are all need-to-check, in the largest untouched area. Avoid options with miss, sunk or edge neighbours.', criteria),
    },
  };
}

// Select directly from Jev's distribution; the only restriction is a legal shot.
export function selectShot(board, probabilities) {
  let target = null, best = -1;
  for (let i = 0; i < N * N; i++) {
    if (board[i] !== '.') continue;
    const p = probabilities?.[label(i)];
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
      throw new Error(`Missing or invalid probability for ${label(i)}`);
    }
    if (p > best) { target = label(i); best = p; }
  }
  if (target === null || best <= 0) throw new Error('No positive probability for an untested cell');
  return { choice: target, confidence: best };
}

export default async function handler(req, res) {
  const send = reply(res);
  if (req.method !== 'POST') return send(405, { error: 'method' });
  if (!sameOrigin(req)) return send(403, { error: 'origin' });

  let body;
  try { body = await readBody(req); } catch { return send(400, { error: 'body' }); }
  const { board, remaining } = body || {};
  if (!validPosition(board, remaining)) return send(400, { error: 'board' });
  const blocked = await take(limits(caller(req)));
  if (blocked) return send(429, { error: blocked.rule.error }, { 'retry-after': blocked.retryAfter });

  const started = performance.now();
  try {
    if (!process.env.TYPESAFE_API_KEY) return send(503, { error: 'no_key' });
    const result = await getClient().systemOne(buildRequest(board, remaining));
    const answer = result.answers.shot;
    const selected = selectShot(board, answer.probabilities);
    send(200, {
      choice: selected.choice,
      confidence: selected.confidence,
      probabilities: answer.probabilities,
      ms: Math.round(performance.now() - started),
      model: result.model,
      tokens: result.usage?.input_tokens || 0,
      outputTokens: result.usage?.output_tokens || 0,
      source: 'jev',
    });
  } catch (err) {
    console.error('jev call failed', err?.status, err?.message);
    send(err?.status === 429 ? 429 : 502, { error: 'jev_unavailable' });
  }
}
