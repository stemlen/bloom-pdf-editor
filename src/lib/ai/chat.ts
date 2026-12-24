/** The conversation with the AI: sends it, runs the tools it asks for, and goes on until it is done. */
import type Anthropic from '@anthropic-ai/sdk';
import { chatRequest, chunkReader, type ChatCall, type ChatChunk, type ChatMessage } from './openai';
import { briefing } from './request';
import { serviceOf, type OwnAi } from './services';
import type { AiTools, ToolReply } from './tools';

export interface Call { id: string; name: string; /** undefined when what came can't be read. */ input: unknown }

/** One step of a conversation, the same for every service. */
export type Turn =
  | { from: 'person'; text: string }
  | { from: 'ai'; text: string; calls: Call[]; /** The reply as the model wrote it, notes to itself included. Only that model can use them. */ own?: { by: string; content: unknown } }
  | { from: 'tools'; results: Array<ToolReply & { id: string }> };

export type AiErrorKind = 'visitor-limit' | 'site-limit' | 'unavailable' | 'bad-key' | 'no-credit' | 'busy' | 'too-long' | 'refused' | 'offline' | 'no-model' | 'other';
export class AiError extends Error {
  constructor(public kind: AiErrorKind, message = kind as string, public retryAfter?: number) { super(message); }
}

export interface AskOptions {
  /** The person's own AI; without it the site's daily allowance is used. */
  own: OwnAi | null;
  /** What the site's model can do. */
  site: { images: boolean; context: number };
  tools: AiTools;
  signal: AbortSignal;
  onText: (text: string) => void;
  onTool: (name: string, input: unknown) => void;
}

interface Reply { text: string; calls: Call[]; own: { by: string; content: unknown }; end: 'done' | 'calls' | 'too-long' }

const MAX_TURNS = 40;

/** Adds to `turns` as it goes. Whatever happens, they are left fit to go on from. */
export async function ask(turns: Turn[], options: AskOptions): Promise<void> {
  const { own, site, tools, signal, onText, onTool } = options;
  const context = own ? own.model.context ?? 128_000 : site.context;
  for (let step = 0; step < MAX_TURNS; step++) {
    let reply: Reply | null = null;
    for (let attempt = 0; !reply; attempt++) {
      let said = false;
      const hear = (text: string) => { said = true; onText(text); };
      try {
        const sent = shorten(turns, context);
        reply = own?.service === 'claude' ? await askClaude(sent, own, signal, hear) : await askChat(sent, own, site.images, signal, hear);
      } catch (err) {
        if (signal.aborted) return;
        const e = err instanceof AiError ? err : new AiError(err instanceof TypeError ? 'offline' : 'other', String(err));
        // Busy services mostly recover within seconds. Not after half an answer: it would be said twice.
        if (e.kind !== 'busy' || said || attempt >= 3) throw e;
        await pause(Math.min(20, e.retryAfter ?? 2 * 2 ** attempt) * 1000, signal);
        if (signal.aborted) return;
      }
    }
    if (signal.aborted) return;
    // A reply cut short can hold half a tool call: that must not run, nor stay in the conversation.
    if (reply.end !== 'calls') {
      if (reply.text) turns.push({ from: 'ai', text: reply.text, calls: [] });
      if (reply.end === 'too-long') throw new AiError('too-long');
      if (!reply.text) throw new AiError('other', 'empty reply');
      return;
    }
    turns.push({ from: 'ai', text: reply.text, calls: reply.calls, own: reply.own });
    const results: Array<ToolReply & { id: string }> = [];
    // One after another: they change the same document.
    for (const call of reply.calls) {
      if (signal.aborted) { results.push({ id: call.id, text: 'The person pressed Stop.', failed: true }); continue; }
      if (call.input === undefined) { results.push({ id: call.id, text: 'The input was not valid JSON. Nothing was done. Try again.', failed: true }); continue; }
      onTool(call.name, call.input);
      results.push({ id: call.id, ...(await tools.run(call.name, call.input)) });
    }
    turns.push({ from: 'tools', results });
    if (signal.aborted) return;
  }
  throw new AiError('other', 'too many steps');
}

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** Leaves out what tools said long ago when a conversation gets too big for the model; it can read pages again. */
export function shorten(turns: Turn[], context: number): Turn[] {
  // About three letters to a token; a third stays free for instructions, thinking and the answer.
  const room = context * 2;
  const size = (t: Turn) => (t.from === 'tools' ? t.results.reduce((n, r) => n + r.text.length + (r.image ? 6000 : 0), 0) : t.text.length + (t.from === 'ai' ? JSON.stringify(t.calls).length : 0));
  let total = turns.reduce((n, t) => n + size(t), 0);
  if (total <= room) return turns;
  const lastTools = turns.findLastIndex(t => t.from === 'tools');
  return turns.map((t, i) => {
    if (total <= room * 0.7 || t.from !== 'tools' || i === lastTools) return t;
    const short: Turn = { from: 'tools', results: t.results.map(r => (r.text.length > 300 || r.image ? { id: r.id, text: 'Left out to save space. Use the tool again if you need this.' } : r)) };
    total -= size(t) - size(short);
    return short;
  });
}

