'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { ArrowUp, Check, KeyRound, Loader2, RotateCcw, Sparkles, Square, Undo2, X } from 'lucide-react';
import { BadKey, cleanUrl, listModels, SERVICES, serviceOf, type Model, type OwnAi, type ServiceId } from '@/lib/ai/services';
import type { AiAssistant, AiEntry } from '../hooks/useAiAssistant';

interface AiPanelProps {
  ai: AiAssistant;
  hasFields: boolean;
  /** Nothing is written on the page in view. */
  isEmpty: boolean;
  totalPages: number;
  /** The newest change in the document is this request's. */
  canUndo: (runId: string) => boolean;
  onUndo: () => void;
  /** Places marked for redaction and not removed yet. */
  marks: number;
  onRemoveMarked: () => void;
  onGoToPage: (index: number) => void;
  onClose: () => void;
  isMobile: boolean;
}

const secondary = 'inline-flex items-center justify-center gap-1.5 rounded-lg border border-app bg-panel-elevated hover:bg-muted px-3 py-1.5 text-[13px] font-medium transition-colors';
const primary = 'flex items-center justify-center gap-2 rounded-lg bg-primary text-primary-foreground px-4 py-2.5 text-[13.5px] font-semibold hover:brightness-105 transition disabled:opacity-50';

