'use client';

import React, { useRef, useState } from 'react';
import { Copy, SlidersHorizontal, Trash2 } from 'lucide-react';
import { DEFAULT_SIZES, kindOf, type AcroFormWidget, type FieldKind } from '@/engine';
import { FIELD_KINDS } from './formFieldKinds';
import { fieldBox } from './FormFieldsLayer';

type Rect = AcroFormWidget['rect'];
interface Box { left: number; top: number; width: number; height: number }

interface FormBuilderLayerProps {
  fields: AcroFormWidget[];
  mediaBox: Rect;
  scale: number;
  selected: string[];
  armed: FieldKind | null;
  showOrder: boolean;
  onSelect: (keys: string[]) => void;
  onCreate: (kind: FieldKind, rect: Rect) => void;
  onChangeRects: (rects: Map<string, Rect>) => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onOpenOptions: () => void;
}

type Drag =
  | { type: 'draw' | 'pick'; x0: number; y0: number; x1: number; y1: number; keep: string[] }
  | { type: 'move'; x0: number; y0: number; dx: number; dy: number; keys: string[]; moved: boolean }
  | { type: 'size'; x0: number; y0: number; dx: number; dy: number; key: string; edge: string };

const EDGES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const SNAP = 5;
const MIN = 6;

/** Fields as boxes to place, move and resize: the page while a form is being made. */
export function FormBuilderLayer({ fields, mediaBox, scale, selected, armed, showOrder, onSelect, onCreate, onChangeRects, onDuplicate, onDelete, onOpenOptions }: FormBuilderLayerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const pageW = mediaBox.width * scale;
  const pageH = mediaBox.height * scale;

  const boxes = new Map(fields.filter(f => f.rect).map(f => [f.ref.toKey(), fieldBox(f.rect, mediaBox, 0, scale)]));
  const toRect = (b: Box): Rect => ({
    x: mediaBox.x + b.left / scale, y: mediaBox.y + mediaBox.height - (b.top + b.height) / scale, width: b.width / scale, height: b.height / scale,
  });
  const at = (e: React.PointerEvent) => {
    const r = rootRef.current!.getBoundingClientRect();
    return { x: Math.max(0, Math.min(pageW, e.clientX - r.left)), y: Math.max(0, Math.min(pageH, e.clientY - r.top)) };
  };

  /** Shift that lines a box's edges or middle up with another field's, and where to draw the guides. */
  const snap = (b: Box, skip: string[], xs: number[], ys: number[]) => {
    const best = { x: 0, y: 0, guideX: null as number | null, guideY: null as number | null };
    let [nearX, nearY] = [SNAP, SNAP];
    for (const [key, o] of boxes) {
      if (skip.includes(key)) continue;
      for (const t of xs) for (const u of [0, 0.5, 1]) {
        const d = o.left + o.width * u - (b.left + b.width * t);
        if (Math.abs(d) < nearX) { nearX = Math.abs(d); best.x = d; best.guideX = o.left + o.width * u; }
      }
      for (const t of ys) for (const u of [0, 0.5, 1]) {
        const d = o.top + o.height * u - (b.top + b.height * t);
        if (Math.abs(d) < nearY) { nearY = Math.abs(d); best.y = d; best.guideY = o.top + o.height * u; }
      }
    }
    return best;
  };

  // ── Where each box is right now, with the drag applied ──
  const live = new Map(boxes);
  let guides: { guideX: number | null; guideY: number | null } = { guideX: null, guideY: null };
  if (drag?.type === 'move' && drag.moved) {
    const moving = drag.keys.flatMap(k => boxes.get(k) ?? []);
    const left = Math.min(...moving.map(b => b.left));
    const top = Math.min(...moving.map(b => b.top));
    const all: Box = { left: left + drag.dx, top: top + drag.dy, width: Math.max(...moving.map(b => b.left + b.width)) - left, height: Math.max(...moving.map(b => b.top + b.height)) - top };
    const s = snap(all, drag.keys, [0, 0.5, 1], [0, 0.5, 1]);
    guides = s;
    const dx = Math.max(-left, Math.min(pageW - left - all.width, drag.dx + s.x));
    const dy = Math.max(-top, Math.min(pageH - top - all.height, drag.dy + s.y));
    for (const k of drag.keys) {
      const b = boxes.get(k);
      if (b) live.set(k, { ...b, left: b.left + dx, top: b.top + dy });
    }
  } else if (drag?.type === 'size') {
    const b = boxes.get(drag.key);
    if (b) {
      const has = (side: string) => drag.edge.includes(side);
      const resized = (dx: number, dy: number): Box => {
        const x0 = has('w') ? Math.min(b.left + dx, b.left + b.width - MIN) : b.left;
        const x1 = has('e') ? Math.max(b.left + b.width + dx, b.left + MIN) : b.left + b.width;
        const y0 = has('n') ? Math.min(b.top + dy, b.top + b.height - MIN) : b.top;
        const y1 = has('s') ? Math.max(b.top + b.height + dy, b.top + MIN) : b.top + b.height;
        return { left: Math.max(0, x0), top: Math.max(0, y0), width: Math.min(pageW, x1) - Math.max(0, x0), height: Math.min(pageH, y1) - Math.max(0, y0) };
      };
      const s = snap(resized(drag.dx, drag.dy), [drag.key], has('w') ? [0] : has('e') ? [1] : [], has('n') ? [0] : has('s') ? [1] : []);
      guides = s;
      live.set(drag.key, resized(drag.dx + s.x, drag.dy + s.y));
    }
  }
  const band: Box | null = drag && (drag.type === 'draw' || drag.type === 'pick')
    ? { left: Math.min(drag.x0, drag.x1), top: Math.min(drag.y0, drag.y1), width: Math.abs(drag.x1 - drag.x0), height: Math.abs(drag.y1 - drag.y0) } : null;

  // ── Pointer ──
  const start = (e: React.PointerEvent, next: Drag) => {
    e.stopPropagation();
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur?.();
    rootRef.current!.setPointerCapture(e.pointerId);
    setDrag(next);
  };
  const onBackground = (e: React.PointerEvent) => {
    if (e.button !== 0 || !e.isPrimary) return;
    const p = at(e);
    // A finger on an empty spot scrolls the page.
    if (!armed && e.pointerType === 'touch') { onSelect([]); return; }
    const keep = e.shiftKey ? selected : [];
    if (!armed) onSelect(keep);
    start(e, { type: armed ? 'draw' : 'pick', x0: p.x, y0: p.y, x1: p.x, y1: p.y, keep });
  };
  const onField = (e: React.PointerEvent, key: string) => {
    if (e.button !== 0 || !e.isPrimary || armed) return;
    const p = at(e);
    let keys = selected;
    if (e.shiftKey || e.metaKey || e.ctrlKey) keys = selected.includes(key) ? selected.filter(k => k !== key) : [...selected, key];
    else if (!selected.includes(key)) keys = [key];
    onSelect(keys);
    if (keys.includes(key)) start(e, { type: 'move', x0: p.x, y0: p.y, dx: 0, dy: 0, keys, moved: false });
    else e.stopPropagation();
  };
  const onMove = (e: React.PointerEvent) => {
    const p = at(e);
    if (armed && e.pointerType === 'mouse') setHover(p);
    if (!drag) return;
    if (drag.type === 'draw') setDrag({ ...drag, x1: p.x, y1: p.y });
    else if (drag.type === 'pick') {
      setDrag({ ...drag, x1: p.x, y1: p.y });
      const [l, r, t, b] = [Math.min(drag.x0, p.x), Math.max(drag.x0, p.x), Math.min(drag.y0, p.y), Math.max(drag.y0, p.y)];
      const inside = [...boxes].filter(([, o]) => o.left < r && o.left + o.width > l && o.top < b && o.top + o.height > t).map(([k]) => k);
      onSelect([...drag.keep, ...inside.filter(k => !drag.keep.includes(k))]);
    } else {
      const [dx, dy] = [p.x - drag.x0, p.y - drag.y0];
      if (drag.type === 'move') setDrag({ ...drag, dx, dy, moved: drag.moved || Math.hypot(dx, dy) > 3 });
      else if (drag.type === 'size') setDrag({ ...drag, dx, dy });
    }
  };
  const onUp = () => {
    if (!drag) return;
    setDrag(null);
    if (drag.type === 'draw' && armed) {
      const size = DEFAULT_SIZES[armed];
      const square = armed === 'checkbox' || armed === 'radio';
      if (band && band.width > 8 && band.height > 8 && !(square && Math.max(band.width, band.height) < 12)) onCreate(armed, toRect(band));
      else {
        // A plain click: the usual size, centred for tick boxes and starting at the pointer for the rest.
        const [w, h] = [size.width * scale, size.height * scale];
        const left = Math.max(0, Math.min(pageW - w, square ? drag.x0 - w / 2 : drag.x0));
        onCreate(armed, toRect({ left, top: Math.max(0, Math.min(pageH - h, drag.y0 - h / 2)), width: w, height: h }));
      }
      setHover(null);
    } else if ((drag.type === 'move' && drag.moved) || (drag.type === 'size' && (drag.dx || drag.dy))) {
      const keys = drag.type === 'move' ? drag.keys : [drag.key];
      onChangeRects(new Map(keys.flatMap((k): Array<[string, Rect]> => {
        const b = live.get(k);
        return b ? [[k, toRect(b)]] : [];
      })));
    }
  };

  const chosen = selected.flatMap(k => live.get(k) ?? []);
  const bar = chosen.length && !drag && !armed ? {
    left: Math.min(...chosen.map(b => b.left)), top: Math.min(...chosen.map(b => b.top)), bottom: Math.max(...chosen.map(b => b.top + b.height)),
  } : null;
  const ghost = armed && hover && !drag ? DEFAULT_SIZES[armed] : null;
  const ghostSquare = armed === 'checkbox' || armed === 'radio';

  return (
    <div
      ref={rootRef}
      data-testid="form-builder"
      data-no-pan
      className="absolute inset-0 z-20 select-none"
      style={{ cursor: armed ? 'crosshair' : 'default', touchAction: armed || drag ? 'none' : 'pan-x pan-y pinch-zoom' }}
      onPointerDown={onBackground}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={() => setDrag(null)}
      onPointerLeave={() => setHover(null)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {fields.map((field, i) => {
        const key = field.ref.toKey();
        const b = live.get(key);
        if (!b) return null;
        const kind = kindOf(field);
        const { icon: Icon, label } = FIELD_KINDS[kind];
        const on = selected.includes(key);
        const name = kind === 'radio' ? `${field.fieldName}: ${field.exportValue ?? ''}` : field.fieldName || label;
        const roomy = b.width > 34 && b.height > 11;
        return (
          <div
            key={key}
            role="button"
            aria-label={`${label}: ${name}`}
            aria-pressed={on}
            title={name}
            data-field={field.fieldName}
            onPointerDown={(e) => onField(e, key)}
            className={`absolute flex items-center gap-1 ${roomy ? 'px-1' : ''} rounded-[2px] text-[11px] leading-none text-sky-900 border ${kind === 'radio' ? 'rounded-full' : ''} ${
              on ? 'border-primary border-2 bg-primary/20' : `border-sky-600/70 bg-sky-400/25 ${armed ? '' : 'hover:bg-sky-400/40'}`
            }`}
            style={{ ...b, cursor: armed ? 'crosshair' : 'move', touchAction: 'none' }}
          >
            {roomy && <Icon size={12} className="shrink-0" />}
            {roomy && <span className="truncate">{name}{field.required ? ' *' : ''}</span>}
            {showOrder && (
              <span className={`absolute ${roomy ? '-top-2 -left-2' : 'right-full mr-px top-1/2 -translate-y-1/2'} min-w-4 h-4 px-1 rounded-full bg-foreground text-background text-[10px] font-semibold flex items-center justify-center`}>{i + 1}</span>
            )}
          </div>
        );
      })}

      {selected.length === 1 && !armed && live.has(selected[0]) && EDGES.map((edge) => {
        const b = live.get(selected[0])!;
        // Small fields only have room for their corners.
        if (edge.length === 1 && (edge === 'n' || edge === 's' ? b.width < 36 : b.height < 36)) return null;
        const x = edge.includes('w') ? b.left : edge.includes('e') ? b.left + b.width : b.left + b.width / 2;
        const y = edge.includes('n') ? b.top : edge.includes('s') ? b.top + b.height : b.top + b.height / 2;
        return (
          <div
            key={edge}
            data-resize={edge}
            className="absolute w-5 h-5 -ml-2.5 -mt-2.5 flex items-center justify-center"
            style={{ left: x + (edge.includes('w') ? -3 : edge.includes('e') ? 3 : 0), top: y + (edge.includes('n') ? -3 : edge.includes('s') ? 3 : 0), cursor: `${edge}-resize`, touchAction: 'none' }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              const p = at(e);
              start(e, { type: 'size', x0: p.x, y0: p.y, dx: 0, dy: 0, key: selected[0], edge });
            }}
          >
            <span className="w-2 h-2 rounded-[2px] bg-white border-[1.5px] border-primary" />
          </div>
        );
      })}

      {guides.guideX != null && <div className="absolute inset-y-0 w-px bg-pink-500 pointer-events-none" style={{ left: guides.guideX }} />}
      {guides.guideY != null && <div className="absolute inset-x-0 h-px bg-pink-500 pointer-events-none" style={{ top: guides.guideY }} />}
      {band && <div className="absolute border border-primary bg-primary/10 pointer-events-none" style={{ ...band }} />}
      {ghost && hover && (
        <div
          className="absolute border border-dashed border-primary bg-primary/10 pointer-events-none"
          style={{ left: ghostSquare ? hover.x - (ghost.width * scale) / 2 : hover.x, top: hover.y - (ghost.height * scale) / 2, width: ghost.width * scale, height: ghost.height * scale }}
        />
      )}

      {bar && (
        <div
          className="absolute flex items-center rounded-lg bg-popover border border-border shadow-lg p-0.5"
          style={{ left: Math.max(0, Math.min(bar.left, pageW - 112)), top: bar.top > 48 ? bar.top - 46 : bar.bottom + 10 }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {([['Field options', SlidersHorizontal, onOpenOptions], ['Duplicate', Copy, onDuplicate], ['Delete', Trash2, onDelete]] as const).map(([label, Icon, act]) => (
            <button key={label} type="button" title={label} aria-label={label} onClick={act} className="w-9 h-8 flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-muted">
              <Icon size={16} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
