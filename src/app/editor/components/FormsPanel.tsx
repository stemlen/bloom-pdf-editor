'use client';

import React, { useRef, useState } from 'react';
import {
  AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical, AlignHorizontalSpaceAround, AlignStartHorizontal, AlignStartVertical,
  AlignVerticalSpaceAround, ArrowDown, ArrowUp, Copy, Download, Eraser, Loader2, MoveHorizontal, MoveVertical, Plus, ScanSearch, Stamp, Trash2, Upload, X,
} from 'lucide-react';
import {
  DATE_PATTERNS, displayValue, fitsFormat, kindOf, readFieldSettings,
  type AcroFormWidget, type CalculationKind, type FieldKind, type FieldSettings, type PDFDocumentData, type SeparatorStyle,
} from '@/engine';
import { plural } from '@/lib/format';
import type { AlignTo, FormTools } from '../hooks/useFormTools';
import { FIELD_KINDS } from './formFieldKinds';
import { isFieldChecked } from './FormFieldsLayer';

interface FormsPanelProps {
  tools: FormTools;
  doc: PDFDocumentData;
  fields: AcroFormWidget[];
  /** Every field in the document, for totals and for counting what is left. */
  allFields: AcroFormWidget[];
  totalPages: number;
  onGoTo: (field: AcroFormWidget) => void;
  onClose: () => void;
  isMobile: boolean;
}

const input = 'w-full rounded-lg border border-app bg-panel-elevated px-3 py-2 text-[13px] text-app outline-none focus:border-primary disabled:opacity-60';
const button = 'flex items-center justify-center gap-2 rounded-lg border border-app bg-panel-elevated hover:bg-muted px-3 py-2 text-[13px] font-medium transition-colors disabled:opacity-50';
const heading = 'text-[13px] font-semibold text-foreground';

const toHex = (c: number[] | null) => (c ? `#${c.map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}` : '#ffffff');
const fromHex = (h: string) => [1, 3, 5].map(i => Number((parseInt(h.slice(i, i + 2), 16) / 255).toFixed(3))) as [number, number, number];