// ─── The chat format of OpenAI: the site's own AI, and most services ─────────

export function toChat(turns: Turn[], by: string, images: boolean): ChatMessage[] {
  return turns.flatMap((t): ChatMessage[] => {
    if (t.from === 'person') return [{ role: 'user', content: t.text }];
    if (t.from === 'ai') {
      if (t.own?.by === by) return [t.own.content as ChatMessage];
      return [{
        role: 'assistant', content: t.text || null,
        ...(t.calls.length ? { tool_calls: t.calls.map((c): ChatCall => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) } })) } : {}),
      }];
    }
    const pictures = images ? t.results.flatMap(r => (r.image ? [{ type: 'image_url' as const, image_url: { url: `data:image/jpeg;base64,${r.image}` } }] : [])) : [];
    return [
      ...t.results.map((r): ChatMessage => ({ role: 'tool', tool_call_id: r.id, content: r.text })),
      // A tool's answer can only be text in this format; the picture follows it.
      ...(pictures.length ? [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'The picture from look_at_page:' }, ...pictures] }] : []),
    ];
  });
}

async function askChat(turns: Turn[], own: OwnAi | null, siteImages: boolean, signal: AbortSignal, onText: (t: string) => void): Promise<Reply> {
  const by = own ? `${own.service} ${own.url ?? ''} ${own.model.id}` : 'site';
  const images = own ? own.model.images : siteImages;
  const messages = toChat(turns, by, images);
  const base = own ? own.url ?? serviceOf(own.service).url : '/api/ai';
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    // The person's own key goes straight to the service they chose and nowhere else.
    headers: { 'content-type': 'application/json', ...(own ? { authorization: `Bearer ${own.key}` } : {}) },
    // The site adds the instructions, tools and model itself.
    body: JSON.stringify(own ? chatRequest(own.model.id, messages, images) : { messages }),
    signal,
  });
  if (!res.ok || !res.body) throw await explain(res);

  const read = chunkReader();
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  const message: Record<string, unknown> = { role: 'assistant', content: null };
  const calls: ChatCall[] = [];
  let text = '';
  let finish: string | null = null;
  const take = (chunk: ChatChunk) => {
    if (chunk.error) throw new AiError(/429|503|overload|rate/i.test(`${chunk.error.code} ${chunk.error.message}`) ? 'busy' : 'other', chunk.error.message);
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finish = choice.finish_reason;
    const { content, tool_calls, role: _, ...extra } = choice.delta ?? {};
    if (content) {
      // Some models start with empty lines, even before a tool call.
      const more = text ? content : content.trimStart();
      if (more) { text += more; onText(more); }
    }
    for (const [k, v] of Object.entries(extra)) {
      // Notes to itself: some models want them back with the results of their calls.
      if (typeof v === 'string') message[k] = `${message[k] ?? ''}${v}`;
      else if (Array.isArray(v)) message[k] = [...(message[k] as unknown[] ?? []), ...v];
      else if (v !== null && v !== undefined) message[k] = v;
    }
    for (const [n, part] of (tool_calls ?? []).entries()) {
      const at = part.index ?? (part.id ? calls.length : Math.max(0, calls.length - 1 + n));
      const call = calls[at] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
      const { index: _i, id, type: _t, function: f, ...more } = part;
      if (id) call.id = id;
      if (f?.name) call.function.name += f.name;
      if (f?.arguments) call.function.arguments += f.arguments;
      for (const [k, v] of Object.entries(more)) if (v != null) call[k] = v;
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    read(decoder.decode(value, { stream: true })).forEach(take);
  }
  read('\n').forEach(take);
  if (finish === 'content_filter') throw new AiError('refused');
  // The line dropped halfway.
  if (!finish) throw new AiError('offline', 'the reply stopped halfway');

  const wanted = calls.filter(c => c?.function.name);
  const parsed = wanted.map((c, i): Call => {
    c.id ||= `call_${Date.now()}_${i}`;
    let input: unknown;
    try { input = JSON.parse(c.function.arguments || '{}'); } catch { c.function.arguments = '{}'; }
    return { id: c.id, name: c.function.name, input };
  });
  message.content = text || null;
  if (wanted.length) message.tool_calls = wanted;
  // Services disagree on what to say after tool calls, so go by the calls themselves.
  return { text, calls: parsed, own: { by, content: message }, end: finish === 'length' ? 'too-long' : wanted.length ? 'calls' : 'done' };
}

