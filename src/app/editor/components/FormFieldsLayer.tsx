'use client';

import React, { useRef } from 'react';
import { CalendarDays } from 'lucide-react';
import { fitsFormat, formatDate, parseDate, type AcroFormWidget } from '@/engine';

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
  /** An empty signature field was clicked. */
  onSign?: (field: AcroFormWidget) => void;
  /** A button on the form was clicked. */
  onPress?: (field: AcroFormWidget) => void;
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
const EDITABLE = 1 << 18;

export const isFieldChecked = (field: AcroFormWidget) =>
  field.value === true || field.value === 'Yes' || field.value === 'On';

/** Real form controls laid over the page, so a form is filled in where it is printed. */
export function FormFieldsLayer({ fields, mediaBox, rotation, scale, selectedKey, draft, onSelect, onChange, onDone, onSign, onPress }: FormFieldsLayerProps) {
  return (
    <div data-testid="form-fields" className="absolute inset-0 z-10 pointer-events-none">
      {fields.map((field) => {
        if (!field.rect) return null;
        const key = field.ref.toKey();
        const selected = key === selectedKey;
        const box = fieldBox(field.rect, mediaBox, rotation, scale);
        const isRadio = field.fieldType === 'Btn' && (field.buttonFlags & RADIO) !== 0;
        const label = isRadio && field.exportValue ? `${field.fieldName}: ${field.exportValue}` : field.fieldName || 'Form field';
        if (field.fieldType === 'Sig') {
          if (!onSign || field.value || field.dict.has('AP')) return null;
          return (
            <button
              key={key} type="button" data-form-key={key} aria-label={`Sign: ${label}`} title={label} style={box}
              onClick={(e) => { e.stopPropagation(); onSign(field); }}
              className="absolute pointer-events-auto rounded-[2px] border border-dashed border-primary bg-primary/10 hover:bg-primary/20 text-primary text-[12px] font-medium flex items-center justify-center overflow-hidden"
            >
              {box.width > 50 && box.height > 12 ? 'Click to sign' : ''}
            </button>
          );
        }
        const shared = {
          'aria-label': label,
          'data-form-key': key,
          title: `${field.tooltip || label}${field.readOnly ? ' (read-only)' : ''}`,
          'aria-required': field.required || undefined,
          style: box,
          onClick: (e: React.MouseEvent) => e.stopPropagation(),
          onFocus: () => { if (!selected) onSelect(field); },
          onBlur: onDone,
        };
        const empty = field.fieldType !== 'Btn' && !(selected ? draft : field.value);
        const wrong = !selected && typeof field.value === 'string' && !fitsFormat(field.value, field.format);
        const frame = `absolute pointer-events-auto rounded-[2px] outline outline-1 -outline-offset-1 transition-colors ${
          wrong ? 'outline-red-600 outline-2 bg-red-500/10'
            : selected ? 'outline-amber-500 outline-2'
              : field.required && empty ? 'outline-red-500/80 bg-red-400/10' : 'outline-amber-500/50 hover:outline-amber-500 bg-amber-400/10'
        }`;

        if (!field.readOnly && onPress && field.fieldType === 'Btn' && field.buttonFlags & PUSH_BUTTON) {
          return <button key={key} type="button" {...shared} onClick={(e) => { e.stopPropagation(); onPress(field); }} className="absolute pointer-events-auto rounded-[2px] cursor-pointer hover:bg-black/10" />;
        }
        if (field.readOnly || (field.fieldType === 'Btn' && field.buttonFlags & PUSH_BUTTON)) {
          return <div key={key} {...shared} onClick={(e) => { e.stopPropagation(); onSelect(field); }} className={`${frame} cursor-not-allowed`} />;
        }
        if (field.fieldType === 'Btn') {
          const radio = isRadio;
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
        if (field.fieldType === 'Ch' && field.options.length > 0 && !(field.choiceFlags & EDITABLE)) {
          const value = typeof field.value === 'string' ? field.value : '';
          return (
            <select key={key} {...shared} value={value} onChange={(e) => onChange(field, e.target.value)} className={`${frame} cursor-pointer appearance-none text-transparent`}>
              {(!field.options.includes(value) || !field.required) && <option value="" className="text-foreground bg-card">{value ? 'No answer' : 'Choose…'}</option>}
              {value !== '' && !field.options.includes(value) && <option value={value} className="text-foreground bg-card">{value}</option>}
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
          onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
            // Letters can't be part of an amount.
            const typed = field.format?.type === 'number' ? e.target.value.replace(/[^\d.,()\s+-]/g, '') : e.target.value;
            onChange(field, typed);
          },
          maxLength: field.maxLength || undefined,
          inputMode: field.format?.type === 'number' ? 'decimal' as const : undefined,
          placeholder: selected && field.format?.type === 'date' ? field.format.pattern.toUpperCase() : undefined,
          list: field.fieldType === 'Ch' ? `options-${key}` : undefined,
          onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
            e.stopPropagation();
            if (e.key === 'Escape' || (e.key === 'Enter' && !field.multiline)) e.currentTarget.blur();
          },
          className: `${frame} px-[2px] resize-none cursor-text text-transparent focus:bg-white focus:text-black`,
        };
        if (field.multiline) {
          const { list: _list, inputMode: _mode, ...area } = text;
          return <textarea key={key} {...area} />;
        }
        const date = field.format?.type === 'date' ? field.format.pattern : null;
        return (
          <React.Fragment key={key}>
            <input type="text" autoComplete="off" {...text} />
            {field.fieldType === 'Ch' && <datalist id={`options-${key}`}>{field.options.map((o) => <option key={o} value={o} />)}</datalist>}
            {date && box.width > 60 && (
              <DateButton
                label={label} box={box}
                value={parseDate(typeof field.value === 'string' ? field.value : '', date) ?? ''}
                onPick={(iso) => { onSelect(field); onChange(field, iso ? formatDate(iso, date) : ''); onDone(); }}
              />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}

/** Opens the browser's own calendar for a date field. */
function DateButton({ label, box, value, onPick }: { label: string; box: { left: number; top: number; width: number; height: number }; value: string; onPick: (iso: string) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const size = Math.min(22, box.height);
  return (
    <span className="absolute pointer-events-auto" style={{ left: box.left + box.width - size - 1, top: box.top + (box.height - size) / 2, width: size, height: size }} onClick={(e) => e.stopPropagation()}>
      <button type="button" tabIndex={-1} aria-label={`Pick a date for ${label}`} title="Pick a date" onClick={() => { try { ref.current?.showPicker(); } catch { ref.current?.focus(); } }} className="w-full h-full flex items-center justify-center rounded text-amber-700 hover:bg-amber-500/20">
        <CalendarDays size={Math.max(10, size * 0.65)} />
      </button>
      <input ref={ref} type="date" tabIndex={-1} aria-hidden="true" value={value} onChange={(e) => onPick(e.target.value)} className="absolute inset-0 opacity-0 pointer-events-none" />
    </span>
  );
}
