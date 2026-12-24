import Anthropic from '@anthropic-ai/sdk';
import { buildRequest } from '@/lib/ai/request';
import { allowanceFor, fail, isConversation, metered, sameSite } from '@/lib/ai/server';

export const dynamic = 'force-dynamic';

const MAX_BYTES = 6_000_000;

/** One reply from Claude on the site's own key. Only the conversation is taken from the request. */
export async function POST(request: Request): Promise<Response> {
  if (!sameSite(request)) return fail(403, 'other-site');
  const allowance = await allowanceFor(request);
  if (!allowance) return fail(503, 'unavailable');
  if (allowance.siteLeft <= 0) return fail(429, 'site-limit');
  if (allowance.visitorLeft <= 0) return fail(429, 'visitor-limit');
  if (!(await allowance.burst())) return fail(429, 'slow-down');

  if (Number(request.headers.get('content-length') ?? 0) > MAX_BYTES) return fail(413, 'too-long');
  const text = await request.text();
  if (text.length > MAX_BYTES) return fail(413, 'too-long');
  let messages: unknown;
  try { ({ messages } = JSON.parse(text)); } catch { return fail(400, 'not-a-conversation'); }
  if (!isConversation(messages)) return fail(400, 'not-a-conversation');

  const client = new Anthropic({ apiKey: allowance.apiKey, maxRetries: 1 });
  try {
    const reply = await client.beta.messages.create({ ...buildRequest(messages as Anthropic.Beta.BetaMessageParam[]), stream: true }).asResponse();
    let charged: (dollars: number) => void = () => {};
    allowance.waitUntil(new Promise<number>((resolve) => { charged = resolve; }).then(allowance.charge));
    return new Response(metered(reply.body!, charged), {
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' },
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
      console.error('[AI] The site\'s Claude key was refused:', err.message);
      return fail(503, 'unavailable');
    }
    if (err instanceof Anthropic.APIError) {
      console.error(`[AI] Claude answered ${err.status}:`, err.message);
      const said = (err.error as { error?: { message?: string } } | undefined)?.error?.message ?? '';
      // The site has run out of credit, or reached the spending limit set at Anthropic.
      if (err.status === 402 || err.type === 'billing_error' || /credit balance|usage limits/i.test(said)) return fail(429, 'site-limit');
      if (/prompt is too long/i.test(said)) return fail(413, 'too-long');
      return fail(err.status ?? 502, 'claude-error');
    }
    console.error('[AI] Request failed:', err);
    return fail(502, 'claude-error');
  }
}