export function AiPanel({ ai, hasFields, isEmpty, totalPages, canUndo, onUndo, marks, onRemoveMarked, onGoToPage, onClose, isMobile }: AiPanelProps) {
  const { agreedToSite, own, free, refreshFree, entries, busy, waiting } = ai;
  const [draft, setDraft] = useState('');
  const [width, setWidth] = useState(startWidth);
  const [editingKey, setEditingKey] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const agreed = own !== null || agreedToSite;
  const noFree = !own && free !== null && (!free.offered || free.left <= 0);

  useEffect(() => { void refreshFree(); }, [refreshFree]);
  useEffect(() => { if (agreed && !isMobile) inputRef.current?.focus(); }, [agreed, isMobile]);
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries, busy]);

  const send = (text: string) => {
    if ((busy && !waiting) || !text.trim()) return;
    setDraft('');
    void ai.send(text);
  };
  const ideas = isEmpty ? [
    'Write a sick leave application', 'Write a formal letter', 'Make a notice for an event',
    ...(totalPages > 1 ? ['Summarise this PDF'] : []),
  ] : [
    totalPages > 1 ? 'Summarise this PDF' : 'Summarise this page',
    'Find and fix spelling mistakes on this page',
    'Translate this page into Hindi',
    hasFields ? 'Help me fill in this form' : 'Make this a form people can fill in',
    'Mark names, phone numbers and emails for removal',
  ];

  return (
    <>
      {isMobile && <div className="fixed inset-0 z-40 mobile-backdrop" onClick={onClose} />}
      <section
        aria-label="AI assistant"
        data-testid="ai-panel"
        className={isMobile
          ? 'fixed bottom-0 left-0 right-0 z-50 bg-card rounded-t-2xl border-t border-border flex flex-col mobile-sheet-up shadow-[0_-8px_40px_rgba(0,0,0,0.15)]'
          : 'relative bg-card border-l border-border flex flex-col shrink-0 z-10 min-h-0 h-full'}
        style={isMobile ? { height: '72dvh' } : { width }}
      >
        {!isMobile && <WidthHandle width={width} onChange={setWidth} />}
        {isMobile && <div className="sheet-handle" />}
        <div className="flex items-center gap-1 pl-4 pr-2 pt-3 pb-3 border-b border-border">
          <h2 className="flex-1 flex items-center gap-2 text-[15px] font-semibold"><Sparkles size={16} className="text-primary" /> Ask AI</h2>
          {agreed && entries.length > 0 && <IconButton label="New conversation" onClick={ai.startOver}><RotateCcw size={16} /></IconButton>}
          {agreed && <IconButton label="AI model and key" pressed={editingKey} onClick={() => setEditingKey(v => !v)}><KeyRound size={16} /></IconButton>}
          <IconButton label="Hide panel" onClick={onClose}><X size={17} /></IconButton>
        </div>

        {!agreed ? (
          <div className="overflow-y-auto">
            {free === null ? (
              <p className="p-4 flex items-center gap-2 text-[13px] text-muted-foreground"><Loader2 size={14} className="animate-spin" /> One moment</p>
            ) : (
              <>
                <div className="p-4 space-y-3 text-[13.5px] leading-relaxed">
                  <p>Ask questions about your PDF, or say what to change, and the AI does it on the page. Changes can be undone, except to whole pages, such as deleting one.</p>
                  <div className="rounded-xl border border-app bg-panel-elevated p-3.5 space-y-2">
                    <h3 className="font-semibold">Before you start</h3>
                    <p>To do this, your questions and the text of the pages it reads{free.offered && !free.images ? '' : ', and sometimes a picture of a page,'} are sent to {free.offered ? 'Sarvam AI, a company in India. It can keep them and use them to improve its AI, so don\'t use this for private documents.' : 'the AI service you choose, whose own rules apply.'}</p>
                    <p>Nothing is sent until you ask something. Everything else in the editor stays on your device.</p>
                  </div>
                  <p className="text-muted-foreground">AI can make mistakes. Check important changes.</p>
                  {free.offered && !editingKey && (
                    <>
                      <button type="button" onClick={ai.agree} className={`${primary} w-full`}>Agree and turn on AI</button>
                      <button type="button" onClick={() => setEditingKey(true)} className={`${secondary} w-full py-2.5`}><KeyRound size={14} /> Use another AI with my own key</button>
                    </>
                  )}
                </div>
                {(editingKey || !free.offered) && <KeyForm ai={ai} onDone={() => setEditingKey(false)} />}
              </>
            )}
          </div>
        ) : (
          <>
            {editingKey && <div className="flex-1 min-h-0 overflow-y-auto"><KeyForm key={own?.key ?? ''} ai={ai} onDone={() => setEditingKey(false)} /></div>}
            {noFree && !editingKey && (
              <div className="p-4 space-y-2.5 border-b border-border text-[13px] leading-relaxed">
                <p>{free?.offered ? 'Today\'s free use is finished. It starts again tomorrow, or go on now with your own key.' : 'Free AI use isn\'t available here right now. You can go on with your own key.'}</p>
                <button type="button" onClick={() => setEditingKey(true)} className={secondary}><KeyRound size={14} /> Add a key</button>
              </div>
            )}
            <div ref={listRef} role="log" aria-label="Conversation" className={editingKey ? 'hidden' : 'flex-1 min-h-0 overflow-y-auto p-4 space-y-3'}>
              {entries.length === 0 && !noFree && (
                <div className="space-y-2">
                  <p className="text-[13px] text-muted-foreground">Ask anything about this PDF, or say what to change. For example:</p>
                  {ideas.map(idea => (
                    <button key={idea} type="button" onClick={() => send(idea)} className="w-full text-left rounded-lg border border-app bg-panel-elevated hover:bg-muted px-3 py-2.5 text-[13px] font-medium transition-colors">{idea}</button>
                  ))}
                </div>
              )}
              {entries.map((e, i) => e.from === 'questions' ? <Questions key={e.id} entry={e} isMobile={isMobile} onAnswer={ai.answer} /> : (
                <Entry key={e.id} entry={e} active={busy && i === entries.length - 1} totalPages={totalPages} onGoToPage={onGoToPage}
                  onKey={() => setEditingKey(true)}
                  changes={e.from === 'changes' && (
                    <div className="flex flex-wrap items-center gap-2">
                      {e.canUndo && canUndo(e.runId) && <button type="button" disabled={busy} onClick={onUndo} className={secondary}><Undo2 size={14} /> Undo these changes</button>}
                      {!e.canUndo && <span className="text-[12.5px] text-muted-foreground">Changes to whole pages can&apos;t be undone.</span>}
                      {e.redactions && marks > 0 && <button type="button" disabled={busy} onClick={onRemoveMarked} className={secondary}>Remove for good…</button>}
                    </div>
                  )}
                />
              ))}
              {busy && !waiting && entries[entries.length - 1]?.from !== 'step' && (
                <p className="flex items-center gap-2 text-[13px] text-muted-foreground"><Loader2 size={14} className="animate-spin" /> Thinking</p>
              )}
            </div>
            <form
              className={editingKey ? 'hidden' : 'p-3 border-t border-border pb-[max(0.75rem,env(safe-area-inset-bottom))]'}
              onSubmit={(e) => { e.preventDefault(); send(draft); }}
            >
              <div className="flex items-end gap-2 rounded-xl border border-app bg-panel-elevated focus-within:border-primary p-1.5 pl-3">
                <textarea
                  ref={inputRef} rows={Math.min(5, Math.max(1, draft.split('\n').length, Math.ceil(draft.length / 38)))}
                  aria-label="Ask or say what to change" placeholder={waiting ? 'Or answer in your own words' : 'Ask or say what to change'} value={draft} maxLength={8000}
                  disabled={noFree}
                  onChange={e => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(draft); }
                  }}
                  className="flex-1 resize-none bg-transparent py-1.5 text-[14px] leading-snug text-app outline-none disabled:opacity-60"
                />
                {busy && !(waiting && draft.trim())
                  ? <button type="button" onClick={ai.stop} aria-label="Stop" title="Stop" className="w-9 h-9 shrink-0 flex items-center justify-center rounded-lg bg-foreground text-background"><Square size={13} fill="currentColor" /></button>
                  : <button type="submit" disabled={!draft.trim() || noFree} aria-label="Send" title="Send" className="w-9 h-9 shrink-0 flex items-center justify-center rounded-lg bg-primary text-primary-foreground disabled:opacity-40"><ArrowUp size={17} /></button>}
              </div>
              <p className="mt-1.5 px-1 text-[11.5px] text-muted-foreground">
                {own ? `${own.model.name}, with your own key.` : free?.offered && free.left > 0 ? `Sarvam AI, ${Math.max(1, Math.round(free.left * 100))}% of today's free use left.` : ''} AI can make mistakes.
              </p>
            </form>
          </>
        )}
      </section>
    </>
  );
}

