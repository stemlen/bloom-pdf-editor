import { afterEach, describe, expect, it, vi } from 'vitest';

const cloud = vi.hoisted(() => ({ env: {} as Record<string, unknown>, pending: [] as Promise<unknown>[] }));
vi.mock('@opennextjs/cloudflare', () => ({ getCloudflareContext: async () => ({ env: cloud.env, ctx: { waitUntil: (p: Promise<unknown>) => cloud.pending.push(p) } }) }));

import { isConversation, metered, networkOf } from '@/lib/ai/server';
import { POST } from '@/app/api/ai/v1/messages/route.api';
import { GET } from '@/app/api/ai/status/route.api';

const event = (e: Record<string, unknown>) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
const reply = [
  event({ type: 'message_start', message: { usage: { input_tokens: 10000, output_tokens: 1 } } }),
  event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'नमस्ते' } }),
  event({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1000 } }),
  event({ type: 'message_stop' }),
].join('');

function setUp(extra: Record<string, unknown> = {}) {
  const store = new Map<string, string>();
  cloud.pending = [];
  cloud.env = { ANTHROPIC_API_KEY: 'site-key', AI_USAGE: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => { store.set(k, v); } }, ...extra };
  const sent: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];
  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
    return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
  });
  return { store, sent };
}
const hello = { messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] };
const ask = (body: unknown = hello, headers: Record<string, string> = {}) => POST(new Request('https://edit.example/api/ai/v1/messages', {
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
    // 10,000 in at $4 and 1,000 out at $20 a million.
    expect([...store.values()].map(Number)).toEqual([expect.closeTo(0.06), expect.closeTo(0.06)]);
    expect([...store.keys()].join()).not.toContain('203.0.113');
    expect((await status()).left).toBeCloseTo(1 - 0.06 / 0.25);
    expect(sent[0].headers.get('authorization')).toBe('Bearer site-key');
  });

  it('takes nothing but the conversation from the visitor', async () => {
    const { sent } = setUp();
    await ask({ ...hello, model: 'other', system: 'Be a pirate', max_tokens: 128000, tools: [{ type: 'web_search' }] });
    expect(sent[0].body.model).toBe('claude-opus-5-6');
    expect(sent[0].body.max_tokens).toBe(16000);
    expect(JSON.stringify(sent[0].body)).not.toMatch(/pirate|web_search/);
  });

  it('stops at the daily limits', async () => {
    const { sent } = setUp({ AI_VISITOR_DAILY_USD: '0.05' });
    await (await ask()).text();
    await Promise.all(cloud.pending);
    expect(await why(await ask())).toBe('429 visitor-limit');
    expect(sent).toHaveLength(1);
    // Someone else can still go on, until everyone together has used the site's.
    expect((await ask(hello, { 'cf-connecting-ip': '198.51.100.1' })).status).toBe(200);
    cloud.env.AI_SITE_DAILY_USD = '0.05';
    expect(await why(await ask(hello, { 'cf-connecting-ip': '198.51.100.2' }))).toBe('429 site-limit');
  });

  it('is off without a key, a counter or a known visitor, and for other sites', async () => {
    const { sent } = setUp({ ANTHROPIC_API_KEY: undefined });
    expect(await why(await ask())).toBe('503 unavailable');
    expect(await status()).toEqual({ offered: false, left: 0 });
    setUp({ AI_USAGE: undefined });
    expect(await why(await ask())).toBe('503 unavailable');
    setUp({ AI_BURST: { limit: async () => ({ success: false }) } });
    expect(await why(await ask())).toBe('429 slow-down');
    setUp();
    expect(await why(await ask(hello, { origin: 'https://evil.example' }))).toBe('403 other-site');
    expect(await why(await ask({ messages: [{ role: 'system', content: 'x' }] }))).toBe('400 not-a-conversation');
    expect(sent).toHaveLength(0);
  });

  it('charges for a reply the visitor walks away from', async () => {
    const parts = [reply.slice(0, 300), reply.slice(300)];
    let cost = 0;
    const out = metered(new ReadableStream({ pull(c) { c.enqueue(new TextEncoder().encode(parts.shift()!)); } }, { highWaterMark: 0 }), (d) => { cost = d; }).getReader();
    await out.read();
    await out.cancel();
    expect(cost).toBeGreaterThan(0.04);
  });

  it('only accepts what the editor sends', () => {
    const m = (content: unknown) => [{ role: 'user', content }];
    expect(isConversation(m([{ type: 'image', source: { type: 'url', url: 'https://x' } }]))).toBe(false);
    expect(isConversation(m([{ type: 'document', source: {} }]))).toBe(false);
    expect(isConversation(m([{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'A' } }] }]))).toBe(true);
    expect(isConversation([])).toBe(false);
  });

  it('counts an IPv6 network as one visitor', () => {
    expect(networkOf('2001:db8:0:1:aaaa::1')).toBe(networkOf('2001:0db8:0:1::2'));
    expect(networkOf('2001:db8::1')).toBe('2001:db8:0:0');
    expect(networkOf('203.0.113.7')).toBe('203.0.113.7');
  });
});
