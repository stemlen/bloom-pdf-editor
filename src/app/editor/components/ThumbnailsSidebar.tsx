'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft, Combine, FilePlus, Files, FileText, LayoutGrid, Loader2, Minimize2, MoreHorizontal, Plus, RotateCw, Scissors, Trash2, Undo2, X,
  type LucideIcon,
} from 'lucide-react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { plural } from '@/lib/format';
import type { BinnedPage } from '@/lib/pageBin';
import { confirmDialog } from './ConfirmDialog';

interface ThumbnailsSidebarProps {
  totalPages: number;
  currentPage: number;
  thumbnails: string[];
  isGeneratingThumbnails: boolean;
  /** Drawings and boxes that aren't part of the page's picture yet. */
  renderInk?: (index: number) => React.ReactNode;
  onPageSelect: (index: number) => void;
  onDeletePage?: (index: number) => void;
  onInsertBlankPage?: (index: number) => void;
  onInsertPdf?: (index: number, file: File) => void;
  onRotatePage?: (index: number) => void;
  onReorderPages?: (fromIndex: number, toIndex: number) => void;
  onMergePdf?: (file: File) => void;
  onSplitCurrentPage?: () => void;
  onSplitAllPages?: () => void;
  onRemoveCurrentPage?: () => void;
  /** Deleted pages, in document order. */
  bin: BinnedPage[];
  onRestorePage: (id: string) => void;
  onEmptyBin: () => void;
  isMobile?: boolean;
  onClose?: () => void;
}

