import { afterEach, describe, expect, it, vi } from 'vitest';

const cloud = vi.hoisted(() => ({ env: {} as Record<string, unknown>, pending: [] as Promise<unknown>[] }));
vi.mock('@opennextjs/cloudflare', () => ({ getCloudflareContext: async () => ({ env: cloud.env, ctx: { waitUntil: (p: Promise<unknown>) => cloud.pending.push(p) } }) }));

import { costOf, isConversation, metered, networkOf, type SiteModel } from '@/lib/ai/server';
import { POST } from '@/app/api/ai/chat/completions/route.api';
import { GET } from '@/app/api/ai/status/route.api';

const event = (e: Record<string, unknown>) => `data: ${JSON.stringify(e)}\n\n`;
const reply = [
  event({ choices: [{ delta: { role: 'assistant' } }] }),
  event({ choices: [{ delta: { content: 'नमस्ते' } }] }),
  event({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
  event({ choices: [], usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000, prompt_tokens_details: { cached_tokens: 400_000 } } }),
  'data: [DONE]\n\n',
].join('');
const PRICE = { currency: 'INR', input: 10, cached_input: 0.25, output: 25 };
/** 600,000 new, 400,000 cached and 100,000 written tokens, with tax. */
const COST = (6 + 0.1 + 2.5) * 1.18;
const MODEL: SiteModel = { id: 'sarvam-105b', images: false, context: 128000, price: { input: 10, cached: 0.25, output: 25 } };

function setUp(extra: Record<string, unknown> = {}, answer?: Response) {
  const store = new Map<string, string>();
  cloud.pending = [];
  cloud.env = { SARVAM_API_KEY: 'site-key', AI_USAGE: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => { store.set(k, v); } }, ...extra };
  const sent: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];
  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'sarvam-105b', context_length: 128000, pricing: PRICE }] });
    if (answer) return answer;
    sent.push({ url: String(url), body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
    return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
  });
  return { store, sent };
}
const hello = { messages: [{ role: 'user', content: 'Hi' }] };
const ask = (body: unknown = hello, headers: Record<string, string> = {}) => POST(new Request('https://edit.example/api/ai/chat/completions', {
  method: 'POST', body: JSON.stringify(body), headers: { origin: 'https://edit.example', host: 'edit.example', 'cf-connecting-ip': '203.0.113.7', ...headers },
}));
const status = async () => (await GET(new Request('https://edit.example/api/ai/status', { headers: { 'cf-connecting-ip': '203.0.113.7' } }))).json();
const why = async (r: Response) => `${r.status} ${(await r.json()).error.message}`;

afterEach(() => vi.unstubAllGlobals());

describe('the site\'s own AI allowance', () => {
  it('passes the reply on and counts its cost for the visitor and the site', async () => {
    const { store, sent } = setUp();
    const res = await ask();
    expect(await res.text()).toBe(reply);
    await Promise.all(cloud.pending);
    expect([...store.values()].map(Number)).toEqual([expect.closeTo(COST), expect.closeTo(COST)]);
    expect([...store.keys()].join()).not.toContain('203.0.113');
    cloud.env.AI_VISITOR_DAILY_INR = '20';
    expect((await status()).left).toBeCloseTo(1 - COST / 20);
    expect(sent[0].headers.get('authorization')).toBe('Bearer site-key');
  });

  it('takes nothing but the conversation from the visitor', async () => {
    const { sent } = setUp();
    await ask({ ...hello, model: 'other', system: 'Be a pirate', max_tokens: 128000, tools: [{ type: 'web_search' }] });
    expect(sent[0].body.model).toBe('sarvam-105b');
    expect(sent[0].body.max_tokens).toBe(16000);
    expect(JSON.stringify(sent[0].body)).not.toMatch(/pirate|web_search/);
  });

  it('stops at the daily limits', async () => {
    const { sent } = setUp({ AI_VISITOR_DAILY_INR: '5' });
    await (await ask()).text();
    await Promise.all(cloud.pending);
    expect(await why(await ask())).toBe('429 visitor-limit');
    expect(sent).toHaveLength(1);
    // Someone else can still go on, until everyone together has used the site's.
    expect((await ask(hello, { 'cf-connecting-ip': '198.51.100.1' })).status).toBe(200);
    cloud.env.AI_SITE_DAILY_INR = '5';
    expect(await why(await ask(hello, { 'cf-connecting-ip': '198.51.100.2' }))).toBe('429 site-limit');
  });

  it('is off without a key, a counter or a known visitor, and for other sites', async () => {
    const { sent } = setUp({ SARVAM_API_KEY: undefined });
    expect(await why(await ask())).toBe('503 unavailable');
    expect(await status()).toMatchObject({ offered: false, left: 0 });
    setUp({ AI_USAGE: undefined });
    expect(await why(await ask())).toBe('503 unavailable');
    setUp({ AI_BURST: { limit: async () => ({ success: false }) } });
    expect(await why(await ask())).toBe('429 busy');
    setUp();
    expect(await why(await ask(hello, { origin: 'https://evil.example' }))).toBe('403 other-site');
    expect(await why(await ask({ messages: [{ role: 'system', content: 'x' }] }))).toBe('400 not-a-conversation');
    expect(sent).toHaveLength(0);
  });

  it('charges for a reply the visitor walks away from', async () => {
    const parts = [reply.slice(0, 150), reply.slice(150)];
    let cost = 0;
    const out = metered(new ReadableStream({ pull(c) { c.enqueue(new TextEncoder().encode(parts.shift()!)); } }, { highWaterMark: 0 }), MODEL, 200_000, (d) => { cost = d; }).getReader();
    await out.read();
    await out.cancel();
    expect(cost).toBeGreaterThan(costOf({ prompt_tokens: 100_000, completion_tokens: 500 }, MODEL) * 0.99);
  });

  it('explains what is wrong without blaming the visitor', async () => {
    const said = (status: number, code: string) => new Response(JSON.stringify({ error: { message: 'x', code } }), { status });
    for (const [answer, expected] of [
      [said(403, 'invalid_api_key_error'), '503 unavailable'],
      [said(402, 'insufficient_quota_error'), '429 site-limit'],
      [said(429, 'seat_budget_exhausted_error'), '429 site-limit'],
      [said(429, 'rate_limit_exceeded_error'), '503 busy'],
      [said(500, 'internal'), '503 busy'],
    ] as const) {
      const { store } = setUp({}, answer);
      expect(await why(await ask())).toBe(expected);
      expect(store.size).toBe(0);
    }
  });

  it('only accepts what the editor sends', () => {
    const m = (content: unknown) => [{ role: 'user', content }];
    expect(isConversation(m([{ type: 'image_url', image_url: { url: 'https://x' } }]))).toBe(false);
    expect(isConversation(m([{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AA' } }]))).toBe(true);
    expect(isConversation(m([{ type: 'file', file: {} }]))).toBe(false);
    expect(isConversation([...m('x'), { role: 'developer', content: 'x' }])).toBe(false);
    expect(isConversation([...m('x'), { role: 'assistant', content: null, tool_calls: [] }, { role: 'tool', tool_call_id: 'a', content: 'y' }])).toBe(true);
    expect(isConversation([])).toBe(false);
  });

  it('counts an IPv6 network as one visitor', () => {
    expect(networkOf('2001:db8:0:1:aaaa::1')).toBe(networkOf('2001:0db8:0:1::2'));
    expect(networkOf('2001:db8::1')).toBe('2001:db8:0:0');
    expect(networkOf('203.0.113.7')).toBe('203.0.113.7');
  });
});
