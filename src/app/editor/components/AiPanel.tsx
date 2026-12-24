'use client';

import React, { useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, KeyRound, Loader2, RotateCcw, Sparkles, Square, Undo2, X } from 'lucide-react';
import type { AiAssistant, AiEntry } from '../hooks/useAiAssistant';

interface AiPanelProps {
  ai: AiAssistant;
  hasFields: boolean;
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

export function AiPanel({ ai, hasFields, totalPages, canUndo, onUndo, marks, onRemoveMarked, onGoToPage, onClose, isMobile }: AiPanelProps) {
  const { agreed, key, free, refreshFree, entries, busy } = ai;
  const [draft, setDraft] = useState('');
  const [editingKey, setEditingKey] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const noFree = !key && free !== null && (!free.offered || free.left <= 0);

  useEffect(() => { void refreshFree(); }, [refreshFree]);
  useEffect(() => { if (agreed && !isMobile) inputRef.current?.focus(); }, [agreed, isMobile]);
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries, busy]);

  const send = (text: string) => {
    if (busy || !text.trim()) return;
    setDraft('');
    void ai.send(text);
  };
  const ideas = [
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
          : 'w-[340px] bg-card border-l border-border flex flex-col shrink-0 z-10 min-h-0 h-full'}
        style={isMobile ? { height: '72dvh' } : undefined}
      >
        {isMobile && <div className="sheet-handle" />}
        <div className="flex items-center gap-1 pl-4 pr-2 pt-3 pb-3 border-b border-border">
          <h2 className="flex-1 flex items-center gap-2 text-[15px] font-semibold"><Sparkles size={16} className="text-primary" /> Ask AI</h2>
          {agreed && entries.length > 0 && <IconButton label="New conversation" onClick={ai.startOver}><RotateCcw size={16} /></IconButton>}
          {agreed && <IconButton label="Claude key" pressed={editingKey} onClick={() => setEditingKey(v => !v)}><KeyRound size={16} /></IconButton>}
          <IconButton label="Hide panel" onClick={onClose}><X size={17} /></IconButton>
        </div>

        {!agreed ? (
          <div className="p-4 space-y-3 overflow-y-auto text-[13.5px] leading-relaxed">
            <p>Ask questions about your PDF, or say what to change, and the AI does it on the page. Changes can be undone, except to whole pages, such as deleting one.</p>
            <div className="rounded-xl border border-app bg-panel-elevated p-3.5 space-y-2">
              <h3 className="font-semibold">Before you start</h3>
              <p>To do this, your questions, the text of the pages it reads and sometimes a picture of a page are sent to Claude, an AI made by Anthropic. Anthropic can keep them for 30 days or longer under its own rules.</p>
              <p>Nothing is sent until you ask something. Everything else in the editor stays on your device.</p>
            </div>
            <p className="text-muted-foreground">AI can make mistakes. Check important changes.</p>
            <button type="button" onClick={ai.agree} className={`${primary} w-full`}>Agree and turn on AI</button>
          </div>
        ) : (
          <>
            {(editingKey || noFree) && <KeyForm key={key ?? ''} ai={ai} onDone={() => setEditingKey(false)} />}
            <div ref={listRef} role="log" aria-label="Conversation" className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3">
              {entries.length === 0 && !noFree && (
                <div className="space-y-2">
                  <p className="text-[13px] text-muted-foreground">Ask anything about this PDF, or say what to change. For example:</p>
                  {ideas.map(idea => (
                    <button key={idea} type="button" onClick={() => send(idea)} className="w-full text-left rounded-lg border border-app bg-panel-elevated hover:bg-muted px-3 py-2.5 text-[13px] font-medium transition-colors">{idea}</button>
                  ))}
                </div>
              )}
              {entries.map((e, i) => (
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
              {busy && entries[entries.length - 1]?.from !== 'step' && (
                <p className="flex items-center gap-2 text-[13px] text-muted-foreground"><Loader2 size={14} className="animate-spin" /> Thinking</p>
              )}
            </div>
            <form
              className="p-3 border-t border-border pb-[max(0.75rem,env(safe-area-inset-bottom))]"
              onSubmit={(e) => { e.preventDefault(); send(draft); }}
            >
              <div className="flex items-end gap-2 rounded-xl border border-app bg-panel-elevated focus-within:border-primary p-1.5 pl-3">
                <textarea
                  ref={inputRef} rows={Math.min(5, Math.max(1, draft.split('\n').length, Math.ceil(draft.length / 38)))}
                  aria-label="Ask or say what to change" placeholder="Ask or say what to change" value={draft} maxLength={8000}
                  disabled={noFree}
                  onChange={e => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(draft); }
                  }}
                  className="flex-1 resize-none bg-transparent py-1.5 text-[14px] leading-snug text-app outline-none disabled:opacity-60"
                />
                {busy
                  ? <button type="button" onClick={ai.stop} aria-label="Stop" title="Stop" className="w-9 h-9 shrink-0 flex items-center justify-center rounded-lg bg-foreground text-background"><Square size={13} fill="currentColor" /></button>
                  : <button type="submit" disabled={!draft.trim() || noFree} aria-label="Send" title="Send" className="w-9 h-9 shrink-0 flex items-center justify-center rounded-lg bg-primary text-primary-foreground disabled:opacity-40"><ArrowUp size={17} /></button>}
              </div>
              <p className="mt-1.5 px-1 text-[11.5px] text-muted-foreground">
                {key ? 'Using your own Claude key.' : free?.offered && free.left > 0 ? `${Math.max(1, Math.round(free.left * 100))}% of today's free use left.` : ''} AI can make mistakes.
              </p>
            </form>
          </>
        )}
      </section>
    </>
  );
}

