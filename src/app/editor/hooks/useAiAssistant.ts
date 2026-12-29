'use client';

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { AiErrorKind, Turn } from '@/lib/ai/chat';
import type { OwnAi } from '@/lib/ai/services';
import type { AiHost, AiTools, Question } from '@/lib/ai/tools';

const AGREED = 'bloom-ai-agreed';
const OWN = 'bloom-ai-own';

export type AiEntry =
  | { id: number; from: 'person'; text: string }
  | { id: number; from: 'ai'; text: string }
  /** What it is doing, in a few words. */
  | { id: number; from: 'step'; text: string }
  /** Details it needs. `answers` is set once the person is done. */
  | { id: number; from: 'questions'; intro: string; questions: Question[]; answers: string[] | null }
  | { id: number; from: 'problem'; kind: AiErrorKind; text: string }
  | { id: number; from: 'changes'; runId: string; canUndo: boolean; redactions: boolean };

interface Options {
  /** Always the newest functions of the editor: a request can outlast many renders. */
  hostRef: RefObject<AiHost | null>;
  currentPage: number;
  /** Finish what is being typed, before the assistant reads the page. */
  prepare: (runId: string) => Promise<void>;
  /** Put everything the request changed into one undo step. Returns whether there was anything. */
  finish: () => boolean;
}

const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string | null) => {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* private window: it lasts until the tab closes */ }
};

const PROBLEMS: Record<AiErrorKind, string> = {
  'visitor-limit': 'You have used today\'s free AI allowance. It starts again tomorrow, or you can go on now with your own key.',
  'site-limit': 'The free AI allowance for everyone is used up for today. Try tomorrow, or go on now with your own key.',
  unavailable: 'Free AI use isn\'t available on this site right now. You can use your own key.',
  'bad-key': 'The AI service didn\'t accept that key. Check it and try again.',
  'no-credit': 'The account of that key has no credit left. Add some with the AI service, or use another key.',
  'no-model': 'The AI service doesn\'t offer that model to this key. Choose another one.',
  busy: 'The AI is very busy at the moment. Wait a little and try again.',
  'too-long': 'That was too much for the AI at once. Start a new conversation, and ask about fewer pages at a time.',
  refused: 'The AI can\'t help with that request.',
  offline: 'Couldn\'t reach the AI. Check your internet connection and try again.',
  other: 'Something went wrong. Try again.',
};

function readOwn(): OwnAi | null {
  try {
    const own = JSON.parse(read(OWN) ?? 'null') as OwnAi | null;
    return own?.service && own.model?.id ? own : null;
  } catch { return null; }
}

function stepText(name: string, input: unknown): string {
  const i = (input ?? {}) as { page?: number; from?: number; to?: number; style?: string; action?: string; kind?: string };
  switch (name) {
    case 'read_pages': return i.from === i.to ? `Reading page ${i.from}` : `Reading pages ${i.from} to ${i.to}`;
    case 'look_at_page': return `Looking at page ${i.page}`;
    case 'go_to_page': return `Going to page ${i.page}`;
    case 'change_object': return `${{ remove: 'Removing', move: 'Moving', resize: 'Resizing' }[i.action ?? ''] ?? 'Changing'} a ${i.kind ?? 'picture'} on page ${i.page}`;
    case 'write_by_hand': return `Writing by hand on page ${i.page}`;
    case 'draw_freehand':
    case 'draw_shape': return `Drawing on page ${i.page}`;
    case 'replace_lines': return `Rewriting text on page ${i.page}`;
    case 'find_and_replace': return 'Replacing text';
    case 'style_lines': return `Changing how text looks on page ${i.page}`;
    case 'add_text': return 'Adding text';
    case 'write_document': return `Writing on page ${i.page}`;
    case 'mark_text': return i.style === 'redact' ? 'Marking text to remove' : 'Marking text';
    case 'fill_form': return 'Filling in the form';
    case 'add_form_fields': return 'Making form fields';
    case 'add_watermark': return 'Adding a watermark';
    case 'remove_watermark': return 'Removing the watermark';
    case 'change_pages': return 'Changing pages';
    default: return 'Working';
  }
}

