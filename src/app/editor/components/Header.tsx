'use client';

import React from 'react';
import { ArrowLeft, Check, Redo2, Search, Undo2 } from 'lucide-react';
import type { PDFDocumentData } from '@/engine';
import { LogoMark } from '@/components/art/Logo';
import { ThemeToggle } from '@/components/layout/ThemeToggle';
import { confirmDialog } from './ConfirmDialog';
import { DownloadMenu, type CompressedDownloadOptions } from './DownloadMenu';

interface HeaderProps {
  fileName: string;
  /** True when there are edits that have not been downloaded yet. */
  isDirty: boolean;
  isSaving: boolean;
  canUndo: boolean;
  canRedo: boolean;
  isSearchOpen: boolean;
  doc: PDFDocumentData | null;
  onClose: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleSearch: () => void;
  onDownload: () => void;
  onDownloadWord: () => void;
  onCompressedDownload: (opts: CompressedDownloadOptions) => void;
  onMoreFormats: () => void;
}

const ICON_BUTTON = 'w-9 h-9 flex items-center justify-center rounded-lg shrink-0 text-muted-foreground transition-colors '
  + 'hover:text-foreground hover:bg-muted disabled:opacity-35 disabled:pointer-events-none';

export function Header({
  fileName, isDirty, isSaving, canUndo, canRedo, isSearchOpen, doc,
  onClose, onUndo, onRedo, onToggleSearch, onDownload, onDownloadWord, onCompressedDownload, onMoreFormats,
}: HeaderProps) {
  /** Ask before leaving the editor while there are edits not yet downloaded. */
  const leave = async () => {
    const ok = !isDirty || await confirmDialog({
      title: 'Leave without downloading?',
      description: 'Your changes haven\'t been downloaded yet. They will be lost if you leave now.',
      confirmLabel: 'Leave',
      cancelLabel: 'Keep editing',
      destructive: true,
    });
    if (ok) onClose();
  };

  return (
    <header className="flex items-center gap-1 md:gap-2 px-2 md:px-3 h-14 bg-card border-b border-border shrink-0 z-40">
      <button type="button" onClick={() => void leave()} className={ICON_BUTTON} title="Close file & return home" aria-label="Close file & return home">
        <ArrowLeft size={19} />
      </button>
      <LogoMark size={28} className="hidden sm:block shrink-0" />
      <div className="min-w-0 md:ml-1">
        <p className="text-[14px] font-semibold leading-tight truncate max-w-[34vw] md:max-w-[360px]" title={fileName}>{fileName}</p>
        {isDirty ? (
          <p data-testid="unsaved-badge" className="text-[12px] leading-tight text-amber-700 dark:text-amber-300 truncate" title="Download the file to keep your changes">
            Changes not downloaded
          </p>
        ) : (
          <p className="hidden sm:flex items-center gap-1 text-[12px] leading-tight text-muted-foreground"><Check size={12} /> Up to date</p>
        )}
      </div>

      <div className="flex-1" />

      <button type="button" onClick={onUndo} disabled={!canUndo} className={ICON_BUTTON} title="Undo (Ctrl+Z)" aria-label="Undo"><Undo2 size={18} /></button>
      <button type="button" onClick={onRedo} disabled={!canRedo} className={ICON_BUTTON} title="Redo (Ctrl+Shift+Z)" aria-label="Redo"><Redo2 size={18} /></button>
      <span aria-hidden className="hidden sm:block w-px h-6 bg-border mx-1" />
      <button
        type="button"
        onClick={onToggleSearch}
        aria-pressed={isSearchOpen}
        aria-label="Toggle Find & Replace"
        title="Find & replace"
        className={`${ICON_BUTTON} ${isSearchOpen ? 'bg-primary/10 text-primary' : ''}`}
      >
        <Search size={18} />
      </button>
      <ThemeToggle className="hidden sm:flex" />
      <DownloadMenu
        isSaving={isSaving}
        doc={doc}
        onDownload={onDownload}
        onDownloadWord={onDownloadWord}
        onCompressedDownload={onCompressedDownload}
        onMoreFormats={onMoreFormats}
      />
    </header>
  );
}
