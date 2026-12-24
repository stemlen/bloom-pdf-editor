'use client';

import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowRight, Check, Download, FileArchive, Loader2, X } from 'lucide-react';
import type { PDFDocumentData } from '@/engine';
import { PRESET_LEVELS, type CompressPreset } from '@/engine/optimize/compress/levels';
import { CompressSession, pagesAsPictures, type CompressEstimate, type CompressGoal, type CompressResult } from '@/workers/compress/client';

export interface CompressRequest {
  /** The document as it would be downloaded, with every edit in it. */
  doc: PDFDocumentData;
  /** The opened file, when nothing was changed: given back if it can't be beaten. */
  original: Uint8Array | null;
  currentSize: number;
}

interface CompressDialogProps {
  request: CompressRequest | null;
  onClose: () => void;
  onDownload: (bytes: Uint8Array) => void;
}

type Choice = CompressPreset | 'size';
type Outcome = CompressResult & { wanted: number | null; label: string; asPictures: boolean };

const PRESETS: { id: CompressPreset; label: string; desc: string }[] = [
  { id: 'high', label: 'High quality', desc: 'Pictures stay sharp, also in print' },
  { id: 'balanced', label: 'Balanced', desc: 'Good for email and screens' },
  { id: 'small', label: 'Smallest', desc: 'Pictures lose fine detail' },
];
const QUICK_SIZES = [100, 200, 500, 1000, 2000, 5000];
/** Sizes count 1000 bytes to the KB, the stricter way, so any website's limit is met. */
const UNITS = { KB: 1000, MB: 1_000_000 } as const;
const sizeText = (bytes: number) => (bytes < 1000 ? `${bytes} bytes` : bytes < 999_950 ? `${(bytes / 1000).toFixed(1)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`);
const quickLabel = (kb: number) => (kb >= 1000 ? `${kb / 1000} MB` : `${kb} KB`);

