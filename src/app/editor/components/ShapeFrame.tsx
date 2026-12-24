'use client';

import { useCallback, useRef, useState } from 'react';
import { Check, Minus, Plus, Trash2 } from 'lucide-react';
import { useLatestRef, useWindowPointerDrag } from '../hooks/usePointerDrag';

/** Where a drawing is, in pixels on the page. */
export interface ShapePlace {
  left: number; top: number; width: number; height: number;
  /** Start and end, for lines and arrows. */
  line?: [{ x: number; y: number }, { x: number; y: number }];
}

export interface ShapeFrameProps {
  place: ShapePlace;
  type: 'rectangle' | 'ellipse' | 'line' | 'stroke' | 'text-mark';
  /** #rrggbb */
  color: string;
  /** Line thickness in points. */
  thickness: number;
  scale: number;
  /** Dragging inside the frame moves the drawing; otherwise only its edge does. */
  dragInside: boolean;
  onChange: (place: ShapePlace) => void;
  onColor: (color: string) => void;
  onThickness: (points: number) => void;
  onDelete: () => void;
  onDone: () => void;
}

const HANDLES = [
  ['nw', 0, 0], ['n', 0.5, 0], ['ne', 1, 0], ['e', 1, 0.5], ['se', 1, 1], ['s', 0.5, 1], ['sw', 0, 1], ['w', 0, 0.5],
] as const;
type Grip = (typeof HANDLES)[number][0] | 'move' | 'start' | 'end';
const NAMES: Record<string, string> = {
  nw: 'top left', n: 'top', ne: 'top right', e: 'right', se: 'bottom right', s: 'bottom', sw: 'bottom left', w: 'left',
};
const SMALLEST = 6;

function moved(p: ShapePlace, dx: number, dy: number): ShapePlace {
  return {
    ...p, left: p.left + dx, top: p.top + dy,
    line: p.line && [{ x: p.line[0].x + dx, y: p.line[0].y + dy }, { x: p.line[1].x + dx, y: p.line[1].y + dy }],
  };
}

function dragged(p: ShapePlace, grip: Grip, dx: number, dy: number, keepShape: boolean): ShapePlace {
  if (grip === 'move') return moved(p, dx, dy);
  if (p.line) {
    const line: NonNullable<ShapePlace['line']> = [{ ...p.line[0] }, { ...p.line[1] }];
    const at = line[grip === 'start' ? 0 : 1];
    const other = line[grip === 'start' ? 1 : 0];
    at.x += dx;
    at.y += dy;
    if (keepShape) { if (Math.abs(at.x - other.x) > Math.abs(at.y - other.y)) at.y = other.y; else at.x = other.x; }
    return {
      left: Math.min(at.x, other.x), top: Math.min(at.y, other.y), width: Math.abs(at.x - other.x), height: Math.abs(at.y - other.y), line,
    };
  }
  let { left, top, width, height } = p;
  if (grip.includes('e')) width = Math.max(SMALLEST, width + dx);
  if (grip.includes('s')) height = Math.max(SMALLEST, height + dy);
  if (grip.includes('w')) { width = Math.max(SMALLEST, width - dx); left = p.left + p.width - width; }
  if (grip.includes('n')) { height = Math.max(SMALLEST, height - dy); top = p.top + p.height - height; }
  if (keepShape && grip.length === 2) {
    const k = Math.max(width / Math.max(1, p.width), height / Math.max(1, p.height));
    width = p.width * k;
    height = p.height * k;
    if (grip.includes('w')) left = p.left + p.width - width;
    if (grip.includes('n')) top = p.top + p.height - height;
  }
  return { left, top, width, height };
}

