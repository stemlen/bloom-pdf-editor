'use client';

import React, { useRef } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Check, Download, FilePlus2, Loader2 } from 'lucide-react';
import { plural } from '@/lib/format';

interface NewPdfDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  fileName: string;
  /** There are changes that haven't been downloaded. */
  isDirty: boolean;
  /** Pages in the recycle bin, which go with the document. */
  binnedPages: number;
  isSaving: boolean;
  isOpening: boolean;
  error: string | null;
  onDownload: () => void;
  onFile: (file: File) => void;
}

const BUTTON = 'flex items-center justify-center gap-2 h-10 rounded-xl px-4 text-[13.5px] font-semibold transition disabled:opacity-50 disabled:pointer-events-none';

/** Asks what to do with the open document before another one takes its place. */
export function NewPdfDialog({ open, onOpenChange, fileName, isDirty, binnedPages, isSaving, isOpening, error, onDownload, onFile }: NewPdfDialogProps) {
  const input = useRef<HTMLInputElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const bin = binnedPages > 0 ? ` The recycle bin (${plural(binnedPages, 'page')}) is emptied too.` : '';
  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!isOpening) onOpenChange(next); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[70] bg-[var(--scrim)] backdrop-blur-sm" />
        <Dialog.Content
          data-testid="new-pdf-dialog"
          onOpenAutoFocus={(e) => { e.preventDefault(); keep.current?.focus(); }}
          className="fixed left-1/2 top-1/2 z-[71] w-[min(440px,94vw)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-border bg-popover p-6 shadow-[0_24px_64px_-16px_rgba(0,0,0,0.3)] animate-scale-in"
        >
          <Dialog.Title className="text-[17px] font-semibold text-foreground">
            {isDirty ? 'Leave your changes behind?' : 'Edit a new PDF?'}
          </Dialog.Title>
          <Dialog.Description className="mt-2 text-[13.5px] leading-relaxed text-muted-foreground">
            {isDirty
              ? <>Your changes to <b className="break-words font-semibold text-foreground">{fileName}</b> haven’t been downloaded. If you open another PDF, they are deleted from this browser and can’t be brought back.{bin}</>
              : <>This closes <b className="break-words font-semibold text-foreground">{fileName}</b>. You have no changes waiting to be downloaded.{bin}</>}
          </Dialog.Description>
          {error && <p role="alert" className="mt-3 rounded-lg bg-destructive/10 px-3 py-2 text-[13px] text-destructive">{error}</p>}

          <input
            ref={input} type="file" accept=".pdf,application/pdf" className="hidden" data-testid="new-pdf-input"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) onFile(file);
            }}
          />
          <div className="mt-5 space-y-2">
            {isDirty && (
              <button type="button" onClick={onDownload} disabled={isSaving || isOpening} className={`${BUTTON} w-full border border-border bg-panel-elevated text-foreground hover:bg-muted`}>
                {isSaving ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />} Download my changes first
              </button>
            )}
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <button ref={keep} type="button" onClick={() => onOpenChange(false)} disabled={isOpening} className={`${BUTTON} flex-1 ${isDirty ? 'bg-primary text-primary-foreground hover:brightness-105' : 'border border-border bg-panel-elevated text-foreground hover:bg-muted'}`}>
                {isDirty && <Check size={16} />} Keep editing
              </button>
              <button type="button" onClick={() => input.current?.click()} disabled={isSaving || isOpening} className={`${BUTTON} flex-1 ${isDirty ? 'border border-destructive/40 text-destructive hover:bg-destructive/10' : 'bg-primary text-primary-foreground hover:brightness-105'}`}>
                {isOpening ? <><Loader2 size={16} className="animate-spin" /> Opening…</> : isDirty ? 'Discard and open new' : <><FilePlus2 size={16} /> Choose a PDF</>}
              </button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