export function CompressDialog({ request, onClose, onDownload }: CompressDialogProps) {
  return (
    <Dialog.Root open={!!request} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[80] bg-[var(--scrim)] backdrop-blur-sm" />
        <Dialog.Content
          data-testid="compress-dialog"
          aria-describedby={undefined}
          className="fixed left-1/2 top-1/2 z-[81] w-[min(460px,94vw)] max-h-[92dvh] overflow-y-auto -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-border bg-popover p-5 shadow-[0_24px_64px_-16px_rgba(0,0,0,0.3)] animate-scale-in"
        >
          {request && <CompressBody request={request} onClose={onClose} onDownload={onDownload} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function CompressBody({ request, onClose, onDownload }: CompressDialogProps & { request: CompressRequest }) {
  const { doc, original, currentSize } = request;
  const session = useRef<CompressSession | null>(null);
  const pageSession = useRef<CompressSession | null>(null);
  const closed = useRef(false);
  const [estimate, setEstimate] = useState<CompressEstimate | null>(null);
  const [choice, setChoice] = useState<Choice>('balanced');
  const [amount, setAmount] = useState('');
  const [unit, setUnit] = useState<keyof typeof UNITS>('KB');
  const [working, setWorking] = useState<number | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const s = new CompressSession(doc);
    session.current = s;
    closed.current = false;
    s.estimate().then((e) => { if (!closed.current && session.current === s) setEstimate(e); }, (e) => {
      if (!closed.current) console.warn('[Compress] No estimate:', e);
    });
    return () => {
      closed.current = true;
      s.close();
      pageSession.current?.close();
      pageSession.current = null;
    };
  }, [doc]);

  const wanted = choice === 'size' ? Math.floor(parseFloat(amount.replace(',', '.')) * UNITS[unit]) : null;
  const valid = wanted === null || (Number.isFinite(wanted) && wanted > 0);

  const run = async (asPictures: boolean) => {
    if (!valid || !session.current) return;
    setError(null);
    setOutcome(null);
    setWorking(0);
    const goal: CompressGoal = wanted === null ? { level: PRESET_LEVELS[choice as CompressPreset] } : { maxBytes: wanted };
    try {
      let result: CompressResult;
      if (asPictures) {
        if (!pageSession.current) {
          const pages = await pagesAsPictures(doc, (f) => setWorking(f * 0.5), () => closed.current);
          pageSession.current = new CompressSession(pages, true);
        }
        pageSession.current.onProgress = (f) => setWorking(0.5 + f * 0.5);
        result = await pageSession.current.compress(goal);
      } else {
        session.current.onProgress = setWorking;
        result = await session.current.compress(goal);
      }
      if (closed.current) return;
      // Never a bigger file than the one that was opened.
      if (original && original.length <= result.bytes.length) {
        result = { ...result, bytes: original, fits: wanted === null || original.length <= wanted, level: null, picturesChanged: 0 };
        asPictures = false;
      }
      setOutcome({ ...result, wanted, label: `${amount} ${unit}`, asPictures });
    } catch (e) {
      if (closed.current) return;
      console.error('[Compress]', e);
      setError('Something went wrong while making the file smaller. Your PDF is unchanged; please try again.');
    } finally {
      if (!closed.current) setWorking(null);
    }
  };

  const card = (active: boolean) => `w-full flex items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors ${active
    ? 'border-primary bg-primary/8' : 'border-border hover:bg-muted'}`;
  const dot = (active: boolean) => (
    <span className={`grid place-items-center w-[18px] h-[18px] shrink-0 rounded-full border ${active ? 'bg-primary border-primary text-primary-foreground' : 'border-muted-foreground/50'}`}>
      {active && <Check size={12} strokeWidth={3} />}
    </span>
  );
  const mainButton = 'flex-1 flex items-center justify-center gap-2 h-11 rounded-xl bg-primary text-primary-foreground text-[14px] font-semibold hover:brightness-105 disabled:opacity-50';
  const otherButton = 'h-11 px-4 rounded-xl border border-border text-[14px] font-semibold hover:bg-muted';
  const smallest = estimate ? Math.min(estimate.smallest, currentSize) : null;

  return (
    <>
      <div className="flex items-start gap-3 mb-4">
        <FileArchive size={22} strokeWidth={1.8} className="text-primary mt-0.5 shrink-0" />
        <div className="flex-1">
          <Dialog.Title className="text-[17px] font-semibold leading-tight">Make this PDF smaller</Dialog.Title>
          <p className="text-[13px] text-muted-foreground mt-1">It is {sizeText(currentSize)} now. Text stays sharp and nothing leaves your device.</p>
        </div>
        <Dialog.Close aria-label="Close" className="grid place-items-center w-9 h-9 -mt-1.5 -mr-1.5 rounded-lg hover:bg-muted"><X size={18} /></Dialog.Close>
      </div>

      {working !== null ? (
        <div className="py-6" role="status">
          <div className="flex items-center gap-2 text-[14px] font-medium mb-3">
            <Loader2 size={17} className="animate-spin text-primary" />
            {wanted === null ? 'Making the pictures smaller…' : 'Finding the best quality for this size…'}
          </div>
          <div className="h-2 rounded-full bg-muted overflow-hidden">
            <div className="h-full bg-primary rounded-full transition-[width] duration-300" style={{ width: `${Math.max(3, Math.round(working * 100))}%` }} />
          </div>
          <button type="button" onClick={onClose} className={`${otherButton} w-full mt-5`}>Cancel</button>
        </div>
      ) : outcome ? (
        <Result
          outcome={outcome} currentSize={currentSize}
          actions={(
            <>
              <button type="button" onClick={() => setOutcome(null)} className={otherButton}>Try another size</button>
              <button type="button" autoFocus onClick={() => onDownload(outcome.bytes)} className={mainButton}><Download size={17} /> Download</button>
            </>
          )}
          onPictures={() => run(true)}
        />
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); void run(false); }}>
          <div role="radiogroup" aria-label="How small" className="space-y-2">
            {PRESETS.map((p) => (
              <button key={p.id} type="button" role="radio" aria-checked={choice === p.id} onClick={() => setChoice(p.id)} className={card(choice === p.id)}>
                {dot(choice === p.id)}
                <span className="flex-1 min-w-0">
                  <span className="block text-[14px] font-semibold leading-tight">{p.label}</span>
                  <span className="block text-[12.5px] text-muted-foreground mt-0.5">{p.desc}</span>
                </span>
                <span className="text-[13px] font-medium tabular-nums text-muted-foreground shrink-0">
                  {estimate ? `about ${sizeText(Math.min(estimate.presets[p.id], currentSize))}` : <Loader2 size={14} className="animate-spin" aria-label="Estimating" />}
                </span>
              </button>
            ))}
            <div className={`${card(choice === 'size')} flex-wrap`} onClick={() => setChoice('size')}>
              <button type="button" role="radio" aria-checked={choice === 'size'} className="flex flex-1 items-center gap-3 text-left">
                {dot(choice === 'size')}
                <span>
                  <span className="block text-[14px] font-semibold leading-tight">Exact size</span>
                  <span className="block text-[12.5px] text-muted-foreground mt-0.5">The best quality that fits</span>
                </span>
              </button>
              <span className="flex h-10 rounded-lg border border-border bg-background overflow-hidden focus-within:border-primary">
                <input
                  value={amount} onFocus={() => setChoice('size')} onChange={(e) => setAmount(e.target.value.replace(/[^\d.,]/g, ''))}
                  inputMode="decimal" placeholder="200" aria-label="Largest size allowed"
                  className="w-16 px-2.5 text-[14px] text-right bg-transparent outline-none tabular-nums"
                />
                <select value={unit} onChange={(e) => setUnit(e.target.value as keyof typeof UNITS)} aria-label="Unit" className="px-1.5 text-[13px] bg-transparent border-l border-border outline-none">
                  <option>KB</option><option>MB</option>
                </select>
              </span>
              {choice === 'size' && (
                <span className="flex flex-wrap gap-1.5 w-full pl-[30px]">
                  {QUICK_SIZES.filter((kb) => kb * 1000 < currentSize).map((kb) => (
                    <button
                      key={kb} type="button"
                      onClick={() => { setUnit(kb >= 1000 ? 'MB' : 'KB'); setAmount(String(kb >= 1000 ? kb / 1000 : kb)); }}
                      className="h-8 px-2.5 rounded-full border border-border bg-background text-[12.5px] font-medium hover:border-primary"
                    >
                      {quickLabel(kb)}
                    </button>
                  ))}
                  {smallest !== null && (
                    <span className="w-full text-[12.5px] text-muted-foreground">
                      {wanted !== null && wanted > 0 && wanted < smallest * 0.97
                        ? `Smaller than this file is likely to go (about ${sizeText(smallest)}). You can still try.`
                        : `This file can go down to about ${sizeText(smallest)}.`}
                    </span>
                  )}
                </span>
              )}
            </div>
          </div>
          {error && <p role="alert" className="text-[13px] text-red-600 dark:text-red-400 mt-3">{error}</p>}
          <button type="submit" disabled={!valid} className={`${mainButton} w-full mt-4`}>Make it smaller <ArrowRight size={17} /></button>
        </form>
      )}
    </>
  );
}

