'use client';

import React, { useRef, useState } from 'react';
import { ChevronDown, Grid3x3, Image as ImageIcon, Loader2, MousePointer2, ScanSearch, Shapes, Trash2, Type, Upload, X } from 'lucide-react';
import type { WatermarkPosition } from '@/engine';
import { plural } from '@/lib/format';
import { pagesLabel, type WatermarkGroup } from '@/lib/watermarkGroups';

export interface WatermarkSettings {
  type: 'text' | 'image' | 'shape';
  text: string;
  fontName: string;
  color: string;
  shape: 'rectangle' | 'circle' | 'pill';
  shapeColor: string;
  opacity: number;
  rotation: number;
  size: number;
  position: WatermarkPosition;
  tile: boolean;
  layer: 'above' | 'below';
  blendMode: string;
  pageFrom: number;
  pageTo: number;
}

export interface WatermarkPanelProps {
  tab: 'add' | 'remove';
  onTabChange: (tab: 'add' | 'remove') => void;
  totalPages: number;
  currentPage: number;

  settings: WatermarkSettings;
  onChange: (change: Partial<WatermarkSettings>) => void;
  imageFile: File | null;
  onImageUpload: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onImageClear: () => void;
  livePreview: boolean;
  onLivePreviewChange: (on: boolean) => void;
  /** How many pages the watermark was just added to; null once anything changes. */
  addedTo: number | null;
  onAdd: () => void;
  onAddAnother: () => void;

  scanning: boolean;
  /** null: not looked yet. */
  found: WatermarkGroup[] | null;
  selected: string[];
  onSelect: (keys: string[]) => void;
  onScan: (scope: 'all' | 'page') => void;
  onRemove: () => void;
  /** How many watermarks were just removed. */
  removed: { count: number; undoable: boolean } | null;
  onGoToPage: (page: number) => void;
  onPickByHand: () => void;
}

const input = 'w-full rounded-lg border border-app bg-panel-elevated px-3 py-2 text-[13px] text-app outline-none focus:border-primary transition-colors';
const primary = 'w-full flex items-center justify-center gap-2 h-10 rounded-xl bg-primary text-primary-foreground text-[13.5px] font-semibold hover:brightness-105 transition disabled:opacity-50 disabled:pointer-events-none';
const quiet = 'w-full flex items-center justify-center gap-2 h-9 rounded-lg border border-app bg-panel-elevated hover:bg-muted text-[13px] font-medium transition-colors';

export function WatermarkPanel(props: WatermarkPanelProps) {
  const { tab, onTabChange } = props;
  const tabs = [['add', 'Add watermark'], ['remove', 'Remove watermark']] as const;
  return (
    <div className="flex flex-col flex-1 min-h-full">
      <div
        role="tablist" aria-label="Watermark" className="grid grid-cols-2 border-b border-border shrink-0"
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          const next = tab === 'add' ? 'remove' : 'add';
          onTabChange(next);
          document.getElementById(`watermark-tab-${next}`)?.focus();
        }}
      >
        {tabs.map(([id, label]) => (
          <button
            key={id} id={`watermark-tab-${id}`} type="button" role="tab" aria-selected={tab === id} aria-controls="watermark-tabpanel" tabIndex={tab === id ? 0 : -1}
            onClick={() => onTabChange(id)}
            className={`-mb-px border-b-2 px-1 py-2.5 text-[13px] font-semibold transition-colors ${tab === id ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground'}`}
          >
            {label}
          </button>
        ))}
      </div>
      <div id="watermark-tabpanel" role="tabpanel" aria-labelledby={`watermark-tab-${tab}`} className="flex flex-col flex-1">
        {tab === 'add' ? <AddTab {...props} /> : <RemoveTab {...props} />}
      </div>
    </div>
  );
}

// ─── Add ────────────────────────────────────────────────────────────────────

