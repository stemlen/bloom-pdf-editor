/** The conversation with Claude: sends it, runs the tools it asks for, and goes on until it is done. */
import Anthropic from '@anthropic-ai/sdk';
import { buildRequest } from './request';
import type { AiTools } from './tools';

export type Message = { role: 'user' | 'assistant'; content: Anthropic.Beta.BetaContentBlockParam[] };

export type AiErrorKind = 'visitor-limit' | 'site-limit' | 'unavailable' | 'bad-key' | 'no-credit' | 'busy' | 'too-long' | 'refused' | 'offline' | 'other';
export class AiError extends Error {
  constructor(public kind: AiErrorKind, message = kind as string) { super(message); }
}

export interface AskOptions {
  /** The person's own key; without it the site's daily allowance is used. */
  key: string | null;
  tools: AiTools;
  signal: AbortSignal;
  onText: (text: string) => void;
  onTool: (name: string, input: unknown) => void;
}

const MAX_TURNS = 40;

function clientFor(key: string | null): Anthropic {
  return new Anthropic({
    apiKey: key ?? 'site',
    // The person's own key goes straight to Anthropic and nowhere else.
    baseURL: key ? 'https://api.anthropic.com' : `${window.location.origin}/api/ai`,
    dangerouslyAllowBrowser: true,
  });
}

/** Adds to `messages` as it goes. Whatever happens, they are left fit to go on from. */
export async function ask(messages: Message[], { key, tools, signal, onText, onTool }: AskOptions): Promise<void> {
  const client = clientFor(key);
  let badJson = 0;
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    let reply: Anthropic.Beta.BetaMessage;
    try {
      const stream = client.beta.messages.stream(buildRequest(messages), { signal });
      stream.on('text', onText);
      reply = await stream.finalMessage();
      badJson = 0;
    } catch (err) {
      if (signal.aborted) return;
      // Input for a tool that can't be read at all, or a line that dropped: ask again.
      if (!(err instanceof Anthropic.APIError) && badJson++ < 2) continue;
      throw explain(err);
    }
    if (signal.aborted) return;
    if (reply.stop_reason === 'refusal') throw new AiError('refused');
    const calls = reply.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
    // A reply cut short can hold half a tool call: that must not run, nor stay in the conversation.
    if (reply.stop_reason !== 'tool_use') {
      if (!calls.length && reply.content.length) messages.push({ role: 'assistant', content: reply.content });
      if (reply.stop_reason === 'end_turn' || reply.stop_reason === 'stop_sequence') return;
      throw new AiError(reply.stop_reason === 'max_tokens' || (reply.stop_reason as string) === 'model_context_window_exceeded' ? 'too-long' : 'other');
    }
    messages.push({ role: 'assistant', content: reply.content });
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    // One after another: they change the same document.
    for (const call of calls) {
      if (signal.aborted) {
        results.push({ type: 'tool_result', tool_use_id: call.id, content: 'The person pressed Stop.', is_error: true });
        continue;
      }
      onTool(call.name, call.input);
      results.push({ type: 'tool_result', tool_use_id: call.id, ...(await tools.run(call.name, call.input)) });
    }
    messages.push({ role: 'user', content: results });
    if (signal.aborted) return;
  }
  throw new AiError('other', 'too many steps');
}

function explain(err: unknown): AiError {
  if (err instanceof Anthropic.APIConnectionError) return new AiError('offline');
  if (!(err instanceof Anthropic.APIError)) return new AiError('other', err instanceof Error ? err.message : undefined);
  const said = (err.error as { error?: { message?: string } } | undefined)?.error?.message ?? '';
  if (said === 'visitor-limit' || said === 'site-limit' || said === 'unavailable' || said === 'too-long') return new AiError(said);
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return new AiError('bad-key');
  if (err instanceof Anthropic.NotFoundError) return new AiError('unavailable');
  if (err instanceof Anthropic.RateLimitError || err.status === 529 || (err.status ?? 0) >= 500) return new AiError('busy');
  if (err.status === 413) return new AiError('too-long');
  if (err.status === 402 || err.type === 'billing_error') return new AiError('no-credit');
  if (err.status === 400) {
    // These have no type of their own.
    if (/credit balance/i.test(said)) return new AiError('no-credit');
    if (/prompt is too long|exceed/i.test(said)) return new AiError('too-long');
  }
  return new AiError('other', said || err.message);
}

/**
 * The model's private notes only work in the account that made them. When the
 * conversation goes on with another key, it goes on without any of them.
 */
export function withoutNotes(messages: Message[]): Message[] {
  return messages.map(m => ({ ...m, content: m.content.filter(b => b.type !== 'thinking' && b.type !== 'redacted_thinking' && b.type !== 'fallback') }));
}