function qualityText(o: Outcome): string {
  if (o.asPictures) return 'Pages are now pictures, so text can’t be selected or searched.';
  if (o.level === null) return 'No quality was lost: every page looks exactly the same.';
  if (o.level >= 70) return 'Pictures look the same as before in normal use.';
  if (o.level >= 45) return 'Pictures look good on screen; very fine detail is softer.';
  if (o.level >= 20) return 'Pictures are clear but softer when you zoom in.';
  return 'Pictures are visibly softer. This is the best this size allows.';
}

function Result({ outcome, currentSize, actions, onPictures }: { outcome: Outcome; currentSize: number; actions: React.ReactNode; onPictures: () => void }) {
  const size = outcome.bytes.length;
  const saved = Math.min(99, Math.round((1 - size / currentSize) * 100));
  const same = size >= currentSize * 0.995;
  return (
    <div data-testid="compress-result">
      <div className="rounded-xl bg-muted px-4 py-4 text-center">
        <div className="flex items-center justify-center gap-3 text-[20px] font-semibold tabular-nums">
          <span className="text-muted-foreground font-medium">{sizeText(currentSize)}</span>
          <ArrowRight size={18} className="text-muted-foreground" />
          <span>{sizeText(size)}</span>
        </div>
        <p className="text-[13px] font-medium text-primary mt-1">{same ? 'This file is already as small as it can be' : saved > 0 ? `${saved}% smaller` : 'Saved with your changes'}</p>
      </div>
      {outcome.fits ? (
        !same && <p className="text-[13px] text-muted-foreground mt-3">{qualityText(outcome)}</p>
      ) : (
        <div role="alert" className="mt-3 rounded-xl border border-amber-500/50 bg-amber-500/10 px-3.5 py-3 text-[13px] leading-relaxed">
          {outcome.asPictures ? (
            <>Even with every page as a picture, {outcome.label} can’t be reached. This is the smallest version.</>
          ) : (
            <>
              {outcome.label} can’t be reached while the text stays real text. This is the smallest version.
              <button type="button" onClick={onPictures} className="mt-2 block font-semibold text-primary hover:underline">Turn pages into pictures to go smaller</button>
              <span className="text-muted-foreground">Text could then no longer be selected, searched or edited.</span>
            </>
          )}
        </div>
      )}
      <div className="flex gap-2 mt-4">{actions}</div>
    </div>
  );
}
