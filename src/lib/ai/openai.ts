/** The chat format of OpenAI, which Sarvam, Gemini, OpenRouter and most others speak too. Shared by browser and server. */
import { briefing } from './request';

export interface ChatCall { id: string; type: 'function'; function: { name: string; arguments: string }; [extra: string]: unknown }
export type ChatMessage =
  | { role: 'user'; content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> }
  | { role: 'assistant'; content: string | null; tool_calls?: ChatCall[]; [extra: string]: unknown }
  | { role: 'tool'; tool_call_id: string; content: string };

/** The whole request around a conversation. */
export function chatRequest(model: string, messages: ChatMessage[], images: boolean) {
  const { system, tools } = briefing(images);
  return {
    model,
    stream: true as const,
    messages: [{ role: 'system' as const, content: system }, ...messages],
    tools: tools.map(t => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.schema } })),
  };
}

export interface ChatChunk {
  choices?: Array<{ delta?: Record<string, unknown> & { content?: string | null; tool_calls?: Array<Partial<ChatCall> & { index?: number }> }; finish_reason?: string | null }>;
  usage?: ChatUsage | null;
  error?: { message?: string; code?: string | number };
}
export interface ChatUsage { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } | null }

/** Splits a streamed reply into its events. Feed it text; it keeps an unfinished line for the next time. */
export function chunkReader(): (text: string) => ChatChunk[] {
  let rest = '';
  return (text) => {
    const lines = (rest + text).split(/\r?\n/);
    rest = lines.pop()!;
    return lines.flatMap((line) => {
      if (!line.startsWith('data:') || line.includes('[DONE]')) return [];
      try { return [JSON.parse(line.slice(5)) as ChatChunk]; } catch { return []; }
    });
  };
}
