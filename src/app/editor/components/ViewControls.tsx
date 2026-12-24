'use client';

import React from 'react';
import { ChevronLeft, ChevronRight, Files, Maximize, Minus, Plus } from 'lucide-react';

interface ViewControlsProps {
  currentPage: number;
  totalPages: number;
  scale: number;
  onPrevPage: () => void;
  onNextPage: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFit: () => void;
  /** Phones: opens the page list, which is a drawer there. */
  onShowPages?: () => void;
  isMobile?: boolean;
}

const BUTTON = 'w-8 h-8 flex items-center justify-center rounded-full text-muted-foreground transition-colors '
  + 'hover:text-foreground hover:bg-muted disabled:opacity-35 disabled:pointer-events-none';

/** Page and zoom controls floating over the bottom of the page. */
export function ViewControls({
  currentPage, totalPages, scale, onPrevPage, onNextPage, onZoomIn, onZoomOut, onFit, onShowPages, isMobile = false,
}: ViewControlsProps) {
  return (
    <div
      className={`absolute left-1/2 -translate-x-1/2 z-20 flex items-center gap-0.5 p-1 rounded-full bg-popover border border-border shadow-[0_8px_24px_-8px_rgba(0,0,0,0.28)] select-none ${isMobile ? 'bottom-[76px]' : 'bottom-4'}`}
    >
      {onShowPages && (
        <button type="button" onClick={onShowPages} className={BUTTON} title="Show page thumbnails" aria-label="Show page thumbnails"><Files size={17} /></button>
      )}
      <button type="button" onClick={onPrevPage} disabled={currentPage === 0} className={BUTTON} title="Previous page" aria-label="Previous page"><ChevronLeft size={18} /></button>
      <span data-testid="page-indicator" className="min-w-14 text-center text-[13px] font-medium tabular-nums">{currentPage + 1} / {totalPages}</span>
      <button type="button" onClick={onNextPage} disabled={currentPage >= totalPages - 1} className={BUTTON} title="Next page" aria-label="Next page"><ChevronRight size={18} /></button>
      <span aria-hidden className="w-px h-5 bg-border mx-1" />
      <button type="button" onClick={onZoomOut} disabled={scale <= 0.5} className={BUTTON} title="Zoom out" aria-label="Zoom out"><Minus size={16} /></button>
      <span data-testid="zoom-level" className="min-w-12 text-center text-[13px] font-medium tabular-nums">{Math.round(scale * 100)}%</span>
      <button type="button" onClick={onZoomIn} disabled={scale >= 4} className={BUTTON} title="Zoom in" aria-label="Zoom in"><Plus size={16} /></button>
      <button type="button" onClick={onFit} className={BUTTON} title="Fit page to width" aria-label="Fit page to width"><Maximize size={15} /></button>
    </div>
  );
}
