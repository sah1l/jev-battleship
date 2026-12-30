// What both endpoints do before trusting a request.
import { createHash } from 'node:crypto';

export const reply = res => (status, body, headers = {}) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'no-store');
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  res.end(JSON.stringify(body));
};

// Browsers always say where a POST came from. A request that does not is a script, so it is refused.
export function sameOrigin(req) {
  const { origin, host } = req.headers;
  if (!origin) return req.headers['sec-fetch-site'] === 'same-origin';
  try { return new URL(origin).host === host; } catch { return false; }
}

// A stable label for one address. Hashed, so no address is ever written to the store.
export function caller(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
  const salt = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
  return createHash('sha256').update(salt + ip).digest('hex').slice(0, 20);
}

export async function readBody(req) {
  if (req.body !== undefined) return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 4096) throw new Error('too large');
  }
  return JSON.parse(raw || '{}');
}

// A positive whole number from the environment, or the default.
export const setting = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};