function IconButton({ label, onClick, pressed, children }: { label: string; onClick: () => void; pressed?: boolean; children: React.ReactNode }) {
  return (
    <button type="button" title={label} aria-label={label} aria-pressed={pressed} onClick={onClick} className={`w-8 h-8 flex items-center justify-center rounded-lg transition-colors shrink-0 ${pressed ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}>
      {children}
    </button>
  );
}

function KeyForm({ ai, onDone }: { ai: AiAssistant; onDone: () => void }) {
  const [value, setValue] = useState('');
  const offered = ai.free?.offered;
  return (
    <form
      className="p-4 space-y-2.5 border-b border-border text-[13px] leading-relaxed"
      onSubmit={(e) => { e.preventDefault(); if (value.trim()) { ai.setKey(value.trim()); onDone(); } }}
    >
      <h3 className="font-semibold">Your own Claude key</h3>
      {ai.key ? (
        <>
          <p>A key is saved in this browser. You pay Anthropic for what you use.</p>
          <button type="button" onClick={() => { ai.setKey(null); onDone(); }} className={secondary}>Remove key</button>
        </>
      ) : (
        <>
          <p>{offered && ai.free!.left <= 0 ? 'Today\'s free use is finished. It starts again tomorrow, or go on now with your own key.' : offered === false ? 'Free AI use isn\'t available here. Add a key to use the assistant.' : 'Use a key for more than the free daily amount.'} You can make one at <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener noreferrer" className="text-primary underline">console.anthropic.com</a>, and you pay Anthropic for what you use.</p>
          <input
            type="password" autoComplete="off" spellCheck={false} aria-label="Claude key" placeholder="sk-ant-…" value={value} onChange={e => setValue(e.target.value)}
            className="w-full rounded-lg border border-app bg-panel-elevated px-3 py-2 text-[13px] text-app outline-none focus:border-primary"
          />
          <p className="text-muted-foreground">It is kept in this browser and sent only to Anthropic. Don&apos;t save it on a shared computer.</p>
          <button type="submit" disabled={!value.trim()} className={primary}>Save key</button>
        </>
      )}
    </form>
  );
}

function Entry({ entry: e, active, changes, totalPages, onGoToPage, onKey }: {
  entry: AiEntry; active: boolean; changes: React.ReactNode; totalPages: number; onGoToPage: (index: number) => void; onKey: () => void;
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
          {['visitor-limit', 'site-limit', 'unavailable', 'bad-key'].includes(e.kind) && <button type="button" onClick={onKey} className={secondary}><KeyRound size={14} /> Use my own key</button>}
        </div>
      );
    case 'changes': return changes;
  }
}

/** Plain text with bold, lists and "page 3" to click. Never links or pictures: the text can echo the document. */
function Answer({ text, totalPages, onGoToPage }: { text: string; totalPages: number; onGoToPage: (index: number) => void }) {
  const inline = (s: string) => s.split(/(\*\*[^*\n]+\*\*|\b[Pp]age \d+\b)/).map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={i}>{part.slice(2, -2)}</strong>;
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
