'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, Download, FileArchive, FileText, FileType2, Images, Loader2, type LucideIcon } from 'lucide-react';
import type { PDFDocumentData } from '@/engine';
import { estimateDocumentSize, formatFileSize } from '../export-formats';
import { useIsMobile } from '../hooks/useIsMobile';

interface DownloadMenuProps {
  isSaving: boolean;
  doc: PDFDocumentData | null;
  onDownload: () => void;
  onDownloadWord: () => void;
  onCompress: () => void;
  onMoreFormats: () => void;
}

export function DownloadMenu({ isSaving, doc, onDownload, onDownloadWord, onCompress, onMoreFormats }: DownloadMenuProps) {
  const [isOpen, setIsOpen] = useState(false);
  const buttonRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();
  const size = useMemo(() => (isOpen && doc ? estimateDocumentSize(doc).currentSizeBytes : 0), [isOpen, doc]);

  useEffect(() => {
    if (!isOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!buttonRef.current?.contains(target) && !menuRef.current?.contains(target)) setIsOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setIsOpen(false); };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [isOpen]);

  const run = (action: () => void) => () => { setIsOpen(false); action(); };

  const menu = (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Download options"
      className={`bg-popover border border-border z-50 p-2 animate-scale-in ${isMobile
        ? 'fixed inset-x-0 bottom-0 rounded-t-2xl shadow-[0_-12px_40px_rgba(0,0,0,0.25)] pb-[calc(0.5rem+env(safe-area-inset-bottom))]'
        : 'absolute right-0 top-full mt-2 w-[330px] rounded-xl shadow-[0_16px_40px_-12px_rgba(0,0,0,0.3)] origin-top-right'}`}
    >
      <Row icon={FileText} label="PDF" desc={size ? `Full quality, about ${formatFileSize(size)}` : 'Full quality'} onClick={run(onDownload)} />
      <Row icon={FileType2} label="Word document" desc="Editable .docx with the same layout" onClick={run(onDownloadWord)} />
      <Row icon={FileArchive} label="Smaller PDF" desc="Choose how small, or an exact size" more onClick={run(onCompress)} />
      <Row icon={Images} label="More formats" desc="Excel, PowerPoint, images, text…" more onClick={run(onMoreFormats)} />
    </div>
  );

  return (
    <div className="relative ml-1 shrink-0" ref={buttonRef}>
      <div className="flex items-stretch h-9 rounded-lg overflow-hidden bg-primary text-primary-foreground">
        <button
          type="button"
          onClick={onDownload}
          disabled={isSaving}
          title="Download original / edited PDF (no recompression)"
          aria-label="Download PDF"
          className="flex items-center gap-2 px-3 md:pl-4 md:pr-3.5 text-[13.5px] font-semibold hover:bg-black/10 disabled:opacity-60 transition-colors"
        >
          {isSaving ? <Loader2 size={17} className="animate-spin" /> : <Download size={17} />}
          <span className="hidden sm:inline">Download</span>
        </button>
        <button
          type="button"
          onClick={() => setIsOpen(!isOpen)}
          disabled={isSaving}
          title="Download options"
          aria-label="Download options"
          aria-haspopup="menu"
          aria-expanded={isOpen}
          className="px-2 border-l border-white/30 hover:bg-black/10 disabled:opacity-60 transition-colors"
        >
          <ChevronDown size={16} className={`transition-transform ${isOpen ? 'rotate-180' : ''}`} />
        </button>
      </div>
      {isOpen && (isMobile ? createPortal(menu, document.body) : menu)}
    </div>
  );
}

function Row({ icon: Icon, label, desc, more, onClick }: { icon: LucideIcon; label: string; desc: string; more?: boolean; onClick: () => void }) {
  return (
    <button type="button" role="menuitem" onClick={onClick} className="w-full flex items-center gap-3 px-2.5 py-2.5 rounded-lg text-left hover:bg-muted transition-colors">
      <Icon size={20} strokeWidth={1.8} className="text-primary shrink-0" />
      <span className="flex-1 min-w-0">
        <span className="block text-[14px] font-semibold leading-tight">{label}</span>
        <span className="block text-[12.5px] text-muted-foreground leading-snug mt-0.5">{desc}</span>
      </span>
      {more && <ChevronRight size={16} className="text-muted-foreground shrink-0" />}
    </button>
  );
}
