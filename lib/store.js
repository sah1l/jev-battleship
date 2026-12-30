// Shared state across serverless instances: an Upstash-compatible Redis over REST.
// Optional. Without it the limiter counts per warm instance and events only reach the function log.
const url = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const token = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
export const hasStore = () => Boolean(url() && token());

export async function redis(command, timeout = 500) {
  const res = await fetch(url(), {
    method: 'POST',
    headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(timeout),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(`store ${res.status} ${data.error || ''}`.trim());
  return data.result;
}

// Counts one request against each rule in order and stops at the first one that is full, so a
// caller blocked by their own limit cannot use up the limit shared by everyone.
const TAKE = `for i, key in ipairs(KEYS) do
  local n = redis.call('INCR', key)
  if n == 1 then redis.call('EXPIRE', key, ARGV[i * 2]) end
  if n > tonumber(ARGV[i * 2 - 1]) then return i end
end
return 0`;

const counts = new Map();
let swept = 0;
function takeLocal(keys, rules, now) {
  if (now - swept > 60_000) {
    for (const [key, entry] of counts) if (entry.ends <= now) counts.delete(key);
    swept = now;
  }
  for (const [i, key] of keys.entries()) {
    const entry = counts.get(key) || { n: 0, ends: now + rules[i].seconds * 1000 };
    entry.n++;
    counts.set(key, entry);
    if (entry.n > rules[i].limit) return i + 1;
  }
  return 0;
}

// rules: [{ key, limit, seconds }]. Returns null, or the broken rule and the seconds until it resets.
// Windows are fixed, so requests made while blocked never extend the block.
export async function take(rules, now = Date.now()) {
  const keys = rules.map(r => `limit:${r.key}:${Math.floor(now / (r.seconds * 1000))}`);
  let broken;
  if (hasStore()) {
    try {
      broken = await redis(['EVAL', TAKE, keys.length, ...keys, ...rules.flatMap(r => [r.limit, r.seconds])]);
    } catch (err) {
      console.error('limiter store failed, counting locally', err?.message);
    }
  }
  broken ??= takeLocal(keys, rules, now);
  if (!broken) return null;
  const rule = rules[broken - 1], span = rule.seconds * 1000;
  return { rule, retryAfter: Math.ceil((span - now % span) / 1000) };
}

const KEEP_SECONDS = 180 * 86_400;
const dayKey = at => `events:${new Date(at).toISOString().slice(0, 10)}`;

export const saveEvent = event => redis(['EVAL',
  `redis.call('RPUSH', KEYS[1], ARGV[1]) return redis.call('EXPIRE', KEYS[1], ARGV[2])`,
  1, dayKey(event.at), JSON.stringify(event), KEEP_SECONDS]);

export const readEvents = async at => (await redis(['LRANGE', dayKey(at), 0, -1], 10_000)).map(row => JSON.parse(row));