function IconTip({
  label,
  side = 'top',
  children,
}: {
  label: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  children: React.ReactElement;
}) {
  return (
    <Tooltip.Root delayDuration={250}>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side={side}
          sideOffset={6}
          className="z-[200] max-w-[200px] rounded-md border border-app bg-panel px-2.5 py-1.5 text-[12.5px] font-medium leading-snug text-app shadow-xl animate-in fade-in zoom-in-95"
        >
          {label}
          <Tooltip.Arrow className="fill-panel" />
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

const HEADER_BUTTON = 'w-8 h-8 flex items-center justify-center rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors';

interface PageMenuItem {
  label: string;
  icon: LucideIcon;
  onSelect?: () => void;
  disabled?: boolean;
  danger?: boolean;
}

function PageMenu({ label, icon, items }: { label: string; icon: React.ReactNode; items: PageMenuItem[] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div ref={ref} className="static">
      <button type="button" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} className={HEADER_BUTTON} onClick={() => setOpen(!open)}>
        {icon}
      </button>
      {open && (
        <div role="menu" aria-label={label} className="absolute top-full left-2 right-2 max-w-[260px] p-1 rounded-xl bg-popover border border-border shadow-[0_12px_32px_-8px_rgba(0,0,0,0.28)] z-40 animate-scale-in">
          {items.filter(i => i.onSelect).map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              onClick={() => { setOpen(false); item.onSelect?.(); }}
              className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left text-[13px] font-medium leading-snug transition-colors disabled:opacity-40 disabled:pointer-events-none ${item.danger ? 'text-destructive hover:bg-destructive/10' : 'hover:bg-muted'}`}
            >
              <item.icon size={16} className="shrink-0" /> {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ThumbnailsSidebar({
  totalPages,
  currentPage,
  thumbnails,
  isGeneratingThumbnails,
  renderInk,
  onPageSelect,
  onDeletePage,
  onInsertBlankPage,
  onInsertPdf,
  onRotatePage,
  onReorderPages,
  onMergePdf,
  onSplitCurrentPage,
  onSplitAllPages,
  onRemoveCurrentPage,
  bin,
  onRestorePage,
  onEmptyBin,
  isMobile = false,
  onClose,
}: ThumbnailsSidebarProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mergeInputRef = useRef<HTMLInputElement>(null);
  const [insertTarget, setInsertTarget] = useState<number | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<number | null>(null);
  const dragIndexRef = useRef<number | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);
  const [showBin, setShowBin] = useState(false);

  useEffect(() => {
    dragIndexRef.current = dragIndex;
  }, [dragIndex]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0 && insertTarget !== null) {
      onInsertPdf?.(insertTarget, e.target.files[0]);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
    setInsertTarget(null);
  };

  const handleMergeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      onMergePdf?.(e.target.files[0]);
    }
    if (mergeInputRef.current) mergeInputRef.current.value = '';
  };

  const openInsertPdf = (index: number) => {
    setInsertTarget(index);
    fileInputRef.current?.click();
  };

  const clearDrag = () => {
    setDragIndex(null);
    setDropTarget(null);
  };

  const commitDrop = (toIndex: number) => {
    const from = dragIndexRef.current;
    clearDrag();
    if (from == null || from === toIndex) return;
    onReorderPages?.(from, toIndex);
  };

  // Plain render helper (not a component) so the bar isn't remounted on every render.
  const renderInsertBar = (insertAt: number) => (
    <div
      className={`group/bar relative flex justify-center z-20 ${isExpanded ? 'flex-col px-1 h-auto self-stretch' : 'h-4 -my-1 items-center w-full'}`}
      onDragOver={(e) => {
        if (dragIndex == null) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        setDropTarget(insertAt > dragIndex ? insertAt - 1 : insertAt);
      }}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const from = dragIndex;
        if (from == null) return;
        const to = insertAt > from ? insertAt - 1 : insertAt;
        clearDrag();
        if (from !== to) onReorderPages?.(from, to);
      }}
    >
      <div
        className={`rounded transition-colors ${
          dragIndex != null && dropTarget === (insertAt > dragIndex ? insertAt - 1 : insertAt)
            ? (isExpanded ? 'bg-primary w-1 h-full' : 'bg-primary h-1 w-full')
            : (isExpanded ? 'w-px h-full group-hover/bar:bg-border' : 'h-px w-full group-hover/bar:bg-border')
        }`}
      />
      <div className={`absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 bg-popover border border-border rounded-lg p-0.5 shadow-sm opacity-0 group-hover/bar:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100 transition-opacity flex ${isExpanded ? 'flex-col gap-0.5' : 'gap-0.5'}`}>
        <IconTip label="Insert blank page here">
          <button
            type="button"
            aria-label="Insert blank page"
            className="p-1 rounded text-muted-foreground hover:text-app hover:bg-panel-elevated transition-colors"
            onClick={() => onInsertBlankPage?.(insertAt)}
          >
            <FilePlus size={14} />
          </button>
        </IconTip>
        <IconTip label="Insert pages from another PDF">
          <button
            type="button"
            aria-label="Insert PDF"
            className="p-1 rounded text-muted-foreground hover:text-app hover:bg-panel-elevated transition-colors"
            onClick={() => openInsertPdf(insertAt)}
          >
            <FileText size={14} />
          </button>
        </IconTip>
      </div>
    </div>
  );

  return (
    <Tooltip.Provider delayDuration={250} skipDelayDuration={100}>
      {/* Mobile backdrop */}
      {isMobile && (
        <div
          className="fixed inset-0 z-40 mobile-backdrop"
          onClick={onClose}
        />
      )}
      <div className={`transition-all duration-300 bg-card border-r border-border flex flex-col shrink-0 min-h-0 h-full ${
        isMobile
          ? 'fixed left-0 top-0 bottom-0 w-[75vw] max-w-[300px] z-50 mobile-drawer-left overflow-y-auto'
          : isExpanded
            ? 'absolute inset-0 z-30 overflow-hidden'
            : 'relative w-[236px] z-10 overflow-hidden'
      }`}>
        <input
          type="file"
          accept="application/pdf"
          className="hidden"
          ref={fileInputRef}
          onChange={handleFileChange}
        />
        <input
          type="file"
          accept="application/pdf"
          className="hidden"
          ref={mergeInputRef}
          onChange={handleMergeChange}
        />

        <div className="relative z-30 shrink-0 px-3 pt-3 pb-1 flex items-center gap-1">
          <h2 className="text-[14px] font-semibold flex-1">Pages</h2>
          {!isMobile && (
            <button
              type="button"
              aria-label={isExpanded ? 'Collapse sidebar' : 'Expand sidebar'}
              title={isExpanded ? 'Back to the page' : 'Show pages as a grid'}
              className={HEADER_BUTTON}
              onClick={() => setIsExpanded(!isExpanded)}
            >
              {isExpanded ? <Minimize2 size={16} /> : <LayoutGrid size={16} />}
            </button>
          )}
          <button
            type="button"
            aria-label={bin.length ? `Recycle bin, ${plural(bin.length, 'page')}` : 'Recycle bin'}
            title="Recycle bin: deleted pages"
            aria-pressed={showBin}
            className={`${HEADER_BUTTON} relative ${showBin ? 'bg-primary/10 text-primary' : ''}`}
            onClick={() => setShowBin(!showBin)}
          >
            <Trash2 size={16} />
            {bin.length > 0 && (
              <span aria-hidden className="absolute -top-0.5 -right-0.5 min-w-4 h-4 px-1 rounded-full bg-primary text-primary-foreground text-[10px] font-semibold leading-4 text-center tabular-nums">{bin.length}</span>
            )}
          </button>
          <PageMenu
            label="Add pages"
            icon={<Plus size={18} />}
            items={[
              { label: 'Blank page at the end', icon: FilePlus, onSelect: () => onInsertBlankPage?.(totalPages) },
              { label: 'Merge PDF', icon: Combine, onSelect: () => mergeInputRef.current?.click() },
            ]}
          />
          <PageMenu
            label="Page options"
            icon={<MoreHorizontal size={18} />}
            items={[
              { label: 'Save this page as a PDF', icon: Scissors, onSelect: onSplitCurrentPage },
              { label: 'Save every page as its own PDF', icon: Files, onSelect: onSplitAllPages, disabled: totalPages < 2 },
              { label: `Delete page ${currentPage + 1}`, icon: Trash2, onSelect: onRemoveCurrentPage, disabled: totalPages < 2, danger: true },
            ]}
          />
          {isMobile && (
            <button type="button" aria-label="Close pages" className={HEADER_BUTTON} onClick={onClose}><X size={18} /></button>
          )}
        </div>

        {showBin && (
          <div data-testid="page-bin" className="flex-1 min-h-0 flex flex-col">
            <div className="flex items-center gap-1 px-3 pt-1 pb-2">
              <button type="button" onClick={() => setShowBin(false)} aria-label="Back to pages" title="Back to pages" className={HEADER_BUTTON}><ArrowLeft size={16} /></button>
              <h3 className="flex-1 text-[13px] font-semibold">Recycle bin</h3>
              {bin.length > 0 && (
                <button
                  type="button"
                  className="rounded-md px-2 py-1 text-[12.5px] font-medium text-destructive hover:bg-destructive/10"
                  onClick={() => {
                    void confirmDialog({
                      title: 'Empty the recycle bin?',
                      description: `${plural(bin.length, 'deleted page')} will be gone for good.`,
                      confirmLabel: 'Empty bin',
                      destructive: true,
                    }).then((ok) => { if (ok) onEmptyBin(); });
                  }}
                >
                  Empty
                </button>
              )}
            </div>
            {bin.length === 0 ? (
              <div className="px-5 py-10 text-center text-muted-foreground">
                <Trash2 size={24} className="mx-auto mb-2 opacity-60" />
                <p className="text-[13px] font-medium text-foreground">No deleted pages</p>
                <p className="mt-1 text-[12.5px] leading-snug">Pages you delete wait here until you open another PDF.</p>
              </div>
            ) : (
              <ul className={`flex-1 min-h-0 overflow-y-auto px-3 pb-3 ${isExpanded ? 'flex flex-wrap content-start gap-4' : 'space-y-3'}`}>
                {bin.map(item => (
                  <li key={item.id} data-testid="binned-page" className={`rounded-xl border border-border p-2 ${isExpanded ? 'w-48' : ''}`}>
                    <div className="overflow-hidden rounded-md bg-white ring-1 ring-border">
                      {item.thumbnail
                        // eslint-disable-next-line @next/next/no-img-element
                        ? <img src={item.thumbnail} alt={`Deleted page ${item.number}`} className="w-full opacity-75" draggable={false} />
                        : <div className="flex aspect-[1/1.4] items-center justify-center text-neutral-400"><FileText size={24} /></div>}
                    </div>
                    <p className="mt-2 text-[12.5px] text-muted-foreground"><span className="font-semibold text-foreground">Page {item.number}</span> when deleted</p>
                    <button type="button" onClick={() => onRestorePage(item.id)} className="mt-1.5 flex h-8 w-full items-center justify-center gap-1.5 rounded-lg bg-primary/10 text-[12.5px] font-semibold text-primary transition-colors hover:bg-primary/20">
                      <Undo2 size={14} /> Put back as page {item.slot + 1}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className={`${showBin ? 'hidden' : 'flex'} flex-1 min-h-0 overflow-y-auto px-3 pt-1 pb-3 ${isExpanded ? 'flex-row flex-wrap gap-x-2 gap-y-6 items-stretch content-start' : 'flex-col gap-3'}`}>
          {!isGeneratingThumbnails && thumbnails.length > 0 && (
            renderInsertBar(0)
          )}

          {isGeneratingThumbnails && thumbnails.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-8 gap-3 text-muted-foreground">
              <Loader2 size={20} className="animate-spin" />
              <span className="text-[12.5px] font-medium">Generating thumbnails…</span>
            </div>
          ) : (
            thumbnails.map((thumbDataUrl, i) => {
              const isDragging = dragIndex === i;
              const isDropTarget = dropTarget === i && dragIndex !== i;

              return (
                <React.Fragment key={i}>
                  <div
                    draggable={!!onReorderPages && totalPages > 1}
                    data-testid="page-thumb"
                    aria-current={currentPage === i ? 'page' : undefined}
                    className={`group relative flex flex-col items-center cursor-pointer p-2 rounded-xl transition-colors ${
                      isExpanded ? 'w-32 sm:w-40 md:w-48' : 'w-full'
                    } ${
                      currentPage === i
                        ? 'bg-primary/10'
                        : isDropTarget
                          ? 'bg-primary/20'
                          : 'hover:bg-muted'
                    } ${isDragging ? 'opacity-40 scale-[0.98]' : ''} ${
                      onReorderPages && totalPages > 1 ? 'cursor-grab active:cursor-grabbing' : ''
                    }`}
                    onClick={() => {
                      if (dragIndex != null) return;
                      onPageSelect(i);
                    }}
                    onDragStart={(e) => {
                      if (!onReorderPages || totalPages <= 1) {
                        e.preventDefault();
                        return;
                      }
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', String(i));
                      try {
                        const img = e.currentTarget.querySelector('img');
                        if (img) e.dataTransfer.setDragImage(img, 40, 50);
                      } catch {
                        /* ignore */
                      }
                      setDragIndex(i);
                      setDropTarget(i);
                    }}
                    onDragOver={(e) => {
                      if (dragIndexRef.current == null) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (dropTarget !== i) setDropTarget(i);
                    }}
                    onDragEnter={(e) => {
                      if (dragIndexRef.current == null) return;
                      e.preventDefault();
                      setDropTarget(i);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      commitDrop(i);
                    }}
                    onDragEnd={clearDrag}
                  >
                    {totalPages > 1 && (
                      <IconTip label="Delete this page" side="left">
                        <button
                          type="button"
                          aria-label="Delete page"
                          className="absolute top-3 right-3 w-7 h-7 flex items-center justify-center rounded-lg bg-popover border border-border text-destructive shadow-sm opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 transition-opacity hover:bg-destructive hover:text-destructive-foreground z-20"
                          onClick={(e) => {
                            e.stopPropagation();
                            void confirmDialog({
                              title: `Delete page ${i + 1}?`,
                              description: 'You can bring it back from the recycle bin.',
                              confirmLabel: 'Delete page',
                              destructive: true,
                            }).then((ok) => {
                              if (ok) onDeletePage?.(i);
                            });
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </IconTip>
                    )}

                    <IconTip label="Rotate this page" side="left">
                      <button
                        type="button"
                        aria-label={`Rotate page ${i + 1}`}
                        className="absolute top-3 left-3 w-7 h-7 flex items-center justify-center rounded-lg bg-popover border border-border text-muted-foreground shadow-sm opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 transition-opacity hover:text-foreground z-20"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRotatePage?.(i);
                        }}
                      >
                        <RotateCw size={14} />
                      </button>
                    </IconTip>

                    <div className={`relative isolate w-full bg-white rounded-md overflow-hidden pointer-events-none ring-1 ${currentPage === i ? 'ring-2 ring-primary' : 'ring-border'}`}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={thumbDataUrl} alt={`Page ${i + 1}`} className="block w-full" draggable={false} />
                      {renderInk?.(i)}
                    </div>
                    <span className={`mt-1.5 text-[12.5px] font-medium tabular-nums ${currentPage === i ? 'text-primary' : 'text-muted-foreground'}`}>{i + 1}</span>
                  </div>

                  {renderInsertBar(i + 1)}
                </React.Fragment>
              );
            })
          )}
        </div>
      </div>
    </Tooltip.Provider>
  );
}