const OURS = new Set<AiErrorKind>(['visitor-limit', 'site-limit', 'unavailable', 'too-long', 'busy']);

async function explain(res: Response): Promise<AiError> {
  let said = '';
  try {
    const body = await res.json();
    const error = (Array.isArray(body) ? body[0] : body)?.error;
    said = typeof error === 'string' ? error : `${error?.message ?? ''} ${error?.code ?? ''}`.trim();
  } catch { /* not in words */ }
  return errorFor(res.status, said, Number(res.headers.get('retry-after')) || undefined);
}

function errorFor(status: number, said: string, retryAfter?: number): AiError {
  if (OURS.has(said as AiErrorKind)) return new AiError(said as AiErrorKind, said, retryAfter);
  if (status === 402 || /insufficient_quota|credit balance|no credits|billing/i.test(said)) return new AiError('no-credit', said);
  if (status === 401 || status === 403 || /api.key.*(invalid|not valid)|invalid.*api.key/i.test(said)) return new AiError('bad-key', said);
  if (status === 413 || /context.{0,20}(length|window)|too long|maximum.{0,20}tokens|prompt is too/i.test(said)) return new AiError('too-long', said);
  if (status === 404) return new AiError('no-model', said);
  if (status === 429 || status >= 500) return new AiError('busy', said, retryAfter);
  return new AiError('other', said || `HTTP ${status}`);
}

// ─── Claude ─────────────────────────────────────────────────────────────────

function toClaude(turns: Turn[], by: string): Anthropic.Beta.BetaMessageParam[] {
  return turns.map((t): Anthropic.Beta.BetaMessageParam => {
    if (t.from === 'person') return { role: 'user', content: [{ type: 'text', text: t.text }] };
    if (t.from === 'ai') {
      if (t.own?.by === by) return { role: 'assistant', content: t.own.content as Anthropic.Beta.BetaContentBlock[] };
      return {
        role: 'assistant',
        content: [
          ...(t.text ? [{ type: 'text' as const, text: t.text }] : []),
          // Claude takes only these characters in an id; other services use more.
          ...t.calls.map(c => ({ type: 'tool_use' as const, id: claudeId(c.id), name: c.name, input: c.input ?? {} })),
        ],
      };
    }
    return {
      role: 'user',
      content: t.results.map(r => ({
        type: 'tool_result' as const, tool_use_id: claudeId(r.id), is_error: r.failed,
        content: r.image ? [{ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/jpeg' as const, data: r.image } }] : r.text,
      })),
    };
  });
}
const claudeId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, '_');

async function askClaude(turns: Turn[], own: OwnAi, signal: AbortSignal, onText: (t: string) => void): Promise<Reply> {
  const { default: Client } = await import('@anthropic-ai/sdk');
  const client = new Client({ apiKey: own.key, baseURL: 'https://api.anthropic.com', dangerouslyAllowBrowser: true, maxRetries: 0 });
  const by = `claude ${own.model.id}`;
  const { system, tools } = briefing(true);
  try {
    const stream = client.beta.messages.stream({
      model: own.model.id,
      max_tokens: 16000,
      system,
      tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Beta.BetaTool.InputSchema, eager_input_streaming: true })),
      messages: toClaude(turns, by),
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
      cache_control: { type: 'ephemeral' },
      // A request turned down by the model's safety checks is tried on another model.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    }, { signal });
    stream.on('text', onText);
    const reply = await stream.finalMessage();
    if (reply.stop_reason === 'refusal') throw new AiError('refused');
    const calls = reply.content.flatMap((b): Call[] => (b.type === 'tool_use' ? [{ id: b.id, name: b.name, input: b.input }] : []));
    const end = reply.stop_reason === 'tool_use' ? 'calls' : reply.stop_reason === 'end_turn' || reply.stop_reason === 'stop_sequence' ? 'done' : 'too-long';
    return { text: reply.content.map(b => (b.type === 'text' ? b.text : '')).join(''), calls, own: { by, content: reply.content }, end };
  } catch (err) {
    if (err instanceof AiError || signal.aborted) throw err;
    if (err instanceof Client.APIConnectionError) throw new AiError('offline');
    if (err instanceof Client.APIError && err.status) {
      const said = (err.error as { error?: { message?: string } } | undefined)?.error?.message ?? err.message;
      throw errorFor(err.status, said, Number(err.headers?.get('retry-after')) || undefined);
    }
    // Tool input that can't be read at all, or a line that dropped.
    throw new AiError('busy', String(err));
  }
}
