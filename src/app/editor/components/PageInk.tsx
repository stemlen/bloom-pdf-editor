'use client';

import type { Ref } from 'react';
import type { FloatingImage, FloatingText, DrawnPath } from '../types';
import { resolveTextBoxStyle } from '@/engine/editor/text-box';
import { pathData } from '../ink';
import { TextBoxPreview } from './TextBoxPreview';

/** What lies on a page and isn't written into it yet. */
export interface Ink {
  paths: DrawnPath[];
  texts: FloatingText[];
  images: FloatingImage[];
  /** Pictures of signatures, placed in points from the page's top left. */
  signatures: Array<{ id: string; href: string; x: number; y: number; width: number; height: number; rotation: number; opacity: number }>;
  /** Pixels per point of the paths. */
  scale: number;
  /** The page as shown, in points; `top` is its upper edge in the PDF's own measure. */
  box: { x: number; top: number; width: number; height: number };
}

/** The same things over a page's small picture, as they are at this moment. */
export function PageInk({ ink, liveRef }: { ink: Ink; liveRef?: Ref<SVGPathElement> }) {
  const { box, scale } = ink;
  const { top } = box;
  return (
    <svg
      data-testid="page-ink" aria-hidden="true" className="absolute inset-0 w-full h-full"
      viewBox={`0 0 ${box.width} ${box.height}`} preserveAspectRatio="none"
    >
      {ink.images.map(i => {
        const [x, y] = [i.pdfX - box.x, top - i.pdfY];
        return (
          <image
            key={i.id} href={i.dataUrl} x={x} y={y} width={i.pdfWidth} height={i.pdfHeight} preserveAspectRatio="none"
            transform={i.rotation ? `rotate(${i.rotation} ${x + i.pdfWidth / 2} ${y + i.pdfHeight / 2})` : undefined}
          />
        );
      })}
      {ink.texts.map(t => (
        <g key={t.id} transform={`translate(${t.pdfX - box.x} ${top - t.pdfY - t.fontSize})`}>
          <TextBoxPreview text={t.text} style={resolveTextBoxStyle(t)} maxWidth={t.pdfWidth} scale={1} quiet />
        </g>
      ))}
      {ink.signatures.map(s => (
        <image
          key={s.id} href={s.href} x={s.x} y={s.y} width={s.width} height={s.height} opacity={s.opacity} preserveAspectRatio="xMidYMid meet"
          transform={s.rotation ? `rotate(${-s.rotation} ${s.x + s.width / 2} ${s.y + s.height / 2})` : undefined}
        />
      ))}
      <g transform={`scale(${1 / scale})`} fill="none" strokeLinejoin="round">
        {ink.paths.map(p => (
          <path
            key={p.id} d={pathData(p)} stroke={p.color} strokeWidth={p.size}
            strokeLinecap={p.type === 'highlight' ? 'butt' : 'round'}
            style={p.type === 'highlight' ? { opacity: 0.35, mixBlendMode: 'multiply' } : undefined}
          />
        ))}
        {/* The stroke under the pointer; it is changed directly, so drawing stays quick. */}
        {liveRef && <path ref={liveRef} data-testid="live-ink" />}
      </g>
    </svg>
  );
}
