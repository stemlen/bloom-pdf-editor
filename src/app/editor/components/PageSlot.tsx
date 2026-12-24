'use client';

import { memo, useLayoutEffect, useRef } from 'react';

interface PageSlotProps {
  index: number;
  place: { left: number; top: number; width: number; height: number };
  /** The finished picture; null while the page is still to be drawn. */
  canvas: HTMLCanvasElement | null;
  thumbnail?: string;
  /** The page being worked on: its picture is in the layer above, with everything that can be clicked. */
  live: boolean;
}

/** One page in the scrolling view. */
export const PageSlot = memo(function PageSlot({ index, place, canvas, thumbnail, live }: PageSlotProps) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || live) return;
    if (canvas) { if (canvas.parentElement !== el || el.children.length > 1) el.replaceChildren(canvas); } else el.replaceChildren();
  }, [canvas, live]);
  return (
    <div
      data-page-slot={index}
      className="absolute rounded-sm overflow-hidden bg-white bg-[length:100%_100%] shadow-[0_20px_50px_-12px_rgba(15,23,42,0.18),0_4px_16px_-2px_rgba(0,0,0,0.06),0_0_0_1px_rgba(15,23,42,0.06)]"
      style={{ ...place, backgroundImage: !canvas && thumbnail ? `url(${thumbnail})` : undefined }}
    >
      <div ref={ref} className="w-full h-full" />
    </div>
  );
});