export function FormsPanel({ tools, doc, fields, allFields, totalPages, onGoTo, onClose, isMobile }: FormsPanelProps) {
  const { mode, armed, selected, message, busy } = tools;
  const chosen = fields.filter(f => selected.includes(f.ref.toKey()));

  return (
    <>
      {isMobile && <div className="fixed inset-0 z-40 mobile-backdrop" onClick={onClose} />}
      <div
        className={isMobile
          ? 'fixed bottom-0 left-0 right-0 z-50 bg-card rounded-t-2xl border-t border-border flex flex-col overflow-y-auto mobile-sheet-up shadow-[0_-8px_40px_rgba(0,0,0,0.15)]'
          : 'w-[288px] bg-card border-l border-border flex flex-col shrink-0 z-10 overflow-y-auto min-h-0 h-full'}
        style={isMobile ? { maxHeight: '65vh' } : undefined}
        data-testid="forms-panel"
      >
        {isMobile && <div className="sheet-handle" />}
        <div className="flex items-start gap-2 pl-4 pr-2 pt-3 pb-3">
          <div className="flex-1 min-w-0">
            <h2 className="text-[15px] font-semibold leading-snug">Forms</h2>
            <p className="text-[13px] leading-snug text-muted-foreground mt-0.5">
              {mode === 'build' ? 'Turn this page into a form people can fill in.' : 'Click a field on the page and type. Tab goes to the next one.'}
            </p>
          </div>
          <button type="button" onClick={onClose} title="Hide panel" aria-label="Hide panel" className="w-8 h-8 flex items-center justify-center rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0">
            <X size={17} />
          </button>
        </div>
        <div className="px-4 pb-3 border-b border-border">
          <div role="radiogroup" aria-label="What to do" className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
            {([['build', 'Set up fields'], ['fill', 'Fill in']] as const).map(([id, label]) => (
              <button key={id} type="button" role="radio" aria-checked={mode === id} onClick={() => tools.changeMode(id)}
                className={`rounded-md py-1.5 text-[13px] font-medium transition-colors ${mode === id ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
                {label}
              </button>
            ))}
          </div>
        </div>

        {message && chosen.length === 0 && <p role="status" data-testid="forms-message" className="mx-4 mt-3 rounded-lg bg-primary/10 px-3 py-2 text-[13px] leading-snug text-foreground">{message}</p>}

        {mode === 'fill' ? <FillPane tools={tools} fields={allFields} onGoTo={onGoTo} /> : (
          <>
            {chosen.length === 0 && (
              <div className="p-4 space-y-4">
                <div className="space-y-2">
                  <button type="button" disabled={busy} onClick={() => void tools.detect(false)} className="w-full flex items-center justify-center gap-2 rounded-lg bg-primary text-primary-foreground py-2.5 text-[13.5px] font-semibold hover:brightness-105 transition disabled:opacity-60">
                    {busy ? <Loader2 size={16} className="animate-spin" /> : <ScanSearch size={16} />} Find fields automatically
                  </button>
                  {totalPages > 1 && (
                    <button type="button" disabled={busy} onClick={() => void tools.detect(true)} className={`${button} w-full`}>On all {totalPages} pages</button>
                  )}
                  <p className="text-[12.5px] leading-snug text-muted-foreground">Finds the lines, boxes and tables on the page that are meant to be filled in.</p>
                </div>
                <div className="space-y-2">
                  <h3 className={heading}>Add a field</h3>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(Object.keys(FIELD_KINDS) as FieldKind[]).map((kind) => {
                      const { label, icon: Icon } = FIELD_KINDS[kind];
                      const on = armed === kind;
                      return (
                        <button
                          key={kind} type="button" aria-pressed={on} data-field-kind={kind}
                          onClick={() => { tools.arm(on ? null : kind); if (isMobile && !on) onClose(); }}
                          className={`flex items-center gap-2 rounded-lg border px-2.5 py-2.5 text-[13px] font-medium transition-colors ${on ? 'border-primary bg-primary/10 text-primary' : 'border-app bg-panel-elevated hover:bg-muted'}`}
                        >
                          <Icon size={16} className="shrink-0" /> {label}
                        </button>
                      );
                    })}
                  </div>
                  {armed && <p className="text-[12.5px] leading-snug text-primary">{FIELD_KINDS[armed].hint}</p>}
                </div>
              </div>
            )}

            {chosen.length === 1 && <FieldOptions key={selected[0]} tools={tools} doc={doc} field={chosen[0]} allFields={allFields} />}
            {chosen.length > 1 && <ManyFields tools={tools} doc={doc} fields={chosen} />}

            {fields.length > 0 && <FieldList tools={tools} fields={fields} />}
          </>
        )}

        {allFields.length > 0 && <Answers tools={tools} />}
      </div>
    </>
  );
}

// ─── Setting up ─────────────────────────────────────────────────────────────

/** A box whose text is used once it is left, so each change is one undo step. */
function Text({ id, label, value, onCommit, type = 'text', multiline, ...rest }: {
  id: string; label: string; value: string; onCommit: (v: string) => void; type?: string; multiline?: boolean; placeholder?: string; min?: number; max?: number; hint?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const { hint, ...attrs } = rest;
  const commit = () => { if (draft != null && draft !== value) onCommit(draft); setDraft(null); };
  const shared = {
    id, value: draft ?? value, className: input, onBlur: commit, ...attrs,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(e.target.value),
  };
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-[13px] font-medium">{label}</label>
      {multiline ? <textarea rows={4} {...shared} className={`${input} resize-y`} />
        : <input type={type} {...shared} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setDraft(null); }} />}
      {hint && <p className="text-[12px] leading-snug text-muted-foreground">{hint}</p>}
    </div>
  );
}

function Check({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (on: boolean) => void; disabled?: boolean }) {
  return (
    <label className={`flex items-center gap-2.5 py-1 text-[13px] ${disabled ? 'opacity-50' : 'cursor-pointer'}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="w-4 h-4 accent-[var(--primary)]" />
      {label}
    </label>
  );
}

function Pick({ id, label, value, options, onChange }: { id: string; label: string; value: string; options: Array<[string, string]>; onChange: (v: string) => void }) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-[13px] font-medium">{label}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={`${input} cursor-pointer`}>
        {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
    </div>
  );
}

function Color({ label, value, onChange, optional }: { label: string; value: number[] | null; onChange: (c: [number, number, number] | null) => void; optional?: boolean }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="flex items-center justify-between gap-2 text-[13px]">
      <span>{label}</span>
      <span className="flex items-center gap-2">
        {optional && value && <button type="button" onClick={() => onChange(null)} className="text-[12.5px] text-muted-foreground hover:text-foreground" aria-label={`No ${label.toLowerCase()}`}>None</button>}
        <input
          type="color" aria-label={label} value={draft ?? toHex(value)}
          // Dragging in the colour picker sends many changes; the last one counts.
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => { if (draft) onChange(fromHex(draft)); setDraft(null); }}
          className={`w-9 h-7 rounded border border-app cursor-pointer bg-transparent ${value ? '' : 'opacity-40'}`}
        />
      </span>
    </div>
  );
}

const CALCULATIONS: Array<[CalculationKind, string]> = [['sum', 'Sum'], ['product', 'Product (multiply)'], ['average', 'Average'], ['min', 'Smallest'], ['max', 'Largest']];
const CURRENCIES: Array<[string, string]> = [['', 'No symbol'], ['₹ ', '₹ Rupee'], ['$', '$ Dollar'], ['€ ', '€ Euro'], ['£', '£ Pound']];

function FieldOptions({ tools, doc, field, allFields }: { tools: FormTools; doc: PDFDocumentData; field: AcroFormWidget; allFields: AcroFormWidget[] }) {
  const s: FieldSettings = readFieldSettings(doc, field);
  const { update } = tools;
  const { label, icon: Icon } = FIELD_KINDS[s.kind];
  const writes = s.kind === 'text' || s.kind === 'date';
  const choices = s.kind === 'dropdown' || s.kind === 'list';
  const ticks = s.kind === 'checkbox' || s.kind === 'radio';
  const number = s.format.type === 'number' ? s.format : null;
  const patterns = s.format.type === 'date' && !DATE_PATTERNS.includes(s.format.pattern) ? [s.format.pattern, ...DATE_PATTERNS] : DATE_PATTERNS;
  const sources = [...new Set(allFields.filter(f => f.fieldType === 'Tx' && f.fieldName !== field.fieldName && kindOf(f) === 'text').map(f => f.fieldName))];

  return (
    <div className="p-4 space-y-4 border-b border-border" data-testid="field-options">
      <div className="flex items-center gap-2">
        <Icon size={16} className="text-primary" />
        <h3 className="flex-1 text-[14px] font-semibold">{label} field</h3>
        <button type="button" title="Duplicate" aria-label="Duplicate field" onClick={tools.duplicate} className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted"><Copy size={15} /></button>
        <button type="button" title="Delete" aria-label="Delete field" onClick={tools.remove} className="p-1.5 rounded-md text-muted-foreground hover:text-destructive hover:bg-muted"><Trash2 size={15} /></button>
      </div>

      <Text id="field-name" label={s.kind === 'radio' ? 'Question' : 'Name'} value={s.name} onCommit={(name) => update({ name })} />
      {s.kind === 'radio' && <Text id="field-choice" label="This answer" value={s.choice} onCommit={(choice) => update({ choice })} />}
      {s.kind === 'button' && <Text id="field-caption" label="Words on the button" value={s.caption} onCommit={(caption) => update({ caption })} />}
      {choices && (
        <Text id="field-options-list" label="Options" multiline value={s.options.join('\n')} hint="One on each line."
          onCommit={(v) => update({ options: [...new Set(v.split('\n').map(o => o.trim()).filter(Boolean))] })} />
      )}

      {s.kind === 'button' && (
        <>
          <Pick id="field-action" label="When clicked" value={s.action.type} onChange={(type) => update({ action: type === 'link' ? { type, url: 'https://' } : { type: type as 'none' | 'reset' | 'print' } })}
            options={[['reset', 'Clear the form'], ['print', 'Print'], ['link', 'Open a web page'], ['none', 'Do nothing']]} />
          {s.action.type === 'link' && <Text id="field-url" label="Web address" value={s.action.url} onCommit={(url) => update({ action: { type: 'link', url } })} />}
        </>
      )}

      <div>
        {s.kind !== 'button' && <Check label="Must be filled in" checked={s.required} onChange={(required) => update({ required })} />}
        <Check label="Locked (read-only)" checked={s.readOnly} onChange={(readOnly) => update({ readOnly })} />
        {s.kind === 'text' && <Check label="Several lines" checked={s.multiline} onChange={(multiline) => update({ multiline })} />}
        {s.kind === 'dropdown' && <Check label="People can type their own" checked={s.editable} onChange={(editable) => update({ editable })} />}
      </div>

      {s.kind === 'text' && (
        <div className="space-y-1">
          <Text id="field-max" label="Most letters allowed" type="number" min={0} max={9999} placeholder="No limit" value={s.maxLength ? String(s.maxLength) : ''}
            onCommit={(v) => { const n = Math.max(0, Math.min(9999, Math.round(Number(v) || 0))); update({ maxLength: n, ...(n ? {} : { comb: false }) }); }} />
          <Check label="One box for each letter" checked={s.comb} disabled={!s.maxLength || s.multiline} onChange={(comb) => update({ comb })} />
        </div>
      )}

      {s.kind === 'date' && s.format.type === 'date' && (
        <Pick id="field-date" label="Date style" value={s.format.pattern} options={patterns.map(p => [p, p.toUpperCase()])} onChange={(pattern) => update({ format: { type: 'date', pattern } })} />
      )}

      {s.kind === 'text' && !s.multiline && (
        <div className="space-y-2">
          <Pick id="field-format" label="Kind of answer" value={s.format.type} options={[['none', 'Anything'], ['number', 'Number or amount'], ['date', 'Date']]}
            onChange={(type) => update({
              format: type === 'number' ? { type, decimals: 2, separators: 0, currency: '', currencyFirst: true } : type === 'date' ? { type, pattern: 'dd/mm/yyyy' } : { type: 'none' },
              ...(type === 'number' ? { align: 2 as const } : { calculation: null }),
            })} />
          {number && (
            <>
              <div className="grid grid-cols-2 gap-2">
                <Pick id="field-decimals" label="Decimals" value={String(number.decimals)} options={['0', '1', '2', '3', '4'].map(d => [d, d])} onChange={(d) => update({ format: { ...number, decimals: Number(d) } })} />
                <Pick id="field-currency" label="Symbol" value={number.currency} options={CURRENCIES.some(([c]) => c === number.currency) ? CURRENCIES : [[number.currency, number.currency], ...CURRENCIES]} onChange={(currency) => update({ format: { ...number, currency, currencyFirst: true } })} />
              </div>
              <Pick id="field-separators" label="Written as" value={String(number.separators)} options={[['0', '1,234.56'], ['1', '1234.56'], ['2', '1.234,56'], ['3', '1234,56']]} onChange={(v) => update({ format: { ...number, separators: Number(v) as SeparatorStyle } })} />
              <Pick id="field-calc" label="Work it out" value={s.calculation?.kind ?? ''} options={[['', 'No, people type it'], ...CALCULATIONS]}
                onChange={(kind) => update({ calculation: kind ? { kind: kind as CalculationKind, fields: s.calculation?.fields ?? [] } : null, readOnly: !!kind })} />
              {s.calculation && (
                <fieldset className="rounded-lg border border-app px-3 py-2 max-h-44 overflow-y-auto">
                  <legend className="px-1 text-[12.5px] text-muted-foreground">From these fields</legend>
                  {sources.length === 0 && <p className="text-[12.5px] text-muted-foreground">Add other text fields first.</p>}
                  {sources.map((name) => {
                    const calc = s.calculation!;
                    return <Check key={name} label={name} checked={calc.fields.includes(name)} onChange={(on) => update({ calculation: { ...calc, fields: on ? [...calc.fields, name] : calc.fields.filter(f => f !== name) } })} />;
                  })}
                </fieldset>
              )}
            </>
          )}
        </div>
      )}

      {s.kind !== 'signature' && (
        <details className="group">
          <summary className={`${heading} cursor-pointer select-none`}>Look</summary>
          <div className="pt-3 space-y-3">
            {!ticks && (
              <div className="grid grid-cols-2 gap-2">
                <Pick id="field-size" label="Text size" value={String(s.fontSize)} onChange={(v) => update({ fontSize: Number(v) })}
                  options={[['0', 'Automatic'], ...[...new Set([6, 7, 8, 9, 10, 11, 12, 14, 16, 18, 24, ...(s.fontSize ? [s.fontSize] : [])])].sort((a, b) => a - b).map((n): [string, string] => [String(n), String(n)])]} />
                {writes && <Pick id="field-align" label="Alignment" value={String(s.align)} options={[['0', 'Left'], ['1', 'Centre'], ['2', 'Right']]} onChange={(v) => update({ align: Number(v) as 0 | 1 | 2 })} />}
              </div>
            )}
            {ticks && <Pick id="field-mark" label="Mark" value={s.mark} options={[['check', '✓ Tick'], ['cross', '✕ Cross'], ['dot', '● Dot'], ['square', '■ Square']]} onChange={(mark) => update({ mark: mark as FieldSettings['mark'] })} />}
            <Color label={ticks ? 'Mark colour' : 'Text colour'} value={s.color} onChange={(c) => c && update({ color: c })} />
            <Color label="Border" optional value={s.border} onChange={(border) => update({ border, ...(border && !s.border ? { borderWidth: 0.75 } : {}) })} />
            <Color label="Background" optional value={s.fill} onChange={(fill) => update({ fill })} />
          </div>
        </details>
      )}
      <Text id="field-tooltip" label="Help text" value={s.tooltip} onCommit={(tooltip) => update({ tooltip })} hint="Shown when pointing at the field, and read out by screen readers." />
    </div>
  );
}

const ALIGN: Array<[AlignTo, string, typeof Copy]> = [
  ['left', 'Line up left edges', AlignStartVertical], ['center', 'Centre on one another', AlignCenterVertical], ['right', 'Line up right edges', AlignEndVertical], ['width', 'Same width', MoveHorizontal], ['spread-x', 'Even gaps across', AlignHorizontalSpaceAround],
  ['top', 'Line up tops', AlignStartHorizontal], ['middle', 'Line up middles', AlignCenterHorizontal], ['bottom', 'Line up bottoms', AlignEndHorizontal], ['height', 'Same height', MoveVertical], ['spread-y', 'Even gaps down', AlignVerticalSpaceAround],
];

function ManyFields({ tools, doc, fields }: { tools: FormTools; doc: PDFDocumentData; fields: AcroFormWidget[] }) {
  const all = fields.map(f => readFieldSettings(doc, f));
  return (
    <div className="p-4 space-y-4 border-b border-border" data-testid="field-options">
      <h3 className="text-[14px] font-semibold">{plural(fields.length, 'field')} selected</h3>
      <div className="grid grid-cols-5 gap-1">
        {ALIGN.map(([to, label, Icon]) => (
          <button key={to} type="button" title={label} aria-label={label} disabled={to.startsWith('spread') && fields.length < 3} onClick={() => tools.align(to)} className="h-9 flex items-center justify-center rounded-lg border border-app bg-panel-elevated hover:bg-muted disabled:opacity-40"><Icon size={16} /></button>
        ))}
      </div>
      <div>
        <Check label="Must be filled in" checked={all.every(s => s.required)} onChange={(required) => tools.update({ required })} />
        <Check label="Locked (read-only)" checked={all.every(s => s.readOnly)} onChange={(readOnly) => tools.update({ readOnly })} />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={tools.duplicate} className={button}><Copy size={15} /> Duplicate</button>
        <button type="button" onClick={tools.remove} className={`${button} text-destructive`}><Trash2 size={15} /> Delete</button>
      </div>
    </div>
  );
}

function FieldList({ tools, fields }: { tools: FormTools; fields: AcroFormWidget[] }) {
  return (
    <div className="p-4 space-y-2 border-b border-border">
      <div className="flex items-center justify-between gap-2">
        <h3 className={heading}>On this page ({fields.length})</h3>
        {fields.length > 1 && <button type="button" onClick={tools.sortOrder} title="Put the Tab order back to top to bottom" className="text-[12.5px] font-medium text-primary hover:underline">Sort</button>}
      </div>
      {fields.length > 1 && <Check label="Show the Tab order" checked={tools.showOrder} onChange={tools.setShowOrder} />}
      <ol className="space-y-0.5 max-h-72 overflow-y-auto -mx-1">
        {fields.map((f, i) => {
          const key = f.ref.toKey();
          const kind = kindOf(f);
          const { icon: Icon } = FIELD_KINDS[kind];
          const on = tools.selected.includes(key);
          return (
            <li key={key} className={`group flex items-center rounded-lg ${on ? 'bg-primary/10 text-primary' : 'hover:bg-muted'}`}>
              <button type="button" onClick={() => { tools.arm(null); tools.setSelected([key]); }} className="flex-1 min-w-0 flex items-center gap-2 px-2 py-1.5 text-left text-[13px]">
                <Icon size={14} className="shrink-0 opacity-70" />
                <span className="truncate">{kind === 'radio' ? `${f.fieldName}: ${f.exportValue ?? ''}` : f.fieldName || 'No name'}</span>
              </button>
              {on && tools.selected.length === 1 && (
                <span className="flex pr-1">
                  <button type="button" disabled={i === 0} title="Earlier in the Tab order" aria-label="Earlier in the Tab order" onClick={() => tools.reorder(key, -1)} className="p-1 rounded hover:bg-primary/10 disabled:opacity-30"><ArrowUp size={14} /></button>
                  <button type="button" disabled={i === fields.length - 1} title="Later in the Tab order" aria-label="Later in the Tab order" onClick={() => tools.reorder(key, 1)} className="p-1 rounded hover:bg-primary/10 disabled:opacity-30"><ArrowDown size={14} /></button>
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

// ─── Filling in ─────────────────────────────────────────────────────────────

/** Questions, not boxes: a row of radio buttons is one. */
function questions(fields: AcroFormWidget[]): Array<{ field: AcroFormWidget; done: boolean; wrong: boolean; required: boolean }> {
  const out = new Map<string, { field: AcroFormWidget; done: boolean; wrong: boolean; required: boolean }>();
  for (const f of fields) {
    const kind = kindOf(f);
    if (kind === 'button' || f.readOnly) continue;
    const done = kind === 'checkbox' || kind === 'radio' ? isFieldChecked(f) : Array.isArray(f.value) ? f.value.length > 0 : !!f.value;
    const wrong = typeof f.value === 'string' && !fitsFormat(f.value, f.format);
    const known = out.get(f.fieldName);
    if (known) known.done ||= done;
    else out.set(f.fieldName, { field: f, done, wrong, required: f.required });
  }
  return [...out.values()];
}

function FillPane({ tools, fields, onGoTo }: { tools: FormTools; fields: AcroFormWidget[]; onGoTo: (f: AcroFormWidget) => void }) {
  if (!fields.length) {
    return (
      <div className="p-4 space-y-3">
        <p className="text-[13px] leading-relaxed text-muted-foreground">This PDF has no fields to fill in yet.</p>
        <button type="button" onClick={() => tools.changeMode('build')} className={`${button} w-full`}><Plus size={15} /> Set up fields</button>
      </div>
    );
  }
  const all = questions(fields);
  const done = all.filter(q => q.done).length;
  const missing = all.filter(q => q.required && !q.done);
  const wrong = all.filter(q => q.wrong);
  const list = (items: typeof all, note: (q: (typeof all)[0]) => string) => (
    <ul className="space-y-0.5 max-h-56 overflow-y-auto">
      {items.map(q => (
        <li key={q.field.ref.toKey()}>
          <button type="button" onClick={() => onGoTo(q.field)} className="w-full text-left rounded-lg px-2 py-1.5 text-[13px] hover:bg-muted">
            <span className="block truncate">{q.field.fieldName || 'No name'}</span>
            <span className="block text-[12px] text-muted-foreground truncate">{note(q)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
  return (
    <div className="p-4 space-y-4 border-b border-border" data-testid="fill-progress">
      <div className="space-y-1.5">
        <div className="flex justify-between text-[13px]"><span className="font-medium">{done} of {all.length} filled in</span></div>
        <div className="h-1.5 rounded-full bg-muted overflow-hidden"><div className="h-full bg-primary transition-[width]" style={{ width: `${all.length ? (done / all.length) * 100 : 0}%` }} /></div>
      </div>
      {wrong.length > 0 && <div className="space-y-1"><h3 className="text-[13px] font-semibold text-destructive">Please check</h3>
        {list(wrong, q => `${displayValue(String(q.field.value), undefined)} isn't ${q.field.format?.type === 'date' ? `a date like ${q.field.format.pattern.toUpperCase()}` : 'a number'}`)}</div>}
      {missing.length > 0 ? <div className="space-y-1"><h3 className={heading}>Still needed ({missing.length})</h3>{list(missing, q => FIELD_KINDS[kindOf(q.field)].label)}</div>
        : all.some(q => q.required) && wrong.length === 0 && <p className="text-[13px] text-emerald-600 dark:text-emerald-400">Everything that must be filled in is done.</p>}
    </div>
  );
}

function Answers({ tools }: { tools: FormTools }) {
  const file = useRef<HTMLInputElement>(null);
  return (
    <div className="p-4 space-y-2">
      <h3 className={heading}>Answers</h3>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={() => file.current?.click()} className={button}><Upload size={15} /> Import</button>
        <button type="button" onClick={() => void tools.clear()} className={button}><Eraser size={15} /> Clear</button>
        <button type="button" onClick={() => void tools.exportData('csv')} title="For Excel or Google Sheets" className={button}><Download size={15} /> CSV</button>
        <button type="button" onClick={() => void tools.exportData('xfdf')} title="For Acrobat and other PDF readers" className={button}><Download size={15} /> XFDF</button>
      </div>
      <button type="button" onClick={() => void tools.flatten()} className={`${button} w-full`}><Stamp size={15} /> Make answers permanent</button>
      <input
        ref={file} type="file" accept=".xfdf,.csv,.xml,.txt" className="hidden" data-testid="form-data-file"
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void tools.importData(f); }}
      />
    </div>
  );
}
