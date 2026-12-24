'use client';

import React, { useEffect, useState } from 'react';
import { Bold, Italic, Minus, Plus, SlidersHorizontal, Underline } from 'lucide-react';

type Set<T> = (v: T | ((prev: T) => T)) => void;

interface MobileFormatBarProps {
  bold: boolean;
  setBold: Set<boolean>;
  italic: boolean;
  setItalic: Set<boolean>;
  underline: boolean;
  setUnderline: Set<boolean>;
  size: number;
  setSize: Set<number>;
  color: string;
  setColor: (v: string) => void;
  /** Opens the sheet with every option. */
  onMore: () => void;
}

const BUTTON = 'w-11 h-11 shrink-0 flex items-center justify-center rounded-full transition-colors';
const COLORS = [['Black', '#000000'], ['Red', '#ef4444'], ['Blue', '#3b82f6'], ['Green', '#22c55e']] as const;

/** Height the on-screen keyboard takes from the bottom of the window. */
function useKeyboardHeight(): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const view = window.visualViewport;
    if (!view) return;
    const update = () => setHeight(Math.max(0, Math.round(window.innerHeight - view.height - view.offsetTop)));
    update();
    view.addEventListener('resize', update);
    view.addEventListener('scroll', update);
    return () => {
      view.removeEventListener('resize', update);
      view.removeEventListener('scroll', update);
    };
  }, []);
  return height;
}

/** Phones: the most used text options, over the keyboard while text is being edited. */
export function MobileFormatBar(p: MobileFormatBarProps) {
  const keyboard = useKeyboardHeight();
  const [showColors, setShowColors] = useState(false);
  const toggle = (label: string, on: boolean, set: Set<boolean>, icon: React.ReactNode) => (
    <button type="button" aria-label={label} aria-pressed={on} onClick={() => set(v => !v)} className={`${BUTTON} ${on ? 'bg-primary/15 text-primary' : 'text-foreground'}`}>{icon}</button>
  );
  return (
    <div
      data-testid="mobile-format-bar"
      data-keep-text-edit
      role="toolbar"
      aria-label="Text format"
      // Keep the caret in the text, and the keyboard open.
      onMouseDown={(e) => e.preventDefault()}
      className="fixed left-1/2 -translate-x-1/2 z-30 max-w-[calc(100vw-16px)] flex items-center p-1 rounded-full bg-popover border border-border shadow-[0_8px_24px_-8px_rgba(0,0,0,0.28)] select-none"
      style={{ bottom: keyboard > 80 ? keyboard + 8 : 76 }}
    >
      {showColors ? (
        <>
          {COLORS.map(([name, value]) => (
            <button key={value} type="button" aria-label={name} aria-pressed={p.color.toLowerCase() === value} onClick={() => { p.setColor(value); setShowColors(false); }} className={BUTTON}>
              <span className="w-6 h-6 rounded-full border border-border" style={{ backgroundColor: value }} />
            </button>
          ))}
          <button type="button" onClick={() => setShowColors(false)} className="h-11 px-4 text-[14px] font-medium text-primary">Back</button>
        </>
      ) : (
        <>
          {toggle('Bold', p.bold, p.setBold, <Bold size={18} />)}
          {toggle('Italic', p.italic, p.setItalic, <Italic size={18} />)}
          {toggle('Underline', p.underline, p.setUnderline, <Underline size={18} />)}
          <button type="button" aria-label="Smaller text" onClick={() => p.setSize(v => Math.max(4, v - 1))} className={BUTTON}><Minus size={17} /></button>
          <span data-testid="mobile-text-size" className="w-6 text-center text-[13px] font-medium tabular-nums">{Math.round(p.size)}</span>
          <button type="button" aria-label="Larger text" onClick={() => p.setSize(v => Math.min(200, v + 1))} className={BUTTON}><Plus size={17} /></button>
          <button type="button" aria-label="Text color" onClick={() => setShowColors(true)} className={BUTTON}>
            <span className="w-6 h-6 rounded-full border border-border" style={{ backgroundColor: p.color }} />
          </button>
          <button type="button" aria-label="More text options" onClick={p.onMore} className={`${BUTTON} text-foreground`}><SlidersHorizontal size={17} /></button>
        </>
      )}
    </div>
  );
}