const WIDTH = 'bloom-ai-width';
const inBounds = (w: number) => Math.round(Math.max(300, Math.min(w, 800, window.innerWidth * 0.6)));
function startWidth() {
  try { return inBounds(Number(localStorage.getItem(WIDTH)) || 340); } catch { return 340; }
}

/** The panel's left edge: drag it, or use the arrow keys. */
function WidthHandle({ width, onChange }: { width: number; onChange: (w: number) => void }) {
  const set = (w: number) => {
    const next = inBounds(w);
    onChange(next);
    try { localStorage.setItem(WIDTH, String(next)); } catch { /* private window */ }
  };
  return (
    <div
      role="separator" aria-orientation="vertical" aria-label="Panel width" aria-valuenow={width} aria-valuemin={300} aria-valuemax={800} tabIndex={0}
      title="Drag to make the panel wider"
      className="absolute top-0 -left-1 w-2 h-full z-20 cursor-ew-resize touch-none hover:bg-primary/30 focus-visible:bg-primary/40 outline-none transition-colors"
      onPointerDown={(e) => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }}
      onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) set(e.currentTarget.parentElement!.getBoundingClientRect().right - e.clientX); }}
      onKeyDown={(e) => {
        const by = { ArrowLeft: 24, ArrowRight: -24 }[e.key];
        if (by) { e.preventDefault(); set(width + by); }
      }}
    />
  );
}

