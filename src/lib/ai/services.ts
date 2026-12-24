/** The AI services a person can use with their own key. */
export interface Service {
  id: ServiceId;
  name: string;
  /** Chat format of OpenAI at this address; Claude has its own. */
  url: string | null;
  /** Where to make a key. */
  keys?: string;
  hint?: string;
}
export type ServiceId = 'sarvam' | 'claude' | 'openai' | 'gemini' | 'openrouter' | 'other';

export const SERVICES: Service[] = [
  { id: 'sarvam', name: 'Sarvam AI', url: 'https://api.sarvam.ai/v2', keys: 'https://dashboard.sarvam.ai' },
  { id: 'claude', name: 'Claude', url: null, keys: 'https://console.anthropic.com/settings/keys' },
  { id: 'openai', name: 'OpenAI', url: 'https://api.openai.com/v1', keys: 'https://platform.openai.com/api-keys' },
  { id: 'gemini', name: 'Google Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai', keys: 'https://aistudio.google.com/apikey' },
  { id: 'openrouter', name: 'OpenRouter', url: 'https://openrouter.ai/api/v1', keys: 'https://openrouter.ai/keys', hint: 'One key for models of many makers.' },
  { id: 'other', name: 'Another service', url: '', hint: 'Any service with an OpenAI-compatible address that allows use from a browser.' },
];
export const serviceOf = (id: ServiceId) => SERVICES.find(s => s.id === id)!;

export interface Model { id: string; name: string; images: boolean; /** Tokens it can take in, if known. */ context?: number }

/** A service, a key and a model: everything needed to ask. */
export interface OwnAi { service: ServiceId; key: string; model: Model; /** For another service. */ url?: string }

const CLAUDE: Model[] = [
  { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', images: true, context: 1_000_000 },
  { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', images: true, context: 1_000_000 },
];

/** An address people can use: safe, or a program on their own computer. */
export function cleanUrl(text: string): string | null {
  if (!URL.canParse(text.trim())) return null;
  const url = new URL(text.trim());
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
  return `${url.origin}${url.pathname}`.replace(/\/(chat\/completions\/?)?$/, '');
}

export class BadKey extends Error {}

type Listed = Record<string, unknown> & { id: string };

/** The models a key can use that can work the editor's tools, straight from the service, so the list is never out of date. */
export async function listModels(service: ServiceId, key: string, url?: string): Promise<Model[]> {
  if (service === 'claude') return CLAUDE;
  const base = service === 'other' ? url : serviceOf(service).url;
  const res = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${key}` } });
  if (res.status === 401 || res.status === 403 || (service === 'gemini' && res.status === 400)) throw new BadKey();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const list = ((await res.json()).data ?? []) as Listed[];
  const has = (v: unknown, what: string) => Array.isArray(v) && v.includes(what);
  const newest = () => [...list].sort((a, b) => Number(b.created ?? 0) - Number(a.created ?? 0));
  const num = (v: unknown) => (typeof v === 'number' && v > 0 ? v : undefined);
  switch (service) {
    case 'sarvam':
      return list.filter(m => m.type === 'chat' && m.supports_tools && m.access !== 'provisioned' && Number(m.context_length) >= 64000)
        .map(m => ({ id: m.id, name: String(m.display_name ?? m.id), images: m.supports_image_input === true, context: num(m.context_length) }))
        .sort((a, b) => Number(b.id.startsWith('sarvam')) - Number(a.id.startsWith('sarvam')));
    case 'openrouter':
      return newest().filter(m => has(m.supported_parameters, 'tools'))
        .map(m => ({ id: m.id, name: String(m.name ?? m.id), images: has((m.architecture as Record<string, unknown> | undefined)?.input_modalities, 'image'), context: num(m.context_length) }));
    case 'gemini':
      return list.map(m => m.id.replace(/^models\//, '')).filter(id => id.startsWith('gemini-') && !/embed|image|tts|audio|live|computer|robotics/.test(id)).reverse()
        .map(id => ({ id, name: id, images: true }));
    case 'openai':
      return newest().filter(m => /^(gpt-|o\d|chatgpt-)/.test(m.id) && !/audio|image|realtime|tts|transcribe|search|instruct|codex|embedding/.test(m.id))
        .map(m => ({ id: m.id, name: m.id, images: true }));
    default:
      return list.map(m => ({ id: m.id, name: m.id, images: false }));
  }
}