export function useAiAssistant({ hostRef, currentPage, prepare, finish }: Options) {
  /** Agreed to the site's AI. Choosing one's own AI is a choice of its own. */
  const [agreedToSite, setAgreed] = useState(false);
  const [own, setOwnState] = useState<OwnAi | null>(null);
  /** The site's own allowance: null until known. */
  const [free, setFree] = useState<{ offered: boolean; left: number; images: boolean; context: number } | null>(null);
  const [entries, setEntries] = useState<AiEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const stopRef = useRef<AbortController | null>(null);
  const turnsRef = useRef<Turn[]>([]);
  const toolsRef = useRef<AiTools | null>(null);
  const nextId = useRef(1);
  /** Set while it waits for details: gives it the answers, what the person wrote instead, or null to stop. */
  const replyRef = useRef<((answers: string[] | string | null) => void) | null>(null);
  const [waiting, setWaiting] = useState(false);

  useEffect(() => {
    // Only the browser knows these, so they come after the first render.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAgreed(read(AGREED) === 'yes');
    setOwnState(readOwn());
    return () => stopRef.current?.abort();
  }, []);

  const refreshFree = useCallback(async () => {
    try {
      const res = await fetch('/api/ai/status', { cache: 'no-store' });
      const said = res.ok && res.headers.get('content-type')?.includes('json') ? await res.json() : null;
      setFree({ offered: said?.offered === true, left: Number(said?.left) || 0, images: said?.images === true, context: Number(said?.context) || 32_000 });
    } catch {
      setFree({ offered: false, left: 0, images: false, context: 0 });
    }
  }, []);

  const agree = useCallback(() => { write(AGREED, 'yes'); setAgreed(true); }, []);
  const setOwn = useCallback((next: OwnAi | null) => { write(OWN, next && JSON.stringify(next)); setOwnState(next); }, []);

  const push = useCallback((entry: Omit<Extract<AiEntry, { from: 'questions' }>, 'id'> | Omit<Extract<AiEntry, { from: 'person' | 'ai' | 'step' }>, 'id'> | Omit<Extract<AiEntry, { from: 'problem' }>, 'id'> | Omit<Extract<AiEntry, { from: 'changes' }>, 'id'>) => {
    const id = nextId.current++;
    setEntries(prev => [...prev, { ...entry, id } as AiEntry]);
    return id;
  }, []);

  const send = useCallback(async (text: string) => {
    const words = text.trim();
    // An answer in the person's own words, instead of in the form.
    if (words && replyRef.current) { push({ from: 'person', text: words }); replyRef.current(words); return; }
    if (!words || stopRef.current || !hostRef.current) return;
    const stop = new AbortController();
    stopRef.current = stop;
    setBusy(true);
    push({ from: 'person', text: words });
    const runId = `ai-${Date.now()}`;
    let redactions = false;
    let onPages = false;
    try {
      const [{ ask, AiError }, { AiTools }] = await Promise.all([import('@/lib/ai/chat'), import('@/lib/ai/tools')]);
      try {
        await prepare(runId);
        const tools = toolsRef.current ??= new AiTools(() => hostRef.current!);
        tools.pagesChanged = false;
        tools.askPerson = (intro, questions) => new Promise((resolve) => {
          if (stop.signal.aborted) return resolve(null);
          const id = push({ from: 'questions', intro, questions, answers: null });
          const done = (answers: string[] | string | null) => {
            replyRef.current = null;
            setWaiting(false);
            stop.signal.removeEventListener('abort', leave);
            setEntries(prev => prev.map(e => (e.id === id && e.from === 'questions' ? { ...e, answers: Array.isArray(answers) ? answers : [] } : e)));
            resolve(answers);
          };
          const leave = () => done(null);
          stop.signal.addEventListener('abort', leave);
          replyRef.current = done;
          setWaiting(true);
        });
        const turns = turnsRef.current;
        const total = hostRef.current.doc().pages.length;
        const state = `The document has ${total} page${total === 1 ? '' : 's'}. The person is looking at page ${currentPage + 1}. Today is ${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}.`;
        // The page in view comes along with the first question, which is mostly about it.
        const view = turns.length ? '' : `\nIt says now:\n${await tools.describe(currentPage + 1)}`;
        turns.push({ from: 'person', text: `<editor_state>${state}${view}</editor_state>\n${words}` });
        let writing: number | null = null;
        await ask(turns, {
          own, site: { images: free?.images ?? false, context: free?.context || 32_000 }, tools, signal: stop.signal,
          onText: (more) => {
            if (writing === null) writing = push({ from: 'ai', text: '' });
            const id = writing;
            setEntries(prev => prev.map(e => (e.id === id && e.from === 'ai' ? { ...e, text: e.text + more } : e)));
          },
          onTool: (name, input) => {
            writing = null;
            if (name === 'mark_text' && (input as { style?: string }).style === 'redact') redactions = true;
            if (name !== 'ask_person') push({ from: 'step', text: stepText(name, input) });
          },
        });
        if (stop.signal.aborted) push({ from: 'step', text: 'Stopped' });
      } catch (err) {
        const kind = err instanceof AiError ? err.kind : 'other';
        if (kind === 'other') console.error('[AI] Request failed:', err);
        push({ from: 'problem', kind, text: PROBLEMS[kind] });
      }
      onPages = toolsRef.current?.pagesChanged ?? false;
    } catch (err) {
      // The assistant's own code couldn't be loaded.
      console.error('[AI] Couldn\'t start:', err);
      push({ from: 'problem', kind: 'offline', text: PROBLEMS.offline });
    } finally {
      if (finish() || onPages) push({ from: 'changes', runId, canUndo: !onPages, redactions });
      stopRef.current = null;
      setBusy(false);
      if (!own) void refreshFree();
    }
  }, [hostRef, own, free, currentPage, prepare, finish, push, refreshFree]);

  const answer = useCallback((answers: string[]) => replyRef.current?.(answers), []);
  const stop = useCallback(() => stopRef.current?.abort(), []);
  const startOver = useCallback(() => {
    stopRef.current?.abort();
    turnsRef.current = [];
    toolsRef.current = null;
    setEntries([]);
  }, []);

  return { agreed: agreedToSite || own !== null, agreedToSite, agree, own, setOwn, free, refreshFree, entries, busy, waiting, answer, send, stop, startOver };
}

export type AiAssistant = ReturnType<typeof useAiAssistant>;