function IconButton({ label, onClick, pressed, children }: { label: string; onClick: () => void; pressed?: boolean; children: React.ReactNode }) {
  return (
    <button type="button" title={label} aria-label={label} aria-pressed={pressed} onClick={onClick} className={`w-8 h-8 flex items-center justify-center rounded-lg transition-colors shrink-0 ${pressed ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}>
      {children}
    </button>
  );
}

const field = 'w-full rounded-lg border border-app bg-panel-elevated px-3 py-2 text-[13px] text-app outline-none focus:border-primary';

/** Choose a service, give its key, then pick one of the models that key can use. */
function KeyForm({ ai, onDone }: { ai: AiAssistant; onDone: () => void }) {
  const [service, setService] = useState<ServiceId>(ai.own?.service ?? (ai.free?.offered ? 'claude' : 'sarvam'));
  const [key, setKey] = useState('');
  const [url, setUrl] = useState('');
  /** null until the key has been checked. */
  const [models, setModels] = useState<Model[] | null>(null);
  const [model, setModel] = useState('');
  const [images, setImages] = useState(false);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState('');
  const offered = ai.free?.offered ?? false;
  const { name, keys, hint } = serviceOf(service);
  const address = service === 'other' ? cleanUrl(url) : undefined;

  if (ai.own) {
    return (
      <div className="p-4 space-y-2.5 border-b border-border text-[13px] leading-relaxed">
        <h3 className="font-semibold">Your own AI</h3>
        <p>{ai.own.model.name} from {ai.own.service === 'other' ? 'your own address' : serviceOf(ai.own.service).name}. The key is saved in this browser, and you pay the service for what you use.</p>
        <div className="flex gap-2">
          <button type="button" onClick={onDone} className={secondary}>Back</button>
          <button type="button" onClick={() => { ai.setOwn(null); onDone(); }} className={secondary}>Remove key</button>
        </div>
      </div>
    );
  }
  const reset = () => { setModels(null); setModel(''); setProblem(''); };
  const save = (chosen: Model) => {
    const own: OwnAi = { service, key: key.trim(), model: chosen, ...(address ? { url: address } : {}) };
    ai.setOwn(own);
    onDone();
  };
  const check = async () => {
    if (service === 'other' && !address) { setProblem('Enter the full address, starting with https://.'); return; }
    setChecking(true);
    setProblem('');
    try {
      const found = await listModels(service, key.trim(), address ?? undefined);
      setModels(found);
      // Only where the first one is known to be a good choice.
      setModel(service === 'claude' || service === 'sarvam' ? found[0]?.id ?? '' : '');
      if (!found.length && service !== 'other') setProblem('This key has no model that can edit PDFs.');
    } catch (err) {
      if (err instanceof BadKey) setProblem(`${service === 'other' ? 'The service' : name} didn't accept that key. Check it and try again.`);
      // Not every service lists its models.
      else if (service === 'other') setModels([]);
      else setProblem(`Couldn't reach ${name}. Check your internet connection and try again.`);
    } finally {
      setChecking(false);
    }
  };
  const chosen = models?.find(m => m.id === model) ?? (service === 'other' && model.trim() ? { id: model.trim(), name: model.trim(), images: false } : undefined);
  return (
    <form
      className="p-4 space-y-2.5 text-[13px] leading-relaxed"
      onSubmit={(e) => { e.preventDefault(); if (!models) { if (key.trim() || service === 'other') void check(); } else if (chosen) save(service === 'other' ? { ...chosen, images } : chosen); }}
    >
      <h3 className="font-semibold">Use another AI with your own key</h3>
      {!offered && <p>Free AI use isn&apos;t available here. Add a key to use the assistant.</p>}
      <label className="block space-y-1"><span className="font-medium">Service</span>
        <select value={service} onChange={(e) => { setService(e.target.value as ServiceId); setKey(''); reset(); }} className={field}>
          {SERVICES.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </label>
      {hint && <p className="text-muted-foreground">{hint}</p>}
      {service === 'other' && (
        <label className="block space-y-1"><span className="font-medium">Address</span>
          <input type="url" value={url} onChange={(e) => { setUrl(e.target.value); reset(); }} placeholder="https://api.example.com/v1" spellCheck={false} className={field} />
        </label>
      )}
      <label className="block space-y-1"><span className="font-medium">Key</span>
        <input type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => { setKey(e.target.value); reset(); }} placeholder="Paste your key" className={field} />
      </label>
      {models && (models.length > 0 || service === 'other') && (
        <label className="block space-y-1"><span className="font-medium">Model</span>
          {models.length > 0 ? (
            <select value={model} onChange={e => setModel(e.target.value)} className={field}>
              <option value="" disabled>Choose a model</option>
              {models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          ) : <input value={model} onChange={e => setModel(e.target.value)} placeholder="The model's name" spellCheck={false} className={field} />}
        </label>
      )}
      {models && service === 'other' && <label className="flex items-center gap-2"><input type="checkbox" checked={images} onChange={e => setImages(e.target.checked)} /> This model can see pictures</label>}
      {problem && <p role="alert" className="text-destructive">{problem}</p>}
      <p className="text-muted-foreground">
        {keys && <><a href={keys} target="_blank" rel="noopener noreferrer" className="text-primary underline">Get a key</a>. </>}
        Your key is kept in this browser and sent only to {service === 'other' ? 'that address' : name}, together with your questions and the pages the AI reads. You pay the service for what you use. Don&apos;t save a key on a shared computer.
      </p>
      <div className="flex gap-2">
        <button type="submit" disabled={checking || (models ? !chosen : !key.trim() && service !== 'other')} className={primary}>
          {checking && <Loader2 size={14} className="animate-spin" />} {models ? 'Save and use' : 'Continue'}
        </button>
        {(ai.agreedToSite || offered) && <button type="button" onClick={onDone} className={secondary}>Cancel</button>}
      </div>
    </form>
  );
}

function Entry({ entry: e, active, changes, totalPages, onGoToPage, onKey }: {
  entry: Exclude<AiEntry, { from: 'questions' }>; active: boolean; changes: React.ReactNode; totalPages: number; onGoToPage: (index: number) => void; onKey: () => void;
}) {
  switch (e.from) {
    case 'person':
      return <p className="w-fit max-w-[88%] ml-auto rounded-2xl rounded-br-md bg-primary/10 px-3.5 py-2 text-[13.5px] leading-relaxed whitespace-pre-wrap break-words">{e.text}</p>;
    case 'ai':
      return <div className="text-[13.5px] leading-relaxed space-y-2 break-words"><Answer text={e.text} totalPages={totalPages} onGoToPage={onGoToPage} /></div>;
    case 'step':
      return <p className="flex items-center gap-2 text-[12.5px] text-muted-foreground">{active ? <Loader2 size={13} className="animate-spin shrink-0" /> : <Check size={13} className="shrink-0" />} {e.text}</p>;
    case 'problem':
      return (
        <div role="alert" className="rounded-lg bg-destructive/10 px-3 py-2.5 text-[13px] leading-relaxed space-y-2">
          <p>{e.text}</p>
          {['visitor-limit', 'site-limit', 'unavailable', 'bad-key', 'no-credit', 'no-model'].includes(e.kind) && <button type="button" onClick={onKey} className={secondary}><KeyRound size={14} /> {['bad-key', 'no-credit', 'no-model'].includes(e.kind) ? 'Change key or model' : 'Use my own key'}</button>}
        </div>
      );
    case 'changes': return changes;
  }
}

/** The details it needs, as a small form. Afterwards: what was answered. */
function Questions({ entry: { intro, questions, answers }, isMobile, onAnswer }: { entry: Extract<AiEntry, { from: 'questions' }>; isMobile: boolean; onAnswer: (answers: string[]) => void }) {
  const [values, setValues] = useState<string[]>(() => questions.map(() => ''));
  const id = useId();
  if (answers) {
    const given = questions.flatMap((q, i) => (answers[i]?.trim() ? [[q.label, answers[i].trim()]] : []));
    return given.length ? (
      <dl className="w-fit max-w-[88%] ml-auto rounded-2xl rounded-br-md bg-primary/10 px-3.5 py-2 text-[13.5px] leading-relaxed break-words">
        {given.map(([label, value], i) => <div key={i}><dt className="inline text-muted-foreground">{label}: </dt><dd className="inline">{value}</dd></div>)}
      </dl>
    ) : null;
  }
  return (
    <form
      aria-label="Details needed"
      className="rounded-xl border border-primary/40 bg-panel-elevated p-3.5 space-y-3"
      onSubmit={(e) => { e.preventDefault(); onAnswer(values); }}
    >
      <p className="text-[13.5px] font-medium leading-relaxed">{intro}</p>
      {questions.map((q, i) => (
        <div key={i} className="space-y-1">
          <label htmlFor={`${id}-${i}`} className="block text-[12.5px] font-medium">{q.label}</label>
          <input
            id={`${id}-${i}`} type="text" autoFocus={i === 0 && !isMobile} autoComplete="off" maxLength={1000} value={values[i]}
            placeholder={q.example ? `For example, ${q.example.replace(/^(e\.?g\.?|for example),?\s*/i, '')}` : undefined}
            onChange={e => setValues(prev => prev.map((v, j) => (j === i ? e.target.value : v)))}
            className="w-full rounded-lg border border-app bg-card px-3 py-2 text-[13.5px] text-app outline-none focus:border-primary"
          />
        </div>
      ))}
      <button type="submit" className={`${primary} w-full py-2`}>Continue</button>
      <p className="text-[12px] text-muted-foreground">You can leave out what you don&apos;t want to say.</p>
    </form>
  );
}

/** Plain text with bold, lists and "page 3" to click. Never links or pictures: the text can echo the document. */
function Answer({ text, totalPages, onGoToPage }: { text: string; totalPages: number; onGoToPage: (index: number) => void }) {
  const inline = (s: string) => s.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`|\b[Pp]age \d+\b)/).map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return part.slice(1, -1);
    const n = /^[Pp]age (\d+)$/.exec(part);
    if (n && Number(n[1]) >= 1 && Number(n[1]) <= totalPages) return <button key={i} type="button" onClick={() => onGoToPage(Number(n[1]) - 1)} className="text-primary font-medium hover:underline">{part}</button>;
    return part;
  });
  const blocks: Array<{ list: boolean; lines: string[] }> = [];
  for (const line of text.split('\n')) {
    const item = /^\s*[-•]\s+(.*)$/.exec(line);
    const last = blocks[blocks.length - 1];
    if (!line.trim()) blocks.push({ list: false, lines: [] });
    else if (item) { if (last?.list) last.lines.push(item[1]); else blocks.push({ list: true, lines: [item[1]] }); }
    else if (last && !last.list && last.lines.length) last.lines.push(line);
    else blocks.push({ list: false, lines: [line] });
  }
  return blocks.filter(b => b.lines.length).map((b, i) => (b.list
    ? <ul key={i} className="list-disc pl-5 space-y-1">{b.lines.map((l, j) => <li key={j}>{inline(l)}</li>)}</ul>
    : <p key={i} className="whitespace-pre-wrap">{inline(b.lines.join('\n'))}</p>));
}
