/**
 * The site's own AI allowance: a small daily amount for each visitor and a cap for
 * everyone together, counted in what the replies really cost. Without a key and a
 * place to count (see README), the assistant only works with a visitor's own key.
 */
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { chunkReader, type ChatUsage } from './openai';

export const SARVAM = 'https://api.sarvam.ai/v2';

interface Counter {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
}
interface AiEnv {
  SARVAM_API_KEY?: string;
  SARVAM_MODEL?: string;
  AI_USAGE?: Counter;
  AI_BURST?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  AI_VISITOR_DAILY_INR?: string;
  AI_SITE_DAILY_INR?: string;
}

export interface Allowance {
  apiKey: string;
  model: SiteModel;
  /** In rupees, like everything about money here. */
  visitorLeft: number;
  visitorLimit: number;
  siteLeft: number;
  burst: () => Promise<boolean>;
  charge: (rupees: number) => Promise<void>;
  /** Keep the worker alive until this is done, even after the visitor has gone. */
  waitUntil: (p: Promise<unknown>) => void;
}

export interface SiteModel {
  id: string;
  images: boolean;
  context: number;
  /** Rupees for a million tokens, without tax. */
  price: { input: number; cached: number; output: number };
}

/** Used while Sarvam's own list can't be reached. High on purpose: rather stop early than spend more than allowed. */
const UNKNOWN = { images: false, context: 128_000, price: { input: 30, cached: 11, output: 75 } };
const GST = 1.18;
let known: { until: number; models: Map<string, SiteModel> } | null = null;

/** What the model can do and costs today, from Sarvam's public list: prices change. */
async function siteModelFor(id: string): Promise<SiteModel> {
  if (!known || known.until < Date.now()) {
    try {
      const res = await fetch(`${SARVAM}/models`, { signal: AbortSignal.timeout(4000) });
      const { data } = await res.json() as { data: Array<{ id: string; supports_image_input?: boolean; context_length?: number; pricing?: { currency?: string; input?: number; cached_input?: number; output?: number } }> };
      known = {
        until: Date.now() + 3600_000,
        models: new Map(data.flatMap(({ id, supports_image_input, context_length, pricing: p }) => (p?.currency === 'INR' && p.input && p.output
          ? [[id, { id, images: supports_image_input === true, context: context_length ?? UNKNOWN.context, price: { input: p.input, cached: p.cached_input ?? p.input, output: p.output } }] as const] : []))),
      };
    } catch (err) {
      console.error('[AI] Couldn\'t read Sarvam\'s model list:', err);
    }
  }
  return known?.models.get(id) ?? { id, ...UNKNOWN };
}

/** What a reply cost, in rupees with tax. */
export function costOf({ prompt_tokens: input = 0, completion_tokens: output = 0, prompt_tokens_details }: ChatUsage, { price }: SiteModel): number {
  const cached = Math.min(input, prompt_tokens_details?.cached_tokens ?? 0);
  return ((input - cached) * price.input + cached * price.cached + output * price.output) / 1e6 * GST;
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
  const { SARVAM_API_KEY: apiKey, SARVAM_MODEL: model, AI_USAGE: counter, AI_BURST: burst, ...limits } = env as unknown as AiEnv;
  const ip = request.headers.get('cf-connecting-ip');
  if (!apiKey || !counter || !ip) return null;
  const visitorLimit = amount(limits.AI_VISITOR_DAILY_INR, 5);
  const siteLimit = amount(limits.AI_SITE_DAILY_INR, 100);
  const day = new Date().toISOString().slice(0, 10);
  // Addresses are never stored, only a code that can't be turned back into one.
  const visitor = `visitor:${day}:${await anonymous(`${day} ${networkOf(ip)}`, apiKey)}`;
  const site = `site:${day}`;
  const read = async (key: string) => Number(await counter.get(key)) || 0;
  const [visitorUsed, siteUsed, siteModel] = await Promise.all([read(visitor), read(site), siteModelFor(model || 'sarvam-105b')]);
  const add = async (key: string, rupees: number) => {
    for (let i = 0; ; i++) {
      try {
        return await counter.put(key, String((await read(key)) + rupees), { expirationTtl: 2 * 86400 });
      } catch (err) {
        // One key can be written once a second.
        if (i >= 3) throw err;
        await new Promise(r => setTimeout(r, 1100));
      }
    }
  };
  return {
    apiKey,
    model: siteModel,
    visitorLimit,
    visitorLeft: Math.max(0, visitorLimit - visitorUsed),
    siteLeft: Math.max(0, siteLimit - siteUsed),
    burst: async () => (burst ? (await burst.limit({ key: visitor })).success : true),
    charge: async (rupees) => { await Promise.allSettled([add(visitor, rupees), add(site, rupees)]); },
    waitUntil: p => ctx.waitUntil(p),
  };
}

/** Passes a streamed reply on unchanged and reports what it cost, also when the visitor leaves halfway. */
export function metered(body: ReadableStream<Uint8Array>, model: SiteModel, sentLetters: number, done: (rupees: number) => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const read = chunkReader();
  let usage: ChatUsage | null = null;
  let letters = 0;
  let reported = false;
  const report = () => {
    if (reported) return;
    reported = true;
    // Cut off before the count came: go by the length so far, on the high side.
    done(costOf(usage ?? { prompt_tokens: Math.ceil(sentLetters / 2), completion_tokens: Math.ceil(letters / 2) + 500 }, model));
  };
  const look = (text: string) => {
    for (const chunk of read(text)) {
      if (chunk.usage) usage = chunk.usage;
      letters += JSON.stringify(chunk.choices?.[0]?.delta ?? '').length;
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

type Loose = Record<string, unknown>;
const isObject = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Only a conversation of the kind the editor sends: no addresses to fetch, and no orders to the system. */
export function isConversation(v: unknown): boolean {
  const text = (c: unknown) => typeof c === 'string';
  const part = (p: unknown) => isObject(p) && (p.type === 'text' ? text(p.text)
    : p.type === 'image_url' && isObject(p.image_url) && text(p.image_url.url) && (p.image_url.url as string).startsWith('data:image/jpeg;base64,'));
  return Array.isArray(v) && v.length > 0 && v.length <= 600 && isObject(v[0]) && v[0].role === 'user' && v.every((m) => {
    if (!isObject(m)) return false;
    if (m.role === 'user') return text(m.content) || (Array.isArray(m.content) && m.content.length > 0 && m.content.every(part));
    if (m.role === 'tool') return text(m.content) && text(m.tool_call_id);
    return m.role === 'assistant' && (m.content === null || text(m.content)) && (m.tool_calls === undefined || Array.isArray(m.tool_calls));
  });
}

export const sameSite = (request: Request) => {
  const origin = request.headers.get('origin');
  return origin !== null && URL.canParse(origin) && new URL(origin).host === (request.headers.get('host') ?? new URL(request.url).host);
};

/** An error in the shape every service in this format uses. */
export const fail = (status: number, message: string, retryAfter?: string | null) => Response.json(
  { error: { message } },
  { status, headers: { 'cache-control': 'no-store', ...(retryAfter ? { 'retry-after': retryAfter } : {}) } },
);
