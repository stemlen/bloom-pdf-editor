/**
 * Bring text inside Form XObjects (letterheads, stamps, pages placed by other
 * apps) into the page's own content, so it can be clicked and edited like any
 * other text. The page looks the same: the form's matrix, clip and resources
 * go with it. Forms where that can't be guaranteed are left alone.
 */

import { analyzeStateLeak } from '../content/append-isolation';
import { parseContentStream, type CSInstruction } from '../content/operator-lexer';
import { getPageContentBytes, resolveRef } from '../parser/parser';
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFObject, PDFRef, PDFStream, type PDFPageInfo } from '../types';
import { updatePageContent } from './stream-compiler';
import { compileInstructions } from './text-editor';

const MAX_DEPTH = 4;
const MAX_ADDED_BYTES = 4_000_000;

type Objects = Map<string, PDFObject>;

const deref = (o: PDFObject | undefined, objects: Objects) => (o instanceof PDFRef ? resolveRef(o, objects) : o);
const op = (operator: string, operands: PDFObject[] = []): CSInstruction => ({ operator, operands, offset: 0 });
const nums = (o: PDFObject | undefined, objects: Objects, n: number): number[] | null => {
  const arr = deref(o, objects);
  if (!(arr instanceof PDFArray) || arr.items.length < n) return null;
  const out = arr.items.slice(0, n).map(i => deref(i, objects));
  return out.every((i): i is PDFNumber => i instanceof PDFNumber) ? out.map(i => i.value) : null;
};

/** Resource category an operator's name operand refers to. */
function resourceUse(ins: CSInstruction): { category: string; index: number } | null {
  switch (ins.operator) {
    case 'Tf': return { category: 'Font', index: 0 };
    case 'Do': return { category: 'XObject', index: 0 };
    case 'gs': return { category: 'ExtGState', index: 0 };
    case 'cs': case 'CS': return { category: 'ColorSpace', index: 0 };
    case 'sh': return { category: 'Shading', index: 0 };
    case 'BDC': case 'DP': return { category: 'Properties', index: 1 };
    default: return null;
  }
}

/** Inline text forms on every page of a freshly opened document. */
export async function inlineDocumentForms(doc: { pages: PDFPageInfo[]; objects: Objects }): Promise<void> {
  /** Names of forms that are now part of their page, by the resource list they are in. */
  const spent = new Map<PDFDict, Set<string>>();
  for (const page of doc.pages) {
    const xobjects = deref(page.resources.get('XObject'), doc.objects);
    if (!(xobjects instanceof PDFDict)) continue;
    const hasForm = [...xobjects.entries()].some(([, ref]) => {
      const x = deref(ref, doc.objects);
      return x instanceof PDFStream && x.dict.getName('Subtype') === 'Form';
    });
    if (!hasForm) continue;
    try {
      const before = drawnNames(getPageContentBytes(page, doc.objects));
      if (await inlineTextForms(page, doc.objects)) spent.set(xobjects, new Set([...(spent.get(xobjects) ?? []), ...before]));
    } catch (err) {
      // The page still shows and prints; only this form's text stays uneditable.
      console.warn('[Forms] Left a form as it is:', err);
    }
  }
  if (spent.size > 0) dropSpentForms(doc, spent);
}

const drawnNames = (content: Uint8Array): string[] => parseContentStream(content)
  .flatMap(i => (i.operator === 'Do' && i.operands[0] instanceof PDFName ? [i.operands[0].name] : []));

/** Take the forms nothing draws any more off the lists, or the file would hold each of them twice. */
function dropSpentForms(doc: { pages: PDFPageInfo[]; objects: Objects }, spent: Map<PDFDict, Set<string>>): void {
  const keep = (resources: PDFDict, content: () => Uint8Array) => {
    const list = deref(resources.get('XObject'), doc.objects);
    const names = list instanceof PDFDict ? spent.get(list) : undefined;
    if (names) for (const name of drawnNames(content())) names.delete(name);
  };
  for (const page of doc.pages) keep(page.resources, () => getPageContentBytes(page, doc.objects));
  for (const obj of doc.objects.values()) {
    if (!(obj instanceof PDFStream) || obj.dict.getName('Subtype') !== 'Form') continue;
    const resources = deref(obj.dict.get('Resources'), doc.objects);
    if (resources instanceof PDFDict) keep(resources, () => obj.getBytes());
    // It draws with the lists of whatever page shows it.
    else for (const names of spent.values()) for (const name of drawnNames(obj.getBytes())) names.delete(name);
  }
  for (const [list, names] of spent) for (const name of names) list.delete(name);
}

/** Returns true if the page content changed. */
export async function inlineTextForms(page: PDFPageInfo, objects: Objects): Promise<boolean> {
  const bytes = getPageContentBytes(page, objects);
  const instructions = parseContentStream(bytes);
  if (!instructions.some(i => i.operator === 'Do')) return false;
  const budget = { left: MAX_ADDED_BYTES };
  const next = expand(instructions, page.resources, page.resources, objects, 0, budget);
  if (!next) return false;
  await updatePageContent(page.contentRefs, compileInstructions(next), objects, true, page);
  return true;
}

