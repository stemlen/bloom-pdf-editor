'use client';

import React from 'react';
import type { AcroFormWidget } from '@/engine';

interface FormFieldsLayerProps {
  fields: AcroFormWidget[];
  mediaBox: { x: number; y: number; width: number; height: number };
  /** The page's /Rotate, in degrees clockwise. */
  rotation: number;
  scale: number;
  selectedKey: string | null;
  /** What has been typed into the selected text field so far. */
  draft: string;
  onSelect: (field: AcroFormWidget) => void;
  onChange: (field: AcroFormWidget, value: string) => void;
  /** Focus left a field: whatever was typed becomes one undo step. */
  onDone: () => void;
}

/** Where a field sits on screen, in CSS pixels from the page's top left corner. */
export function fieldBox(
  rect: { x: number; y: number; width: number; height: number },
  mediaBox: FormFieldsLayerProps['mediaBox'],
  rotation: number,
  scale: number,
) {
  const w = rect.width * scale;
  const h = rect.height * scale;
  const left = (rect.x - mediaBox.x) * scale;
  const top = (mediaBox.y + mediaBox.height - rect.y - rect.height) * scale;
  const pageW = mediaBox.width * scale;
  const pageH = mediaBox.height * scale;
  switch (((rotation % 360) + 360) % 360) {
    case 90: return { left: pageH - top - h, top: left, width: h, height: w };
    case 180: return { left: pageW - left - w, top: pageH - top - h, width: w, height: h };
    case 270: return { left: top, top: pageW - left - w, width: h, height: w };
    default: return { left, top, width: w, height: h };
  }
}

const PUSH_BUTTON = 1 << 16;
const RADIO = 1 << 15;

export const isFieldChecked = (field: AcroFormWidget) =>
  field.value === true || field.value === 'Yes' || field.value === 'On';

/** Real form controls laid over the page, so a form is filled in where it is printed. */
export function FormFieldsLayer({ fields, mediaBox, rotation, scale, selectedKey, draft, onSelect, onChange, onDone }: FormFieldsLayerProps) {
  return (
    <div data-testid="form-fields" className="absolute inset-0 z-10 pointer-events-none">
      {fields.map((field) => {
        if (!field.rect || field.fieldType === 'Sig') return null;
        const key = field.ref.toKey();
        const selected = key === selectedKey;
        const box = fieldBox(field.rect, mediaBox, rotation, scale);
        const label = field.fieldName || 'Form field';
        const shared = {
          'aria-label': label,
          title: field.readOnly ? `${label} (read-only)` : label,
          style: box,
          onClick: (e: React.MouseEvent) => e.stopPropagation(),
          onFocus: () => { if (!selected) onSelect(field); },
          onBlur: onDone,
        };
        const frame = `absolute pointer-events-auto rounded-[2px] outline outline-1 -outline-offset-1 transition-colors ${
          selected ? 'outline-amber-500 outline-2' : 'outline-amber-500/50 hover:outline-amber-500 bg-amber-400/10'
        }`;

        if (field.readOnly || (field.fieldType === 'Btn' && field.buttonFlags & PUSH_BUTTON)) {
          return <div key={key} {...shared} onClick={(e) => { e.stopPropagation(); onSelect(field); }} className={`${frame} cursor-not-allowed`} />;
        }
        if (field.fieldType === 'Btn') {
          const radio = (field.buttonFlags & RADIO) !== 0;
          const checked = isFieldChecked(field);
          return (
            <button
              key={key}
              type="button"
              role={radio ? 'radio' : 'checkbox'}
              aria-checked={checked}
              {...shared}
              onClick={(e) => {
                e.stopPropagation();
                if (!(radio && checked)) onChange(field, checked ? 'Off' : 'Yes');
              }}
              className={`${frame} cursor-pointer`}
            />
          );
        }
        if (field.fieldType === 'Ch' && field.options.length > 0) {
          const value = typeof field.value === 'string' ? field.value : '';
          return (
            <select key={key} {...shared} value={value} onChange={(e) => onChange(field, e.target.value)} className={`${frame} cursor-pointer appearance-none text-transparent`}>
              {!field.options.includes(value) && <option value={value} className="text-foreground bg-card">{value || 'Choose…'}</option>}
              {field.options.map((o) => <option key={o} value={o} className="text-foreground bg-card">{o}</option>)}
            </select>
          );
        }

        // Text: invisible until focused, because the page already draws the value.
        const declared = Number(/([\d.]+)\s+Tf/.exec(field.defaultAppearance)?.[1] ?? 0);
        const fontSize = Math.max(8, declared > 0 ? declared * scale : Math.min(box.height * 0.7, 12 * scale));
        const text = {
          ...shared,
          style: { ...box, fontSize, lineHeight: field.multiline ? 1.2 : undefined, fontFamily: 'Helvetica, Arial, sans-serif' },
          value: selected ? draft : typeof field.value === 'string' ? field.value : '',
          onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange(field, e.target.value),
          onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
            e.stopPropagation();
            if (e.key === 'Escape' || (e.key === 'Enter' && !field.multiline)) e.currentTarget.blur();
          },
          className: `${frame} px-[2px] resize-none cursor-text text-transparent focus:bg-white focus:text-black`,
        };
        return field.multiline ? <textarea key={key} {...text} /> : <input key={key} type="text" autoComplete="off" {...text} />;
      })}
    </div>
  );
}