/** Frame around the selected drawing: move it, pull its handles, recolour or delete it. */
export function ShapeFrame({ place, type, color, thickness, scale, dragInside, onChange, onColor, onThickness, onDelete, onDone }: ShapeFrameProps) {
  const [live, setLive] = useState<ShapePlace | null>(null);
  const liveRef = useLatestRef(live);
  const drag = useRef<{ grip: Grip; x: number; y: number; from: ShapePlace } | null>(null);
  const [draftColor, setDraftColor] = useState<string | null>(null);

  // The place on the page has caught up with the drag.
  const key = JSON.stringify(place);
  const [seen, setSeen] = useState(key);
  if (seen !== key) { setSeen(key); setLive(null); }

  const attach = useWindowPointerDrag(
    useCallback((e: PointerEvent) => {
      const d = drag.current;
      if (d) setLive(dragged(d.from, d.grip, e.clientX - d.x, e.clientY - d.y, e.shiftKey));
    }, []),
    useCallback((e: PointerEvent) => {
      const d = drag.current;
      drag.current = null;
      if (!d) return;
      const [dx, dy] = [e.clientX - d.x, e.clientY - d.y];
      if (Math.hypot(dx, dy) < 2) { setLive(null); return; }
      onChange(liveRef.current ?? dragged(d.from, d.grip, dx, dy, e.shiftKey));
    }, [onChange, liveRef]),
  );
  const grab = (grip: Grip, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    drag.current = { grip, x: e.clientX, y: e.clientY, from: place };
    attach();
  };

  const at = live ?? place;
  const fixed = type === 'text-mark';
  const pad = type === 'line' ? 0 : 4;
  const stroke = Math.max(1, thickness * scale);
  const quiet = { onClick: (e: React.SyntheticEvent) => e.stopPropagation(), onMouseDown: (e: React.SyntheticEvent) => e.stopPropagation(), onDoubleClick: (e: React.SyntheticEvent) => e.stopPropagation() };
  const handle = 'absolute w-3 h-3 -ml-1.5 -mt-1.5 rounded-full bg-white border-2 border-[#3b82f6] shadow pointer-events-auto touch-none before:absolute before:-inset-2 before:content-[""]';
  const toolbarBelow = at.top < 52;

  return (
    <div className="absolute inset-0 z-30 pointer-events-none" data-testid="shape-frame">
      {live && !fixed && (
        <svg className="absolute inset-0 w-full h-full overflow-visible" aria-hidden>
          {type === 'rectangle' && <rect x={at.left} y={at.top} width={at.width} height={at.height} fill="none" stroke={color} strokeWidth={stroke} />}
          {type === 'ellipse' && <ellipse cx={at.left + at.width / 2} cy={at.top + at.height / 2} rx={at.width / 2} ry={at.height / 2} fill="none" stroke={color} strokeWidth={stroke} />}
          {at.line && <line x1={at.line[0].x} y1={at.line[0].y} x2={at.line[1].x} y2={at.line[1].y} stroke={color} strokeWidth={stroke} />}
        </svg>
      )}

      {at.line ? (
        <svg className="absolute inset-0 w-full h-full overflow-visible" {...quiet}>
          <line
            x1={at.line[0].x} y1={at.line[0].y} x2={at.line[1].x} y2={at.line[1].y}
            stroke="transparent" strokeWidth={Math.max(16, stroke + 10)} className="cursor-move touch-none" style={{ pointerEvents: 'stroke' }} onPointerDown={e => grab('move', e)}
          />
        </svg>
      ) : (
        <div
          data-testid="shape-box"
          className="absolute border border-dashed border-[#3b82f6]"
          style={{ left: at.left - pad, top: at.top - pad, width: at.width + pad * 2, height: at.height + pad * 2 }}
        >
          {!fixed && dragInside && <div className="absolute inset-0 cursor-move pointer-events-auto touch-none" onPointerDown={e => grab('move', e)} {...quiet} />}
          {!fixed && !dragInside && (['-top-1 inset-x-0 h-2', '-bottom-1 inset-x-0 h-2', '-left-1 inset-y-0 w-2', '-right-1 inset-y-0 w-2'] as const).map(side => (
            <div key={side} className={`absolute ${side} cursor-move pointer-events-auto touch-none`} onPointerDown={e => grab('move', e)} {...quiet} />
          ))}
          {!fixed && HANDLES.map(([name, x, y]) => (
            <div
              key={name} role="button" aria-label={`Resize from the ${NAMES[name]}`} data-testid={`shape-handle-${name}`}
              className={handle} style={{ left: `${x * 100}%`, top: `${y * 100}%`, cursor: `${name}-resize` }}
              onPointerDown={e => grab(name, e)} {...quiet}
            />
          ))}
        </div>
      )}
      {at.line?.map((p, i) => (
        <div
          key={i} role="button" aria-label={i ? 'Move the end' : 'Move the start'} data-testid={i ? 'shape-handle-end' : 'shape-handle-start'}
          className={`${handle} cursor-crosshair`} style={{ left: p.x, top: p.y }} onPointerDown={e => grab(i ? 'end' : 'start', e)} {...quiet}
        />
      ))}

      {!live && (
        <div
          role="toolbar" aria-label="Drawing" {...quiet} onPointerDown={e => e.stopPropagation()}
          className="absolute flex items-center gap-0.5 p-1 rounded-lg border border-border bg-popover text-foreground shadow-lg pointer-events-auto"
          style={{ left: Math.max(4, at.left - pad), top: toolbarBelow ? at.top + at.height + 14 : at.top - 50 }}
        >
          <label className="relative w-8 h-8 grid place-items-center rounded-md hover:bg-muted cursor-pointer" title="Colour">
            <span className="w-4 h-4 rounded-full border border-border-strong" style={{ background: draftColor ?? color }} />
            <input
              type="color" aria-label="Colour" value={draftColor ?? color} className="absolute inset-0 opacity-0 cursor-pointer"
              onChange={e => setDraftColor(e.target.value)}
              onBlur={() => { if (draftColor && draftColor !== color) onColor(draftColor); setDraftColor(null); }}
            />
          </label>
          {!fixed && (
            <>
              <button type="button" aria-label="Thinner" title="Thinner" disabled={thickness <= 0.5} className="w-8 h-8 grid place-items-center rounded-md hover:bg-muted disabled:opacity-40" onClick={() => onThickness(Math.max(0.5, thickness > 1 ? Math.round(thickness) - 1 : 0.5))}><Minus size={15} /></button>
              <button type="button" aria-label="Thicker" title="Thicker" disabled={thickness >= 40} className="w-8 h-8 grid place-items-center rounded-md hover:bg-muted disabled:opacity-40" onClick={() => onThickness(Math.round(thickness) + 1)}><Plus size={15} /></button>
            </>
          )}
          <button type="button" aria-label="Delete drawing" title="Delete" className="w-8 h-8 grid place-items-center rounded-md text-red-600 dark:text-red-400 hover:bg-muted" onClick={onDelete}><Trash2 size={15} /></button>
          <button type="button" aria-label="Done" title="Done" className="w-8 h-8 grid place-items-center rounded-md hover:bg-muted" onClick={onDone}><Check size={15} /></button>
        </div>
      )}
    </div>
  );
}