const POSITIONS: Array<[WatermarkPosition, string]> = [
  ['top-left', 'Top left'], ['top-center', 'Top center'], ['top-right', 'Top right'],
  ['center-left', 'Middle left'], ['center', 'Center'], ['center-right', 'Middle right'],
  ['bottom-left', 'Bottom left'], ['bottom-center', 'Bottom center'], ['bottom-right', 'Bottom right'],
];
const FONTS = [['Arial', 'Arial'], ['Helvetica', 'Helvetica'], ['Times-Roman', 'Times'], ['Courier', 'Courier']];
const BLENDS = [
  ['Normal', 'Normal'], ['Multiply', 'Multiply'], ['Screen', 'Screen'], ['Overlay', 'Overlay'], ['Darken', 'Darken'], ['Lighten', 'Lighten'],
  ['ColorDodge', 'Color dodge'], ['ColorBurn', 'Color burn'], ['HardLight', 'Hard light'], ['SoftLight', 'Soft light'], ['Difference', 'Difference'],
  ['Exclusion', 'Exclusion'], ['Hue', 'Hue'], ['Saturation', 'Saturation'], ['Color', 'Color'], ['Luminosity', 'Luminosity'],
];

function AddTab({ settings: s, onChange, imageFile, onImageUpload, onImageClear, livePreview, onLivePreviewChange, addedTo, onAdd, onAddAnother, totalPages, currentPage }: WatermarkPanelProps) {
  const file = useRef<HTMLInputElement>(null);
  const [ranged, setRanged] = useState(false);
  const all = s.pageFrom <= 1 && s.pageTo >= totalPages;
  const pages = ranged ? 'range' : all ? 'all' : s.pageFrom === s.pageTo ? 'one' : 'range';
  const count = Math.max(0, Math.min(totalPages, s.pageTo) - Math.max(1, s.pageFrom) + 1);
  const missing = s.type === 'image' ? !imageFile : s.type === 'text' && !s.text.trim();

  return (
    <>
      <div className="p-4 space-y-5 flex-1">
        <Choice
          label="Kind of watermark" hidden value={s.type} onChange={type => onChange({ type })}
          options={[['text', <><Type size={15} /> Text</>], ['image', <><ImageIcon size={15} /> Image</>], ['shape', <><Shapes size={15} /> Shape</>]]}
        />

        {s.type === 'image' ? (
          <div className="space-y-2">
            <input ref={file} type="file" accept="image/png, image/jpeg" className="hidden" onChange={onImageUpload} />
            {imageFile ? (
              <div className="flex items-center gap-2 rounded-lg border border-app bg-panel-elevated py-1.5 pl-3 pr-1.5">
                <ImageIcon size={16} className="shrink-0 text-primary" />
                <span className="min-w-0 flex-1 truncate text-[13px]" title={imageFile.name}>{imageFile.name}</span>
                <button type="button" onClick={() => file.current?.click()} className="rounded-md px-2 py-1 text-[12.5px] font-medium text-primary hover:bg-primary/10">Change</button>
                <button type="button" onClick={onImageClear} aria-label="Remove image" title="Remove image" className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"><X size={15} /></button>
              </div>
            ) : (
              <button type="button" onClick={() => file.current?.click()} className="w-full rounded-xl border-2 border-dashed border-app px-3 py-5 flex flex-col items-center gap-1.5 text-[13px] font-semibold hover:border-primary hover:bg-primary/5 transition-colors">
                <Upload size={18} className="text-primary" /> Choose an image
                <span className="text-[12.5px] font-normal text-muted-foreground">PNG or JPG, such as your logo</span>
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {s.type === 'shape' && (
              <Choice label="Shape" value={s.shape} onChange={shape => onChange({ shape })} options={[['circle', 'Circle'], ['rectangle', 'Box'], ['pill', 'Pill']]} />
            )}
            <div className="space-y-1.5">
              <label htmlFor="watermark-text" className="block text-[13px] font-medium">Watermark text</label>
              <input id="watermark-text" type="text" value={s.text} placeholder="For example, DRAFT" onChange={e => onChange({ text: e.target.value })} className={input} />
              <div className="flex flex-wrap gap-1.5">
                {['CONFIDENTIAL', 'DRAFT', 'COPY', 'SAMPLE'].map(t => (
                  <button key={t} type="button" onClick={() => onChange({ text: t })} className={`rounded-full border px-2.5 py-0.5 text-[12px] font-medium transition-colors ${s.text === t ? 'border-primary bg-primary/10 text-primary' : 'border-app text-muted-foreground hover:text-foreground hover:bg-muted'}`}>
                    {t[0] + t.slice(1).toLowerCase()}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex gap-2">
              <Picker id="watermark-font" label="Font" value={s.fontName} options={FONTS} onChange={fontName => onChange({ fontName })} />
              <Colour id="watermark-color" label={s.type === 'shape' ? 'Text' : 'Color'} value={s.color} onChange={color => onChange({ color })} />
              {s.type === 'shape' && <Colour id="watermark-shape-color" label="Outline" value={s.shapeColor} onChange={shapeColor => onChange({ shapeColor })} />}
            </div>
          </div>
        )}

        <hr className="border-app" />

        <Slider id="watermark-opacity" label="Opacity" value={s.opacity} min={5} max={100} step={5} unit="%" onChange={opacity => onChange({ opacity })} />
        <Slider id="watermark-size" label="Size" value={s.size} min={10} max={300} step={5} unit="%" onChange={size => onChange({ size })} />
        <Choice
          label="Angle" value={String(s.rotation)} onChange={r => onChange({ rotation: Number(r) })}
          options={[['0', 'Straight'], ['45', 'Diagonal'], ['90', 'Upright']]}
        />

        <div className="space-y-2">
          <p className="text-[13px] font-medium" id="watermark-place">Position</p>
          <div className="flex items-center gap-4">
            <div role="radiogroup" aria-labelledby="watermark-place" className={`grid grid-cols-3 gap-1 rounded-lg border border-app bg-panel-elevated p-1.5 w-[84px] h-[104px] shrink-0 ${s.tile ? 'opacity-40' : ''}`}>
              {POSITIONS.map(([id, name]) => {
                const on = !s.tile && s.position === id;
                return (
                  <button key={id} type="button" role="radio" aria-checked={on} aria-label={name} title={name} onClick={() => onChange({ position: id, tile: false })} className="group flex items-center justify-center rounded hover:bg-primary/10">
                    <span className={`rounded-full transition-all ${on ? 'h-3.5 w-3.5 bg-primary' : 'h-1.5 w-1.5 bg-muted-foreground/50 group-hover:bg-primary'}`} />
                  </button>
                );
              })}
            </div>
            <p className="text-[12.5px] leading-snug text-muted-foreground">{s.tile ? 'All over the page. Pick a spot to place it once.' : <><span className="font-medium text-foreground">{POSITIONS.find(p => p[0] === s.position)?.[1]}</span> of the page</>}</p>
          </div>
          <Toggle label="Repeat across the page" on={s.tile} onChange={tile => onChange({ tile })} />
        </div>

        <Choice label="Place it" value={s.layer} onChange={layer => onChange({ layer })} options={[['above', 'Over the page'], ['below', 'Behind the text']]} />

        {totalPages > 1 && (
          <div className="space-y-2">
            <Choice
              label="Pages" value={pages}
              onChange={(v) => {
                setRanged(v === 'range');
                if (v === 'all') onChange({ pageFrom: 1, pageTo: totalPages });
                if (v === 'one') onChange({ pageFrom: currentPage + 1, pageTo: currentPage + 1 });
              }}
              options={[['all', `All ${totalPages}`], ['one', 'One page'], ['range', 'Range']]}
            />
            {pages !== 'all' && (
              <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
                {pages === 'one' ? 'Page' : 'From'}
                <PageBox label={pages === 'one' ? 'Page' : 'From page'} value={s.pageFrom} max={totalPages} onChange={n => onChange(pages === 'one' ? { pageFrom: n, pageTo: n } : { pageFrom: n, pageTo: Math.max(n, s.pageTo) })} />
                {pages === 'range' && <>to <PageBox label="To page" value={Math.min(s.pageTo, totalPages)} max={totalPages} onChange={n => onChange({ pageTo: n, pageFrom: Math.min(n, s.pageFrom) })} /></>}
                <span>of {totalPages}</span>
              </div>
            )}
          </div>
        )}

        <details className="group rounded-lg border border-app">
          <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2 text-[13px] font-medium [&::-webkit-details-marker]:hidden">
            More options <ChevronDown size={16} className="text-muted-foreground transition-transform group-open:rotate-180" />
          </summary>
          <div className="space-y-3 px-3 pb-3">
            <div className="flex gap-2">
              <div className="w-24 shrink-0 space-y-1.5">
                <label htmlFor="watermark-angle" className="block text-[13px] font-medium">Exact angle</label>
                <input
                  id="watermark-angle" type="number" min={-180} max={360} value={s.rotation} className={input}
                  onChange={e => onChange({ rotation: Math.max(-360, Math.min(360, Math.round(Number(e.target.value)) || 0)) })}
                />
              </div>
              <Picker id="watermark-blend" label="Mixes with the page" value={s.blendMode} options={BLENDS} onChange={blendMode => onChange({ blendMode })} />
            </div>
            <Toggle label="Live preview" on={livePreview} onChange={onLivePreviewChange} />
          </div>
        </details>
      </div>

      <div className="sticky bottom-0 border-t border-border bg-card p-3 space-y-2">
        {addedTo !== null ? (
          <>
            <p role="status" className="rounded-lg bg-emerald-500/10 px-3 py-2 text-[13px] leading-snug text-emerald-700 dark:text-emerald-400">Watermark added to {plural(addedTo, 'page')}. Undo takes it off again.</p>
            <button type="button" onClick={onAddAnother} className={quiet}>Add another</button>
          </>
        ) : (
          <button type="button" onClick={onAdd} disabled={missing || count === 0} className={primary}>
            {missing ? (s.type === 'image' ? 'Add an image first' : 'Type some text first') : totalPages > 1 ? `Add to ${plural(count, 'page')}` : 'Add to the page'}
          </button>
        )}
      </div>
    </>
  );
}

// ─── Remove ─────────────────────────────────────────────────────────────────

const KIND = { text: ['Text', Type], image: ['Picture', ImageIcon], pattern: ['Repeated background', Grid3x3] } as const;

function RemoveTab({ totalPages, currentPage, scanning, found, selected, onSelect, onScan, onRemove, removed, onGoToPage, onPickByHand }: WatermarkPanelProps) {
  const [scope, setScope] = useState<'all' | 'page'>('all');
  const toggle = (key: string) => onSelect(selected.includes(key) ? selected.filter(k => k !== key) : [...selected, key]);
  const chosen = found?.filter(g => selected.includes(g.key)) ?? [];
  const byHand = (
    <button type="button" onClick={onPickByHand} className={quiet}><MousePointer2 size={15} /> Select it on the page</button>
  );
  const scopes = totalPages > 1 && (
    <Choice label="Look on" value={scope} onChange={setScope} options={[['all', `All ${totalPages} pages`], ['page', `Page ${currentPage + 1}`]]} />
  );

  if (!found?.length) {
    return (
      <div className="p-4 space-y-4">
        {removed && (
          <p role="status" className="rounded-lg bg-emerald-500/10 px-3 py-2 text-[13px] leading-snug text-emerald-700 dark:text-emerald-400">
            {plural(removed.count, 'watermark')} removed.{removed.undoable ? ' You can bring it back with Undo.' : ''}
          </p>
        )}
        {found ? (
          <div role="status" className="rounded-xl border border-app bg-panel-elevated px-4 py-5 text-center">
            <ScanSearch size={24} className="mx-auto mb-2 text-muted-foreground" />
            <p className="text-[13.5px] font-semibold">No watermark found</p>
            <p className="mt-1 text-[12.5px] leading-snug text-muted-foreground">If you can see one, click it on the page and press Delete. On a scanned page it is part of the picture and can’t be taken off.</p>
          </div>
        ) : !removed && (
          <p className="text-[13px] leading-snug text-muted-foreground">Finds faint or slanted text, stamped pictures and logos repeated behind the page. You choose what goes.</p>
        )}
        {scopes}
        <button type="button" onClick={() => onScan(scope)} disabled={scanning} className={primary}>
          {scanning ? <><Loader2 size={16} className="animate-spin" /> Looking…</> : <><ScanSearch size={16} /> {found || removed ? 'Scan again' : 'Scan for watermarks'}</>}
        </button>
        {found && byHand}
      </div>
    );
  }

  const everything = chosen.length === found.length;
  return (
    <>
      <div className="p-4 space-y-3 flex-1">
        <div className="flex items-center justify-between">
          <h3 className="text-[13.5px] font-semibold">{plural(found.length, 'watermark')} found</h3>
          {found.length > 1 && (
            <button type="button" onClick={() => onSelect(everything ? [] : found.map(g => g.key))} className="rounded-md px-2 py-1 text-[12.5px] font-medium text-primary hover:bg-primary/10">
              {everything ? 'Select none' : 'Select all'}
            </button>
          )}
        </div>
        <ul className="space-y-2">
          {found.map((g) => {
            const [name, Icon] = KIND[g.kind];
            const on = selected.includes(g.key);
            const here = g.pages.includes(currentPage);
            return (
              <li key={g.key} className={`rounded-xl border transition-colors ${on ? 'border-red-500/60 bg-red-500/5' : 'border-app bg-panel-elevated'}`}>
                <label className="flex cursor-pointer items-start gap-2.5 px-3 pt-2.5 pb-1.5">
                  <input type="checkbox" checked={on} onChange={() => toggle(g.key)} className="mt-0.5 h-4 w-4 shrink-0 accent-red-600" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-semibold" title={g.text}>{g.text ? `“${g.text}”` : name}</span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-[12.5px] text-muted-foreground"><Icon size={13} className="shrink-0" /> {g.text ? `${name} · ` : ''}{pagesLabel(g.pages, totalPages)}</span>
                    {!g.sure && <span className="mt-1 block text-[12.5px] leading-snug text-amber-700 dark:text-amber-400">May belong to the page. Look before you remove it.</span>}
                  </span>
                </label>
                <div className="px-3 pb-2 pl-[38px]">
                  {here ? <span className="text-[12.5px] text-muted-foreground">{on ? 'Marked in red on this page' : 'On this page'}</span>
                    : <button type="button" onClick={() => onGoToPage(g.pages[0])} className="text-[12.5px] font-medium text-primary hover:underline">Show on page {g.pages[0] + 1}</button>}
                </div>
              </li>
            );
          })}
        </ul>
        <p className="text-[12.5px] leading-snug text-muted-foreground">Missing one? Click it on the page and press Delete.</p>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => onScan(scope)} disabled={scanning} className={quiet}><ScanSearch size={15} /> Scan again</button>
          <button type="button" onClick={onPickByHand} className={quiet}><MousePointer2 size={15} /> Select</button>
        </div>
      </div>
      <div className="sticky bottom-0 border-t border-border bg-card p-3 space-y-1.5">
        <button type="button" onClick={onRemove} disabled={chosen.length === 0} className="w-full flex items-center justify-center gap-2 h-10 rounded-xl bg-red-600 hover:bg-red-700 text-white text-[13.5px] font-semibold transition-colors disabled:opacity-50 disabled:pointer-events-none">
          <Trash2 size={16} /> {chosen.length ? `Remove ${plural(chosen.length, 'watermark')}` : 'Tick what to remove'}
        </button>
      </div>
    </>
  );
}

// ─── Small parts ────────────────────────────────────────────────────────────

function Choice<T extends string>({ label, value, options, onChange, hidden }: {
  label: string; value: T; options: ReadonlyArray<readonly [T, React.ReactNode]>; onChange: (v: T) => void; hidden?: boolean;
}) {
  return (
    <div className="space-y-1.5">
      {!hidden && <p className="text-[13px] font-medium" aria-hidden="true">{label}</p>}
      <div role="radiogroup" aria-label={label} className="grid gap-1 rounded-lg bg-muted p-1" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
        {options.map(([id, text]) => (
          <button
            key={id} type="button" role="radio" aria-checked={value === id} onClick={() => onChange(id)}
            className={`flex items-center justify-center gap-1.5 rounded-md px-1 py-1.5 text-[12.5px] font-medium transition-colors ${value === id ? 'bg-card text-foreground shadow-sm dark:bg-white/10' : 'text-muted-foreground hover:text-foreground'}`}
          >
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}

function Slider({ id, label, value, min, max, step, unit, onChange }: { id: string; label: string; value: number; min: number; max: number; step: number; unit: string; onChange: (v: number) => void }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-[13px]">
        <label htmlFor={id} className="font-medium">{label}</label>
        <output htmlFor={id} className="tabular-nums text-muted-foreground">{value}{unit}</output>
      </div>
      <input id={id} type="range" min={min} max={max} step={step} value={value} onChange={e => onChange(Number(e.target.value))} className="block w-full cursor-pointer accent-primary" />
    </div>
  );
}

function Toggle({ label, on, onChange }: { label: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)} className="flex w-full items-center justify-between py-1 text-left text-[13px]">
      {label}
      <span className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${on ? 'bg-primary' : 'bg-muted-foreground/30'}`}>
        <span className={`h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${on ? 'translate-x-[18px]' : 'translate-x-0.5'}`} />
      </span>
    </button>
  );
}

function Picker({ id, label, value, options, onChange }: { id: string; label: string; value: string; options: string[][]; onChange: (v: string) => void }) {
  return (
    <div className="min-w-0 flex-1 space-y-1.5">
      <label htmlFor={id} className="block truncate text-[13px] font-medium">{label}</label>
      <div className="relative">
        <select id={id} value={value} onChange={e => onChange(e.target.value)} className={`${input} cursor-pointer appearance-none pr-8`}>
          {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
        </select>
        <ChevronDown size={15} className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
      </div>
    </div>
  );
}

function Colour({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="w-[52px] shrink-0 space-y-1.5">
      <label htmlFor={id} className="block text-[13px] font-medium">{label}</label>
      <input id={id} type="color" value={value} onChange={e => onChange(e.target.value)} className="block h-[37px] w-full cursor-pointer rounded-lg border border-app bg-panel-elevated p-1" />
    </div>
  );
}

/** A page number that can be cleared while typing. */
function PageBox({ label, value, max, onChange }: { label: string; value: number; max: number; onChange: (n: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      type="number" inputMode="numeric" min={1} max={max} aria-label={label} value={draft ?? value} onBlur={() => setDraft(null)}
      onChange={(e) => {
        setDraft(e.target.value);
        const n = parseInt(e.target.value, 10);
        if (n >= 1 && n <= max) onChange(n);
      }}
      className="w-14 rounded-lg border border-app bg-panel-elevated px-2 py-1.5 text-center text-[13px] text-app outline-none focus:border-primary"
    />
  );
}
