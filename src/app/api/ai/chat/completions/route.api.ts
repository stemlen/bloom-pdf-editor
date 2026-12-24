import { chatRequest, type ChatMessage } from '@/lib/ai/openai';
import { allowanceFor, fail, isConversation, metered, SARVAM, sameSite } from '@/lib/ai/server';

export const dynamic = 'force-dynamic';

const MAX_LETTERS = 6_000_000;

/** One reply from Sarvam on the site's own key. Only the conversation is taken from the request. */
export async function POST(request: Request): Promise<Response> {
  if (!sameSite(request)) return fail(403, 'other-site');
  const allowance = await allowanceFor(request);
  if (!allowance) return fail(503, 'unavailable');
  if (allowance.siteLeft <= 0) return fail(429, 'site-limit');
  if (allowance.visitorLeft <= 0) return fail(429, 'visitor-limit');
  if (!(await allowance.burst())) return fail(429, 'busy', '10');

  if (Number(request.headers.get('content-length') ?? 0) > MAX_LETTERS * 3) return fail(413, 'too-long');
  const text = await request.text();
  if (text.length > MAX_LETTERS) return fail(413, 'too-long');
  let messages: unknown;
  try { ({ messages } = JSON.parse(text)); } catch { return fail(400, 'not-a-conversation'); }
  if (!isConversation(messages)) return fail(400, 'not-a-conversation');

  const { model, apiKey } = allowance;
  const body = JSON.stringify({
    ...chatRequest(model.id, messages as ChatMessage[], model.images),
    max_tokens: 16000,
    stream_options: { include_usage: true },
  });
  let reply: Response;
  try {
    reply = await fetch(`${SARVAM}/chat/completions`, {
      method: 'POST', body, signal: request.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    });
  } catch (err) {
    console.error('[AI] Couldn\'t reach Sarvam:', err);
    return fail(502, 'busy');
  }
  if (!reply.ok || !reply.body) {
    const said = await reply.text().catch(() => '');
    console.error(`[AI] Sarvam answered ${reply.status}:`, said.slice(0, 500));
    // The site's key is wrong, or its account is out of credit or over its budget: nothing the visitor can do.
    if (reply.status === 401 || reply.status === 403 || reply.status === 404) return fail(503, 'unavailable');
    if (reply.status === 402 || said.includes('seat_budget_exhausted')) return fail(429, 'site-limit');
    if (reply.status === 413 || /context|too long/i.test(said)) return fail(413, 'too-long');
    if (reply.status === 429 || reply.status >= 500) return fail(503, 'busy', reply.headers.get('retry-after'));
    return fail(502, 'sarvam-error');
  }
  let charged: (rupees: number) => void = () => {};
  allowance.waitUntil(new Promise<number>((resolve) => { charged = resolve; }).then(allowance.charge));
  // Pictures count for far less than the letters they are sent as.
  const letters = body.replace(/data:image\/jpeg;base64,[^"]+/g, ' '.repeat(4000)).length;
  return new Response(metered(reply.body, model, letters, charged), {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' },
  });
}