function expand(
  instructions: CSInstruction[], own: PDFDict, target: PDFDict, objects: Objects, depth: number, budget: { left: number },
): CSInstruction[] | null {
  let changed = false;
  const out: CSInstruction[] = [];
  // Opacity, blending or a soft mask applies to a form as one unit.
  let blended = false;
  const stack: boolean[] = [];
  for (const ins of instructions) {
    if (ins.operator === 'q') stack.push(blended);
    else if (ins.operator === 'Q') blended = stack.pop() ?? blended;
    else if (ins.operator === 'gs') blended = blended || !isPlainState(ins, own, objects);
    const body = ins.operator === 'Do' && !blended ? formBody(ins, own, target, objects, depth, budget) : null;
    if (body) {
      changed = true;
      out.push(...body);
    } else out.push(ins);
  }
  return changed ? out : null;
}

function lookup(resources: PDFDict, category: string, name: string, objects: Objects): PDFObject | undefined {
  const dict = deref(resources.get(category), objects);
  return dict instanceof PDFDict ? dict.get(name) : undefined;
}

function isPlainState(ins: CSInstruction, resources: PDFDict, objects: Objects): boolean {
  const name = ins.operands[0];
  const state = name instanceof PDFName ? deref(lookup(resources, 'ExtGState', name.name, objects), objects) : null;
  if (!(state instanceof PDFDict)) return false;
  const alpha = (state.getNumber('ca') ?? 1) < 1 || (state.getNumber('CA') ?? 1) < 1;
  const blend = state.has('BM') && !['Normal', 'Compatible'].includes(state.getName('BM') ?? '');
  const mask = state.has('SMask') && state.getName('SMask') !== 'None';
  return !alpha && !blend && !mask;
}

function formBody(
  ins: CSInstruction, own: PDFDict, target: PDFDict, objects: Objects, depth: number, budget: { left: number },
): CSInstruction[] | null {
  const name = ins.operands[0];
  if (depth >= MAX_DEPTH || !(name instanceof PDFName)) return null;
  const form = deref(lookup(own, 'XObject', name.name, objects), objects);
  if (!(form instanceof PDFStream) || form.dict.getName('Subtype') !== 'Form' || form.dict.has('OC')) return null;
  const bbox = nums(form.dict.get('BBox'), objects, 4);
  if (!bbox) return null;

  const content = form.getBytes();
  budget.left -= content.length;
  if (budget.left < 0) return null;
  const inner = parseContentStream(content);
  const formResources = deref(form.dict.get('Resources'), objects);
  const resources = formResources instanceof PDFDict ? formResources : own;

  // Pattern positions depend on the form they are used in.
  if (inner.some(i => /^(scn|SCN)$/.test(i.operator) && i.operands[i.operands.length - 1] instanceof PDFName)) return null;
  // A transparency group only matters when something inside it blends.
  if (form.dict.has('Group') && inner.some(i => i.operator === 'gs' && !isPlainState(i, resources, objects))) return null;

  const nested = expand(inner, resources, target, objects, depth + 1, budget);
  const hasText = inner.some(i => /^(Tj|TJ|'|")$/.test(i.operator));
  if (!hasText && !nested) return null;

  const body = resources === target ? (nested ?? inner) : adoptResources(nested ?? inner, resources, target, objects);
  const matrix = nums(form.dict.get('Matrix'), objects, 6);
  const leak = analyzeStateLeak(body);
  const n = (v: number) => new PDFNumber(v);
  const out: CSInstruction[] = [op('q')];
  if (matrix && matrix.some((v, i) => v !== [1, 0, 0, 1, 0, 0][i])) out.push(op('cm', matrix.map(n)));
  out.push(op('re', [n(bbox[0]), n(bbox[1]), n(bbox[2] - bbox[0]), n(bbox[3] - bbox[1])]), op('W'), op('n'));
  for (let i = 0; i < leak.prefix; i++) out.push(op('q'));
  out.push(...body);
  for (let i = 0; i < leak.suffix; i++) out.push(op('Q'));
  out.push(op('Q'));
  return out;
}

/** Copy the resources the instructions use into `target`, renaming clashes. */
function adoptResources(instructions: CSInstruction[], from: PDFDict, target: PDFDict, objects: Objects): CSInstruction[] {
  const names = new Map<string, string>();
  return instructions.map((ins) => {
    const use = resourceUse(ins);
    const operand = use ? ins.operands[use.index] : undefined;
    if (!use || !(operand instanceof PDFName)) return ins;
    const key = `${use.category}/${operand.name}`;
    let name = names.get(key);
    if (name === undefined) {
      const value = lookup(from, use.category, operand.name, objects);
      // Built-in names (DeviceRGB…) and names already adopted by a nested form.
      name = value ? adopt(target, use.category, operand.name, value, objects) : operand.name;
      names.set(key, name);
    }
    if (name === operand.name) return ins;
    const operands = [...ins.operands];
    operands[use.index] = new PDFName(name);
    return { ...ins, operands };
  });
}

function adopt(target: PDFDict, category: string, name: string, value: PDFObject, objects: Objects): string {
  let dict = deref(target.get(category), objects);
  if (!(dict instanceof PDFDict)) {
    dict = new PDFDict();
    target.set(category, dict);
  }
  const existing = dict as PDFDict;
  const same = (other: PDFObject | undefined) => other === value
    || (other instanceof PDFRef && value instanceof PDFRef && other.toKey() === value.toKey());
  let candidate = name;
  for (let i = 1; existing.has(candidate) && !same(existing.get(candidate)); i++) candidate = `${name}.f${i}`;
  existing.set(candidate, value);
  return candidate;
}

