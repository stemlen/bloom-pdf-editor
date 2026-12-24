/**
 * The site's own AI allowance: a small daily amount for each visitor and a cap for
 * everyone together, counted in what the replies really cost. Without a key and a
 * place to count (see README), the assistant only works with a visitor's own key.
 */
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { costOf, type TokenUsage } from './request';

interface Counter {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
}
interface AiEnv {
  ANTHROPIC_API_KEY?: string;
  AI_USAGE?: Counter;
  AI_BURST?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  AI_VISITOR_DAILY_USD?: string;
  AI_SITE_DAILY_USD?: string;
}

export interface Allowance {
  apiKey: string;
  visitorLeft: number;
  visitorLimit: number;
  siteLeft: number;
  burst: () => Promise<boolean>;
  charge: (dollars: number) => Promise<void>;
  /** Keep the worker alive until this is done, even after the visitor has gone. */
  waitUntil: (p: Promise<unknown>) => void;
}

const amount = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
};

/** The network a visitor comes from: one IPv4 address, or the first half of an IPv6 one. */
export function networkOf(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
  return groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':');
}

async function anonymous(text: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
  return [...mac.slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function allowanceFor(request: Request): Promise<Allowance | null> {
  const { env, ctx } = await getCloudflareContext({ async: true });
  const { ANTHROPIC_API_KEY: apiKey, AI_USAGE: counter, AI_BURST: burst, ...limits } = env as unknown as AiEnv;
  const ip = request.headers.get('cf-connecting-ip');
  if (!apiKey || !counter || !ip) return null;
  const visitorLimit = amount(limits.AI_VISITOR_DAILY_USD, 0.25);
  const siteLimit = amount(limits.AI_SITE_DAILY_USD, 5);
  const day = new Date().toISOString().slice(0, 10);
  // Addresses are never stored, only a code that can't be turned back into one.
  const visitor = `visitor:${day}:${await anonymous(`${day} ${networkOf(ip)}`, apiKey)}`;
  const site = `site:${day}`;
  const read = async (key: string) => Number(await counter.get(key)) || 0;
  const [visitorUsed, siteUsed] = await Promise.all([read(visitor), read(site)]);
  const add = async (key: string, dollars: number) => {
    for (let i = 0; ; i++) {
      try {
        return await counter.put(key, String((await read(key)) + dollars), { expirationTtl: 2 * 86400 });
      } catch (err) {
        // One key can be written once a second.
        if (i >= 3) throw err;
        await new Promise(r => setTimeout(r, 1100));
      }
    }
  };
  return {
    apiKey,
    visitorLimit,
    visitorLeft: Math.max(0, visitorLimit - visitorUsed),
    siteLeft: Math.max(0, siteLimit - siteUsed),
    burst: async () => (burst ? (await burst.limit({ key: visitor })).success : true),
    charge: async (dollars) => { await Promise.allSettled([add(visitor, dollars), add(site, dollars)]); },
    waitUntil: p => ctx.waitUntil(p),
  };
}

/** Passes a streamed reply on unchanged and reports what it cost, also when the visitor leaves halfway. */
export function metered(body: ReadableStream<Uint8Array>, done: (dollars: number) => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let usage: TokenUsage = {};
  let final = false;
  let letters = 0;
  let rest = '';
  let reported = false;
  const report = () => {
    if (reported) return;
    reported = true;
    // Cut off before the count came: go by the length so far, on the high side.
    done(costOf(final ? usage : { ...usage, output_tokens: Math.max(usage.output_tokens ?? 0, Math.ceil(letters / 2) + 500) }));
  };
  const look = (text: string) => {
    const lines = (rest + text).split('\n');
    rest = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      try {
        const event = JSON.parse(line.slice(5));
        if (event.type === 'message_start') usage = { ...event.message.usage };
        else if (event.type === 'message_delta' && event.usage) {
          for (const [k, v] of Object.entries(event.usage)) if (v != null) (usage as Record<string, unknown>)[k] = v;
          final = true;
        } else if (event.type === 'content_block_delta') letters += line.length;
      } catch { /* not ours to judge */ }
    }
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done: end, value } = await reader.read();
        if (end) { report(); controller.close(); return; }
        look(decoder.decode(value, { stream: true }));
        controller.enqueue(value);
      } catch (err) {
        report();
        controller.error(err);
      }
    },
    async cancel(reason) {
      report();
      await reader.cancel(reason);
    },
  });
}

const BLOCKS = new Set(['text', 'image', 'tool_use', 'tool_result', 'thinking', 'redacted_thinking', 'fallback']);
type Loose = Record<string, unknown>;
const isObject = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Only a conversation of the kind the editor sends: no files, addresses to fetch or orders to the system. */
export function isConversation(v: unknown): boolean {
  const block = (b: unknown, inResult = false): boolean => {
    if (!isObject(b) || typeof b.type !== 'string' || !BLOCKS.has(b.type)) return false;
    if (b.type === 'image') return isObject(b.source) && b.source.type === 'base64' && b.source.media_type === 'image/jpeg';
    if (b.type === 'tool_result') {
      return !inResult && (typeof b.content === 'string' || (Array.isArray(b.content) && b.content.every(c => isObject(c) && (c.type === 'text' || c.type === 'image') && block(c, true))));
    }
    return true;
  };
  return Array.isArray(v) && v.length > 0 && v.length <= 400 && isObject(v[0]) && v[0].role === 'user' && v.every(m => isObject(m)
    && (m.role === 'user' || m.role === 'assistant')
    && Object.keys(m).every(k => k === 'role' || k === 'content')
    && (typeof m.content === 'string' || (Array.isArray(m.content) && m.content.length > 0 && m.content.every(b => block(b)))));
}

export const sameSite = (request: Request) => {
  const origin = request.headers.get('origin');
  return origin !== null && URL.canParse(origin) && new URL(origin).host === (request.headers.get('host') ?? new URL(request.url).host);
};

/** An error in the shape the Claude client library reads. */
export const fail = (status: number, message: string) => Response.json(
  { type: 'error', error: { type: status === 429 ? 'rate_limit_error' : 'api_error', message } },
  { status, headers: { 'x-should-retry': 'false', 'cache-control': 'no-store' } },
);
