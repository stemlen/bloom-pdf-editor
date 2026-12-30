'use client';

import { joinParts } from '@/lib/format';
import { Fragment, useEffect, useLayoutEffect, useMemo, useState, useRef, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import {
  loadPdfFromStorage,
  clearPdfFromStorage,
  savePdfToStorage,
  loadEditorSession,
  saveEditorSession,
  clearEditorSession,
  saveRemovedImages,
  loadRemovedImages,
  clearRemovedImages,
} from '@/lib/pdfStorage';
import { X, Loader2, ChevronLeft, Image, Copy, RotateCw } from 'lucide-react';

// We import types only — the engine modules are loaded dynamically
// because they require browser APIs (canvas, DecompressionStream)
import type { PDFDocumentData, PDFObject, PDFPageInfo, RenderResult, TextRun, TextLine, ImageItem, PathItem, DisplayItem, TextWatermark, ImageWatermark, Watermark, WatermarkPosition, DetectedWatermark, AcroFormWidget, BloomPage, DetectedTable, VisualSignature, SignatureLibraryEntry, SignatureField, ManagedIdentity, ValidationReport, LtvStatus, ManagedSignature, RevisionViewEntry } from '@/engine';

import type { EditorTool, ToolDef, PathType, DrawnPath, FloatingText, FloatingImage, DrawMode, RemovedImageRecord } from './types';
import { Header } from './components/Header';
import { ToolBar } from './components/ToolBar';
import { ViewControls } from './components/ViewControls';
import { MobileFormatBar } from './components/MobileFormatBar';
import { convertAndDownload } from '@/lib/bloom-api';
import {
  canvasToPdf, displayBoxToPage, edgePoint, pdfToCanvas, pdfBoxToCanvasRect, hexToRGB,
  hitTestTextLine, findNearestTextLine, caretIndexFromLineX,
  getLineBounds, getOverlayFontFamily, getOverlayFontStyle, getDisplayFontFamily,
  extractImageItemDataUrl,
} from './utils';
import { changeMarkup, listMarkups, onMarkupInk, readMarkup, PDFArray, PDFDict, PDFRef, getPageContentBytes, interpretPage, findTextMatches, textMatchBounds, buildDisplayListIndex, hitTestDisplayList, isSelectableDisplayItem, EditorHistory, captureHistoryEntry, restoreAnnotSnapshot, parseOverlaySnapshot, deleteObject, visualFontSize, resolveRunStyleFlags, transformObject, applyObjectTransform, distributeTextChangeToSegments, segmentAtIndex, createVisualSignature, hitTestSignature, moveSignature, resizeSignature, rotateSignature, setSignatureOpacity, setSignatureLocked, deleteSignature, updateSignature, getSignatureLibrary, DEFAULT_SIGNATURE_SIZE, detectSignatureFieldsOnPage, hitTestSignatureField, createSignatureFieldAtPoint, applySignatureFieldAppearanceAsync, getCertificateManager, signDocumentCryptographic, validateDocumentSignatures, enableLongTermValidation, getLtvStatus, listManagedSignatures, buildRevisionViewer, lockSignaturesAfterSigning, pushRecentSignatureId, orderLibraryByRecent, SIGNATURE_SHORTCUTS } from '@/engine';
import { listRedactionMarks } from '@/engine/editor/redaction';
import { mapPageIndex, restoreHistoryResources } from '@/engine/editing/editor-history';
import { uprightPage } from '@/engine/writer/upright-page';
import type { QuadTree, SelectableItem, EditableObject } from '@/engine';
import { DEFAULT_TEXT_BOX_STYLE, insertTextBox, layoutTextBox, loadTextBoxFonts, resolveTextBoxStyle, unsupportedTextBoxChars, textBoxCssFamily, unsupportedStandardFontChars, type TextBoxAlign, type TextBoxList, type TextBoxStyle } from '@/engine/editor/text-box';

/** Warning for typed characters the PDF can't carry (written as '?'). */
const unsupportedCharsWarning = (chars: string[]) =>
  `Some characters you typed (${chars.slice(0, 6).join(' ')}${chars.length > 6 ? ' …' : ''}) aren't in any font this editor has, so they'll appear as "?" in the downloaded file.`;
import { TextBoxPreview } from './components/TextBoxPreview';
import { findMatchingFlowLine } from './flowLineMatch';
import { getPdfBackend } from '@/workers/pdf/client';

import { PropertiesSidebar } from './components/PropertiesSidebar';
import { EditableLineBox, type OverlaySegmentStyle } from './components/EditableLineBox';
import { LinkPopover, type LinkPopoverMode } from './components/LinkPopover';
import { EmbeddedImageOverlay } from './components/EmbeddedImageOverlay';
import { PageInk, type Ink } from './components/PageInk';
import { PageSlot } from './components/PageSlot';
import { eraserCursor, shapeData, strokesData, zoomPaths } from './ink';
import { decodeHistory, encodeHistory, type StoredHistory } from '@/lib/historyStorage';
import { ShapeFrame, type ShapeFrameProps, type ShapePlace } from './components/ShapeFrame';
import { usePageCanvases } from './hooks/usePageCanvases';
import { SignatureOverlay } from './components/signatures/SignatureOverlay';
import { SignatureCreateDialog, type SignatureCreateResult } from './components/signatures/SignatureCreateDialog';
import { CertificateImportDialog } from './components/signatures/CertificateImportDialog';
import { WatermarkPanel, type WatermarkSettings } from './components/WatermarkPanel';
import { WatermarkPreview } from './components/WatermarkPreview';
import { hitTestDrawnPath, drawnPathBounds } from './drawingHitTest';
import { watermarkFitScale, watermarkNaturalSize } from '@/lib/watermarkFit';
import { groupWatermarks, isVisibleWatermark, watermarkKey } from '@/lib/watermarkGroups';
import { addToBin, shiftBin, takeFromBin, type BinnedPage } from '@/lib/pageBin';
import { rasterizeTextLine } from '@/lib/complexTextRaster';
import pako from 'pako';
import { ConfirmDialogHost, confirmDialog, noticeDialog } from './components/ConfirmDialog';
import { CompressDialog, type CompressRequest } from './components/CompressDialog';
import { SignedCompressDialog, type SignedCompressChoice } from './components/SignedCompressDialog';
import { ThumbnailsSidebar } from './components/ThumbnailsSidebar';
import { NewPdfDialog } from './components/NewPdfDialog';
import { FindReplacePanel } from './components/FindReplacePanel';
import { ExportPanel } from './components/ExportPanel';
import { FormFieldsLayer } from './components/FormFieldsLayer';
import { FormBuilderLayer } from './components/FormBuilderLayer';
import { flushSync } from 'react-dom';
import { AiPanel } from './components/AiPanel';
import { useAiAssistant } from './hooks/useAiAssistant';
import type { AiHost } from '@/lib/ai/tools';
import { FormsPanel } from './components/FormsPanel';
import { useFormShortcuts, useFormTools } from './hooks/useFormTools';
import { isEncryptedDocument, pdfBytesForConversion } from './export-formats';
import { PasswordDialog } from './components/PasswordDialog';
import { SecurityPanel } from './components/SecurityPanel';
import { useTextStyleActions, type TextStyleUI } from './hooks/useTextStyleActions';
import { useIsMobile } from './hooks/useIsMobile';
import { Lotus } from '@/components/art/Doodles';
import { LostPageIllustration } from '@/components/art/Illustrations';
import { friendlyPdfError, actionErrorMessage, looksLikePdf } from '@/lib/pdfErrors';

export interface SearchMatch {
  id: string;
  pageIndex: number;
  pdfX: number;
  pdfY: number;
  pdfWidth: number;
  pdfHeight: number;
  matchedText: string;
  runText: string;
}


/**
 * Find & Replace writes the replacement with the matched text's font, or a bundled one when
 * that font lacks a letter. None has CJK and similar scripts, so those letters would come out
 * as "?" boxes. Returns the message to show instead, or null if all is fine.
 */
function missingGlyphsMessage(replacement: string, missingCharCodes: number[]): string | null {
  if (missingCharCodes.length === 0) return null;
  return `Can't replace with "${replacement}": none of the fonts here can show some of its letters, so they would appear as "?". Nothing was changed.`;
}

/**
 * Opens a PDF whose pages are being merged or inserted. A plain parse keeps an encrypted
 * file's streams encrypted, and copied into this document they render as blank pages, so
 * decrypt it (empty password, as owner-only protected files allow) or refuse it.
 */
async function loadPdfToInsert(file: File): Promise<PDFDocumentData> {
  const loaded = await getPdfBackend().load(new Uint8Array(await file.arrayBuffer()));
  if (loaded.status === 'password-required') {
    throw new Error('That PDF is password-protected. Open it on its own and remove the password, then add it here');
  }
  return loaded.doc;
}

/**
 * What a page's picture is made of: its content streams, and its annotations (drawings,
 * highlights, form fields) with their looks. Edits store new objects, so identity tells
 * if any of it changed.
 */
function pageSources(doc: PDFDocumentData, pageIndex: number): PDFObject[] {
  const page = doc.pages[pageIndex];
  const at = (o: PDFObject | undefined) => (o instanceof PDFRef ? doc.objects.get(o.toKey()) : o);
  const sources = page.contentRefs.map((ref) => doc.objects.get(ref.toKey()) as PDFObject);
  const annots = at(page.dict.get('Annots'));
  for (const item of annots instanceof PDFArray ? annots.items : []) {
    const annot = at(item);
    if (!(annot instanceof PDFDict)) continue;
    const looks = at(annot.get('AP'));
    const normal = looks instanceof PDFDict ? at(looks.get('N')) : undefined;
    sources.push(annot);
    if (normal) sources.push(normal);
    // A tick box has a look for each state, and says which one it is in.
    const state = annot.get('AS');
    if (state) sources.push(state);
  }
  return sources;
}

/** True if the run is underlined or a thin stroke path sits under it (certificate labels). */
function runHasPathUnderline(run: TextRun, paths: PathItem[]): boolean {
  if (run.isUnderline) return true;
  const fs = visualFontSize(run);
  const yTarget = run.y - fs * 0.12;
  for (const p of paths) {
    // Word draws underlines as thin filled boxes; most other apps stroke a line.
    if (p.paintType === 'none' || p.height > (p.paintType === 'fill' ? fs * 0.16 : fs * 0.5)) continue;
    if (p.width < fs * 0.4) continue;
    if (p.lineWidth > fs * 0.4) continue;
    const py = p.y + p.height * 0.5;
    if (Math.abs(py - yTarget) > fs * 0.45 && Math.abs(p.y - yTarget) > fs * 0.45) continue;
    const overlapL = Math.max(p.x, run.x);
    const overlapR = Math.min(p.x + p.width, run.x + Math.max(run.width, fs));
    if (overlapR - overlapL < fs * 0.3) continue;
    return true;
  }
  return false;
}

type TypingStyle = Partial<Pick<TextStyleUI, 'bold' | 'italic' | 'underline' | 'color' | 'fontSize' | 'fontFamily'>>;

/**
 * Map a char index in the *current* edit text to the PDF run that owns it
 * after caret-aware redistribute. Using frozen-anchor indices directly is
 * wrong once inserts push the caret past later original segments (e.g. into
 * an unbold neighbor), which then falsely queues bold patches.
 */
function runAtDistributedEditIndex(
  line: TextLine,
  initialText: string,
  currentText: string,
  charIndex: number,
): TextRun | null {
  if (!currentText) {
    return line.segments[0]?.run ?? null;
  }
  const idx = Math.max(0, Math.min(charIndex, currentText.length - 1));
  const edits = distributeTextChangeToSegments(
    line,
    initialText,
    currentText,
    Math.min(charIndex + 1, currentText.length),
  );
  let pos = 0;
  for (const edit of edits) {
    const end = pos + edit.newText.length;
    if (idx >= pos && idx < end) return edit.run;
    pos = end;
  }
  if (edits.length > 0) return edits[edits.length - 1].run;
  return segmentAtIndex(line, Math.min(idx, line.text.length))?.run ?? null;
}

/**
 * Word-like style at the caret: inherit from the character to the LEFT
 * (or index 0 at line start), including path-drawn underlines and overrides.
 */
function resolveTypingStyleFromCaret(
  line: TextLine,
  caret: number,
  fonts: RenderResult['fonts'] | undefined,
  paths: PathItem[],
  overrides: EditStyleOverride[],
  currentText?: string,
  initialText?: string,
): TypingStyle {
  const styleIndex = caret > 0 ? caret - 1 : 0;
  const text = currentText ?? line.text;
  const initial = initialText ?? line.text;
  const run = runAtDistributedEditIndex(line, initial, text, styleIndex)
    ?? segmentAtIndex(line, Math.min(styleIndex, line.text.length))?.run;
  if (!run) return {};
  const fontData = fonts?.get(run.fontName);
  const flags = resolveRunStyleFlags(run.fontName, fontData);
  let bold = flags.bold;
  let italic = flags.italic;
  let underline = !!run.isUnderline || runHasPathUnderline(run, paths);
  let fontSize = visualFontSize(run);
  let color: string | undefined;
  if (run.fillColor) {
    const [r, g, b] = run.fillColor;
    color = '#' + [r, g, b].map(c => Math.round(c * 255).toString(16).padStart(2, '0')).join('');
  }
  for (const ov of overrides) {
    if (styleIndex >= ov.start && styleIndex < ov.end) {
      if (ov.bold != null) bold = ov.bold;
      if (ov.italic != null) italic = ov.italic;
      if (ov.underline != null) underline = ov.underline;
      if (ov.fontSize != null) fontSize = ov.fontSize;
      if (ov.color) color = ov.color;
    }
  }
  return {
    bold,
    italic,
    underline,
    fontSize,
    // Intentionally omit fontFamily — display names strip "Bold" and would
    // replace the PDF face with synthetic weight on insert overrides.
    ...(color ? { color } : {}),
  };
}

/**
 * Remap a [start,end) style range across an insert (delta>0) or delete (delta<0).
 * Deletes must collapse points inside the removed span — never shift a range
 * that starts at editAt leftward onto the previous character.
 */
function remapStyleRange(
  start: number,
  end: number,
  editAt: number,
  delta: number,
): { start: number; end: number } | null {
  if (delta > 0) {
    if (end <= editAt) return { start, end };
    if (start >= editAt) return { start: start + delta, end: end + delta };
    return { start, end: end + delta };
  }
  if (delta < 0) {
    const delEnd = editAt - delta;
    const mapPoint = (p: number) => {
      if (p <= editAt) return p;
      if (p >= delEnd) return p + delta;
      return editAt;
    };
    const ns = mapPoint(start);
    const ne = mapPoint(end);
    if (ne <= ns) return null;
    return { start: ns, end: ne };
  }
  return { start, end };
}

/**
 * Merge same fontSize-only patches across whitespace/punctuation gaps.
 * Per-keystroke inserts leave holes on spaces (intentionally not committed),
 * so sequential applies split the same run repeatedly with stale indices and
 * only the first chunk keeps the new size — later typed text looks "unbold"
 * / small and trailing glyphs overlap.
 */
function coalesceFontSizePatches<T extends { start: number; end: number; patch: Partial<TextStyleUI> }>(
  queued: T[],
  commitText: string,
): T[] {
  if (queued.length <= 1) return queued;
  const out: T[] = [];
  for (const item of queued) {
    const prev = out[out.length - 1];
    if (!prev) {
      out.push({ ...item, patch: { ...item.patch } });
      continue;
    }
    const prevKeys = Object.keys(prev.patch).filter(k => (prev.patch as Record<string, unknown>)[k] != null);
    const itemKeys = Object.keys(item.patch).filter(k => (item.patch as Record<string, unknown>)[k] != null);
    const prevOnlyFs = prevKeys.length === 1 && prevKeys[0] === 'fontSize';
    const itemOnlyFs = itemKeys.length === 1 && itemKeys[0] === 'fontSize';
    const sameFs =
      prevOnlyFs
      && itemOnlyFs
      && prev.patch.fontSize != null
      && prev.patch.fontSize === item.patch.fontSize;
    const gap = commitText.slice(prev.end, item.start);
    const gapOk = prev.end <= item.start && /^[\s.,;:!?…\-–—]*$/.test(gap);
    if (sameFs && gapOk) {
      prev.end = Math.max(prev.end, item.end);
      continue;
    }
    out.push({ ...item, patch: { ...item.patch } });
  }
  return out;
}

/**
 * Spaces are painted large in the overlay but not queued as fontSize commits.
 * Without expanding the range, the separator before the residual word stays
 * small (` nt` at 10pt after `yfuyct fdu` at 16pt) so glyphs look glued and
 * users mash Space.
 */
function expandFontSizePatchesThroughSpaces<T extends { start: number; end: number; patch: Partial<TextStyleUI> }>(
  queued: T[],
  commitText: string,
): T[] {
  return queued.map(item => {
    if (item.patch.fontSize == null) return item;
    let s = item.start;
    let e = item.end;
    // Include at most one separator space (+ trailing punct). Absorbing a
    // whole space-river into the enlarged mid inflates TJ width and can
    // orphan the trailing clause onto another flow line.
    while (s > 0 && /[.,;:!?…]/.test(commitText[s - 1]!)) s--;
    if (s > 0 && commitText[s - 1] === ' ') s--;
    while (e < commitText.length && /[.,;:!?…]/.test(commitText[e]!)) e++;
    if (e < commitText.length && commitText[e] === ' ') e++;
    if (s === item.start && e === item.end) return item;
    return { ...item, start: s, end: e };
  });
}

type EditStyleOverride = {
  start: number;
  end: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  color?: string;
  fontSize?: number;
  fontFamily?: string;
};

/** Map sidebar font names to a CSS font-family stack for the edit overlay. */
function cssFontFamilyFromUI(name: string): string {
  const n = name.trim();
  if (!n) return 'Helvetica, Arial, sans-serif';
  const lower = n.toLowerCase();
  if (lower === 'helvetica') return 'Helvetica, Arial, sans-serif';
  if (lower === 'times-roman' || lower === 'times') return '"Times New Roman", Times, serif';
  if (lower === 'courier') return '"Courier New", Courier, monospace';
  if (lower.includes('mono') || lower.includes('consolas') || lower.includes('courier')) {
    return `"${n}", "Courier New", monospace`;
  }
  if (lower.includes('serif') || lower.includes('times') || lower.includes('georgia') || lower.includes('garamond') || lower.includes('palatino') || lower.includes('cambria')) {
    return `"${n}", "Times New Roman", serif`;
  }
  return `"${n}", Helvetica, Arial, sans-serif`;
}

// ─── Component ──────────────────────────────────────────────────────────────


const LINK_NEEDS_SELECTION = 'Select the text you want to link first, then choose Add Link to Selection.';

/** Style a new text box starts with. */
const DEFAULT_TEXT_STYLE = { fontFamily: 'Helvetica', fontSize: 12, color: '#000000' } as const;

const refOf = (key: string) => { const [num, gen] = key.split('_').map(Number); return new PDFRef(num, gen); };

/** Thumbnails are shown about 170 px wide; draw them a little larger so they stay sharp. */
const thumbnailScale = (page: { mediaBox: { width: number; height: number }; rotate: number }) =>
  Math.min(1, 240 / (page.rotate % 180 === 0 ? page.mediaBox.width : page.mediaBox.height));

export default function EditorPage() {
  const router = useRouter();

  // ── Core state ──
  const [doc, setDoc] = useState<PDFDocumentData | null>(null);
  const [fileName, setFileName] = useState('');
  const [currentPage, setCurrentPage] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [scale, setScale] = useState(1.0);
  const [isLoading, setIsLoading] = useState(true);
  const [isRendering, setIsRendering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsPassword, setNeedsPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [isVerifyingPassword, setIsVerifyingPassword] = useState(false);
  const pendingEncryptedDocRef = useRef<PDFDocumentData | null>(null);
  const [rendered, setRendered] = useState<{ page: number; result: RenderResult } | null>(null);
  /** The page being worked on; null for the moment it takes to get another page ready. */
  const renderResult = rendered?.page === currentPage ? rendered.result : null;
  const [thumbnails, setThumbnails] = useState<string[]>([]);
  /** Deleted pages, in document order. The document keeps their objects; downloads leave them out. */
  const [pageBin, setPageBinState] = useState<BinnedPage<VisualSignature>[]>([]);
  const pageBinRef = useRef(pageBin);
  const setPageBin = useCallback((next: BinnedPage<VisualSignature>[]) => {
    pageBinRef.current = next;
    setPageBinState(next);
  }, []);
  const [newPdfOpen, setNewPdfOpen] = useState(false);
  const [newPdfBusy, setNewPdfBusy] = useState(false);
  const [newPdfError, setNewPdfError] = useState<string | null>(null);
  /** The document is being left: a save still on its way must not bring it back. */
  const leavingRef = useRef(false);
  const [thumbnailKey, setThumbnailKey] = useState(0);
  const [isGeneratingThumbnails, setIsGeneratingThumbnails] = useState(false);
  /** Per page, drawings that were just written into it and are not in its thumbnail yet. */
  const [settledInk, setSettledInk] = useState<Record<number, Ink>>({});
  /** The stroke under the pointer, in the current page's thumbnail. */
  const liveInkRef = useRef<SVGPathElement>(null);
  /** Per page, the content streams its thumbnail was drawn from (see pageSources). */
  const thumbnailSourcesRef = useRef<PDFObject[][]>([]);

  const [activeTool, setActiveTool] = useState<EditorTool>('text');
  const isMobile = useIsMobile();
  const [panelChoice, setIsPanelOpen] = useState<boolean | null>(null);
  /** Options start open beside the page, and closed on phones where they would cover it. */
  const isPanelOpen = panelChoice ?? !isMobile;
  const [showMobileThumbnails, setShowMobileThumbnails] = useState(false);
  const [selectedLine, setSelectedLine] = useState<TextLine | null>(null);
  const [editingLineState, setEditingLineState] = useState<TextLine | null>(null);
  const editingLineRef = useRef<TextLine | null>(null);
  const editingLine = editingLineState;
  const setEditingLine = useCallback((line: TextLine | null | ((prev: TextLine | null) => TextLine | null)) => {
    if (typeof line === 'function') {
      setEditingLineState((prev: TextLine | null) => {
        const next = line(prev);
        editingLineRef.current = next;
        return next;
      });
    } else {
      editingLineRef.current = line;
      setEditingLineState(line);
    }
  }, []);
  const initialRunTextRef = useRef<string>('');
  const editAnchorLineRef = useRef<TextLine | null>(null);
  /** Render-safe mirror of editAnchorLineRef (refs must not be read during render). */
  const [editAnchorLine, setEditAnchorLineState] = useState<TextLine | null>(null);
  const setEditAnchorLine = useCallback((line: TextLine | null) => {
    editAnchorLineRef.current = line;
    setEditAnchorLineState(line);
  }, []);
  /** Pending style patches queued while typing, each with a char range. */
  const pendingStylesRef = useRef<Array<{ patch: Partial<TextStyleUI>; start: number; end: number }>>([]);
  /** Word-like typing style: applies to newly typed chars when caret is collapsed. */
  const typingStyleRef = useRef<Partial<Pick<TextStyleUI, 'bold' | 'italic' | 'underline' | 'color' | 'fontSize' | 'fontFamily'>>>({});
  /** True while the pointer is over the link popover (keeps hover open). */
  const linkPopoverHoverRef = useRef(false);
  const editTextRef = useRef('');
  const [editText, setEditText] = useState('');
  const [caretPos, setCaretPos] = useState(0); // character index for caret
  const editSelRef = useRef({ start: 0, end: 0 });
  const [editSel, setEditSel] = useState({ start: 0, end: 0 });
  /** Live style overrides for the edit overlay (selection-scoped). */
  const [editStyleOverrides, setEditStyleOverrides] = useState<EditStyleOverride[]>([]);
  /** CSS-pixel offset of the edit box from its natural position. */
  const [editOffsetCss, setEditOffsetCss] = useState({ x: 0, y: 0 });
  /** Manual size override in CSS px (null = auto-grow from content). */
  const [isSaving, setIsSaving] = useState(false);
  const [renderKey, setRenderKey] = useState(0);

  // Bloom Engine — Word-like page model (source of truth for text editing)
  const [bloomPage, setBloomPage] = useState<BloomPage | null>(null);
  const bloomPageRef = useRef<BloomPage | null>(null);
  const editingBlockIdRef = useRef<string | null>(null);
  const setBloomPageBoth = useCallback((page: BloomPage | null) => {
    bloomPageRef.current = page;
    setBloomPage(page);
  }, []);

  // Drawing state
  const [isDrawing, setIsDrawing] = useState(false);
  const [drawnPaths, setDrawnPaths] = useState<DrawnPath[]>([]);
  /** Drawing picked with the Select tool: an unsaved stroke or a saved markup annotation (BE-307). */
  const [selectedDrawing, setSelectedDrawing] = useState<
    | { kind: 'overlay'; id: string }
    | { kind: 'annot'; refKey: string }
    | null
  >(null);
  const [drawMode, setDrawMode] = useState<DrawMode>('freehand');
  const currentDrawPath = useRef<{ x: number; y: number }[]>([]);
  /** Parts of the stroke being drawn that ended at the page's edge; they are kept together with the rest. */
  const strokePartsRef = useRef<{ x: number; y: number }[][]>([]);
  /** Where the pointer last was while it was off the page. */
  const offPageRef = useRef<{ x: number; y: number } | null>(null);
  /** The next click only ends a drag. */
  const justDrewRef = useRef(false);
  const shapeStartRef = useRef<{ x: number; y: number } | null>(null);
  const shapeEndRef = useRef<{ x: number; y: number } | null>(null);
  /** True after a freehand highlight/draw stroke so click doesn't also add a PDF annotation. */
  const skipNextHighlightClickRef = useRef(false);
  /** True once the pointer moved enough during highlight/draw to count as a drag. */
  const drawDraggedRef = useRef(false);
  /** Last eraser sample point — used to interpolate when the pointer jumps. */
  const lastErasePosRef = useRef<{ x: number; y: number } | null>(null);
  /** True if the current erase gesture removed anything (for one undo step). */
  const eraseChangedRef = useRef(false);
  const [pageLinks, setPageLinks] = useState<import('@/engine').PageLinkInfo[]>([]);
  const [selectedLink, setSelectedLink] = useState<import('@/engine').PageLinkInfo | null>(null);
  const [linkDraftUrl, setLinkDraftUrl] = useState('');
  const [linkDisplayDraft, setLinkDisplayDraft] = useState('');
  /** Only after "Scan for links" — highlights + hover popovers on the PDF. */
  const [linksHighlighted, setLinksHighlighted] = useState(false);
  const [linkPopoverMode, setLinkPopoverMode] = useState<LinkPopoverMode | null>(null);
  const linkHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Pending "add link" flow: waiting for URL in the text sidebar. */
  const [linkCreatePending, setLinkCreatePending] = useState(false);


  const [floatingTexts, setFloatingTexts] = useState<FloatingText[]>([]);
  const [activeFloatingTextId, setActiveFloatingTextId] = useState<string | null>(null);

  const [floatingImages, setFloatingImages] = useState<FloatingImage[]>([]);
  const [activeFloatingImageId, setActiveFloatingImageId] = useState<string | null>(null);
  const replacingImageIdRef = useRef<string | null>(null);
  /** When set, next file pick replaces this embedded PDF image in-place. */
  const replacingEmbeddedImageRef = useRef<ImageItem | null>(null);

  /** Removed / deleted images bin for instant restoration */
  const [removedImages, setRemovedImages] = useState<RemovedImageRecord[]>([]);
  const removedImagesRef = useRef<RemovedImageRecord[]>([]);

  const dragInfo = useRef<{ id: string; type: 'text' | 'image'; startX: number; startY: number; startPdfX: number; startPdfY: number } | null>(null);

  /** Viewport grab-to-pan while zoomed (or Space held). */
  const [isPanning, setIsPanning] = useState(false);
  const [spacePanHeld, setSpacePanHeld] = useState(false);
  const panDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    moved: boolean;
  } | null>(null);

  // Tool properties
  const [drawColor, setDrawColor] = useState('#ff3b30');
  const [drawSize, setDrawSize] = useState(2);
  const [highlightColor, setHighlightColor] = useState('#fffb00');
  const [highlightSize, setHighlightSize] = useState(16);
  const [eraserSize, setEraserSize] = useState(20);

  // Watermark tool properties
  const [watermarkType, setWatermarkType] = useState<'text' | 'image' | 'shape'>('text');
  const [watermarkShapeType, setWatermarkShapeType] = useState<'rectangle' | 'circle' | 'pill'>('circle');
  const [watermarkShapeColor, setWatermarkShapeColor] = useState('#000000');
  const [watermarkText, setWatermarkText] = useState('Bloom PDF');
  const [watermarkFontName, setWatermarkFontName] = useState('Arial');
  const [watermarkOpacity, setWatermarkOpacity] = useState(50);
  const [watermarkRotation, setWatermarkRotation] = useState(45);
  const [watermarkSize, setWatermarkSize] = useState(50);
  const [watermarkPosition, setWatermarkPosition] = useState<WatermarkPosition>('center');
  const [watermarkMosaic, setWatermarkMosaic] = useState(false);
  const [watermarkLivePreview, setWatermarkLivePreview] = useState(true);
  const [watermarkPageFrom, setWatermarkPageFrom] = useState(1);
  const [watermarkPageTo, setWatermarkPageTo] = useState(1);
  const [watermarkTab, setWatermarkTab] = useState<'add' | 'remove'>('add');
  /** Pages the watermark was just added to: its preview would cover the real one. */
  const [watermarkAddedTo, setWatermarkAddedTo] = useState<number | null>(null);
  const [detectedWatermarks, setDetectedWatermarks] = useState<DetectedWatermark[] | null>(null);
  const [selectedWatermarks, setSelectedWatermarks] = useState<string[]>([]);
  const [isScanningWatermarks, setIsScanningWatermarks] = useState(false);
  const [watermarksRemoved, setWatermarksRemoved] = useState<{ count: number; undoable: boolean } | null>(null);
  // Watermark the whole document by default (the range follows the page count).
  const [watermarkRangeTotal, setWatermarkRangeTotal] = useState(totalPages);
  if (watermarkRangeTotal !== totalPages) {
    setWatermarkRangeTotal(totalPages);
    setWatermarkPageFrom(1);
    setWatermarkPageTo(Math.max(1, totalPages));
    setDetectedWatermarks(null);
  }
  const [watermarkLayer, setWatermarkLayer] = useState<'above' | 'below'>('above');
  const [watermarkColor, setWatermarkColor] = useState('#000000');
  const [watermarkImageFile, setWatermarkImageFile] = useState<File | null>(null);
  const [watermarkImageBytes, setWatermarkImageBytes] = useState<Uint8Array | null>(null);
  const [watermarkImageDims, setWatermarkImageDims] = useState<{ width: number; height: number } | null>(null);
  const [watermarkImageAlpha, setWatermarkImageAlpha] = useState<{ widthPx: number; heightPx: number; data: Uint8Array; samples: Uint8Array } | null>(null);
  const [watermarkBlendMode, setWatermarkBlendMode] = useState('Normal');

  const [isConfirmingRemoval, setIsConfirmingRemoval] = useState(false);

  // Display items (images/paths) for selection overlays
  const [pageEmpty, setPageEmpty] = useState(false);
  const [displayItems, setDisplayItems] = useState<(ImageItem | PathItem)[]>([]);
  /** Thin stroke paths (underlines) excluded from selection but needed for edit overlay. */
  const [strokePaths, setStrokePaths] = useState<PathItem[]>([]);
  const [selectedDisplayItem, setSelectedDisplayItem] = useState<ImageItem | PathItem | null>(null);
  const spatialIndexRef = useRef<QuadTree<SelectableItem> | null>(null);

  // AcroForm fields on current page
  const [, setTextBoxFontsVersion] = useState(0);
  const [formFields, setFormFields] = useState<AcroFormWidget[]>([]);
  const formEditPendingRef = useRef(false);
  const [formEditPending, setFormEditPending] = useState(false);
  const [selectedFormField, setSelectedFormField] = useState<AcroFormWidget | null>(null);
  const [formFieldDraft, setFormFieldDraft] = useState('');
  /** Auto-detected PDF tables (grid of text cells). */
  const [detectedTables, setDetectedTables] = useState<DetectedTable[]>([]);
  const [activeTableId, setActiveTableId] = useState<string | null>(null);

  // Unified undo/redo (content + annotations + overlays)
  const historyRef = useRef(new EditorHistory());
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const undoSnapshotRef = useRef<{ pageIndex: number; contentBytes: Uint8Array } | null>(null);

  const drawnPathsRef = useRef<DrawnPath[]>([]);
  const floatingTextsRef = useRef<FloatingText[]>([]);
  const floatingImagesRef = useRef<FloatingImage[]>([]);
  const signaturesRef = useRef<VisualSignature[]>([]);
  const scaleRef = useRef(scale);
  const committingPromiseRef = useRef<Promise<void> | null>(null);

  const syncTxState = useCallback(() => {
    setCanUndo(historyRef.current.canUndo());
    setCanRedo(historyRef.current.canRedo());
  }, []);

  const [textFontFamily, setTextFontFamily] = useState<string>(DEFAULT_TEXT_STYLE.fontFamily);
  const [textFontSize, setTextFontSize] = useState<number>(DEFAULT_TEXT_STYLE.fontSize);
  const [textColor, setTextColor] = useState<string>(DEFAULT_TEXT_STYLE.color);
  /** Floating text box that should take keyboard focus once it mounts. */
  const focusFloatingTextIdRef = useRef<string | null>(null);
  const [textBold, setTextBold] = useState(false);
  const [textItalic, setTextItalic] = useState(false);
  const [textUnderline, setTextUnderline] = useState(false);
  const [textAlign, setTextAlign] = useState<TextBoxAlign>('left');
  const [textStrikethrough, setTextStrikethrough] = useState(false);
  const [textHighlight, setTextHighlight] = useState<string | null>(null);
  const [textLineHeight, setTextLineHeight] = useState<number>(DEFAULT_TEXT_BOX_STYLE.lineHeight);
  const [textLetterSpacing, setTextLetterSpacing] = useState<number>(0);
  const [textList, setTextList] = useState<TextBoxList>('none');
  const [isDirty, setIsDirtyState] = useState(false);
  /**
   * True right after a digital signature (or LTV) is written: doc.rawBytes is
   * then the complete signed file, so a download must hand those bytes back
   * untouched — re-serializing would invalidate the signature.
   */
  const signedPristineRef = useRef(false);
  /**
   * True once the document differs from doc.rawBytes. Unlike isDirty ("not
   * downloaded yet") it stays true after a download, so the next download or
   * export still contains the edits.
   */
  const editedRef = useRef(false);
  const setIsDirty = useCallback((dirty: boolean) => {
    if (dirty) {
      signedPristineRef.current = false;
      editedRef.current = true;
    }
    setIsDirtyState(dirty);
  }, []);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [activeMatchIndex, setActiveMatchIndex] = useState<number>(0);
  const [searchBusy, setSearchBusy] = useState(false);
  const [showExportPanel, setShowExportPanel] = useState(false);

  // Visual signatures (Phases 1–3) — overlay only, no PDF write
  const [signatures, setSignatures] = useState<VisualSignature[]>([]);
  const [selectedSignatureId, setSelectedSignatureId] = useState<string | null>(null);
  const [signatureLibraryEntries, setSignatureLibraryEntries] = useState<SignatureLibraryEntry[]>([]);
  const [activeLibraryId, setActiveLibraryId] = useState<string | null>(null);
  const [signatureCreateOpen, setSignatureCreateOpen] = useState(false);
  const [pdfSignatureFields, setPdfSignatureFields] = useState<SignatureField[]>([]);
  const [selectedPdfSigFieldId, setSelectedPdfSigFieldId] = useState<string | null>(null);
  const [certificateImportOpen, setCertificateImportOpen] = useState(false);
  const [certificateIdentities, setCertificateIdentities] = useState<ManagedIdentity[]>([]);
  const [selectedCertificateId, setSelectedCertificateId] = useState<string | null>(null);
  const [cryptoSignBusy, setCryptoSignBusy] = useState(false);
  const [enableTimestamp, setEnableTimestamp] = useState(false);
  const [validationBusy, setValidationBusy] = useState(false);
  const [validationReport, setValidationReport] = useState<ValidationReport | null>(null);
  const [ltvStatus, setLtvStatus] = useState<LtvStatus | null>(null);
  const [managedSignatures, setManagedSignatures] = useState<ManagedSignature[]>([]);
  const [revisionEntries, setRevisionEntries] = useState<RevisionViewEntry[]>([]);

  // Mirror overlay state into refs for event handlers and async callbacks.
  // Runs after every commit (before paint, ahead of the passive effects), so
  // handlers always see the committed values without writing refs during render.
  useLayoutEffect(() => {
    removedImagesRef.current = removedImages;
    drawnPathsRef.current = drawnPaths;
    floatingTextsRef.current = floatingTexts;
    floatingImagesRef.current = floatingImages;
    signaturesRef.current = signatures;
    scaleRef.current = scale;
  });

  const refreshSignatureLibrary = useCallback(() => {
    setSignatureLibraryEntries(orderLibraryByRecent(getSignatureLibrary().list()));
  }, []);

  // Auto-close properties panel when the layout switches to mobile
  const [panelLayoutIsMobile, setPanelLayoutIsMobile] = useState(isMobile);
  if (panelLayoutIsMobile !== isMobile) {
    setPanelLayoutIsMobile(isMobile);
    if (isMobile) setIsPanelOpen(false);
  }

  useEffect(() => {
    // The library lives in localStorage, which is only readable in the browser,
    // so it is loaded after mount to keep the prerendered HTML hydration-safe.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refreshSignatureLibrary();
  }, [refreshSignatureLibrary]);

  // ── Refs (declared early for hooks that need them) ──
  const canvasContainerRef = useRef<HTMLDivElement>(null);
  const scrollViewportRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const hiddenInputRef = useRef<HTMLTextAreaElement>(null);
  const blurTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const engineRef = useRef<typeof import('@/engine') | null>(null);
  const [engineModule, setEngineModule] = useState<typeof import('@/engine') | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pdfCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const pushEditorHistory = useCallback((
    label: string,
    overlayOverride?: {
      drawnPaths?: DrawnPath[];
      floatingTexts?: FloatingText[];
      floatingImages?: FloatingImage[];
      signatures?: VisualSignature[];
    },
    pageIndexOverride?: number,
    batchId?: string,
  ) => {
    if (!doc || !engineRef.current) return;
    const pageIndex = pageIndexOverride ?? currentPage;
    const page = doc.pages[pageIndex];
    if (!page) return;
    const bytes = engineRef.current.getPageContentBytes(page, doc.objects);
    const entry = captureHistoryEntry(
      doc,
      pageIndex,
      bytes,
      {
        drawnPaths: overlayOverride?.drawnPaths ?? drawnPathsRef.current,
        floatingTexts: overlayOverride?.floatingTexts ?? floatingTextsRef.current,
        floatingImages: overlayOverride?.floatingImages ?? floatingImagesRef.current,
        signatures: overlayOverride?.signatures ?? signaturesRef.current,
        scale: scaleRef.current,
      },
      label,
    );
    if (batchId) entry.batchId = batchId;
    historyRef.current.push(entry);
    syncTxState();
  }, [doc, currentPage, syncTxState]);

  /** Writes a page's /Rotate turn into the page (it looks the same) and into its undo snapshots. */
  const makeUpright = useCallback(async (target: PDFDocumentData, pageIndex: number) => {
    const alignSnapshot = await uprightPage(target, pageIndex);
    if (alignSnapshot) historyRef.current.entries().forEach(alignSnapshot);
  }, []);

  /**
   * History entries are per-page snapshots. Before changing a page other than
   * the one the latest entry describes, record that page's current state so
   * Undo can return to it.
   */
  const ensureHistoryBaseline = useCallback((pageIndex: number) => {
    if (historyRef.current.peek()?.pageIndex === pageIndex) return;
    pushEditorHistory('baseline', undefined, pageIndex);
  }, [pushEditorHistory]);

  /**
   * Updates the placed images and keeps the ref in step. With a label the
   * change is also recorded in the unified history (BE-308); drags record one
   * entry on release via recordFloatingImages instead.
   */
  const updateFloatingImages = useCallback((
    updater: (prev: FloatingImage[]) => FloatingImage[],
    label?: string,
  ) => {
    const next = updater(floatingImagesRef.current);
    floatingImagesRef.current = next;
    setFloatingImages(next);
    if (label) {
      pushEditorHistory(label, { floatingImages: next });
      setIsDirty(true);
    }
    return next;
  }, [pushEditorHistory]);

  const recordFloatingImages = useCallback((label: string) => {
    pushEditorHistory(label, { floatingImages: floatingImagesRef.current });
    setIsDirty(true);
  }, [pushEditorHistory]);

  /**
   * Text-box counterpart of updateFloatingImages. Text boxes were never
   * recorded, so Undo couldn't remove, move back or restore one, and undoing
   * an unrelated edit restored an older snapshot that silently dropped boxes
   * added since. Typing is recorded once, when the box loses focus.
   */
  const updateFloatingTexts = useCallback((
    updater: (prev: FloatingText[]) => FloatingText[],
    label?: string,
  ) => {
    const next = updater(floatingTextsRef.current);
    floatingTextsRef.current = next;
    setFloatingTexts(next);
    if (label) {
      pushEditorHistory(label, { floatingTexts: next });
      setIsDirty(true);
    }
    return next;
  }, [pushEditorHistory]);

  const recordFloatingTexts = useCallback((label: string) => {
    pushEditorHistory(label, { floatingTexts: floatingTextsRef.current });
    setIsDirty(true);
  }, [pushEditorHistory]);
  /** Text of the focused text box when it gained focus (to record typing on blur). */
  const floatingTextAtFocusRef = useRef<{ id: string; text: string } | null>(null);

  const [selectedDrawingPage, setSelectedDrawingPage] = useState(currentPage);
  if (selectedDrawingPage !== currentPage) {
    setSelectedDrawingPage(currentPage);
    setSelectedDrawing(null);
  }

  const handleDeleteSelectedDrawing = useCallback(() => {
    if (!selectedDrawing || !doc || !engineRef.current) return;
    if (selectedDrawing.kind === 'overlay') {
      const next = drawnPathsRef.current.filter((p) => p.id !== selectedDrawing.id);
      setDrawnPaths(next);
      drawnPathsRef.current = next;
      pushEditorHistory('delete-drawing', { drawnPaths: next });
    } else {
      const page = doc.pages[currentPage];
      ensureHistoryBaseline(currentPage);
      engineRef.current.removeAnnotationFromPage(page.dict, refOf(selectedDrawing.refKey), doc.objects);
      pushEditorHistory('delete-drawing');
      setRenderKey((k) => k + 1);
    }
    setSelectedDrawing(null);
    setIsDirty(true);
  }, [selectedDrawing, doc, currentPage, pushEditorHistory, ensureHistoryBaseline]);

  /** The selected drawing as its frame needs it. */
  const drawingFrame = useMemo((): Pick<ShapeFrameProps, 'place' | 'type' | 'color' | 'thickness'> | null => {
    if (!selectedDrawing || !doc || !renderResult) return null;
    const between = (a: { x: number; y: number }, b: { x: number; y: number }) =>
      ({ left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) });
    if (selectedDrawing.kind === 'overlay') {
      const path = drawnPaths.find(p => p.id === selectedDrawing.id);
      if (!path) return null;
      const look = { color: path.color, thickness: path.size / scale };
      const kind = path.kind ?? 'freehand';
      if (kind === 'freehand' || !path.start || !path.end) {
        const xs = path.points.map(p => p.x);
        const ys = path.points.map(p => p.y);
        return { ...look, type: 'stroke', place: between({ x: Math.min(...xs), y: Math.min(...ys) }, { x: Math.max(...xs), y: Math.max(...ys) }) };
      }
      if (kind === 'rectangle' || kind === 'ellipse') return { ...look, type: kind, place: between(path.start, path.end) };
      return { ...look, type: 'line', place: { ...between(path.start, path.end), line: [path.start, path.end] } };
    }
    const mark = readMarkup(refOf(selectedDrawing.refKey), doc.objects);
    if (!mark) return null;
    const { mediaBox } = doc.pages[currentPage];
    const css = (x: number, y: number) => {
      const { cssX, cssY } = pdfToCanvas(x, y, scale, renderResult.pageHeight, mediaBox.x, mediaBox.y);
      return { x: cssX, y: cssY };
    };
    const { box, line } = mark;
    const place: ShapePlace = between(css(box.x, box.y), css(box.x + box.width, box.y + box.height));
    if (line) place.line = [css(line.x1, line.y1), css(line.x2, line.y2)];
    return {
      place, color: `#${mark.color.map(c => Math.round(Math.min(1, Math.max(0, c)) * 255).toString(16).padStart(2, '0')).join('')}`, thickness: mark.lineWidth,
      type: ({ Square: 'rectangle', Circle: 'ellipse', Line: 'line', Ink: 'stroke' } as const)[mark.type as 'Ink'] ?? 'text-mark',
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- renderKey: the document changes in place
  }, [selectedDrawing, drawnPaths, doc, currentPage, scale, renderResult, renderKey]);

  const changeSelectedDrawing = useCallback((change: { place?: ShapePlace; color?: string; thickness?: number }) => {
    if (!selectedDrawing || !drawingFrame || !doc || !renderResult) return;
    const { place, color, thickness } = change;
    if (selectedDrawing.kind === 'overlay') {
      const from = drawingFrame.place;
      const map = (p: { x: number; y: number }) => (!place ? p : {
        x: from.width > 0.5 ? place.left + (p.x - from.left) * (place.width / from.width) : place.left + p.x - from.left,
        y: from.height > 0.5 ? place.top + (p.y - from.top) * (place.height / from.height) : place.top + p.y - from.top,
      });
      const next = drawnPathsRef.current.map((p): DrawnPath => (p.id !== selectedDrawing.id ? p : {
        ...p, points: place?.line ?? p.points.map(map), start: place?.line?.[0] ?? (p.start && map(p.start)), end: place?.line?.[1] ?? (p.end && map(p.end)),
        color: color ?? p.color, size: thickness ? thickness * scale : p.size,
      }));
      setDrawnPaths(next);
      drawnPathsRef.current = next;
      pushEditorHistory('change-drawing', { drawnPaths: next });
      setIsDirty(true);
      return;
    }
    const { mediaBox } = doc.pages[currentPage];
    const pdf = (x: number, y: number) => canvasToPdf(x, y, scale, renderResult.pageWidth, renderResult.pageHeight, mediaBox.x, mediaBox.y);
    ensureHistoryBaseline(currentPage);
    const low = place && pdf(place.left, place.top + place.height);
    const [a, b] = (place?.line ?? []).map(p => pdf(p.x, p.y));
    const ref = changeMarkup(doc, currentPage, refOf(selectedDrawing.refKey), {
      box: low && !a ? { x: low.pdfX, y: low.pdfY, width: place.width / scale, height: place.height / scale } : undefined,
      line: a && b ? { x1: a.pdfX, y1: a.pdfY, x2: b.pdfX, y2: b.pdfY } : undefined,
      color: color ? hexToRGB(color) as [number, number, number] : undefined, lineWidth: thickness,
    });
    if (!ref) return;
    setSelectedDrawing({ kind: 'annot', refKey: ref.toKey() });
    pushEditorHistory('change-drawing');
    setIsDirty(true);
    setRenderKey(k => k + 1);
  }, [selectedDrawing, drawingFrame, doc, currentPage, scale, renderResult, pushEditorHistory, ensureHistoryBaseline]);

  // Strokes not yet written into the page are kept in screen pixels, so they grow with the page.
  const [pathScale, setPathScale] = useState(scale);
  if (pathScale !== scale) {
    setPathScale(scale);
    if (drawnPaths.length) setDrawnPaths(zoomPaths(drawnPaths, pathScale, scale));
  }

  const pushSignatureSnapshot = useCallback((next: VisualSignature[], label: string) => {
    setSignatures(next);
    signaturesRef.current = next;
    pushEditorHistory(label, { signatures: next });
    setIsDirty(true);
  }, [pushEditorHistory]);

  const applyHistoryEntry = useCallback(async (entry: import('@/engine').EditorHistoryEntry) => {
    if (!doc || !engineRef.current) return;
    const engine = engineRef.current;
    const page = doc.pages[entry.pageIndex];
    if (!page) return;
    await engine.updatePageContent(page.contentRefs, entry.contentBytes, doc.objects);
    restoreHistoryResources(doc, entry);
    restoreAnnotSnapshot(page.dict, doc.objects, entry.annotSnapshot);
    // Totals can be on another page than the numbers this put back.
    engine.recalculateForm(doc);
    setDrawnPaths(zoomPaths(parseOverlaySnapshot<DrawnPath[]>(entry.overlays.drawnPathsJson), entry.overlays.scale, scaleRef.current));
    setSettledInk({});
    setFloatingTexts(parseOverlaySnapshot<FloatingText[]>(entry.overlays.floatingTextsJson));
    setFloatingImages(parseOverlaySnapshot<FloatingImage[]>(entry.overlays.floatingImagesJson));
    const sigs = parseOverlaySnapshot<VisualSignature[]>(entry.overlays.signaturesJson);
    setSignatures(sigs);
    signaturesRef.current = sigs;
    setSelectedSignatureId(null);
    if (entry.pageIndex !== currentPage) setCurrentPage(entry.pageIndex);
    // Also after a download: what is on screen is no longer what was saved.
    setIsDirty(true);
    syncTxState();
    setRenderKey((k) => k + 1);
  }, [doc, currentPage, syncTxState]);

  /** Areas marked for redaction and not removed yet, on every page. */
  const redactionMarks = useMemo(() => {
    void renderKey;
    return doc ? listRedactionMarks(doc) : [];
  }, [doc, renderKey]);

  const bumpRender = useCallback(() => {
    setIsDirty(true);
    setRenderKey(k => k + 1);
  }, []);

  const getEditSelectionRange = useCallback(() => {
    if (!editingLineRef.current) return null;
    return editSelRef.current;
  }, []);

  const resolveEditStyleRange = useCallback((line: TextLine, start: number, end: number) => {
    const s = Math.max(0, Math.min(start, line.text.length));
    const e = Math.max(s, Math.min(end, line.text.length));
    // Collapsed caret is handled as typing-style (no existing-text restyle).
    if (e <= s) return { start: s, end: s };
    return { start: s, end: e };
  }, []);

  const { applyStyle } = useTextStyleActions(
    engineRef,
    doc,
    currentPage,
    selectedLine,
    bumpRender,
    getEditSelectionRange,
  );

  // Apply style changes from properties sidebar to the PDF
  // ── Formatting for added text boxes ──
  const activeFloatingTextIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeFloatingTextIdRef.current = activeFloatingTextId;
  }, [activeFloatingTextId]);
  const floatingTextAreaRefs = useRef(new Map<string, HTMLTextAreaElement>());
  /** Apply a style patch to the active text box; returns false when no box is active. */
  const patchActiveFloatingText = useCallback((patch: Partial<TextBoxStyle>): boolean => {
    const id = activeFloatingTextIdRef.current;
    if (!id) return false;
    updateFloatingTexts(prev => prev.map(p => {
      if (p.id !== id) return p;
      const next = { ...p, ...patch };
      // Keep the box's top edge fixed when the size changes.
      if (patch.fontSize != null && patch.fontSize !== p.fontSize) next.pdfY = p.pdfY + p.fontSize - patch.fontSize;
      return next;
    }), 'format-text-box');
    requestAnimationFrame(() => floatingTextAreaRefs.current.get(id)?.focus({ preventScroll: true }));
    return true;
  }, [updateFloatingTexts]);

  const queueOrApplyStyle = useCallback((patch: Partial<TextStyleUI>) => {
    if (patchActiveFloatingText(patch)) return;
    if (!selectedLine) return;
    if (editingLineRef.current) {
      let sel = editSelRef.current;
      const line = editAnchorLineRef.current ?? selectedLine;
      // Alignment is a property of the whole line. Other styles also apply to
      // the whole line while nothing is selected and nothing has been typed
      // yet (the user clicked a line and pressed Bold); once they type, a
      // collapsed caret sets the typing style instead, like a word processor.
      const untouched = editTextRef.current === (initialRunTextRef.current || line.text);
      if (sel.end <= sel.start && (patch.align != null || untouched)) {
        sel = { start: 0, end: line.text.length };
      }
      if (sel.end <= sel.start) {
        typingStyleRef.current = {
          ...typingStyleRef.current,
          ...(patch.bold != null ? { bold: patch.bold } : {}),
          ...(patch.italic != null ? { italic: patch.italic } : {}),
          ...(patch.underline != null ? { underline: patch.underline } : {}),
          ...(patch.color != null ? { color: patch.color } : {}),
          ...(patch.fontSize != null ? { fontSize: patch.fontSize } : {}),
          ...(patch.fontFamily != null ? { fontFamily: patch.fontFamily } : {}),
        };
        return;
      }
      // Real selection (drag / double-click word / select-all) → style only that range
      const range = resolveEditStyleRange(line, sel.start, sel.end);
      if (range.end <= range.start) return;
      pendingStylesRef.current = [...pendingStylesRef.current, { patch, ...range }];
      setEditStyleOverrides(prev => [
        ...prev,
        {
          start: range.start,
          end: range.end,
          bold: patch.bold,
          italic: patch.italic,
          underline: patch.underline,
          color: patch.color,
          fontSize: patch.fontSize,
          fontFamily: patch.fontFamily,
        },
      ]);
      return;
    }
    void applyStyle(patch);
  }, [selectedLine, applyStyle, resolveEditStyleRange, patchActiveFloatingText]);

  const handleEditSelection = useCallback((start: number, end: number) => {
    editSelRef.current = { start, end };
    setEditSel({ start, end });
    setCaretPos(start);
    // A real selection clears typing-style (Word-like)
    if (end > start) typingStyleRef.current = {};

    // Sync sidebar toggles from the run under the caret / selection start
    const line = editAnchorLineRef.current;
    if (!line || !renderResult) return;
    const styleIndex = start > 0 ? start - 1 : 0;
    const currentText = editTextRef.current;
    const initialText = initialRunTextRef.current || line.text;
    const run = runAtDistributedEditIndex(line, initialText, currentText, styleIndex)
      ?? segmentAtIndex(line, Math.min(styleIndex, line.text.length))?.run;
    if (!run) {
      return;
    }
    const flags = resolveRunStyleFlags(run.fontName, renderResult.fonts.get(run.fontName));
    let bold = flags.bold;
    let italic = flags.italic;
    let underline = !!run.isUnderline || runHasPathUnderline(run, strokePaths);
    let fontSize = visualFontSize(run);
    const fontData = renderResult.fonts.get(run.fontName);
    let fontFamily = getDisplayFontFamily(run.fontName, fontData);
    for (const ov of editStyleOverrides) {
      if (start >= ov.start && start < ov.end) {
        if (ov.bold != null) bold = ov.bold;
        if (ov.italic != null) italic = ov.italic;
        if (ov.underline != null) underline = ov.underline;
        if (ov.fontSize != null) fontSize = ov.fontSize;
        if (ov.fontFamily) fontFamily = ov.fontFamily;
        if (ov.color) setTextColor(ov.color.startsWith('#') ? ov.color : textColor);
      }
    }
    // Collapsed caret: typing style wins (user just toggled bold off to type normal)
    if (start === end) {
      const ts = typingStyleRef.current;
      if (ts.bold != null) bold = ts.bold;
      if (ts.italic != null) italic = ts.italic;
      if (ts.underline != null) underline = ts.underline;
      if (ts.fontSize != null) fontSize = ts.fontSize;
      if (ts.fontFamily) fontFamily = ts.fontFamily;
      if (ts.color) setTextColor(ts.color);
    }
    setTextBold(bold);
    setTextItalic(italic);
    setTextUnderline(underline);
    setTextFontSize(fontSize);
    setTextFontFamily(fontFamily);
    if (!(start === end && typingStyleRef.current.color != null) && run.fillColor) {
      const hasColorOv = editStyleOverrides.some(
        ov => start >= ov.start && start < ov.end && ov.color,
      );
      if (!hasColorOv) {
        const [r, g, b] = run.fillColor;
        const hex = '#' + [r, g, b].map(c => Math.round(c * 255).toString(16).padStart(2, '0')).join('');
        setTextColor(hex);
      }
    }
  }, [renderResult, strokePaths, editStyleOverrides, textFontFamily, textColor, textBold]);

  const handleTextBold = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setTextBold(prev => {
      const next = typeof v === 'function' ? v(prev) : v;
      queueOrApplyStyle({ bold: next });
      return next;
    });
  }, [queueOrApplyStyle]);
  const handleTextItalic = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setTextItalic(prev => {
      const next = typeof v === 'function' ? v(prev) : v;
      queueOrApplyStyle({ italic: next });
      return next;
    });
  }, [queueOrApplyStyle]);
  const handleTextUnderline = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setTextUnderline(prev => {
      const next = typeof v === 'function' ? v(prev) : v;
      queueOrApplyStyle({ underline: next });
      return next;
    });
  }, [queueOrApplyStyle]);
  const handleTextFontSize = useCallback((v: number | ((prev: number) => number)) => {
    if (blurTimeoutRef.current) {
      clearTimeout(blurTimeoutRef.current);
      blurTimeoutRef.current = null;
    }
    setTextFontSize(prev => {
      const next = typeof v === 'function' ? v(prev) : v;
      queueOrApplyStyle({ fontSize: next });
      return next;
    });
    if (activeFloatingTextIdRef.current) return;
    // Keep the edit box focused after clicking a size preset in the sidebar
    requestAnimationFrame(() => {
      hiddenInputRef.current?.focus({ preventScroll: true });
    });
  }, [queueOrApplyStyle]);
  const handleTextFontFamily = useCallback((v: string) => {
    if (blurTimeoutRef.current) {
      clearTimeout(blurTimeoutRef.current);
      blurTimeoutRef.current = null;
    }
    setTextFontFamily(v);
    queueOrApplyStyle({ fontFamily: v });
    if (activeFloatingTextIdRef.current) return;
    requestAnimationFrame(() => {
      hiddenInputRef.current?.focus({ preventScroll: true });
    });
  }, [queueOrApplyStyle]);
  const handleTextColor = useCallback((v: string) => {
    setTextColor(v);
    queueOrApplyStyle({ color: v });
  }, [queueOrApplyStyle]);
  const handleTextAlign = useCallback((v: TextBoxAlign) => {
    setTextAlign(v);
    if (patchActiveFloatingText({ align: v })) return;
    // Existing PDF lines are single lines, so justify has nothing to spread.
    if (v !== 'justify') queueOrApplyStyle({ align: v });
  }, [queueOrApplyStyle, patchActiveFloatingText]);
  const handleTextStrikethrough = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setTextStrikethrough(prev => {
      const next = typeof v === 'function' ? v(prev) : v;
      patchActiveFloatingText({ strikethrough: next });
      return next;
    });
  }, [patchActiveFloatingText]);
  const handleTextHighlight = useCallback((v: string | null) => {
    setTextHighlight(v);
    patchActiveFloatingText({ highlight: v });
  }, [patchActiveFloatingText]);
  const handleTextLineHeight = useCallback((v: number) => {
    const next = Math.max(0.8, Math.min(3, Math.round(v * 100) / 100));
    setTextLineHeight(next);
    patchActiveFloatingText({ lineHeight: next });
  }, [patchActiveFloatingText]);
  const handleTextLetterSpacing = useCallback((v: number) => {
    const next = Math.max(-2, Math.min(20, Math.round(v * 10) / 10));
    setTextLetterSpacing(next);
    patchActiveFloatingText({ letterSpacing: next });
  }, [patchActiveFloatingText]);
  const handleTextList = useCallback((v: TextBoxList) => {
    setTextList(v);
    patchActiveFloatingText({ list: v });
  }, [patchActiveFloatingText]);

  // Reflect the active text box's formatting in the sidebar.
  useEffect(() => {
    if (!activeFloatingTextId) return;
    const ft = floatingTextsRef.current.find(b => b.id === activeFloatingTextId);
    if (!ft) return;
    const st = resolveTextBoxStyle(ft);
    setTextFontFamily(st.fontFamily);
    setTextFontSize(st.fontSize);
    setTextColor(st.color);
    setTextBold(st.bold);
    setTextItalic(st.italic);
    setTextUnderline(st.underline);
    setTextStrikethrough(st.strikethrough);
    setTextHighlight(st.highlight);
    setTextAlign(st.align);
    setTextLineHeight(st.lineHeight);
    setTextLetterSpacing(st.letterSpacing);
    setTextList(st.list);
  }, [activeFloatingTextId]);

  // Warn before leaving with unsaved edits
  useEffect(() => {
    if (!isDirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isDirty]);

  // Session autosave to IndexedDB (PDF bytes + overlay JSON), for a refresh
  const saveRunRef = useRef(0);
  const saveCostRef = useRef(0);
  const saveSession = useCallback(async () => {
    const engine = engineRef.current;
    if (!doc || !engine || leavingRef.current) return;
    const run = ++saveRunRef.current;
    const started = performance.now();
    try {
      const bin = pageBinRef.current.filter(b => doc.objects.has(`${b.ref.objNum}_${b.ref.genNum}`));
      // Everything is taken down at the same moment, so the parts fit together.
      const overlays = {
        drawnPathsJson: JSON.stringify(drawnPathsRef.current),
        floatingTextsJson: JSON.stringify(floatingTextsRef.current),
        floatingImagesJson: JSON.stringify(floatingImagesRef.current),
        signaturesJson: JSON.stringify(signaturesRef.current),
        removedImagesJson: JSON.stringify(removedImagesRef.current),
        pageBinJson: JSON.stringify(bin),
        currentPage,
        scale: scaleRef.current,
      };
      const history = encodeHistory(historyRef.current.stacks(), doc);
      const bytes = await getPdfBackend().save(engine.withDeletedPages(doc, bin.map(b => new engine.PDFRef(b.ref.objNum, b.ref.genNum))), 'session');
      // A later save has more in it.
      if (leavingRef.current || run !== saveRunRef.current) return;
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const record = { bytes: copy, fileName, updatedAt: Date.now(), overlays };
      try {
        await saveEditorSession({ ...record, history });
      } catch (e) {
        console.warn('[Editor] No room for the undo steps, saving without them:', e);
        await saveEditorSession(record);
      }
      if (!leavingRef.current) await saveRemovedImages(removedImagesRef.current);
    } catch (e) {
      console.warn('[Editor] Session autosave failed:', e);
    } finally {
      saveCostRef.current = performance.now() - started;
    }
  }, [doc, fileName, currentPage]);
  const savedBinRef = useRef(pageBin);
  useEffect(() => {
    // A page that was just deleted, or put back, is worth saving right away, downloaded or not.
    const binChanged = savedBinRef.current !== pageBin;
    if ((!isDirty && !binChanged) || !doc || !engineRef.current || isLoading) return;
    // Soon after a change, so that a refresh loses nothing; large files get longer breaks.
    const timer = setTimeout(() => {
      savedBinRef.current = pageBin;
      void saveSession();
    }, binChanged ? 200 : Math.min(5000, Math.max(700, saveCostRef.current * 3)));
    return () => clearTimeout(timer);
  }, [isDirty, doc, isLoading, saveSession, pageBin, drawnPaths, floatingTexts, floatingImages, signatures, removedImages, renderKey]);

  // Caret blinking
  const caretVisibleRef = useRef(true);
  const caretTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // ── Load engine and PDF ──
  useEffect(() => {
    let cancelled = false;

    async function finishLoad(
      parsed: PDFDocumentData,
      engine: NonNullable<typeof engineRef.current>,
      opts?: {
        pageIndex?: number;
        overlays?: {
          drawnPaths: DrawnPath[];
          floatingTexts: FloatingText[];
          floatingImages: FloatingImage[];
          signatures: VisualSignature[];
        };
        dirty?: boolean;
        history?: StoredHistory;
      },
    ) {
      const pageIndex = Math.max(0, Math.min(opts?.pageIndex ?? 0, parsed.pages.length - 1));
      const overlays = opts?.overlays ?? {
        drawnPaths: [],
        floatingTexts: [],
        floatingImages: [],
        signatures: [],
      };
      await engine.inlineDocumentForms(parsed);
      if (cancelled) return;
      editedRef.current = false;
      setDoc(parsed);
      setTotalPages(parsed.pages.length);
      setCurrentPage(pageIndex);
      setDrawnPaths(overlays.drawnPaths);
      drawnPathsRef.current = overlays.drawnPaths;
      setFloatingTexts(overlays.floatingTexts);
      floatingTextsRef.current = overlays.floatingTexts;
      setFloatingImages(overlays.floatingImages);
      floatingImagesRef.current = overlays.floatingImages;
      setSignatures(overlays.signatures);
      signaturesRef.current = overlays.signatures;
      const page = parsed.pages[pageIndex];
      const initialBytes = engine.getPageContentBytes(page, parsed.objects);
      const steps = decodeHistory(opts?.history, parsed);
      if (steps) historyRef.current.restore(steps);
      else historyRef.current.seed(captureHistoryEntry(
        parsed,
        pageIndex,
        initialBytes,
        { ...overlays, scale: scaleRef.current },
        'initial',
      ));
      syncTxState();
      setIsDirty(!!opts?.dirty);
      setNeedsPassword(false);
      setPasswordError(null);
      pendingEncryptedDocRef.current = null;
      setIsLoading(false);
    }

    async function init() {
      let openedBytes: Uint8Array | undefined;
      try {
        const stored = await loadPdfFromStorage();
        if (stored) openedBytes = new Uint8Array(stored.bytes);
        if (!stored) { router.push('/'); return; }
        if (cancelled) return;

        const engine = await import('@/engine');
        engineRef.current = engine;
        // Form values in scripts Helvetica can't draw (Hindi, CJK…) are shaped by the browser.
        engine.setComplexTextRasterizer(rasterizeTextLine);
        setEngineModule(engine);

        // Prefer dirty session recovery ONLY when it matches the current document file name
        const session = await loadEditorSession();
        if (session && session.bytes?.byteLength && session.fileName === stored.fileName) {
          try {
            setFileName(session.fileName || stored.fileName);
            if (session.overlays?.removedImagesJson) {
              try {
                const sessionRemoved = parseOverlaySnapshot<RemovedImageRecord[]>(session.overlays.removedImagesJson);
                if (sessionRemoved && Array.isArray(sessionRemoved) && sessionRemoved.length > 0) {
                  setRemovedImages(sessionRemoved);
                  removedImagesRef.current = sessionRemoved;
                }
              } catch {}
            }
            const parsed = await getPdfBackend().parse(new Uint8Array(session.bytes));
            if (cancelled) return;
            if (!engine.securityEngine.isEncrypted(parsed)) {
              // Saving may have renumbered the pages in the bin: the file lists them in the same order.
              const kept = engine.takeDeletedPages(parsed);
              const bin = parseOverlaySnapshot<BinnedPage<VisualSignature>[]>(session.overlays?.pageBinJson || '[]');
              const restored = bin.length === kept.length ? bin.map((b, i) => ({ ...b, ref: { objNum: kept[i].objNum, genNum: kept[i].genNum } })) : [];
              savedBinRef.current = restored;
              setPageBin(restored);
              await finishLoad(parsed, engine, {
                pageIndex: session.overlays?.currentPage ?? 0,
                overlays: {
                  drawnPaths: zoomPaths(parseOverlaySnapshot(session.overlays?.drawnPathsJson || '[]'), session.overlays?.scale, scaleRef.current),
                  floatingTexts: parseOverlaySnapshot(session.overlays?.floatingTextsJson || '[]'),
                  floatingImages: parseOverlaySnapshot(session.overlays?.floatingImagesJson || '[]'),
                  signatures: parseOverlaySnapshot(session.overlays?.signaturesJson || '[]'),
                },
                dirty: true,
                history: session.history,
              });
              return;
            }
          } catch (sessErr) {
            console.warn('[Editor] Session restore failed, falling back to upload:', sessErr);
          }
        }

        // Fresh PDF load — clear previous session, removed images, and overlays
        await clearEditorSession();
        await clearRemovedImages();
        setRemovedImages([]);
        removedImagesRef.current = [];
        savedBinRef.current = [];
        setPageBin(savedBinRef.current);
        setDrawnPaths([]);
        drawnPathsRef.current = [];
        setFloatingTexts([]);
        floatingTextsRef.current = [];
        setFloatingImages([]);
        floatingImagesRef.current = [];
        setSignatures([]);
        signaturesRef.current = [];

        setFileName(stored.fileName);
        const pdfBytes = new Uint8Array(stored.bytes);
        // Parse, and for encrypted files try the empty password first (common for
        // owner-only protection), all off the main thread.
        const loaded = await getPdfBackend().load(pdfBytes);
        if (cancelled) return;

        if (loaded.status === 'password-required') {
          pendingEncryptedDocRef.current = loaded.doc;
          setNeedsPassword(true);
          setIsLoading(false);
          return;
        }

        await finishLoad(loaded.doc, engine);
      } catch (e) {
        if (cancelled) return;
        console.error('[Editor] Init failed:', e);
        setError(friendlyPdfError(e, openedBytes));
        setIsLoading(false);
      }
    }

    init();
    return () => { cancelled = true; };
  }, [router, setPageBin]);

  const handlePasswordSubmit = useCallback(async (password: string) => {
    const engine = engineRef.current;
    const pending = pendingEncryptedDocRef.current;
    if (!engine || !pending) return;

    setIsVerifyingPassword(true);
    setPasswordError(null);
    try {
      const opened = await getPdfBackend().open(pending, password);
      await engine.inlineDocumentForms(opened.doc);
      editedRef.current = false;
      setDoc(opened.doc);
      setTotalPages(opened.doc.pages.length);
      setCurrentPage(0);
      const page0 = opened.doc.pages[0];
      const initialBytes = engine.getPageContentBytes(page0, opened.doc.objects);
      historyRef.current.seed(captureHistoryEntry(
        opened.doc,
        0,
        initialBytes,
        { drawnPaths: [], floatingTexts: [], floatingImages: [], signatures: [] },
        'initial',
      ));
      syncTxState();
      setNeedsPassword(false);
      pendingEncryptedDocRef.current = null;
    } catch (e) {
      setPasswordError(e instanceof Error ? e.message : 'Incorrect password');
    } finally {
      setIsVerifyingPassword(false);
    }
  }, []);

  // ── Generate thumbnails ──
  useEffect(() => {
    if (!doc || !engineRef.current) return;
    let cancelled = false;

    async function generateThumbnails() {
      setIsGeneratingThumbnails(true);
      const engine = engineRef.current!;
      const thumbs: string[] = [];
      const sources: PDFObject[][] = [];

      try {
        for (let i = 0; i < doc!.pages.length; i++) {
          if (cancelled) break;
          sources.push(pageSources(doc!, i));
          const res = await engine.renderPage(doc!, i, { scale: thumbnailScale(doc!.pages[i]), renderText: true, renderPaths: true, renderImages: true });
          if (cancelled) break;
          thumbs.push(res.canvas.toDataURL('image/jpeg', 0.8));
        }
        if (!cancelled) {
          thumbnailSourcesRef.current = sources;
          setThumbnails(thumbs);
          setSettledInk({});
        }
      } catch (e) {
        console.error('[Editor] Thumbnail generation failed:', e);
      } finally {
        if (!cancelled) setIsGeneratingThumbnails(false);
      }
    }

    generateThumbnails();
    return () => {
      // A superseded run must not leave the spinner on (e.g. when a restored
      // session swaps the document while thumbnails are still rendering).
      cancelled = true;
      setIsGeneratingThumbnails(false);
    };
  }, [doc, thumbnailKey]);

  // Edits (text, drawings, erasing, form fields…) change a page but keep the same `doc`
  // object, so the effect above doesn't rerun. Redraw the thumbnails of just those pages,
  // over and over while changes keep coming.
  const thumbnailJobRef = useRef<{ running: boolean; again: boolean; cost: number; refresh: () => Promise<void> }>({ running: false, again: false, cost: 0, refresh: async () => {} });
  useEffect(() => {
    if (!doc || !engineRef.current || isGeneratingThumbnails) return;
    const job = thumbnailJobRef.current;
    const engine = engineRef.current;
    job.refresh = async () => {
      const sources = thumbnailSourcesRef.current;
      if (sources.length !== doc.pages.length) return;
      const started = performance.now();
      const updated = new Map<number, HTMLImageElement>();
      for (let i = 0; i < doc.pages.length; i++) {
        const now = pageSources(doc, i);
        if (now.length === sources[i].length && now.every((s, k) => s === sources[i][k])) continue;
        try {
          const res = await engine.renderPage(doc, i, { scale: thumbnailScale(doc.pages[i]), renderText: true, renderPaths: true, renderImages: true });
          // Ready before it is shown: the old picture stays until the new one can take its place.
          const picture = document.createElement('img');
          picture.src = res.canvas.toDataURL('image/jpeg', 0.8);
          await picture.decode();
          sources[i] = now;
          updated.set(i, picture);
        } catch (e) {
          console.warn('[Editor] Thumbnail refresh failed:', e);
        }
      }
      if (thumbnailSourcesRef.current !== sources) return;
      job.cost = performance.now() - started;
      if (updated.size > 0) setThumbnails((prev) => prev.map((t, i) => updated.get(i)?.src ?? t));
      // More changes on their way may still need the drawings on top.
      if (!job.again) setSettledInk((prev) => (Object.keys(prev).length ? {} : prev));
    };
    // One redraw at a time; a change during it is picked up when it ends.
    if (job.running) { job.again = true; return; }
    const timer = setTimeout(async () => {
      job.running = true;
      try {
        do {
          job.again = false;
          await job.refresh();
        } while (job.again);
      } finally {
        job.running = false;
      }
    }, Math.min(600, 60 + job.cost));
    return () => clearTimeout(timer);
  }, [doc, renderKey, isGeneratingThumbnails]);

  // Reset edit state when doc or page changes. Both change from many places
  // (load, navigation, page operations), and the reset also clears refs
  // (editingLineRef via setEditingLine, spatialIndexRef), which must not be
  // written during render, so this stays an effect.
  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect -- intentional reset on doc/page change, see above */
    setEditingLine(null);
    setSelectedLine(null);
    setEditText('');
    setSelectedDisplayItem(null);
    setDisplayItems([]);
    /* eslint-enable react-hooks/set-state-in-effect */
    spatialIndexRef.current = null;
  }, [doc, currentPage, setEditingLine]);

  // Sync text properties sidebar from selected line (use FontData BaseFont when available).
  // Adjusted during render when the selection (or its fonts) changes, not in an effect.
  const [styleSyncSource, setStyleSyncSource] = useState({ selectedLine, renderResult });
  if (styleSyncSource.selectedLine !== selectedLine || styleSyncSource.renderResult !== renderResult) {
    setStyleSyncSource({ selectedLine, renderResult });
    if (selectedLine && selectedLine.runs.length > 0) {
      const run = selectedLine.runs[0];
      // Keep fractional size so overlay matches canvas (rounding caused a visible jump)
      setTextFontSize(visualFontSize(run));
      const fontData = renderResult?.fonts.get(run.fontName);
      setTextFontFamily(getDisplayFontFamily(run.fontName, fontData));
      const flags = resolveRunStyleFlags(run.fontName, fontData);
      setTextBold(flags.bold);
      setTextItalic(flags.italic);
      setTextUnderline(!!run.isUnderline);
      if (run.fillColor) {
        const [r, g, b] = run.fillColor;
        const hex = '#' + [r, g, b].map(c => Math.round(c * 255).toString(16).padStart(2, '0')).join('');
        setTextColor(hex);
      }
    }
  }

  const pageCanvases = usePageCanvases({
    doc, engineRef, scale, currentPage, version: renderKey, ready: renderResult !== null,
  });
  const drawPage = pageCanvases.draw;

  // ── All pages under one another ──
  const stackRef = useRef<HTMLDivElement>(null);
  /** The page the view itself has moved to, so that it isn't scrolled to again. */
  const viewPageRef = useRef<number | null>(null);
  /** Where the editor scrolled to on its own; that is no reason to change pages. */
  const ownScrollRef = useRef(-1);
  const readyPageRef = useRef(-1);
  useEffect(() => { readyPageRef.current = rendered?.page === currentPage ? currentPage : -1; }, [rendered, currentPage]);
  const pageLayout = useMemo(() => {
    const gap = isMobile ? 12 : 24;
    const sizes = (doc?.pages ?? []).map(({ mediaBox: { width, height }, rotate }) => {
      const [w, h] = rotate % 180 ? [height, width] : [width, height];
      return { width: Math.ceil(w * scale), height: Math.ceil(h * scale) };
    });
    const width = Math.max(0, ...sizes.map(p => p.width));
    let top = 0;
    const places: Array<{ left: number; top: number; width: number; height: number }> = [];
    for (const p of sizes) {
      places.push({ ...p, left: Math.floor((width - p.width) / 2), top });
      top += p.height + gap;
    }
    return { places, width, height: Math.max(0, top - gap), scale };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- rendered: a turned page is written upright when it is first opened
  }, [doc, scale, isMobile, rendered, totalPages]);
  const pageLayoutRef = useRef(pageLayout);

  const scrollToPage = useCallback((index: number) => {
    const viewport = scrollViewportRef.current;
    const place = pageLayoutRef.current.places[index];
    if (!viewport || !place || !stackRef.current) return;
    const stackTop = stackRef.current.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop;
    viewport.scrollTop = index === 0 ? 0 : stackTop + place.top - 16;
    ownScrollRef.current = viewport.scrollTop;
  }, []);

  // Zooming keeps what is in the middle of the view (or under the pointer) in its place.
  const zoomAtRef = useRef<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const before = pageLayoutRef.current;
    pageLayoutRef.current = pageLayout;
    const viewport = scrollViewportRef.current;
    const at = zoomAtRef.current;
    zoomAtRef.current = null;
    if (!viewport || !before.width || before.scale === pageLayout.scale || before.places.length !== pageLayout.places.length) return;
    const y = at?.y ?? (viewport.scrollTop <= 1 ? 0 : viewport.clientHeight / 2);
    const x = at?.x ?? viewport.clientWidth / 2;
    const pad = stackRef.current?.offsetTop ?? 0;
    const inOld = viewport.scrollTop + y - pad;
    const i = Math.max(0, before.places.findLastIndex(p => p.top <= inOld));
    const [from, to] = [before.places[i], pageLayout.places[i]];
    const top = to.top + (inOld - from.top) * (to.height / from.height) + pad - y;
    const side = (width: number) => Math.max(0, (viewport.clientWidth - width) / 2);
    const part = (viewport.scrollLeft + x - side(before.width)) / before.width;
    if (viewport.scrollTop > 1 || at) viewport.scrollTop = top;
    viewport.scrollLeft = side(pageLayout.width) + part * pageLayout.width - x;
    ownScrollRef.current = viewport.scrollTop;
  }, [pageLayout]);

  // Go to the current page, unless the view is what changed it.
  useLayoutEffect(() => {
    const byView = viewPageRef.current === currentPage;
    viewPageRef.current = null;
    if (!byView) scrollToPage(currentPage);
  }, [currentPage, scrollToPage]);

  const drawnKeyRef = useRef({ page: -1, key: renderKey });

  // ── Get the current page ready to be worked on ──
  useEffect(() => {
    if (!doc || !engineRef.current) return;
    let cancelled = false;

    async function render() {
      setIsRendering(true);
      try {
        const engine = engineRef.current!;
        // A turned page (/Rotate) is made upright first, so clicks find its text.
        await makeUpright(doc!, currentPage);
        if (cancelled) return;
        // Already drawn, unless something changed since.
        const result = await drawPage(doc!, currentPage, scale, drawnKeyRef.current.page === currentPage && drawnKeyRef.current.key !== renderKey);
        if (cancelled) return;
        drawnKeyRef.current = { page: currentPage, key: renderKey };
        setRendered({ page: currentPage, result });

        // Extract display items (images, significant paths) for bounding box overlays
        try {
          const pageData = doc!.pages[currentPage];
          const cBytes = engine.getPageContentBytes(pageData, doc!.objects);
          const interpreted = engine.interpretPage(cBytes, pageData, doc!.objects);
          if (!cancelled) setPageEmpty(!interpreted.displayList.length && !interpreted.textRuns.some(r => r.text.trim()));
          const pageBounds = {
            x: pageData.mediaBox.x,
            y: pageData.mediaBox.y,
            width: pageData.mediaBox.width,
            height: pageData.mediaBox.height,
          };
          // Skip full-page background fills (0 0 612 792 re f) — they steal every click
          const visItems = interpreted.displayList.filter(
            (di: DisplayItem) => isSelectableDisplayItem(di, pageBounds),
          );
          // Keep thin strokes (form-label underlines) for edit-overlay decoration
          const thinStrokes = interpreted.displayList.filter((di: DisplayItem) => {
            if (di.type !== 'path') return false;
            const p = di as PathItem;
            if (p.paintType !== 'stroke' && p.paintType !== 'both') return false;
            // Horizontal underline: short height, meaningful width
            return (p.height || 0) <= 8 && (p.width || 0) >= 10;
          }) as PathItem[];
          if (!cancelled) setDisplayItems(visItems as (ImageItem | PathItem)[]);
          // Rules wider than the text above them are table borders or form
          // blanks, not underlines.
          const underlines = (interpreted.displayList.filter((di: DisplayItem) => di.type === 'path') as PathItem[])
            .filter(p => p.paintType !== 'none' && p.height <= 3 && p.width >= 3
              && (result.documentFlow?.lines ?? result.textLines ?? []).some((l: TextLine) => {
                const drop = l.baseline - (p.y + p.height / 2);
                const slack = l.fontSize * 0.45;
                return drop > -l.fontSize * 0.1 && drop < l.fontSize * 0.35
                  && p.x > l.x - slack && p.x + p.width < l.rightEdge + slack;
              }));
          if (!cancelled) setStrokePaths(underlines);
          if (!cancelled) {
            try {
              const lines = result.documentFlow?.lines ?? result.textLines ?? [];
              const allPaths = interpreted.displayList.filter(
                (di: DisplayItem) => di.type === 'path',
              ) as PathItem[];
              const tables = engine.detectTablesOnPage(lines, [...thinStrokes, ...allPaths]);
              setDetectedTables(tables);
            } catch (tblErr) {
              console.warn('[Editor] Table detect failed:', tblErr);
              setDetectedTables([]);
            }
          }
          if (!cancelled && doc) {
            try {
              setPageLinks(engine.listPageLinks(doc!, currentPage));
            } catch {
              setPageLinks([]);
            }
          }
          if (!cancelled) {
            spatialIndexRef.current = buildDisplayListIndex(
              visItems as DisplayItem[],
              pageBounds,
            );
          }

          // Bloom ingest — skip re-ingest while mid-edit with dirty in-memory page
          if (!cancelled && !(editingBlockIdRef.current && bloomPageRef.current?.dirty)) {
            const flow = result.documentFlow ?? engine.buildDocumentFlow(interpreted.textRuns);
            const ingested = engine.ingestPage(interpreted.textRuns, {
              pageIndex: currentPage,
              width: pageData.mediaBox.width,
              height: pageData.mediaBox.height,
              flow,
              displayList: interpreted.displayList,
            });
            setBloomPageBoth(ingested);
          }
        } catch (dispErr) {
          console.warn('[Editor] Display items extraction failed:', dispErr);
          if (!cancelled) setDisplayItems([]);
          if (!cancelled) setStrokePaths([]);
          if (!cancelled) spatialIndexRef.current = null;
        }

        try {
          const fields = engine.detectFormFieldsOnPage(doc!, currentPage);
          if (!cancelled) {
            setFormFields(fields);
            if (selectedFormField) {
              const still = fields.find(f => f.ref.toKey() === selectedFormField.ref.toKey());
              setSelectedFormField(still ?? null);
              setFormFieldDraft(still && typeof still.value === 'string' ? still.value : '');
            }
          }
        } catch {
          if (!cancelled) setFormFields([]);
        }

        try {
          const sigFields = detectSignatureFieldsOnPage(doc!, currentPage);
          if (!cancelled) {
            setPdfSignatureFields(sigFields);
            if (selectedPdfSigFieldId) {
              const still = sigFields.find((f) => f.id === selectedPdfSigFieldId);
              if (!still) setSelectedPdfSigFieldId(null);
            }
          }
        } catch {
          if (!cancelled) setPdfSignatureFields([]);
        }

        // Re-sync editing line only when not in overlay preview mode
        if (editingLineRef.current && !editAnchorLineRef.current) {
          const oldLine = editingLineRef.current;
          const newLine = result.textLines.find((l: TextLine) =>
            l.id === oldLine.id ||
            (Math.abs(l.baseline - oldLine.baseline) < 5 && Math.abs(l.x - oldLine.x) < 30)
          );
          if (newLine) {
            setEditingLine(newLine);
            setSelectedLine(newLine);
          } else {
            setEditingLine(null);
            setSelectedLine(null);
          }
        }

        // Mount canvas
        if (canvasContainerRef.current) {
          const wrapper = canvasContainerRef.current;
          const oldCanvas = wrapper.querySelector('canvas.pdf-canvas');
          if (oldCanvas !== result.canvas) {
            oldCanvas?.remove();
            wrapper.prepend(result.canvas);
            // An older picture of this page may still be in the layer below.
            stackRef.current?.querySelector(`[data-page-slot="${currentPage}"] > div`)?.replaceChildren();
          }
          pdfCanvasRef.current = result.canvas;

          // Size the overlay canvas to match
          const overlay = overlayRef.current;
          if (overlay) {
            const dpr = window.devicePixelRatio || 1;
            overlay.width = result.canvas.width;
            overlay.height = result.canvas.height;
            overlay.style.width = `${result.canvas.width / dpr}px`;
            overlay.style.height = `${result.canvas.height / dpr}px`;
          }
        }
      } catch (e) {
        if (cancelled) return;
        console.error('[Editor] Render failed:', e);
        setError(actionErrorMessage('Couldn\'t display this page', e));
      }
      setIsRendering(false);
    }

    render();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, currentPage, scale, renderKey, makeUpright, drawPage]);

  // ── Draw overlay (caret, freehand paths) — NO boxes or highlights ──
  const drawOverlay = useCallback(() => {
    const overlay = overlayRef.current;
    const ctx = overlay?.getContext('2d');
    if (!overlay || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    if (!renderResult) return;

    const page = doc?.pages[currentPage];
    if (!page) return;
    const { mediaBox } = page;

    // ── Edit: white-out only the active line (HTML input shows typed text) ──
    // Match EditableLineBox placement: baseline-aligned. Keep descent small so
    // native path underlines under form labels stay visible on the canvas.
    if (editingLine && editAnchorLineRef.current) {
      const anchor = editAnchorLineRef.current;
      const bounds = getLineBounds(anchor);
      let maxFs = anchor.runs[0] ? visualFontSize(anchor.runs[0]) : anchor.fontSize;
      for (const run of anchor.runs) maxFs = Math.max(maxFs, visualFontSize(run));
      for (const ov of editStyleOverrides) {
        if (ov.fontSize != null) maxFs = Math.max(maxFs, ov.fontSize);
      }
      if (typingStyleRef.current.fontSize != null) {
        maxFs = Math.max(maxFs, typingStyleRef.current.fontSize);
      }
      if (editSel.end <= editSel.start && textFontSize > 0) {
        maxFs = Math.max(maxFs, textFontSize);
      }
      const fontSizeCss = maxFs * scale;
      const baseline = anchor.baseline;
      const ascent = fontSizeCss * 0.85;
      // Cover path-drawn underlines too — leaving them visible while the HTML
      // overlay clips CSS underlines made new glyphs look non-underlined.
      const hasUnderline = textUnderline || anchor.runs.some(r =>
        !!r.isUnderline || runHasPathUnderline(r, strokePaths),
      );
      const descent = fontSizeCss * (hasUnderline ? 0.45 : 0.25);

      ctx.save();
      ctx.scale(dpr, dpr);

      const leftPt = pdfToCanvas(
        bounds.x,
        baseline,
        scale, renderResult.pageHeight, mediaBox.x, mediaBox.y,
      );
      // Cover the original line being edited on canvas so it doesn't show behind
      // the HTML edit box. Never expand across other lines, emblems, or columns.
      const origWPdf = bounds.width;
      const textLen = (editText || '').length;
      const origLen = Math.max(1, (anchor.text || '').length);
      const growRatio = textLen > origLen ? textLen / origLen : 1;
      const coverWPdf = Math.max(origWPdf, Math.min(origWPdf * 2.5, origWPdf * growRatio));
      const growW = coverWPdf * scale;
      const rx = leftPt.cssX + editOffsetCss.x;
      const ry = leftPt.cssY - ascent + editOffsetCss.y;
      const rw = growW;
      const rh = ascent + descent;

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(rx - 0.5, ry - 0.5, rw + 1, rh + 1);

      // Path underlines only cover original glyph spans — extend a stroke under
      // underlined runs as the line grows so mid-line inserts stay underlined.
      if (hasUnderline) {
        let ulLeft = Infinity;
        let ulRight = -Infinity;
        for (const run of anchor.runs) {
          if (!(run.isUnderline || runHasPathUnderline(run, strokePaths))) continue;
          ulLeft = Math.min(ulLeft, run.x);
          ulRight = Math.max(ulRight, run.x + Math.max(run.width, maxFs * 0.5));
        }
        if (Number.isFinite(ulLeft) && ulRight > ulLeft) {
          const origLen = (initialRunTextRef.current || anchor.text || '').length;
          const grown = Math.max(0, (editText || '').length - origLen);
          const ulWPdf = (ulRight - ulLeft) + grown * maxFs * 0.55;
          const ulOrigin = pdfToCanvas(
            ulLeft,
            baseline,
            scale, renderResult.pageHeight, mediaBox.x, mediaBox.y,
          );
          const ulX = ulOrigin.cssX + editOffsetCss.x;
          const ulY = ulOrigin.cssY + editOffsetCss.y + fontSizeCss * 0.12;
          const canvasUlW = ulWPdf * scale;
          ctx.strokeStyle = textColor.startsWith('#') ? textColor : '#000000';
          ctx.lineWidth = Math.max(1, fontSizeCss * 0.06);
          ctx.beginPath();
          ctx.moveTo(ulX, ulY);
          ctx.lineTo(ulX + canvasUlW, ulY);
          ctx.stroke();
        }
      }

      ctx.restore();
    }

    // ── Display item bounding boxes — hide while typing so blue handles don't appear on words ──
    if ((activeTool === 'select' || activeTool === 'text') && displayItems.length > 0 && !editingLine) {
      ctx.save();
      ctx.scale(dpr, dpr);
      // Display items are in unrotated page space; turn the overlay the same
      // way the renderer turns the page so boxes line up on /Rotate pages
      // instead of streaking across them (BE-208).
      const pageRotate = ((doc.pages[currentPage].rotate % 360) + 360) % 360;
      const unrotatedHeight = pageRotate === 90 || pageRotate === 270 ? renderResult.pageWidth : renderResult.pageHeight;
      if (pageRotate === 90) {
        ctx.translate(renderResult.pageWidth * scale, 0);
        ctx.rotate(Math.PI / 2);
      } else if (pageRotate === 180) {
        ctx.translate(renderResult.pageWidth * scale, renderResult.pageHeight * scale);
        ctx.rotate(Math.PI);
      } else if (pageRotate === 270) {
        ctx.translate(0, renderResult.pageHeight * scale);
        ctx.rotate(-Math.PI / 2);
      }

      for (const item of displayItems) {
        const isImage = item.type === 'image';
        const isSelected = selectedDisplayItem === item;

        const topLeft = pdfToCanvas(
          item.x, item.y + item.height,
          scale, unrotatedHeight, mediaBox.x, mediaBox.y,
        );
        const bottomRight = pdfToCanvas(
          item.x + item.width, item.y,
          scale, unrotatedHeight, mediaBox.x, mediaBox.y,
        );

        const boxX = topLeft.cssX;
        const boxY = topLeft.cssY;
        const boxW = bottomRight.cssX - topLeft.cssX;
        const boxH = bottomRight.cssY - topLeft.cssY;

        if (boxW < 3 || boxH < 3) continue;

        if (isSelected) {
          ctx.strokeStyle = isImage ? '#3b82f6' : '#22c55e';
          ctx.lineWidth = 2;
          ctx.setLineDash([]);
          ctx.fillStyle = isImage ? 'rgba(59,130,246,0.06)' : 'rgba(34,197,94,0.06)';
          ctx.fillRect(boxX, boxY, boxW, boxH);
          ctx.strokeRect(boxX, boxY, boxW, boxH);

          const hs = 7;
          ctx.fillStyle = isImage ? '#3b82f6' : '#22c55e';
          const corners: [number, number][] = [
            [boxX, boxY], [boxX + boxW, boxY],
            [boxX, boxY + boxH], [boxX + boxW, boxY + boxH],
          ];
          for (const [cx, cy] of corners) {
            ctx.fillRect(cx - hs / 2, cy - hs / 2, hs, hs);
          }

          ctx.font = '600 11px Inter, system-ui, sans-serif';
          const label = isImage ? 'Image' : 'Drawing / Signature';
          const labelW = ctx.measureText(label).width;
          const badgePad = 6;
          const badgeH = 20;
          const badgeY2 = boxY - badgeH - 4;
          ctx.fillStyle = isImage ? '#3b82f6' : '#22c55e';
          ctx.beginPath();
          ctx.roundRect(boxX, badgeY2, labelW + badgePad * 2, badgeH, 4);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.fillText(label, boxX + badgePad, badgeY2 + 14);
        } else {
          ctx.strokeStyle = isImage ? 'rgba(59,130,246,0.4)' : 'rgba(34,197,94,0.3)';
          ctx.lineWidth = 1.5;
          ctx.setLineDash([5, 4]);
          ctx.strokeRect(boxX, boxY, boxW, boxH);
          ctx.setLineDash([]);
        }
      }

      ctx.restore();
    }

    // ── Table cell overlays (auto-detected grids) disabled for cleaner UI ──

    // ── Link annotation overlays (only after "Scan for links") ──
    if (
      linksHighlighted
      && (activeTool === 'text' || activeTool === 'select' || activeTool === 'addtext')
      && pageLinks.length > 0
      && !editingLine
    ) {
      ctx.save();
      ctx.scale(dpr, dpr);
      for (const link of pageLinks) {
        const topLeft = pdfToCanvas(
          link.rect.x, link.rect.y + link.rect.height,
          scale, renderResult.pageHeight, mediaBox.x, mediaBox.y,
        );
        const bottomRight = pdfToCanvas(
          link.rect.x + link.rect.width, link.rect.y,
          scale, renderResult.pageHeight, mediaBox.x, mediaBox.y,
        );
        const bx = Math.min(topLeft.cssX, bottomRight.cssX);
        const by = Math.min(topLeft.cssY, bottomRight.cssY);
        const bw = Math.abs(bottomRight.cssX - topLeft.cssX);
        const bh = Math.abs(bottomRight.cssY - topLeft.cssY);
        const active = selectedLink?.ref.toKey() === link.ref.toKey();
        ctx.strokeStyle = active ? '#52525b' : 'rgba(37, 99, 235, 0.9)';
        ctx.lineWidth = active ? 2 : 1.5;
        ctx.setLineDash(active ? [] : [4, 3]);
        ctx.fillStyle = active ? 'rgba(63, 63, 70, 0.28)' : 'rgba(37, 99, 235, 0.16)';
        // Rounded highlight for the active/hovered link
        const r = Math.min(6, bw / 2, bh / 2);
        ctx.beginPath();
        ctx.moveTo(bx + r, by);
        ctx.arcTo(bx + bw, by, bx + bw, by + bh, r);
        ctx.arcTo(bx + bw, by + bh, bx, by + bh, r);
        ctx.arcTo(bx, by + bh, bx, by, r);
        ctx.arcTo(bx, by, bx + bw, by, r);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
    }

    // ── Drawing paths / shapes ──
    if (drawnPaths.length > 0) {
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.lineJoin = 'round';
      for (const path of drawnPaths) {
        const kind = path.kind ?? 'freehand';
        if (kind !== 'freehand' && path.start && path.end) {
          ctx.globalCompositeOperation = 'source-over';
          ctx.globalAlpha = 1;
          ctx.strokeStyle = path.color;
          ctx.lineWidth = path.size;
          ctx.lineCap = 'round';
          const { start, end } = path;
          if (kind === 'line' || kind === 'arrow') {
            ctx.beginPath();
            ctx.moveTo(start.x, start.y);
            ctx.lineTo(end.x, end.y);
            ctx.stroke();
            if (kind === 'arrow') {
              const angle = Math.atan2(end.y - start.y, end.x - start.x);
              const head = Math.max(path.size * 4, 10);
              ctx.beginPath();
              ctx.moveTo(end.x, end.y);
              ctx.lineTo(end.x - head * Math.cos(angle - 0.4), end.y - head * Math.sin(angle - 0.4));
              ctx.moveTo(end.x, end.y);
              ctx.lineTo(end.x - head * Math.cos(angle + 0.4), end.y - head * Math.sin(angle + 0.4));
              ctx.stroke();
            }
          } else if (kind === 'rectangle') {
            ctx.strokeRect(
              Math.min(start.x, end.x),
              Math.min(start.y, end.y),
              Math.abs(end.x - start.x),
              Math.abs(end.y - start.y),
            );
          } else if (kind === 'ellipse') {
            const cx = (start.x + end.x) / 2;
            const cy = (start.y + end.y) / 2;
            const rx = Math.abs(end.x - start.x) / 2;
            const ry = Math.abs(end.y - start.y) / 2;
            ctx.beginPath();
            ctx.ellipse(cx, cy, Math.max(rx, 0.5), Math.max(ry, 0.5), 0, 0, Math.PI * 2);
            ctx.stroke();
          }
          continue;
        }

        if (path.points.length < 2) continue;

        ctx.beginPath();
        if (path.type === 'highlight') {
          ctx.globalCompositeOperation = 'multiply';
          ctx.globalAlpha = 0.35;
          ctx.lineCap = 'butt';
        } else {
          ctx.globalCompositeOperation = 'source-over';
          ctx.globalAlpha = 1.0;
          ctx.lineCap = 'round';
        }

        ctx.strokeStyle = path.color;
        ctx.lineWidth = path.size;

        ctx.moveTo(path.points[0].x, path.points[0].y);
        for (let i = 1; i < path.points.length; i++) {
          ctx.lineTo(path.points[i].x, path.points[i].y);
        }
        ctx.stroke();
      }
      ctx.restore();
    }
  }, [editingLine, editText, caretPos, renderResult, doc, currentPage, scale, drawnPaths, activeTool, displayItems, selectedDisplayItem, editOffsetCss, editStyleOverrides, editSel, textFontSize, textUnderline, textColor, strokePaths, pageLinks, selectedLink, linksHighlighted, detectedTables, activeTableId]);

  // Re-draw overlay whenever edit state changes
  useEffect(() => { drawOverlay(); }, [drawOverlay]);

  // ── Caret blink timer ──
  useEffect(() => {
    if (editingLine) {
      caretVisibleRef.current = true;
      caretTimerRef.current = setInterval(() => {
        caretVisibleRef.current = !caretVisibleRef.current;
        drawOverlay();
      }, 530);
      return () => {
        if (caretTimerRef.current) clearInterval(caretTimerRef.current);
      };
    } else {
      caretVisibleRef.current = false;
      if (caretTimerRef.current) clearInterval(caretTimerRef.current);
    }
  }, [editingLine, drawOverlay]);

  // ── Focus hidden input when entering edit mode (don't collapse selection on caret moves)
  useEffect(() => {
    if (editingLine && hiddenInputRef.current) {
      if (blurTimeoutRef.current) {
        clearTimeout(blurTimeoutRef.current);
        blurTimeoutRef.current = null;
      }
      hiddenInputRef.current.focus({ preventScroll: true });
      const pos = caretPos;
      const sel = editSelRef.current;
      if (sel.end > sel.start) {
        hiddenInputRef.current.setSelectionRange(sel.start, sel.end);
      } else {
        hiddenInputRef.current.setSelectionRange(pos, pos);
      }
    }
    // Only re-focus when the edit session starts, not on every caret tick
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingLine]);

  // ── Begin an edit session with frozen line anchor + undo snapshot ──
  const beginEditSession = useCallback((line: TextLine, caretAt?: number) => {
    initialRunTextRef.current = line.text;
    setEditAnchorLine({
      ...line,
      runs: line.runs.map(r => ({
        ...r,
        glyphs: r.glyphs.map(g => ({ ...g, tRm: { ...g.tRm } })),
        sourceInstructionIndices: r.sourceInstructionIndices
          ? [...r.sourceInstructionIndices]
          : undefined,
      })),
      segments: line.segments.map(s => ({ ...s, run: s.run })),
    });
    editingBlockIdRef.current = line.id;
    pendingStylesRef.current = [];
    typingStyleRef.current = {};
    setEditStyleOverrides([]);
    setEditOffsetCss({ x: 0, y: 0 });
    setSelectedDisplayItem(null);
    setActiveTool('text');
    setSelectedLine(line);
    setEditingLine(line);
    // Highlight parent table when editing a cell
    {
      let tableId: string | null = null;
      for (const table of detectedTables) {
        if (table.cells.some(c => c.line.id === line.id || c.line.text === line.text && Math.abs(c.line.baseline - line.baseline) < 2)) {
          tableId = table.id;
          break;
        }
      }
      setActiveTableId(tableId);
    }
    setEditText(line.text);
    editTextRef.current = line.text;
    const caret = caretAt ?? line.text.length;
    setCaretPos(caret);
    editSelRef.current = { start: caret, end: caret };
    setEditSel({ start: caret, end: caret });

    // Sync sidebar + typing style from the character left of the caret
    {
      const seeded = resolveTypingStyleFromCaret(
        line,
        caret,
        renderResult?.fonts,
        strokePaths,
        [],
      );
      typingStyleRef.current = seeded;
      if (seeded.fontSize != null) setTextFontSize(seeded.fontSize);
      if (seeded.bold != null) setTextBold(seeded.bold);
      if (seeded.italic != null) setTextItalic(seeded.italic);
      if (seeded.underline != null) setTextUnderline(seeded.underline);
      if (seeded.color) setTextColor(seeded.color);
      const seg = segmentAtIndex(line, caret > 0 ? caret - 1 : 0) ?? line.segments[0];
      if (seg) {
        const fd = renderResult?.fonts.get(seg.run.fontName);
        setTextFontFamily(getDisplayFontFamily(seg.run.fontName, fd));
      }
    }

    if (doc && engineRef.current) {
      const page = doc.pages[currentPage];
      const contentBytes = engineRef.current.getPageContentBytes(page, doc.objects);
      undoSnapshotRef.current = {
        pageIndex: currentPage,
        contentBytes: new Uint8Array(contentBytes),
      };
    }
  }, [doc, currentPage, setEditingLine, renderResult, strokePaths, detectedTables]);

  /** Most common colour around a line on the rendered page (the paper of a scan). */
  const paperColorAround = useCallback((line: TextLine): [number, number, number] => {
    const canvas = pdfCanvasRef.current;
    const page = doc?.pages[currentPage];
    const g = canvas?.getContext('2d');
    if (!canvas || !page || !g || !renderResult) return [1, 1, 1];
    const k = canvas.height / renderResult.pageHeight;
    const x = Math.max(0, Math.floor((line.x - page.mediaBox.x - line.fontSize * 0.3) * k));
    const y = Math.max(0, Math.floor((renderResult.pageHeight - (line.baseline - page.mediaBox.y) - line.fontSize) * k));
    const w = Math.min(canvas.width - x, Math.ceil((line.width + line.fontSize * 0.6) * k));
    const h = Math.min(canvas.height - y, Math.ceil(line.fontSize * 1.4 * k));
    if (w <= 0 || h <= 0) return [1, 1, 1];
    const { data } = g.getImageData(x, y, w, h);
    const counts = new Map<number, number>();
    let best = 0xffffff;
    let most = 0;
    for (let i = 0; i < data.length; i += 4) {
      const key = ((data[i] & 0xfc) << 16) | ((data[i + 1] & 0xfc) << 8) | (data[i + 2] & 0xfc);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      if (n > most) { most = n; best = key; }
    }
    const channel = (v: number) => Math.min(1, ((v & 0xff) + 2) / 255);
    return [channel(best >> 16), channel(best >> 8), channel(best)];
  }, [doc, currentPage, renderResult]);

  // ── Text edit submit — surgical in-place line edit (preserve positions) ──
  const saveLineEdit = useCallback(async (closeEdit: boolean = true) => {
    if (!editingLine || !doc || !engineRef.current) return;
    if (blurTimeoutRef.current) {
      clearTimeout(blurTimeoutRef.current);
      blurTimeoutRef.current = null;
    }

    const textChanged = editText !== initialRunTextRef.current;
    const pdfDx = editOffsetCss.x / scale;
    const pdfDy = -editOffsetCss.y / scale; // CSS down is PDF down in screen, PDF y up
    const moved = Math.abs(pdfDx) > 0.5 || Math.abs(pdfDy) > 0.5;
    const pendingStyles = pendingStylesRef.current;
    const hasPendingStyles = pendingStyles.length > 0;

    if (!textChanged && !moved && !hasPendingStyles) {
      setEditAnchorLine(null);
      undoSnapshotRef.current = null;
      editingBlockIdRef.current = null;
      pendingStylesRef.current = [];
      typingStyleRef.current = {};
      setEditStyleOverrides([]);
      setEditOffsetCss({ x: 0, y: 0 });
      if (closeEdit) {
        setEditingLine(null);
        setSelectedLine(null);
      }
      return;
    }

    try {
      setIsSaving(true);
      const engine = engineRef.current;
      const page = doc.pages[currentPage];
      const targetLine = editAnchorLineRef.current ?? editingLine;
      const snapshot = undoSnapshotRef.current;
      /** The engine laid out the whole line: no spacing fix-ups needed after it. */
      let rebuilt = false;
      let bytes = snapshot?.pageIndex === currentPage
        ? new Uint8Array(snapshot.contentBytes)
        : engine.getPageContentBytes(page, doc.objects);

      const fontSizeOverrides = pendingStyles
        .filter(p => p.patch.fontSize != null && p.end > p.start)
        .map(p => ({
          start: p.start,
          end: p.end,
          fontSize: p.patch.fontSize as number,
        }));

      if (textChanged) {
        const commitText = editTextRef.current || editText;
        const caretAfter = editSelRef.current.end;
        // Do NOT collapse multi-spaces on commit — live overlay gaps were real
        // inserts, and smashing them made spaces vanish on click-away.
        await Promise.all([...new Set(targetLine.runs.map(r => r.fontName))].map(name => {
          const font = renderResult?.fonts.get(name);
          return engine.loadFallbackFonts(font, resolveRunStyleFlags(name, font), commitText);
        }));
        const editResult = engine.applyLineTextEdit(
          bytes,
          page,
          doc.objects,
          targetLine,
          commitText,
          renderResult?.documentFlow,
          {
            oldText: initialRunTextRef.current || targetLine.text,
            caretAfter,
            skipResidualCorrection: pendingStyles.some(p => p.patch.fontSize != null),
            fontSizeOverrides: fontSizeOverrides.length > 0 ? fontSizeOverrides : undefined,
            coverColor: targetLine.runs.some(r => r.invisible) ? paperColorAround(targetLine) : undefined,
          },
        );

        // The document's fonts can't carry colour emoji, and the fallback
        // font has none either, so say so instead of dropping them silently.
        const originalText = initialRunTextRef.current || targetLine.text;
        if (engine.hasEmoji(commitText) && engine.countEmoji(commitText) > engine.countEmoji(originalText)) {
          setError('Emoji can\'t be embedded in this PDF\'s fonts, so they won\'t appear in the downloaded file.');
        }
        // Same for other scripts the edited font lacks: the Helvetica fallback
        // has no Devanagari etc., so the edit writes '?' — say so.
        const unsupported = unsupportedStandardFontChars(
          editResult.missingCharCodes.map(cp => String.fromCodePoint(cp)).join(''),
        ).filter(ch => !engine.hasEmoji(ch));
        if (unsupported.length > 0) setError(unsupportedCharsWarning(unsupported));
        if (editResult.needsFontAugmentation) {
          try {
            const missing = String.fromCharCode(
              ...editResult.missingCharCodes.filter(c => c < 0x10000),
            );
            engine.augmentFontsForMissingGlyphs(doc, currentPage, missing);
          } catch (augErr) {
            console.warn('[Editor] Font augmentation failed:', augErr);
          }
        }
        bytes = editResult.newContentBytes;
        rebuilt = editResult.rebuilt === true;
      }

      if (moved) {
        const shifts = targetLine.runs.map(run => ({ run, dx: pdfDx, dy: pdfDy }));
        bytes = engine.applyRunPositionShifts(bytes, shifts);
      }

      await engine.updatePageContent(page.contentRefs, bytes, doc.objects);

      if (hasPendingStyles) {
        const commitText = editTextRef.current || editText;
        // Merge adjacent identical patches so we don't split the same run repeatedly
        const raw = [...pendingStyles]
          .filter(p => p.end > p.start)
          .sort((a, b) => a.start - b.start || a.end - b.end);
        let queued: typeof raw = [];
        for (const item of raw) {
          const prev = queued[queued.length - 1];
          const samePatch = prev && JSON.stringify(prev.patch) === JSON.stringify(item.patch);
          if (samePatch && prev.end >= item.start) {
            prev.end = Math.max(prev.end, item.end);
          } else if (prev && prev.start === item.start && prev.end === item.end) {
            // Bold and a colour on the same words go in together: bold alone could
            // move the last word to the next line, out of the colour's reach.
            prev.patch = { ...prev.patch, ...item.patch };
          } else {
            queued.push({ ...item, patch: { ...item.patch } });
          }
        }
        // Bridge fontSize-only holes left by spaces (not committed as fontSize)
        queued = coalesceFontSizePatches(queued, commitText);
        queued = expandFontSizePatchesThroughSpaces(queued, commitText);
        pendingStylesRef.current = [];
        // Re-interpret so selection ranges map onto the updated line text/runs
        let styleLine: TextLine = targetLine;
        const normalizeDashes = (t: string) => t.replace(/[\u2013\u2014\u2212]/g, '-');
        const commitNorm = normalizeDashes(commitText);
        const refreshStyleLine = () => {
          try {
            const freshBytes = engine.getPageContentBytes(page, doc.objects);
            const interpreted = engine.interpretPage(freshBytes, page, doc.objects);
            const flow = engine.buildDocumentFlow(interpreted.textRuns);
            styleLine =
              flow.lines.find((l: TextLine) => l.text === commitText) ??
              flow.lines.find((l: TextLine) => normalizeDashes(l.text) === commitNorm) ??
              findMatchingFlowLine(targetLine, flow.lines) ??
              styleLine;
          } catch (reErr) {
            console.warn('[Editor] Re-interpret for styles failed:', reErr);
          }
        };
        refreshStyleLine();

        // Path underlines don't move when text grows — expand insert-only
        // underline patches to the full destination run so the stroke covers
        // the whole title after commit.
        for (const item of queued) {
          if (item.patch.underline !== true) continue;
          const onlyUl = Object.keys(item.patch).every(
            k => k === 'underline' || (item.patch as Record<string, unknown>)[k] == null,
          );
          if (!onlyUl) continue;
          for (const seg of styleLine.segments) {
            if (item.end > seg.startIndex && item.start < seg.endIndex) {
              item.start = Math.min(item.start, seg.startIndex);
              item.end = Math.max(item.end, seg.endIndex);
            }
          }
        }

        // Batched fontSize trailing only (no post-style residual). Residual after
        // Tf splits re-chained widths and shoved trailers; batched growth tracks
        // selection enlarge only.
        // Skip when text-edit already reserved large-font width via fontSizeOverrides
        // — stacking both invents a river after the enlarged insert.
        if (textChanged && (rebuilt || fontSizeOverrides.length === 0)) {
          const fsRanges = queued
            .filter(q => q.patch.fontSize != null)
            .map(q => ({
              start: Math.max(0, Math.min(q.start, styleLine.text.length)),
              end: Math.max(0, Math.min(q.end, styleLine.text.length)),
              fontSize: q.patch.fontSize as number,
            }))
            .filter(r => r.end > r.start);
          if (fsRanges.length > 0) {
            const batched = engine.collectBatchedFontSizeTrailingShifts(styleLine, fsRanges);
            if (batched.shifts.length > 0) {
              let styleBytes = engine.getPageContentBytes(page, doc.objects);
              styleBytes = engine.applyRunPositionShifts(
                styleBytes,
                batched.shifts,
                styleLine.runs,
              );
              await engine.updatePageContent(page.contentRefs, styleBytes, doc.objects);
            }
          }
        }

        for (let qi = 0; qi < queued.length; qi++) {
          const item = queued[qi];
          const style: Record<string, unknown> = {};
          if (item.patch.fontSize != null) style.fontSize = item.patch.fontSize;
          if (item.patch.fontFamily != null) style.fontFamily = item.patch.fontFamily;
          if (item.patch.color != null) style.color = hexToRGB(item.patch.color);
          if (item.patch.bold != null) style.bold = item.patch.bold;
          if (item.patch.italic != null) style.italic = item.patch.italic;
          if (item.patch.underline != null) style.underline = item.patch.underline;
          if (item.patch.align != null) style.align = item.patch.align;
          if (Object.keys(style).length === 0) continue;
          // Clamp to the committed line length
          const start = Math.max(0, Math.min(item.start, styleLine.text.length));
          const end = Math.max(start, Math.min(item.end, styleLine.text.length));
          if (end <= start) continue;
          await engine.applyStyleToSelectionOnPage(
            doc,
            currentPage,
            styleLine,
            start,
            end,
            style,
            textChanged ? { skipTrailingFontSizeShifts: true } : undefined,
          );
          // Splits invalidate sourceInstructionIndices — refresh before next patch
          if (qi < queued.length - 1) refreshStyleLine();
        }
      } else if (textChanged && !rebuilt) {
        // No pending styles — pack measured gaps after the text rewrite only.
        // Skip when spaces were inserted: TJ space advances inflate measured
        // widths and residual packing then pulls trailers left, collapsing
        // live gaps and truncating the line.
        const commitText = editTextRef.current || editText;
        const oldTextForPack = initialRunTextRef.current || targetLine.text;
        const packDeltaSpaces =
          (commitText.match(/\s/g) || []).length - (oldTextForPack.match(/\s/g) || []).length;
        if (packDeltaSpaces <= 0) {
          try {
            const packBytes = engine.getPageContentBytes(page, doc.objects);
            const interpreted = engine.interpretPage(packBytes, page, doc.objects);
            const flow = engine.buildDocumentFlow(interpreted.textRuns);
            const normalizeDashes = (t: string) => t.replace(/[\u2013\u2014\u2212]/g, '-');
            const commitNorm = normalizeDashes(commitText);
            const packLine =
              flow.lines.find((l: TextLine) => l.text === commitText) ??
              flow.lines.find((l: TextLine) => normalizeDashes(l.text) === commitNorm) ??
              findMatchingFlowLine(targetLine, flow.lines) ??
              null;
            if (packLine && packLine.segments.length > 1) {
              const packed = engine.correctLineResidualGaps(
                packBytes, page, doc.objects, packLine,
                { gapSourceLine: targetLine },
              );
              if (packed.corrections.length > 0) {
                await engine.updatePageContent(page.contentRefs, packed.bytes, doc.objects);
              }
            }
          } catch (packErr) {
            console.warn('[Editor] Post-text residual pack failed:', packErr);
          }
        }
      }


      pushEditorHistory('text-edit');
      setEditAnchorLine(null);
      undoSnapshotRef.current = null;
      editingBlockIdRef.current = null;
      pendingStylesRef.current = [];
      typingStyleRef.current = {};
      setEditStyleOverrides([]);
      setEditOffsetCss({ x: 0, y: 0 });
      setIsDirty(true);
      if (closeEdit) {
        setEditingLine(null);
        setSelectedLine(null);
      }
      setRenderKey(k => k + 1);
    } catch (e) {
      console.error('[Editor] Edit failed:', e);
      setError(actionErrorMessage('Couldn\'t save that edit', e));
    } finally {
      setIsSaving(false);
    }
  }, [editingLine, editText, editOffsetCss, scale, doc, currentPage, setEditingLine, renderResult, pushEditorHistory, paperColorAround]);

  const saveLineEditRef = useRef(saveLineEdit);
  useEffect(() => { saveLineEditRef.current = saveLineEdit; }, [saveLineEdit]);
  const lineSaveRef = useRef<{ line: TextLine; done: Promise<void> } | null>(null);

  /** Save the open line edit; joins a save of the same line that is already running. */
  const handleEditSubmit = useCallback(async (closeEdit: boolean = true): Promise<void> => {
    const running = lineSaveRef.current;
    if (running) {
      await running.done;
      if (!editingLineRef.current || editingLineRef.current === running.line) return;
    }
    const line = editingLineRef.current;
    if (!line) return;
    const save = { line, done: saveLineEditRef.current(closeEdit) };
    lineSaveRef.current = save;
    try {
      await save.done;
    } finally {
      if (lineSaveRef.current === save) lineSaveRef.current = null;
    }
  }, []);

  /** Give the paragraph being edited another width: its words wrap anew, in the same letters. */
  const widenParagraph = useCallback(async (points: number) => {
    const engine = engineRef.current;
    const line = editingLineRef.current;
    if (!engine || !doc || !line) return;
    const page = doc.pages[currentPage];
    await handleEditSubmit(true);
    try {
      const bytes = engine.getPageContentBytes(page, doc.objects);
      const flow = engine.buildDocumentFlow(engine.interpretPage(bytes, page, doc.objects).textRuns);
      const now = flow.lines.find((l: TextLine) => Math.abs(l.baseline - line.baseline) < 1.5 && Math.abs(l.x - line.x) < 3);
      const result = now && engine.rebuildParagraph(bytes, page, doc.objects, engine.paragraphLines(bytes, page, doc.objects, now), { widen: points });
      if (!result?.bytes) {
        setError(result ? 'There is no free space below for the extra lines. Make it a little wider.' : 'The width of this text can\'t be changed.');
        return;
      }
      await engine.updatePageContent(page.contentRefs, result.bytes, doc.objects);
      pushEditorHistory('text-width');
      setIsDirty(true);
      setRenderKey(k => k + 1);
    } catch (e) {
      console.error('[Editor] Changing the width failed:', e);
      setError(actionErrorMessage('Couldn\'t change the width', e));
    }
  }, [doc, currentPage, handleEditSubmit, pushEditorHistory]);

  /** Text typed into a form field becomes one undo step when the field is left. */
  const commitFormEdit = useCallback(() => {
    if (!formEditPendingRef.current) return;
    formEditPendingRef.current = false;
    setFormEditPending(false);
    pushEditorHistory('form-field');
  }, [pushEditorHistory]);

  /**
   * Finish whatever is still being typed. A line edit is saved a moment after
   * the field loses focus, so anything that reads or replaces the document
   * (download, undo, changing page) has to wait for it.
   */
  const settleEdits = useCallback(async () => {
    if (blurTimeoutRef.current) {
      clearTimeout(blurTimeoutRef.current);
      blurTimeoutRef.current = null;
    }
    commitFormEdit();
    await handleEditSubmit(true);
    await committingPromiseRef.current;
  }, [handleEditSubmit, commitFormEdit]);

  // ── Edit cancel — discard overlay only; PDF untouched until commit ──
  const handleEditCancel = useCallback(async () => {
    if (blurTimeoutRef.current) {
      clearTimeout(blurTimeoutRef.current);
      blurTimeoutRef.current = null;
    }
    setEditAnchorLine(null);
    undoSnapshotRef.current = null;
    editingBlockIdRef.current = null;
    pendingStylesRef.current = [];
    typingStyleRef.current = {};
    setEditStyleOverrides([]);
    setEditOffsetCss({ x: 0, y: 0 });
    setEditingLine(null);
    setSelectedLine(null);
    setEditText('');
    setCaretPos(0);
  }, [setEditingLine]);

  // ── Undo ──
  const handleUndo = useCallback(async () => {
    if (!doc || !engineRef.current) return;
    await settleEdits();
    const entries = historyRef.current.undoStep();
    if (!entries) return;
    try {
      for (const entry of entries) await applyHistoryEntry(entry);
    } catch (e) {
      console.error('[Editor] Undo failed:', e);
    }
  }, [settleEdits, doc, applyHistoryEntry]);

  const handleRedo = useCallback(async () => {
    if (!doc || !engineRef.current) return;
    await settleEdits();
    const entries = historyRef.current.redoStep();
    if (!entries) return;
    try {
      for (const entry of entries) await applyHistoryEntry(entry);
    } catch (e) {
      console.error('[Editor] Redo failed:', e);
    }
  }, [settleEdits, doc, applyHistoryEntry]);

  const handleFormFieldSelect = useCallback((field: AcroFormWidget) => {
    setSelectedFormField(field);
    setFormFieldDraft(typeof field.value === 'string' ? field.value : '');
  }, []);

  /** Place active library signature into a PDF /FT Sig field (writes /AP). */
  const placeLibrarySignatureIntoField = useCallback(async (field: SignatureField) => {
    if (!doc) return;
    const lib = getSignatureLibrary();
    let entry = activeLibraryId ? lib.get(activeLibraryId) : null;
    if (!entry) {
      const list = lib.list();
      entry = list.find((e) => e.favorite) ?? list[0] ?? null;
    }
    if (!entry) {
      setSignatureCreateOpen(true);
      return;
    }
    try {
      await applySignatureFieldAppearanceAsync(doc, field.ref, {
        width: field.rect.width,
        height: field.rect.height,
        imageDataUrl: entry.imageDataUrl,
        typedName: entry.typedText || entry.name,
        date: new Date().toLocaleDateString(),
        backgroundColor: [1, 1, 1],
        borderWidth: 1,
        borderColor: [0.2, 0.25, 0.35],
      });
      // Also keep a visual overlay aligned to the field for immediate feedback
      const overlay = createVisualSignature({
        pageIndex: field.pageIndex,
        x: field.rect.x + field.rect.width / 2,
        y: field.rect.y + field.rect.height / 2,
        appearanceId: entry.id,
        appearanceType:
          entry.source === 'draw' ? 'drawn' : entry.source === 'typed' ? 'typed' : 'uploaded',
        width: field.rect.width,
        height: field.rect.height,
      });
      const withoutOverlapping = signaturesRef.current.filter(
        (s) =>
          !(
            s.pageIndex === field.pageIndex &&
            Math.abs(s.x - overlay.x) < 2 &&
            Math.abs(s.y - overlay.y) < 2
          ),
      );
      pushSignatureSnapshot([...withoutOverlapping, overlay], 'place-in-field');
      setPdfSignatureFields(detectSignatureFieldsOnPage(doc, currentPage));
      setSelectedPdfSigFieldId(field.id);
      setActiveLibraryId(entry.id);
      setIsDirty(true);
      setRenderKey((k) => k + 1);
    } catch (err) {
      console.error('[Editor] Place signature in field failed:', err);
      setError(actionErrorMessage('Couldn\'t place the signature', err));
    }
  }, [doc, activeLibraryId, currentPage, pushSignatureSnapshot]);

  const refreshCertificateIdentities = useCallback(() => {
    const mgr = getCertificateManager();
    setCertificateIdentities(mgr.list());
    setSelectedCertificateId(mgr.getSelected()?.id ?? null);
  }, []);

  useEffect(() => {
    const t = window.setTimeout(refreshCertificateIdentities, 80);
    return () => window.clearTimeout(t);
  }, [refreshCertificateIdentities]);

  const handleSelectCertificate = useCallback((id: string | null) => {
    getCertificateManager().select(id);
    setSelectedCertificateId(id);
  }, []);

  // The PDF document model is a mutable engine object: engine edits update it in
  // place and a re-render is requested through renderKey. Signing follows the
  // same contract (doc.rawBytes becomes the signed file), hence the exception.
  // eslint-disable-next-line react-hooks/immutability
  const handleCryptographicSign = useCallback(async () => {
    if (!doc) {
      setError('No document loaded.');
      return;
    }
    const mgr = getCertificateManager();
    if (selectedCertificateId) mgr.select(selectedCertificateId);
    const keyMat = mgr.getSelectedKey();
    const identity = mgr.getSelected();
    if (!keyMat?.privateKey) {
      setCertificateImportOpen(true);
      setError('Import a certificate with a private key to digitally sign.');
      return;
    }

    let field = pdfSignatureFields.find((f) => f.id === selectedPdfSigFieldId);
    if (!field) {
      const unsigned = pdfSignatureFields.find((f) => !f.signed);
      if (unsigned) {
        field = unsigned;
      } else {
        const placedSig = signaturesRef.current.find((s) => s.pageIndex === currentPage) ?? signaturesRef.current[0];
        // createSignatureFieldAtPoint centres the field on the point, and a
        // placed signature's x/y is its bottom-left corner, so pass its centre
        // and size to make the field cover the image exactly (BE-511).
        const px = placedSig ? placedSig.x + placedSig.width / 2 : 100;
        const py = placedSig ? placedSig.y + placedSig.height / 2 : 100;
        try {
          const created = createSignatureFieldAtPoint(doc, currentPage, px, py, {
            withPlaceholderAppearance: true,
            ...(placedSig ? { width: placedSig.width, height: placedSig.height } : {}),
          });
          const fieldsOnPage = detectSignatureFieldsOnPage(doc, currentPage);
          setPdfSignatureFields(fieldsOnPage);
          field = fieldsOnPage.find((f) => f.id === created.id);
        } catch (err) {
          console.error('[Editor] Auto-create sig field failed:', err);
        }
      }
    }

    if (!field) {
      setError('No valid signature field available for digital signing.');
      return;
    }
    if (field.signed) {
      setError('This field is already signed.');
      return;
    }

    setCryptoSignBusy(true);
    setError(null);
    try {
      const leafDer = mgr.getSelectedLeafDer() ?? undefined;
      const result = await signDocumentCryptographic(doc, field.ref, keyMat.privateKey, {
        reason: 'Document approval',
        name: identity?.leaf?.subject.commonName ?? identity?.label ?? 'Signer',
        hashAlgorithm: 'sha256',
        contentsSize: 8192,
        certificateDer: leafDer ?? undefined,
        appearanceText: identity?.leaf?.subject.commonName ?? identity?.label ?? 'Signed',
        enableTimestamp,
      });
      // eslint-disable-next-line react-hooks/immutability -- see note above handleCryptographicSign
      doc.rawBytes = result.bytes;
      setPdfSignatureFields(detectSignatureFieldsOnPage(doc, currentPage));
      pushSignatureSnapshot(
        lockSignaturesAfterSigning(signaturesRef.current, field.pageIndex),
        'lock-after-sign',
      );
      if (activeLibraryId) pushRecentSignatureId(activeLibraryId);
      setManagedSignatures(listManagedSignatures(doc));
      setRevisionEntries(buildRevisionViewer(doc).revisions);
      setLtvStatus(getLtvStatus(doc));
      setIsDirty(true);
      signedPristineRef.current = true;
      setRenderKey((k) => k + 1);
      if (result.timestampError) {
        console.warn('[Editor] Timestamp fallback:', result.timestampError);
      }
    } catch (err) {
      console.error('[Editor] Cryptographic sign failed:', err);
      setError(actionErrorMessage('Couldn\'t sign the document', err));
    } finally {
      setCryptoSignBusy(false);
    }
  }, [doc, selectedPdfSigFieldId, pdfSignatureFields, selectedCertificateId, currentPage, enableTimestamp, pushSignatureSnapshot, activeLibraryId]);

  const refreshMultiSigPanel = useCallback(() => {
    if (!doc) {
      setManagedSignatures([]);
      setRevisionEntries([]);
      setLtvStatus(null);
      return;
    }
    setManagedSignatures(listManagedSignatures(doc));
    setRevisionEntries(buildRevisionViewer(doc).revisions);
    setLtvStatus(getLtvStatus(doc));
  }, [doc]);

  // Refresh the multi-signature panel when the document or its signature
  // fields change (adjusted during render rather than in an effect).
  const [multiSigSource, setMultiSigSource] = useState({ doc, pdfSignatureFields });
  if (multiSigSource.doc !== doc || multiSigSource.pdfSignatureFields !== pdfSignatureFields) {
    setMultiSigSource({ doc, pdfSignatureFields });
    refreshMultiSigPanel();
  }

  // Keep the signature summary current: re-check after opening or signing,
  // instead of showing stale counts until Validate is clicked (BE-512).
  useEffect(() => {
    if (!doc || pdfSignatureFields.length === 0) return;
    let cancelled = false;
    validateDocumentSignatures(doc, { allowSelfSigned: true })
      .then((report) => {
        if (!cancelled) setValidationReport(report);
      })
      .catch(() => {
        /* the Validate button reports errors */
      });
    return () => {
      cancelled = true;
    };
  }, [doc, pdfSignatureFields]);

  const handleValidateSignatures = useCallback(async () => {
    if (!doc) return;
    setValidationBusy(true);
    try {
      const report = await validateDocumentSignatures(doc, { allowSelfSigned: true });
      setValidationReport(report);
      refreshMultiSigPanel();
    } catch (err) {
      setError(actionErrorMessage('Couldn\'t check the signatures', err));
    } finally {
      setValidationBusy(false);
    }
  }, [doc, refreshMultiSigPanel]);

  const handleEnableLtv = useCallback(() => {
    if (!doc) return;
    try {
      const wasPristine = signedPristineRef.current;
      enableLongTermValidation(doc);
      setLtvStatus(getLtvStatus(doc));
      setIsDirty(true);
      // DSS is appended as an incremental update, so a signed file stays intact.
      signedPristineRef.current = wasPristine;
      refreshMultiSigPanel();
    } catch (err) {
      setError(actionErrorMessage('Couldn\'t add long-term validation', err));
    }
  }, [doc, refreshMultiSigPanel]);

  const changeFormField = useCallback((field: AcroFormWidget, value: string) => {
    if (!doc || !engineRef.current || field.readOnly) return;
    const engine = engineRef.current;
    const isButton = field.fieldType === 'Btn';
    const next = isButton ? value === 'true' || value === 'Yes' || value === 'On' : value;
    if (isButton) engine.setButtonFieldValue(doc, field, next as boolean);
    else if (field.fieldType === 'Ch') engine.setChoiceFieldValue(doc, field, value);
    else engine.setFormFieldValue(doc, field, value);
    engine.recalculateForm(doc);
    // Read again: the same field elsewhere, the other radio buttons and any totals changed too.
    const fresh = engine.detectFormFieldsOnPage(doc, currentPage);
    setFormFieldDraft(isButton ? '' : value);
    setSelectedFormField(fresh.find(f => f.ref.toKey() === field.ref.toKey()) ?? { ...field, value: next });
    setFormFields(fresh);
    if (field.fieldType === 'Tx') {
      // One undo step for everything typed before leaving the field.
      formEditPendingRef.current = true;
      setFormEditPending(true);
    } else {
      pushEditorHistory('form-field');
    }
    // Redraw so the regenerated appearance (and radio siblings) show on the canvas.
    bumpRender();
  }, [doc, currentPage, bumpRender, pushEditorHistory]);

  const handleFormFieldChange = useCallback((value: string) => {
    if (selectedFormField) changeFormField(selectedFormField, value);
  }, [selectedFormField, changeFormField]);

  // ── Document-wide search ──
  // Derived from the document during render. Content edits mutate `doc` in
  // place, so `renderKey` (bumped on every edit) is what invalidates the scan.
  const searchResults = useMemo<SearchMatch[]>(() => {
    void renderKey;
    if (!doc || !findText.trim()) return [];

    const query = findText.trim();
    const matches: SearchMatch[] = [];

    for (let p = 0; p < doc.pages.length; p++) {
      const page = doc.pages[p];
      try {
        const bytes = getPageContentBytes(page, doc.objects);
        const interpreted = interpretPage(bytes, page, doc.objects);

        // Same matcher as Replace (findAndReplace), so the counter and the replaced
        // occurrence always agree; it also finds words split across text runs.
        for (const match of findTextMatches(interpreted.textRuns, query, caseSensitive)) {
          const box = textMatchBounds(match);
          matches.push({
            id: `m-${p}-${match.start}-${matches.length}`,
            pageIndex: p,
            pdfX: box.x,
            pdfY: box.y,
            pdfWidth: Math.max(box.width, 3),
            pdfHeight: box.height,
            matchedText: match.chain.text.substring(match.start, match.end),
            runText: match.chain.text,
          });
        }
      } catch (e) {
        console.warn(`[Search] Error on page ${p}:`, e);
      }
    }

    return matches;
  }, [findText, caseSensitive, doc, renderKey]);

  // When the results change, keep the active match in range and bring its page into view.
  const [seenSearchResults, setSeenSearchResults] = useState(searchResults);
  if (seenSearchResults !== searchResults) {
    setSeenSearchResults(searchResults);
    const nextIdx = activeMatchIndex >= 0 && activeMatchIndex < searchResults.length ? activeMatchIndex : 0;
    if (nextIdx !== activeMatchIndex) setActiveMatchIndex(nextIdx);
    const target = searchResults[nextIdx];
    if (target && target.pageIndex !== currentPage) setCurrentPage(target.pageIndex);
  }

  const handleNextMatch = useCallback(() => {
    if (searchResults.length === 0) return;
    const nextIdx = (activeMatchIndex + 1) % searchResults.length;
    setActiveMatchIndex(nextIdx);
    const targetPage = searchResults[nextIdx].pageIndex;
    if (targetPage !== currentPage) {
      setCurrentPage(targetPage);
    }
  }, [searchResults, activeMatchIndex, currentPage]);

  const handlePrevMatch = useCallback(() => {
    if (searchResults.length === 0) return;
    const prevIdx = (activeMatchIndex - 1 + searchResults.length) % searchResults.length;
    setActiveMatchIndex(prevIdx);
    const targetPage = searchResults[prevIdx].pageIndex;
    if (targetPage !== currentPage) {
      setCurrentPage(targetPage);
    }
  }, [searchResults, activeMatchIndex, currentPage]);

  const handleReplaceCurrent = useCallback(async () => {
    if (!doc || !engineRef.current || searchResults.length === 0 || !findText.trim()) return;
    const currentMatch = searchResults[activeMatchIndex];
    if (!currentMatch) return;

    setSearchBusy(true);
    try {
      const engine = engineRef.current;
      const page = doc.pages[currentMatch.pageIndex];
      const bytes = engine.getPageContentBytes(page, doc.objects);
      // Matches are listed page by page in reading order; find this one's index on its page.
      const occurrence = searchResults
        .slice(0, activeMatchIndex)
        .filter((m) => m.pageIndex === currentMatch.pageIndex).length;
      await engine.loadReplaceFonts(bytes, page, doc.objects, findText.trim(), replaceText, caseSensitive);
      const result = engine.findAndReplace(bytes, page, doc.objects, findText.trim(), replaceText, caseSensitive, occurrence);
      const unshowable = missingGlyphsMessage(replaceText, result.missingCharCodes);
      if (unshowable) {
        setError(unshowable);
        return;
      }
      if (result.newContentBytes && result.newContentBytes !== bytes) {
        ensureHistoryBaseline(currentMatch.pageIndex);
        await engine.updatePageContent(page.contentRefs, result.newContentBytes, doc.objects);
        pushEditorHistory('replace', undefined, currentMatch.pageIndex);
        setIsDirty(true);
        setRenderKey(k => k + 1);
      }
    } catch (err) {
      console.error('[Search] Replace current error:', err);
    } finally {
      setSearchBusy(false);
    }
  }, [doc, searchResults, activeMatchIndex, findText, replaceText, caseSensitive, ensureHistoryBaseline, pushEditorHistory]);

  const handleReplaceAll = useCallback(async () => {
    if (!doc || !engineRef.current || !findText.trim()) return;
    setSearchBusy(true);
    try {
      const engine = engineRef.current;
      // Work out every page's replacement first, then record the batch so a
      // single Undo reverts all pages at once (BE-203).
      const changes: { pageIndex: number; bytes: Uint8Array }[] = [];
      const missing: number[] = [];
      for (let p = 0; p < doc.pages.length; p++) {
        await makeUpright(doc, p);
        const page = doc.pages[p];
        const bytes = engine.getPageContentBytes(page, doc.objects);
        await engine.loadReplaceFonts(bytes, page, doc.objects, findText.trim(), replaceText, caseSensitive);
        const result = engine.findAndReplace(bytes, page, doc.objects, findText.trim(), replaceText, caseSensitive);
        missing.push(...result.missingCharCodes);
        if (result.newContentBytes && result.newContentBytes !== bytes) {
          changes.push({ pageIndex: p, bytes: result.newContentBytes });
        }
      }
      // All or nothing: don't replace on some pages and leave "?" boxes on others.
      const unshowable = missingGlyphsMessage(replaceText, missing);
      if (unshowable) {
        setError(unshowable);
        return;
      }
      for (const { pageIndex } of changes) {
        if (!historyRef.current.hasPage(pageIndex)) pushEditorHistory('baseline', undefined, pageIndex);
      }
      const batchId = `replace-all-${Date.now()}`;
      for (const { pageIndex, bytes } of changes) {
        await engine.updatePageContent(doc.pages[pageIndex].contentRefs, bytes, doc.objects);
        pushEditorHistory('replace-all', undefined, pageIndex, batchId);
      }
      const replacedCount = changes.length;
      if (replacedCount > 0) {
        setIsDirty(true);
        setRenderKey(k => k + 1);
      }
    } catch (err) {
      console.error('[Search] Replace all error:', err);
    } finally {
      setSearchBusy(false);
    }
  }, [doc, findText, replaceText, caseSensitive, pushEditorHistory, makeUpright]);

  const handleRecognizeText = useCallback(async () => {
    if (!doc || !engineRef.current) return;
    try {
      setIsSaving(true);
      setError(null);
      const { createDefaultOcrAdapter, canvasToImageData, mapOcrWordsToPdf } = await import('@/lib/ocr/adapter');
      const adapter = createDefaultOcrAdapter();
      const page = doc.pages[currentPage];
      // Draw the page at about 200 dpi: on-screen zoom is too coarse to read well.
      const { canvas, pageWidth, pageHeight } = await engineRef.current.renderPage(doc, currentPage, {
        scale: Math.min(3, 3200 / Math.max(page.mediaBox.width, page.mediaBox.height)),
        renderText: true, renderPaths: true, renderImages: true,
      });
      let words: Awaited<ReturnType<typeof adapter.recognize>>;
      try {
        words = await adapter.recognize(canvasToImageData(canvas));
      } finally {
        await adapter.terminate?.();
      }
      const mapped = mapOcrWordsToPdf(words, pageHeight, canvas.width / pageWidth, page.mediaBox.y, 1, page.mediaBox.x);
      if (mapped.length > 0) {
        await loadTextBoxFonts(mapped.map(w => w.text).join(' '), {});
        await engineRef.current.insertInvisibleTextLayer(doc, currentPage, mapped);
        pushEditorHistory('recognize-text');
        setIsDirty(true);
        setRenderKey(k => k + 1);
        setError(null);
        // Brief success via status — reuse error toast style as info
        console.log(`[OCR] Inserted ${mapped.length} words as invisible text`);
      } else {
        setError('No text was found on this page. Try a clearer scan.');
      }
    } catch (e) {
      setError(actionErrorMessage('Couldn\'t recognize text on this page', e));
    } finally {
      setIsSaving(false);
    }
  }, [doc, currentPage, pushEditorHistory, setIsDirty]);

  const handleFlattenForms = useCallback(async () => {
    if (!doc || !engineRef.current || formFields.length === 0) return;
    try {
      setIsSaving(true);
      const engine = engineRef.current;
      await engine.flattenFormFieldsOnPage(doc, currentPage, formFields);
      pushEditorHistory('flatten-forms');
      // Without this, a download right after flattening returned the original file.
      setIsDirty(true);
      setFormFields([]);
      setSelectedFormField(null);
      setFormFieldDraft('');
      setRenderKey(k => k + 1);
    } catch (e) {
      console.error('[Editor] Flatten forms failed:', e);
      setError(actionErrorMessage('Couldn\'t flatten the form', e));
    } finally {
      setIsSaving(false);
    }
  }, [doc, currentPage, formFields, pushEditorHistory, setIsDirty]);

  const duplicateLine = useCallback(async (line: TextLine) => {
    if (!doc || !engineRef.current) return;
    try {
      setIsSaving(true);
      const engine = engineRef.current;
      const page = doc.pages[currentPage];
      const bytes = engine.getPageContentBytes(page, doc.objects);
      const next = engine.duplicateLineBelow(bytes, line);
      await engine.updatePageContent(page.contentRefs, next, doc.objects);
      pushEditorHistory('duplicate-line');
      setIsDirty(true);
      setRenderKey(k => k + 1);
    } catch (e) {
      console.error('[Editor] Duplicate line failed:', e);
      setError(actionErrorMessage('Couldn\'t duplicate the line', e));
    } finally {
      setIsSaving(false);
    }
  }, [doc, currentPage, pushEditorHistory]);

  const handleDuplicateLineBelow = useCallback(async () => {
    const line = editAnchorLineRef.current ?? selectedLine ?? editingLine;
    if (!doc || !engineRef.current || !line) return;
    if (editingLine) {
      // Commit (and close) the edit first, then duplicate the line as it is
      // in the committed content: the anchor's instruction indices point at
      // the pre-edit stream, so copying it directly put the original text
      // over the edited line. Waiting for a re-render instead never fired
      // when the edit was left open or nothing had changed.
      const anchor = { baseline: line.baseline, x: line.x };
      await handleEditSubmit(true);
      const engine = engineRef.current;
      const page = doc.pages[currentPage];
      const bytes = engine.getPageContentBytes(page, doc.objects);
      const lines = engine.buildDocumentFlow(engine.interpretPage(bytes, page, doc.objects).textRuns).lines;
      const fresh = lines.find((l: TextLine) =>
        Math.abs(l.baseline - anchor.baseline) < 2 && Math.abs(l.x - anchor.x) < 4,
      );
      if (fresh) await duplicateLine(fresh);
      return;
    }
    await duplicateLine(line);
  }, [doc, currentPage, selectedLine, editingLine, handleEditSubmit, duplicateLine]);

  // Resolve table cell for the current selection (for sidebar actions)
  const selectedTableCell = (() => {
    const line = selectedLine ?? editingLine;
    if (!line) return null;
    for (const table of detectedTables) {
      for (const cell of table.cells) {
        if (
          Math.abs(cell.line.baseline - line.baseline) < 3 &&
          Math.abs(cell.line.x - line.x) < 8
        ) {
          return { table, cell };
        }
      }
    }
    return null;
  })();

  const handleAddTableRow = useCallback(async () => {
    if (!doc || !engineRef.current || !selectedTableCell) return;
    try {
      if (editingLine) await handleEditSubmit(false);
      setIsSaving(true);
      const { table, cell } = selectedTableCell;
      const rowLines = engineRef.current.getTableRowLines(table, cell.row);
      const page = doc.pages[currentPage];
      const bytes = engineRef.current.getPageContentBytes(page, doc.objects);
      // Everything below the row moves down, like inserting a row in a word
      // processor, so the new row doesn't overlap the next one.
      const rowBaseline = Math.min(...rowLines.map(l => l.baseline));
      const linesBelow = (renderResult?.textLines ?? []).filter(l => l.baseline < rowBaseline - 1);
      const pitch = table.rowBaselines.length > 1
        ? Math.abs(table.rowBaselines[0] - table.rowBaselines[table.rowBaselines.length - 1]) / (table.rowBaselines.length - 1)
        : undefined;
      const next = engineRef.current.duplicateTableRowBelow(bytes, rowLines, linesBelow, pitch);
      await engineRef.current.updatePageContent(page.contentRefs, next, doc.objects);
      pushEditorHistory('table-add-row');
      setIsDirty(true);
      setRenderKey(k => k + 1);
    } catch (e) {
      console.error('[Editor] Add table row failed:', e);
      setError(actionErrorMessage('Couldn\'t add a row', e));
    } finally {
      setIsSaving(false);
    }
  }, [doc, currentPage, selectedTableCell, editingLine, handleEditSubmit, pushEditorHistory, renderResult]);

  const handleAddTableColumn = useCallback(async () => {
    if (!doc || !engineRef.current || !selectedTableCell) return;
    try {
      if (editingLine) await handleEditSubmit(false);
      setIsSaving(true);
      const { table } = selectedTableCell;
      const rows: TextLine[][] = [];
      for (let r = 0; r < table.rows; r++) {
        rows.push(engineRef.current.getTableRowLines(table, r));
      }
      const page = doc.pages[currentPage];
      const bytes = engineRef.current.getPageContentBytes(page, doc.objects);
      const next = engineRef.current.insertTableColumnRight(bytes, rows, page, doc.objects);
      await engineRef.current.updatePageContent(page.contentRefs, next, doc.objects);
      pushEditorHistory('table-add-column');
      setIsDirty(true);
      setRenderKey(k => k + 1);
    } catch (e) {
      console.error('[Editor] Add table column failed:', e);
      setError(actionErrorMessage('Couldn\'t add a column', e));
    } finally {
      setIsSaving(false);
    }
  }, [doc, currentPage, selectedTableCell, editingLine, handleEditSubmit, pushEditorHistory]);

  // ── Global keyboard shortcuts for undo/redo (skip while editing text) ──
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inTextEdit =
        !!editingLineRef.current ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'INPUT' ||
        target?.isContentEditable;
      if (inTextEdit) return; // native undo for typing; document undo when not editing
      // Shift turns 'z' into 'Z' on most keyboards, so compare case-insensitively.
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && key === 'z' && !e.shiftKey) {
        e.preventDefault();
        void handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && (key === 'y' || (key === 'z' && e.shiftKey))) {
        e.preventDefault();
        void handleRedo();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [handleUndo, handleRedo]);

  const resolveLinkDisplay = useCallback((link: import('@/engine').PageLinkInfo) => {
    const lines = renderResult?.textLines ?? [];
    if (!lines.length) return { text: '', line: null as TextLine | null, start: 0, end: 0 };
    const cx = link.rect.x + link.rect.width / 2;
    const cy = link.rect.y + link.rect.height / 2;
    const line = hitTestTextLine(cx, cy, lines) || findNearestTextLine(cx, cy, lines, 24);
    if (!line) return { text: '', line: null, start: 0, end: 0 };
    const start = caretIndexFromLineX(link.rect.x, line);
    const end = Math.max(start, caretIndexFromLineX(link.rect.x + link.rect.width, line));
    return { text: line.text.slice(start, end), line, start, end };
  }, [renderResult]);

  /** Put a saved signature on the page, centred on (x, y). */
  const placeSignature = useCallback((libraryId: string, x: number, y: number) => {
    const entry = getSignatureLibrary().get(libraryId);
    if (!entry) return;
    const scaleFit = Math.min(1, DEFAULT_SIGNATURE_SIZE.width / Math.max(entry.width, 1));
    const width = Math.max(40, entry.width * scaleFit);
    const height = Math.max(24, entry.height * scaleFit);
    const sig = createVisualSignature({
      pageIndex: currentPage,
      x,
      y,
      appearanceId: entry.id,
      appearanceType: entry.source === 'draw' ? 'drawn' : entry.source === 'typed' ? 'typed' : 'uploaded',
      width,
      height,
    });
    pushSignatureSnapshot([...signaturesRef.current, sig], 'add-signature');
    setSelectedSignatureId(sig.id);
    setActiveLibraryId(entry.id);
    pushRecentSignatureId(entry.id);
  }, [currentPage, pushSignatureSnapshot]);

  // ── Canvas click handler — caret-based, no boxes ──
  /** Add a text box and put the cursor in it, styled like `like` or with the defaults. */
  const startTextBox = useCallback((pdfX: number, pdfY: number, text: string, like?: TextLine) => {
    const run = like?.runs.find(r => r.text.trim());
    const family = run && engineRef.current
      ? { serif: 'Times New Roman', caladea: 'Times New Roman', mono: 'Courier New' }[
          engineRef.current.fallbackFamilyFor(renderResult?.fonts.get(run.fontName)) as string] ?? DEFAULT_TEXT_STYLE.fontFamily
      : DEFAULT_TEXT_STYLE.fontFamily;
    const color = run?.fillColor
      ? '#' + run.fillColor.map(c => Math.round(c * 255).toString(16).padStart(2, '0')).join('')
      : DEFAULT_TEXT_STYLE.color;
    const newBox: FloatingText = {
      id: Math.random().toString(36).slice(2, 11),
      pdfX,
      pdfY,
      text,
      fontSize: like ? Math.max(6, Math.round(like.fontSize * 2) / 2) : DEFAULT_TEXT_STYLE.fontSize,
      fontFamily: family,
      color,
    };
    setTextFontSize(newBox.fontSize);
    setTextFontFamily(newBox.fontFamily);
    setTextColor(newBox.color);
    setTextBold(false);
    setTextItalic(false);
    setTextUnderline(false);
    setTextAlign('left');
    setTextStrikethrough(false);
    setTextHighlight(null);
    setTextLineHeight(DEFAULT_TEXT_BOX_STYLE.lineHeight);
    setTextLetterSpacing(0);
    setTextList('none');
    focusFloatingTextIdRef.current = newBox.id;
    // An empty box is not a change yet: it is recorded once something is typed.
    updateFloatingTexts(prev => [...prev, newBox], text ? 'add-text-box' : undefined);
    setActiveFloatingTextId(newBox.id);
  }, [renderResult, updateFloatingTexts]);

  const markForRedaction = useCallback((b: { x: number; y: number; width: number; height: number }) => {
    if (!doc || !engineRef.current) return;
    ensureHistoryBaseline(currentPage);
    engineRef.current.markRedaction(doc, currentPage, [
      b.x, b.y + b.height, b.x + b.width, b.y + b.height,
      b.x, b.y, b.x + b.width, b.y,
    ]);
    pushEditorHistory('redact-mark');
    setIsDirty(true);
    setRenderKey(k => k + 1);
  }, [doc, currentPage, ensureHistoryBaseline, pushEditorHistory, setIsDirty]);

  /** Select the drawing under a click: on its line, or anywhere inside it. */
  const pickDrawing = useCallback((cssX: number, cssY: number, pdfX: number, pdfY: number, inside: boolean): boolean => {
    if (!doc) return false;
    // With the text tool, highlighted words are there to be edited.
    const typing = activeTool === 'text';
    const path = inside
      ? drawnPathsRef.current.findLast((p) => { const b = drawnPathBounds(p); return b && cssX >= b.x && cssX <= b.x + b.width && cssY >= b.y && cssY <= b.y + b.height; })
      : hitTestDrawnPath(typing ? drawnPathsRef.current.filter(p => p.type !== 'highlight') : drawnPathsRef.current, cssX, cssY);
    const mark = path ? null : listMarkups(doc, currentPage).findLast(m => (inside
      ? pdfX >= m.box.x && pdfX <= m.box.x + m.box.width && pdfY >= m.box.y && pdfY <= m.box.y + m.box.height
      : !(typing && (m.opacity < 1 || !['Square', 'Circle', 'Line', 'Ink'].includes(m.type))) && onMarkupInk(m, doc.objects, pdfX, pdfY, 4 / scale)));
    if (!path && !mark) return false;
    if (editingLine) void handleEditSubmit(false);
    setSelectedDrawing(path ? { kind: 'overlay', id: path.id } : { kind: 'annot', refKey: mark!.ref.toKey() });
    setSelectedDisplayItem(null);
    setSelectedLine(null);
    setActiveFloatingImageId(null);
    setActiveFloatingTextId(null);
    if (typing) setActiveTool('select');
    return true;
  }, [doc, currentPage, scale, activeTool, editingLine, handleEditSubmit]);

  const handleCanvasClick = useCallback((e: React.MouseEvent) => {
    if (!renderResult || !doc) return;
    const wrapper = canvasContainerRef.current;
    if (!wrapper) return;
    const rect = wrapper.getBoundingClientRect();
    const cssX = e.clientX - rect.left;
    const cssY = e.clientY - rect.top;
    const page = doc.pages[currentPage];
    const { mediaBox } = page;
    const { pdfX, pdfY } = canvasToPdf(
      cssX, cssY, scale,
      renderResult.pageWidth, renderResult.pageHeight,
      mediaBox.x, mediaBox.y,
    );

    if (activeTool === 'text' || activeTool === 'select') {
      if (blurTimeoutRef.current) {
        clearTimeout(blurTimeoutRef.current);
        blurTimeoutRef.current = null;
      }

      // Signature hit-test (above page contents)
      {
        const sigHit = hitTestSignature(signaturesRef.current, currentPage, pdfX, pdfY);
        if (sigHit) {
          if (editingLine) void handleEditSubmit(false);
          setSelectedSignatureId(sigHit.id);
          setSelectedDisplayItem(null);
          setSelectedLine(null);
          setActiveTool('sign');
          return;
        }
      }

      // The line of a drawing (one not written into the page yet first)
      if (pickDrawing(cssX, cssY, pdfX, pdfY, false)) return;
      setSelectedDrawing(null);

      // Ctrl/Cmd+click opens an existing link (Acrobat-like)
      if ((e.ctrlKey || e.metaKey) && engineRef.current) {
        const linkHit = engineRef.current.hitTestPageLink(doc, currentPage, pdfX, pdfY);
        if (linkHit?.url) {
          window.open(linkHit.url, '_blank', 'noopener,noreferrer');
          return;
        }
      }

      // Click a highlighted link → open hover/edit popover on the PDF
      if (linksHighlighted && engineRef.current) {
        const linkHit = engineRef.current.hitTestPageLink(doc, currentPage, pdfX, pdfY);
        if (linkHit) {
          if (editingLine) void handleEditSubmit(false);
          setSelectedLine(null);
          setSelectedDisplayItem(null);
          setLinkCreatePending(false);
          setSelectedLink(linkHit);
          setLinkDraftUrl(linkHit.url || '');
          setLinkDisplayDraft(resolveLinkDisplay(linkHit).text);
          setLinkPopoverMode('hover');
          return;
        }
        // Click outside any link while a popover is open → dismiss it
        if (linkPopoverMode) {
          setLinkPopoverMode(null);
          setSelectedLink(null);
          setLinkDraftUrl('');
          setLinkDisplayDraft('');
        }
      }

      // Prefer real flow lines (sourceInstructionIndices) — never edit synthetic Bloom lines
      const startEditOnLine = (line: TextLine, newCaret: number) => {
        const flowLine = findMatchingFlowLine(line, renderResult.textLines) ?? line;
        const caret = Math.min(newCaret, flowLine.text.length);
        if (editingLine?.id === flowLine.id) {
          setCaretPos(caret);
          editSelRef.current = { start: caret, end: caret };
          setEditSel({ start: caret, end: caret });
          caretVisibleRef.current = true;
          setTimeout(() => {
            if (hiddenInputRef.current) {
              hiddenInputRef.current.focus({ preventScroll: true });
              hiddenInputRef.current.setSelectionRange(caret, caret);
            }
          }, 0);
          return;
        }
        const startNew = () => {
          beginEditSession(flowLine, caret);
          setTimeout(() => {
            if (hiddenInputRef.current) {
              hiddenInputRef.current.focus({ preventScroll: true });
              hiddenInputRef.current.setSelectionRange(caret, caret);
            }
          }, 0);
        };
        if (editingLine) {
          void handleEditSubmit(false).then(startNew);
        } else {
          startNew();
        }
      };

      const hit = hitTestTextLine(pdfX, pdfY, renderResult.textLines);
      if (hit) {
        startEditOnLine(hit, caretIndexFromLineX(pdfX, hit));
        return;
      }

      const nearHit = findNearestTextLine(pdfX, pdfY, renderResult.textLines, 12);
      if (nearHit) {
        startEditOnLine(nearHit, caretIndexFromLineX(pdfX, nearHit));
        return;
      }

      {
        const spatialHit = spatialIndexRef.current
          ? hitTestDisplayList(spatialIndexRef.current, pdfX, pdfY)
          : null;
        // While editing text, cell backgrounds and rules are part of the page, not targets.
        // Inside a drawn shape, where there is nothing else to click.
        if (activeTool === 'select' && spatialHit?.data.type !== 'image' && pickDrawing(cssX, cssY, pdfX, pdfY, true)) return;
        const itemHit = spatialHit && (spatialHit.data.type === 'image' || (spatialHit.data.type === 'path' && activeTool === 'select'))
          ? spatialHit.data as ImageItem | PathItem
          : null;
        if (itemHit) {
          if (editingLine) handleEditSubmit();
          setSelectedDisplayItem(itemHit);
          setSelectedLine(null);
          setEditingLine(null);
          setActiveTool('select');
          return;
        }
        // The first click outside something finishes it; the next one on an
        // empty spot starts typing there.
        const wasBusy = !!(editingLine || selectedDisplayItem || activeFloatingTextId
          || activeFloatingImageId || selectedSignatureId || selectedDrawing);
        setSelectedDisplayItem(null);
        if (editingLine) {
          handleEditSubmit();
        } else {
          setEditingLine(null);
          setSelectedLine(null);
        }
        if (activeTool === 'text' && !wasBusy) {
          const nearest = [...renderResult.textLines].sort((a, b) =>
            Math.abs(a.baseline - pdfY) - Math.abs(b.baseline - pdfY))[0];
          const size = nearest ? Math.round(nearest.fontSize * 2) / 2 : DEFAULT_TEXT_STYLE.fontSize;
          startTextBox(pdfX, pdfY - size * 0.35, '', nearest);
          return;
        }
        setActiveFloatingTextId(null);
        setActiveFloatingImageId(null);
        setSelectedSignatureId(null);
      }
    } else if (activeTool === 'draw') {
      // The click that ends a drag: the drawing is made.
      if (justDrewRef.current) justDrewRef.current = false;
      else if (!pickDrawing(cssX, cssY, pdfX, pdfY, false) && !pickDrawing(cssX, cssY, pdfX, pdfY, true)) setSelectedDrawing(null);
    } else if (activeTool === 'redact') {
      // The click that ends a drag: the box is already marked.
      if (drawDraggedRef.current) {
        drawDraggedRef.current = false;
        return;
      }
      const mark = redactionMarks.find(({ pageIndex, rect }) => pageIndex === currentPage
        && pdfX >= rect.x && pdfX <= rect.x + rect.width && pdfY >= rect.y && pdfY <= rect.y + rect.height);
      if (mark) {
        ensureHistoryBaseline(currentPage);
        engineRef.current?.removeAnnotationFromPage(doc.pages[currentPage].dict, mark.ref, doc.objects);
        pushEditorHistory('redact-unmark');
        setIsDirty(true);
        setRenderKey(k => k + 1);
        return;
      }
      const hit = hitTestTextLine(pdfX, pdfY, renderResult.textLines);
      if (hit) markForRedaction(getLineBounds(hit));
    } else if (activeTool === 'addtext') {
      if (blurTimeoutRef.current) {
        clearTimeout(blurTimeoutRef.current);
        blurTimeoutRef.current = null;
      }

      if (!doc || !renderResult) return;
      startTextBox(pdfX, pdfY, 'New text');
      setActiveTool('text');

    } else if (activeTool === 'highlight') {
      // Freehand drag already created a stroke — don't also add a full-line PDF bar
      if (skipNextHighlightClickRef.current) {
        skipNextHighlightClickRef.current = false;
        return;
      }
      const hit = hitTestTextLine(pdfX, pdfY, renderResult.textLines);
      if (hit && hit.runs[0] && engineRef.current && doc) {
        setSelectedLine(hit);
        try {
          const [r, g, b] = hexToRGB(highlightColor);
          engineRef.current.addHighlightFromLineSelection(
            doc,
            currentPage,
            hit,
            0,
            hit.text.length,
            [r, g, b],
            'Highlight',
          );
          pushEditorHistory('highlight');
          setIsDirty(true);
          setRenderKey(k => k + 1);
        } catch (err) {
          console.warn('[Editor] Highlight annotation failed:', err);
        }
      }
    } else if (activeTool === 'sign') {
      // Click existing PDF signature field → place library signature into /AP
      const pdfSigHit = hitTestSignatureField(pdfSignatureFields, pdfX, pdfY);
      if (pdfSigHit) {
        setSelectedPdfSigFieldId(pdfSigHit.id);
        setSelectedSignatureId(null);
        setSelectedDisplayItem(null);
        void placeLibrarySignatureIntoField(pdfSigHit);
        return;
      }

      // Select existing visual overlay signature
      const hit = hitTestSignature(signaturesRef.current, currentPage, pdfX, pdfY);
      if (hit) {
        setSelectedSignatureId(hit.id);
        setSelectedDisplayItem(null);
        setSelectedPdfSigFieldId(null);
        return;
      }

      // A click on an empty spot first deselects; otherwise it places the chosen signature.
      if (activeLibraryId && !selectedSignatureId && !selectedPdfSigFieldId) {
        placeSignature(activeLibraryId, pdfX, pdfY);
        return;
      }
      setSelectedSignatureId(null);
      setSelectedPdfSigFieldId(null);
    }
  }, [pickDrawing, renderResult, doc, currentPage, scale, activeTool, editingLine, handleEditSubmit, beginEditSession, highlightColor, linksHighlighted, linkPopoverMode, resolveLinkDisplay, pdfSignatureFields, placeLibrarySignatureIntoField, pushEditorHistory, startTextBox, selectedDisplayItem, activeFloatingTextId, activeFloatingImageId, selectedSignatureId, selectedDrawing, activeLibraryId, selectedPdfSigFieldId, placeSignature]);

  // Double-click in select mode → enter text edit
  const handleCanvasDoubleClick = useCallback((e: React.MouseEvent) => {
    if (activeTool !== 'select' && activeTool !== 'text') return;
    if (!renderResult || !doc) return;
    const wrapper = canvasContainerRef.current;
    if (!wrapper) return;
    const rect = wrapper.getBoundingClientRect();
    const cssX = e.clientX - rect.left;
    const cssY = e.clientY - rect.top;
    const page = doc.pages[currentPage];
    const { mediaBox } = page;
    const { pdfX, pdfY } = canvasToPdf(
      cssX, cssY, scale,
      renderResult.pageWidth, renderResult.pageHeight,
      mediaBox.x, mediaBox.y,
    );
    const hit =
      hitTestTextLine(pdfX, pdfY, renderResult.textLines) ??
      findNearestTextLine(pdfX, pdfY, renderResult.textLines, 16);
    if (hit) {
      if (blurTimeoutRef.current) {
        clearTimeout(blurTimeoutRef.current);
        blurTimeoutRef.current = null;
      }
      const flowLine = findMatchingFlowLine(hit, renderResult.textLines) ?? hit;
      const newCaret = caretIndexFromLineX(pdfX, flowLine);
      if (editingLine && editingLine.id !== flowLine.id) {
        void handleEditSubmit(false).then(() => beginEditSession(flowLine, newCaret));
        return;
      }
      beginEditSession(flowLine, newCaret);
      setTimeout(() => {
        if (hiddenInputRef.current) {
          hiddenInputRef.current.focus({ preventScroll: true });
          hiddenInputRef.current.setSelectionRange(newCaret, newCaret);
        }
      }, 0);
    }
  }, [renderResult, doc, currentPage, scale, activeTool, editingLine, handleEditSubmit, beginEditSession]);

  const handleCanvasDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();

    // 1. Check for dropped image files (Drag and Drop / "Dragon draw")
    const files = Array.from(e.dataTransfer.files || []);
    const imageFile = files.find(f => f.type.startsWith('image/'));

    if (imageFile && doc) {
      const page = doc.pages[currentPage];
      if (!page) return;

      const canvasContainer = canvasContainerRef.current;
      const rect = canvasContainer?.getBoundingClientRect();
      const clientX = e.clientX;
      const clientY = e.clientY;

      let dropPdfX: number;
      let dropPdfY: number;

      if (rect) {
        const cssX = clientX - rect.left;
        const cssY = clientY - rect.top;
        const pt = canvasToPdf(
          cssX, cssY, scale,
          renderResult?.pageWidth || page.mediaBox.width,
          renderResult?.pageHeight || page.mediaBox.height,
          page.mediaBox.x, page.mediaBox.y
        );
        dropPdfX = pt.pdfX;
        dropPdfY = pt.pdfY;
      } else {
        dropPdfX = page.mediaBox.width / 2;
        dropPdfY = page.mediaBox.height / 2;
      }

      const reader = new FileReader();
      reader.onload = (re) => {
        const dataUrl = re.target?.result as string;
        if (!dataUrl) return;

        const img = new window.Image();
        img.onload = () => {
          let pdfWidth = img.width;
          let pdfHeight = img.height;
          const maxDim = 200;
          if (pdfWidth > maxDim || pdfHeight > maxDim) {
            const ratio = Math.min(maxDim / pdfWidth, maxDim / pdfHeight);
            pdfWidth *= ratio;
            pdfHeight *= ratio;
          }

          // Center the image around the drop location
          const pdfX = Math.max(0, dropPdfX - pdfWidth / 2);
          const pdfY = Math.min(page.mediaBox.height, dropPdfY + pdfHeight / 2);

          let jpegDataUrl = dataUrl;
          try {
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth || pdfWidth;
            canvas.height = img.naturalHeight || pdfHeight;
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.fillStyle = '#ffffff';
              ctx.fillRect(0, 0, canvas.width, canvas.height);
              ctx.drawImage(img, 0, 0);
              jpegDataUrl = canvas.toDataURL('image/jpeg', 0.95);
            }
          } catch {}

          const newImg: FloatingImage = {
            id: Math.random().toString(36).substr(2, 9),
            pdfX,
            pdfY,
            pdfWidth,
            pdfHeight,
            dataUrl: jpegDataUrl,
            rotation: 0,
          };
          updateFloatingImages(prev => [...prev, newImg], 'add-image');
          setActiveFloatingImageId(newImg.id);
        };
        img.src = dataUrl;
      };
      reader.readAsDataURL(imageFile);
      return;
    }

    // 2. Signature drop from library
    const signatureId =
      e.dataTransfer.getData('application/x-signature-id') ||
      e.dataTransfer.getData('text/plain');
    if (!signatureId || !doc || !renderResult) return;

    const lib = getSignatureLibrary();
    const entry = lib.get(signatureId);
    if (!entry) return;

    const canvasContainer = canvasContainerRef.current;
    if (!canvasContainer) return;
    const rect = canvasContainer.getBoundingClientRect();
    const cssX = e.clientX - rect.left;
    const cssY = e.clientY - rect.top;

    const page = doc.pages[currentPage];
    if (!page) return;
    const { mediaBox } = page;
    const { pdfX, pdfY } = canvasToPdf(
      cssX, cssY, scale,
      renderResult.pageWidth, renderResult.pageHeight,
      mediaBox.x, mediaBox.y,
    );

    placeSignature(entry.id, pdfX, pdfY);
  }, [doc, renderResult, currentPage, scale, placeSignature, updateFloatingImages]);

  const applyEraser = useCallback((x: number, y: number, opts?: { deferAnnotRender?: boolean }) => {
    const eraserRadius = eraserSize / 2;

    // 1) Erase ephemeral overlay strokes / shapes
    setDrawnPaths(prev => {
      const newPaths: DrawnPath[] = [];
      let modified = false;
      for (const path of prev) {
        const kind = path.kind ?? 'freehand';
        if (kind !== 'freehand' && path.start && path.end) {
          // Hit-test shapes by proximity to geometry
          let hit = false;
          if (kind === 'line' || kind === 'arrow') {
            const { start, end } = path;
            const dx = end.x - start.x;
            const dy = end.y - start.y;
            const len2 = dx * dx + dy * dy;
            let t = len2 < 1e-8 ? 0 : ((x - start.x) * dx + (y - start.y) * dy) / len2;
            t = Math.max(0, Math.min(1, t));
            const dist = Math.hypot(x - (start.x + t * dx), y - (start.y + t * dy));
            hit = dist <= eraserRadius;
          } else {
            const minX = Math.min(path.start.x, path.end.x) - eraserRadius;
            const maxX = Math.max(path.start.x, path.end.x) + eraserRadius;
            const minY = Math.min(path.start.y, path.end.y) - eraserRadius;
            const maxY = Math.max(path.start.y, path.end.y) + eraserRadius;
            hit = x >= minX && x <= maxX && y >= minY && y <= maxY;
          }
          if (hit) {
            modified = true;
            eraseChangedRef.current = true;
          } else {
            newPaths.push(path);
          }
          continue;
        }

        let currentSubPath: { x: number, y: number }[] = [];
        for (const p of path.points) {
          const dx = p.x - x;
          const dy = p.y - y;
          if (Math.sqrt(dx * dx + dy * dy) > eraserRadius) {
            currentSubPath.push(p);
          } else {
            if (currentSubPath.length > 0) {
              newPaths.push({ ...path, id: Math.random().toString(36).substr(2, 9), points: currentSubPath });
              currentSubPath = [];
              modified = true;
              eraseChangedRef.current = true;
            }
          }
        }
        if (currentSubPath.length > 0) {
          if (currentSubPath.length === path.points.length) {
            newPaths.push(path);
          } else {
            newPaths.push({ ...path, id: Math.random().toString(36).substr(2, 9), points: currentSubPath });
            modified = true;
            eraseChangedRef.current = true;
          }
        }
      }
      if (modified) drawnPathsRef.current = newPaths;
      return modified ? newPaths : prev;
    });

    // 2) Erase committed PDF Highlight / Ink annotations under the cursor
    if (doc && engineRef.current && renderResult) {
      const page = doc.pages[currentPage];
      const { mediaBox } = page;
      const { pdfX, pdfY } = canvasToPdf(
        x, y, scale,
        renderResult.pageWidth, renderResult.pageHeight,
        mediaBox.x, mediaBox.y,
      );
      const pdfRadius = eraserRadius / scale;
      const removed = engineRef.current.eraseAnnotationsAtPoint(
        page.dict,
        doc.objects,
        pdfX,
        pdfY,
        Math.max(pdfRadius, 4),
      );
      if (removed > 0) {
        eraseChangedRef.current = true;
        if (!opts?.deferAnnotRender) {
          setIsDirty(true);
          setRenderKey(k => k + 1);
        }
      }
      return removed;
    }
    return 0;
  }, [eraserSize, doc, currentPage, scale, renderResult]);

  /** Sample eraser along a segment so fast strokes don't skip marks. */
  const applyEraserStroke = useCallback((from: { x: number; y: number } | null, to: { x: number; y: number }) => {
    const eraserRadius = eraserSize / 2;
    const step = Math.max(2, eraserRadius * 0.35);
    let removed = 0;
    if (!from) {
      removed += applyEraser(to.x, to.y, { deferAnnotRender: true }) || 0;
      return removed;
    }
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    const steps = Math.max(1, Math.ceil(dist / step));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = from.x + (to.x - from.x) * t;
      const y = from.y + (to.y - from.y) * t;
      removed += applyEraser(x, y, { deferAnnotRender: true }) || 0;
    }
    return removed;
  }, [applyEraser, eraserSize]);

  /** A page as its thumbnail shows it, in points. */
  const inkBox = useCallback((index: number): Ink['box'] | null => {
    const page = doc?.pages[index];
    if (!page) return null;
    const { x, y, width, height } = page.mediaBox;
    const sideways = page.rotate % 180 !== 0;
    return { x, top: y + height, width: sideways ? height : width, height: sideways ? width : height };
  }, [doc]);

  // ── Commit drawings, texts, and images to PDF ──
  const commitDrawingsToPdf = useCallback(async (pathsToCommit?: DrawnPath[], textsToCommit?: FloatingText[], imagesToCommit?: FloatingImage[]) => {
    if (committingPromiseRef.current) {
      await committingPromiseRef.current;
    }

    const executeCommit = async () => {
      const paths = pathsToCommit ?? drawnPathsRef.current;
      const fTexts = textsToCommit ?? floatingTextsRef.current;
      const fImages = imagesToCommit ?? floatingImagesRef.current;
      if (!doc || !engineRef.current || (paths.length === 0 && fTexts.length === 0 && fImages.length === 0)) return;
      const engine = engineRef.current;
      const page = doc.pages[currentPage];
      if (!page) return;
      let currentObjNum = engine.getNextObjNum(doc);

      const pageHeight = renderResult?.pageHeight || page.mediaBox.height;

      const toPdf = (cx: number, cy: number) => canvasToPdf(
        cx, cy, scale,
        renderResult?.pageWidth || page.mediaBox.width,
        pageHeight,
        page.mediaBox.x, page.mediaBox.y,
        page.rotate,
      );

      for (const p of paths) {
        const kind = p.kind ?? 'freehand';
        const lw = p.size / scale;
        const rgb = hexToRGB(p.color);

        let annotation: import('@/engine').Annotation | null = null;

        if (kind !== 'freehand' && p.start && p.end) {
          const a = toPdf(p.start.x, p.start.y);
          const b = toPdf(p.end.x, p.end.y);
          if (kind === 'line' || kind === 'arrow') {
            const minX = Math.min(a.pdfX, b.pdfX);
            const minY = Math.min(a.pdfY, b.pdfY);
            const maxX = Math.max(a.pdfX, b.pdfX);
            const maxY = Math.max(a.pdfY, b.pdfY);
            const pad = Math.max(lw * 4, 8);
            annotation = {
              type: 'Line',
              rect: { x: minX - pad, y: minY - pad, width: (maxX - minX) + pad * 2, height: (maxY - minY) + pad * 2 },
              color: rgb,
              opacity: 1,
              x1: a.pdfX,
              y1: a.pdfY,
              x2: b.pdfX,
              y2: b.pdfY,
              lineWidth: lw,
              startStyle: 'None',
              endStyle: kind === 'arrow' ? 'OpenArrow' : 'None',
            };
          } else if (kind === 'rectangle') {
            const minX = Math.min(a.pdfX, b.pdfX);
            const minY = Math.min(a.pdfY, b.pdfY);
            const maxX = Math.max(a.pdfX, b.pdfX);
            const maxY = Math.max(a.pdfY, b.pdfY);
            annotation = {
              type: 'Square',
              rect: { x: minX, y: minY, width: Math.max(maxX - minX, lw), height: Math.max(maxY - minY, lw) },
              color: rgb,
              opacity: 1,
              lineWidth: lw,
              fillColor: null,
            };
          } else if (kind === 'ellipse') {
            const minX = Math.min(a.pdfX, b.pdfX);
            const minY = Math.min(a.pdfY, b.pdfY);
            const maxX = Math.max(a.pdfX, b.pdfX);
            const maxY = Math.max(a.pdfY, b.pdfY);
            annotation = {
              type: 'Circle',
              rect: { x: minX, y: minY, width: Math.max(maxX - minX, lw), height: Math.max(maxY - minY, lw) },
              color: rgb,
              opacity: 1,
              lineWidth: lw,
              fillColor: null,
            };
          }
        } else {
          if (p.points.length < 2) continue;
          const inkPathsPdf: number[][] = [[]];
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (const pt of p.points) {
            const { pdfX, pdfY } = toPdf(pt.x, pt.y);
            inkPathsPdf[0].push(pdfX, pdfY);
            minX = Math.min(minX, pdfX);
            minY = Math.min(minY, pdfY);
            maxX = Math.max(maxX, pdfX);
            maxY = Math.max(maxY, pdfY);
          }
          annotation = {
            type: 'Ink',
            rect: { x: minX - lw, y: minY - lw, width: (maxX - minX) + lw * 2, height: (maxY - minY) + lw * 2 },
            color: rgb,
            opacity: p.type === 'highlight' ? 0.4 : 1.0,
            inkPaths: inkPathsPdf,
            lineWidth: lw,
          };
        }

        if (!annotation) continue;

        // addAnnotationToPage stores the appearance stream as its own object.
        const { dict } = engine.createAnnotationDict(annotation, currentObjNum++);

        const annotRef = new engine.PDFRef(currentObjNum, 0);
        engine.addAnnotationToPage(page.dict, dict, annotRef, doc.objects);
        currentObjNum = engine.getNextObjNum(doc);
      }

      if (fTexts.length > 0 || fImages.length > 0) {
        const contentBytes = engine.getPageContentBytes(page, doc.objects);
        // Text boxes and images are placed in default user space (Chromium PDFs leave a flipped CTM).
        let newContentBytes: Uint8Array = engine.isolateGraphicsState(new Uint8Array(contentBytes));

        for (const ft of fTexts) {
          if (!ft.text.trim()) continue;
          await loadTextBoxFonts(ft.text, resolveTextBoxStyle(ft));
          newContentBytes = insertTextBox(
            newContentBytes, page, doc.objects,
            ft.text, resolveTextBoxStyle(ft), ft.pdfX, ft.pdfY + ft.fontSize, ft.pdfWidth,
          );
        }

        for (const fi of fImages) {
          // On a /Rotate page the box is turned into the page's own space.
          const at = displayBoxToPage(fi.pdfX, fi.pdfY, fi.pdfWidth, fi.pdfHeight, page, page.mediaBox.height);
          const { newContentBytes: b } = await engine.insertImageRun(
            newContentBytes, page, doc.objects,
            fi.dataUrl, at.x, at.yTop, fi.pdfWidth, fi.pdfHeight,
            () => {
              const num = currentObjNum;
              currentObjNum++;
              return num;
            },
            (fi.rotation || 0) + at.rotation
          );
          newContentBytes = b;
        }

        try {
          await engine.updatePageContent(page.contentRefs, newContentBytes, doc.objects, true, page);
        } catch (e: unknown) {
          console.error('[Editor] Failed to commit content:', e);
        }
      }

      const box = inkBox(currentPage);
      if (box) setSettledInk(prev => ({ ...prev, [currentPage]: { paths, texts: fTexts, images: fImages, signatures: [], box, scale } }));
      const clearedOverlays = { drawnPaths: [] as DrawnPath[], floatingTexts: [] as FloatingText[], floatingImages: [] as FloatingImage[] };
      setDrawnPaths([]);
      setFloatingTexts([]);
      setFloatingImages([]);
      setActiveFloatingTextId(null);
      setActiveFloatingImageId(null);
      pushEditorHistory('commit-drawings', clearedOverlays);
      setIsDirty(true);
      setRenderKey(k => k + 1);
    };

    const promise = executeCommit();
    committingPromiseRef.current = promise;
    try {
      await promise;
    } finally {
      if (committingPromiseRef.current === promise) {
        committingPromiseRef.current = null;
      }
    }
  }, [doc, currentPage, scale, renderResult, pushEditorHistory, inkBox]);

  // ── Create an export copy of the document with all overlays applied without clearing them from editor ──
  const createExportDocWithOverlays = useCallback(async (
    targetDoc: PDFDocumentData,
    targetPageIdx: number,
    paths: DrawnPath[],
    texts: FloatingText[],
    images: FloatingImage[]
  ): Promise<PDFDocumentData> => {
    if (!engineRef.current) return targetDoc;
    const engine = engineRef.current;

    // Clone objects and pages so live document in memory is never modified
    const newObjects = new Map<string, PDFObject>();
    for (const [k, v] of targetDoc.objects) {
      newObjects.set(k, v);
    }
    const newPages: PDFPageInfo[] = targetDoc.pages.map((p) => {
      const pageDict = new engine.PDFDict();
      for (const [k, v] of p.dict.entries()) {
        pageDict.set(k, v);
      }
      // The writer serializes pages from the object map, so point the copy's map
      // at the cloned page dict; edits below then land only in the export copy.
      newObjects.set(p.ref.toKey(), pageDict);
      return {
        ...p,
        dict: pageDict,
        contentRefs: [...p.contentRefs],
        resources: p.resources ? p.resources : new engine.PDFDict(),
      };
    });

    const exportDoc: PDFDocumentData = {
      ...targetDoc,
      objects: newObjects,
      pages: newPages,
    };

    const page = exportDoc.pages[targetPageIdx];
    if (!page) return exportDoc;

    // Give a page its own Resources / XObject / ExtGState dicts before images are
    // added, so the export copy never writes new entries into the live document.
    const isolateResources = (target: PDFPageInfo) => {
      const copy = (value: unknown) => {
        const src = value instanceof engine.PDFRef ? exportDoc.objects.get(value.toKey()) : value;
        const dict = new engine.PDFDict();
        if (src instanceof engine.PDFDict) {
          for (const [k, v] of src.entries()) dict.set(k, v);
        }
        return dict;
      };
      const resources = copy(target.dict.get('Resources') ?? target.resources);
      for (const key of ['XObject', 'ExtGState']) {
        if (resources.has(key)) resources.set(key, copy(resources.get(key)));
      }
      target.dict.set('Resources', resources);
      target.resources = resources;
    };

    // Same for /Annots: annotations are appended to a copy, not the live page's array.
    if (paths.length > 0) {
      const annots = page.dict.get('Annots');
      const arr = annots instanceof engine.PDFRef ? exportDoc.objects.get(annots.toKey()) : annots;
      if (arr instanceof engine.PDFArray) page.dict.set('Annots', new engine.PDFArray([...arr.items]));
    }

    let currentObjNum = engine.getNextObjNum(exportDoc);
    const pageHeight = renderResult?.pageHeight || page.mediaBox.height;

    const toPdf = (cx: number, cy: number) => canvasToPdf(
      cx, cy, scale,
      renderResult?.pageWidth || page.mediaBox.width,
      pageHeight,
      page.mediaBox.x, page.mediaBox.y,
      page.rotate,
    );

    for (const p of paths) {
      const kind = p.kind ?? 'freehand';
      const lw = p.size / scale;
      const rgb = hexToRGB(p.color);
      let annotation: import('@/engine').Annotation | null = null;
      if (kind !== 'freehand' && p.start && p.end) {
        const a = toPdf(p.start.x, p.start.y);
        const b = toPdf(p.end.x, p.end.y);
        if (kind === 'line' || kind === 'arrow') {
          const minX = Math.min(a.pdfX, b.pdfX);
          const minY = Math.min(a.pdfY, b.pdfY);
          const maxX = Math.max(a.pdfX, b.pdfX);
          const maxY = Math.max(a.pdfY, b.pdfY);
          const pad = Math.max(lw * 4, 8);
          annotation = {
            type: 'Line',
            rect: { x: minX - pad, y: minY - pad, width: (maxX - minX) + pad * 2, height: (maxY - minY) + pad * 2 },
            color: rgb,
            opacity: 1,
            x1: a.pdfX,
            y1: a.pdfY,
            x2: b.pdfX,
            y2: b.pdfY,
            lineWidth: lw,
            startStyle: 'None',
            endStyle: kind === 'arrow' ? 'OpenArrow' : 'None',
          };
        } else if (kind === 'rectangle') {
          const minX = Math.min(a.pdfX, b.pdfX);
          const minY = Math.min(a.pdfY, b.pdfY);
          const maxX = Math.max(a.pdfX, b.pdfX);
          const maxY = Math.max(a.pdfY, b.pdfY);
          annotation = {
            type: 'Square',
            rect: { x: minX, y: minY, width: Math.max(maxX - minX, lw), height: Math.max(maxY - minY, lw) },
            color: rgb,
            opacity: 1,
            lineWidth: lw,
            fillColor: null,
          };
        } else if (kind === 'ellipse') {
          const minX = Math.min(a.pdfX, b.pdfX);
          const minY = Math.min(a.pdfY, b.pdfY);
          const maxX = Math.max(a.pdfX, b.pdfX);
          const maxY = Math.max(a.pdfY, b.pdfY);
          annotation = {
            type: 'Circle',
            rect: { x: minX, y: minY, width: Math.max(maxX - minX, lw), height: Math.max(maxY - minY, lw) },
            color: rgb,
            opacity: 1,
            lineWidth: lw,
            fillColor: null,
          };
        }
      } else {
        if (p.points.length < 2) continue;
        const inkPathsPdf: number[][] = [[]];
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const pt of p.points) {
          const { pdfX, pdfY } = toPdf(pt.x, pt.y);
          inkPathsPdf[0].push(pdfX, pdfY);
          minX = Math.min(minX, pdfX);
          minY = Math.min(minY, pdfY);
          maxX = Math.max(maxX, pdfX);
          maxY = Math.max(maxY, pdfY);
        }
        annotation = {
          type: 'Ink',
          rect: { x: minX - lw, y: minY - lw, width: (maxX - minX) + lw * 2, height: (maxY - minY) + lw * 2 },
          color: rgb,
          opacity: p.type === 'highlight' ? 0.4 : 1.0,
          inkPaths: inkPathsPdf,
          lineWidth: lw,
        };
      }

      if (annotation) {
        // addAnnotationToPage stores the appearance stream as its own object.
        const { dict } = engine.createAnnotationDict(annotation, currentObjNum++);
        const annotRef = new engine.PDFRef(currentObjNum, 0);
        engine.addAnnotationToPage(page.dict, dict, annotRef, exportDoc.objects);
        currentObjNum = engine.getNextObjNum(exportDoc);
      }
    }

    if (texts.length > 0 || images.length > 0) {
      isolateResources(page);
      const contentBytes = engine.getPageContentBytes(page, exportDoc.objects);
      // Text boxes and images are placed in default user space (Chromium PDFs leave a flipped CTM).
      let newContentBytes: Uint8Array = engine.isolateGraphicsState(new Uint8Array(contentBytes));

      for (const ft of texts) {
        if (!ft.text.trim()) continue;
        await loadTextBoxFonts(ft.text, resolveTextBoxStyle(ft));
        newContentBytes = insertTextBox(
          newContentBytes, page, exportDoc.objects,
          ft.text, resolveTextBoxStyle(ft), ft.pdfX, ft.pdfY + ft.fontSize, ft.pdfWidth,
        );
      }

      for (const fi of images) {
        const at = displayBoxToPage(fi.pdfX, fi.pdfY, fi.pdfWidth, fi.pdfHeight, page, page.mediaBox.height);
        const { newContentBytes: b } = await engine.insertImageRun(
          newContentBytes, page, exportDoc.objects,
          fi.dataUrl, at.x, at.yTop, fi.pdfWidth, fi.pdfHeight,
          () => currentObjNum++,
          (fi.rotation || 0) + at.rotation
        );
        newContentBytes = b;
      }

      try {
        await engine.updatePageContent(page.contentRefs, newContentBytes, exportDoc.objects, true, page);
      } catch (e: unknown) {
        console.error('[Editor] Failed to update export content:', e);
      }
    }

    // Placed (visual) signatures can sit on any page: stamp each one in as a
    // transparent image so it appears in the downloaded / exported PDF.
    const placed = signaturesRef.current;
    const library = getSignatureLibrary();
    for (const pageIdx of new Set(placed.map((sig) => sig.pageIndex))) {
      const sigPage = exportDoc.pages[pageIdx];
      if (!sigPage) continue;
      isolateResources(sigPage);
      let bytes: Uint8Array = new Uint8Array(engine.getPageContentBytes(sigPage, exportDoc.objects));
      let stamped = 0;
      for (const sig of placed) {
        if (sig.pageIndex !== pageIdx) continue;
        const src = library.get(sig.appearanceId)?.imageDataUrl;
        if (!src) continue;
        // Signature rotation is counter-clockwise; insertImageRun rotates clockwise.
        const at = displayBoxToPage(sig.x, sig.y + sig.height, sig.width, sig.height, sigPage);
        const { newContentBytes } = await engine.insertImageRun(
          bytes, sigPage, exportDoc.objects,
          src, at.x, at.yTop, sig.width, sig.height,
          () => currentObjNum++,
          -(sig.rotation || 0) + at.rotation,
          { preserveAlpha: true, opacity: sig.opacity },
        );
        bytes = newContentBytes;
        stamped++;
      }
      if (stamped > 0) {
        await engine.updatePageContent(sigPage.contentRefs, bytes, exportDoc.objects, true, sigPage);
      }
    }

    return exportDoc;
  }, [scale, renderResult]);

  const strokeShapePreview = useCallback((
    ctx: CanvasRenderingContext2D,
    kind: DrawMode,
    start: { x: number; y: number },
    end: { x: number; y: number },
    color: string,
    size: number,
  ) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = size;
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (kind === 'line' || kind === 'arrow') {
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(end.x, end.y);
      ctx.stroke();
      if (kind === 'arrow') {
        const angle = Math.atan2(end.y - start.y, end.x - start.x);
        const head = Math.max(size * 4, 10);
        ctx.beginPath();
        ctx.moveTo(end.x, end.y);
        ctx.lineTo(end.x - head * Math.cos(angle - 0.4), end.y - head * Math.sin(angle - 0.4));
        ctx.moveTo(end.x, end.y);
        ctx.lineTo(end.x - head * Math.cos(angle + 0.4), end.y - head * Math.sin(angle + 0.4));
        ctx.stroke();
      }
    } else if (kind === 'rectangle') {
      const x = Math.min(start.x, end.x);
      const y = Math.min(start.y, end.y);
      const w = Math.abs(end.x - start.x);
      const h = Math.abs(end.y - start.y);
      ctx.strokeRect(x, y, w, h);
    } else if (kind === 'ellipse') {
      const cx = (start.x + end.x) / 2;
      const cy = (start.y + end.y) / 2;
      const rx = Math.abs(end.x - start.x) / 2;
      const ry = Math.abs(end.y - start.y) / 2;
      ctx.beginPath();
      ctx.ellipse(cx, cy, Math.max(rx, 0.5), Math.max(ry, 0.5), 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  }, []);

  const handleDrawStart = useCallback((e: React.MouseEvent) => {
    if (activeTool !== 'draw' && activeTool !== 'highlight' && activeTool !== 'erase' && activeTool !== 'redact') return;
    const overlay = overlayRef.current;
    if (!overlay) return;

    const rect = overlay.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    setIsDrawing(true);
    justDrewRef.current = false;
    drawDraggedRef.current = false;
    eraseChangedRef.current = false;
    strokePartsRef.current = [];
    offPageRef.current = null;

    if (activeTool === 'erase') {
      lastErasePosRef.current = { x, y };
      const removed = applyEraserStroke(null, { x, y });
      if (removed > 0) {
        eraseChangedRef.current = true;
        setIsDirty(true);
        setRenderKey(k => k + 1);
      }
    } else if (activeTool === 'redact' || (activeTool === 'draw' && drawMode !== 'freehand')) {
      lastErasePosRef.current = null;
      shapeStartRef.current = { x, y };
      shapeEndRef.current = { x, y };
      currentDrawPath.current = [];
    } else {
      lastErasePosRef.current = null;
      shapeStartRef.current = null;
      shapeEndRef.current = null;
      currentDrawPath.current = [{ x, y }];
    }
  }, [activeTool, applyEraserStroke, drawMode]);

  /** Show the stroke being drawn in the thumbnail as well, without waiting for React. */
  const showLiveInk = useCallback((d: string) => {
    const path = liveInkRef.current;
    if (!path) return;
    const marker = activeTool === 'highlight';
    path.setAttribute('d', d);
    path.setAttribute('stroke', marker ? highlightColor : drawColor);
    path.setAttribute('stroke-width', String(marker ? highlightSize : drawSize));
    path.setAttribute('stroke-linecap', marker ? 'butt' : 'round');
    path.setAttribute('style', marker ? 'opacity:0.35;mix-blend-mode:multiply' : '');
  }, [activeTool, highlightColor, highlightSize, drawColor, drawSize]);

  // Once the finished stroke is among the others, the live one makes way in the same frame.
  useLayoutEffect(() => {
    if (!isDrawing) liveInkRef.current?.setAttribute('d', '');
  }, [isDrawing, drawnPaths, settledInk]);

  /** Called for the whole drag, on the page and off it: only letting go ends a stroke. */
  const handleDrawMove = useCallback((e: { clientX: number; clientY: number }) => {
    if (!isDrawing) return;
    const overlay = overlayRef.current;
    if (!overlay) return;

    const rect = overlay.getBoundingClientRect();
    let x = e.clientX - rect.left;
    let y = e.clientY - rect.top;
    const inside = x >= 0 && y >= 0 && x <= rect.width && y <= rect.height;
    const dragsBox = activeTool === 'redact' || (activeTool === 'draw' && drawMode !== 'freehand');
    if (dragsBox) {
      // A box or line follows the pointer along the edge.
      x = Math.max(0, Math.min(rect.width, x));
      y = Math.max(0, Math.min(rect.height, y));
    } else if (!inside) {
      const path = currentDrawPath.current;
      if (activeTool === 'draw' && path.length > 0) {
        path.push(edgePoint(path[path.length - 1], { x, y }, rect.width, rect.height));
        drawDraggedRef.current = true;
        strokePartsRef.current.push(path);
        currentDrawPath.current = [];
      }
      offPageRef.current = { x, y };
      lastErasePosRef.current = null;
      return;
    }
    const from = offPageRef.current;
    offPageRef.current = null;
    if (from && activeTool === 'draw') currentDrawPath.current = [edgePoint({ x, y }, from, rect.width, rect.height)];

    if (activeTool === 'erase') {
      const removed = applyEraserStroke(lastErasePosRef.current, { x, y });
      lastErasePosRef.current = { x, y };
      if (removed > 0) {
        eraseChangedRef.current = true;
        setIsDirty(true);
        setRenderKey(k => k + 1);
      }
      return;
    }

    // Shape drag preview
    if (dragsBox && shapeStartRef.current) {
      if (Math.hypot(x - shapeStartRef.current.x, y - shapeStartRef.current.y) > 5) {
        drawDraggedRef.current = true;
      }
      shapeEndRef.current = { x, y };
      drawOverlay();
      const ctx = overlay.getContext('2d');
      if (ctx && drawDraggedRef.current) {
        const dpr = window.devicePixelRatio || 1;
        ctx.save();
        ctx.scale(dpr, dpr);
        if (activeTool === 'redact') {
          const from = shapeStartRef.current;
          ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
          ctx.fillRect(Math.min(from.x, x), Math.min(from.y, y), Math.abs(x - from.x), Math.abs(y - from.y));
        } else {
          strokeShapePreview(ctx, drawMode, shapeStartRef.current, { x, y }, drawColor, drawSize);
          showLiveInk(shapeData(drawMode, shapeStartRef.current, { x, y }, drawSize));
        }
        ctx.restore();
      }
      return;
    }

    const path = currentDrawPath.current;
    if (path.length > 0) {
      const dx = x - path[0].x;
      const dy = y - path[0].y;
      if (Math.hypot(dx, dy) > 5) drawDraggedRef.current = true;
    }
    // Ignore tiny jitter so a click doesn't become a freehand highlight stroke
    if (!drawDraggedRef.current) return;

    currentDrawPath.current.push({ x, y });
    showLiveInk(strokesData([...strokePartsRef.current, currentDrawPath.current]));

    // Live draw on overlay
    const ctx = overlay.getContext('2d');
    if (ctx) {
      const dpr = window.devicePixelRatio || 1;
      const pts = currentDrawPath.current;
      if (pts.length >= 2) {
        ctx.save();
        ctx.scale(dpr, dpr);
        if (activeTool === 'highlight') {
          ctx.strokeStyle = highlightColor;
          ctx.lineWidth = highlightSize;
          ctx.globalCompositeOperation = 'multiply';
          ctx.globalAlpha = 0.35;
          ctx.lineCap = 'butt';
          ctx.lineJoin = 'round';
        } else {
          ctx.strokeStyle = drawColor;
          ctx.lineWidth = drawSize;
          ctx.globalCompositeOperation = 'source-over';
          ctx.globalAlpha = 1.0;
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';
        }
        ctx.beginPath();
        const prev = pts[pts.length - 2];
        ctx.moveTo(prev.x, prev.y);
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.restore();
      }
    }
  }, [isDrawing, activeTool, drawMode, drawColor, drawSize, highlightColor, highlightSize, applyEraserStroke, strokeShapePreview, drawOverlay, showLiveInk]);

  const handleDrawEnd = useCallback(() => {
    if (!isDrawing) return;
    setIsDrawing(false);
    lastErasePosRef.current = null;

    if (activeTool === 'erase') {
      if (eraseChangedRef.current) {
        // Also capture overlay path erasures via current drawnPaths state
        pushEditorHistory('erase');
        setIsDirty(true);
        eraseChangedRef.current = false;
      }
      return;
    }

    if (activeTool === 'redact') {
      const page = doc?.pages[currentPage];
      if (drawDraggedRef.current && shapeStartRef.current && shapeEndRef.current && page && renderResult) {
        const [p, q] = [shapeStartRef.current, shapeEndRef.current].map(({ x, y }) =>
          canvasToPdf(x, y, scale, renderResult.pageWidth, renderResult.pageHeight, page.mediaBox.x, page.mediaBox.y, page.rotate));
        markForRedaction({
          x: Math.min(p.pdfX, q.pdfX), y: Math.min(p.pdfY, q.pdfY),
          width: Math.abs(p.pdfX - q.pdfX), height: Math.abs(p.pdfY - q.pdfY),
        });
      }
      shapeStartRef.current = null;
      shapeEndRef.current = null;
      return;
    }

    // Shape placement
    if (activeTool === 'draw' && drawMode !== 'freehand' && shapeStartRef.current && shapeEndRef.current) {
      if (drawDraggedRef.current) {
        const start = shapeStartRef.current;
        const end = shapeEndRef.current;
        const newPath: DrawnPath = {
          id: Math.random().toString(36).substr(2, 9),
          type: 'draw',
          kind: drawMode,
          color: drawColor,
          size: drawSize,
          points: [start, end],
          start,
          end,
        };
        setDrawnPaths((prev) => {
          const next = [...prev, newPath];
          drawnPathsRef.current = next;
          pushEditorHistory('draw-shape', { drawnPaths: next });
          return next;
        });
        setIsDirty(true);
        // Ready to be moved, resized or deleted.
        setSelectedDrawing({ kind: 'overlay', id: newPath.id });
        justDrewRef.current = true;
      }
      shapeStartRef.current = null;
      shapeEndRef.current = null;
      drawDraggedRef.current = false;
      return;
    }

    const parts = [...strokePartsRef.current, currentDrawPath.current].filter(p => p.length > 1);
    strokePartsRef.current = [];
    if (drawDraggedRef.current && parts.length > 0) {
      justDrewRef.current = true;
      setSelectedDrawing(null);
      // Drag produced a freehand stroke — suppress the trailing click annotation
      if (activeTool === 'highlight') {
        skipNextHighlightClickRef.current = true;
        // Over text, the highlighter marks the words like selecting them would.
        const engine = engineRef.current;
        const page = doc?.pages[currentPage];
        if (engine && doc && page && renderResult) {
          const stroke = currentDrawPath.current.map(pt => {
            const { pdfX, pdfY } = canvasToPdf(pt.x, pt.y, scale, renderResult.pageWidth, renderResult.pageHeight, page.mediaBox.x, page.mediaBox.y, page.rotate);
            return { x: pdfX, y: pdfY };
          });
          const quads = engine.strokeToTextQuads(stroke, renderResult.textLines);
          if (quads) {
            try {
              engine.addMarkupAnnotation(doc, currentPage, quads, hexToRGB(highlightColor), 'Highlight');
              const box = inkBox(currentPage);
              const mark: DrawnPath = { id: `mark-${Date.now()}`, type: 'highlight', color: highlightColor, size: highlightSize, points: [...currentDrawPath.current] };
              if (box) setSettledInk(prev => ({ ...prev, [currentPage]: { texts: [], images: [], signatures: [], box, scale, paths: [...(prev[currentPage]?.paths ?? []), mark] } }));
              pushEditorHistory('highlight');
              setIsDirty(true);
              setRenderKey(k => k + 1);
              currentDrawPath.current = [];
              drawDraggedRef.current = false;
              return;
            } catch (err) {
              console.warn('[Editor] Highlight on the words failed, keeping the stroke:', err);
            }
          }
        }
      }
      const newPaths = parts.map((points): DrawnPath => ({
        id: Math.random().toString(36).substr(2, 9),
        type: activeTool as PathType,
        kind: 'freehand',
        color: activeTool === 'draw' ? drawColor : highlightColor,
        size: activeTool === 'draw' ? drawSize : highlightSize,
        points: [...points],
      }));

      setDrawnPaths((prev) => {
        const next = [...prev, ...newPaths];
        drawnPathsRef.current = next;
        pushEditorHistory(activeTool === 'highlight' ? 'highlight-stroke' : 'draw-stroke', { drawnPaths: next });
        return next;
      });
      setIsDirty(true);
    }
    currentDrawPath.current = [];
    drawDraggedRef.current = false;
  }, [isDrawing, activeTool, drawMode, drawColor, drawSize, highlightColor, highlightSize, pushEditorHistory, markForRedaction, doc, currentPage, renderResult, scale, inkBox]);

  // The mouse is followed past the page's edge, so a stroke goes on when it comes back.
  useEffect(() => {
    if (!isDrawing) return;
    const release = (e: MouseEvent) => {
      handleDrawEnd();
      if (!overlayRef.current?.contains(e.target as Node)) {
        // No click follows on the page: the next one is a click of its own.
        skipNextHighlightClickRef.current = false;
        justDrewRef.current = false;
      }
    };
    const move = (e: MouseEvent) => {
      // Let go outside the window.
      if (e.buttons % 2 === 0) release(e);
      else handleDrawMove(e);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', release);
    const { userSelect } = document.body.style;
    document.body.style.userSelect = 'none';
    return () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', release);
      document.body.style.userSelect = userSelect;
    };
  }, [isDrawing, handleDrawMove, handleDrawEnd]);

  const openLinkHover = useCallback((link: import('@/engine').PageLinkInfo) => {
    if (linkHoverTimerRef.current) {
      clearTimeout(linkHoverTimerRef.current);
      linkHoverTimerRef.current = null;
    }
    // Already showing this link — don't reset state (avoids flicker / remount)
    if (
      selectedLink?.ref.toKey() === link.ref.toKey()
      && (linkPopoverMode === 'hover' || linkPopoverMode === 'edit')
    ) {
      return;
    }
    if (linkPopoverMode === 'edit') return;
    setSelectedLink(link);
    setLinkDraftUrl(link.url || '');
    setLinkDisplayDraft(resolveLinkDisplay(link).text);
    setLinkPopoverMode('hover');
  }, [linkPopoverMode, selectedLink, resolveLinkDisplay]);

  const scheduleLinkHoverClose = useCallback(() => {
    if (linkPopoverMode === 'edit') return;
    if (linkPopoverHoverRef.current) return;
    if (linkHoverTimerRef.current) clearTimeout(linkHoverTimerRef.current);
    linkHoverTimerRef.current = setTimeout(() => {
      linkHoverTimerRef.current = null;
      if (linkPopoverHoverRef.current) return;
      setLinkPopoverMode((mode) => {
        if (mode === 'hover') {
          setSelectedLink(null);
          return null;
        }
        return mode;
      });
    }, 700);
  }, [linkPopoverMode]);

  const handleCanvasMouseMove = useCallback((e: React.MouseEvent) => {
    if (!linksHighlighted || !doc || !engineRef.current || !renderResult || editingLine) return;
    if (linkPopoverMode === 'edit') return;
    if (['draw', 'highlight', 'erase'].includes(activeTool)) return;
    // Pointer is over the popover — keep it open
    if (linkPopoverHoverRef.current) return;

    const rect = canvasContainerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const cssX = e.clientX - rect.left;
    const cssY = e.clientY - rect.top;
    const page = doc.pages[currentPage];
    const { pdfX, pdfY } = canvasToPdf(
      cssX, cssY, scale,
      renderResult.pageWidth, renderResult.pageHeight,
      page.mediaBox.x, page.mediaBox.y,
    );
    const hit = engineRef.current.hitTestPageLink(doc, currentPage, pdfX, pdfY);
    if (hit) {
      openLinkHover(hit);
    } else if (linkPopoverMode === 'hover') {
      scheduleLinkHoverClose();
    }
  }, [
    linksHighlighted, doc, renderResult, editingLine,
    linkPopoverMode, activeTool, currentPage, scale, openLinkHover, scheduleLinkHoverClose,
  ]);

  const handleCanvasMouseLeave = useCallback((e: React.MouseEvent) => {
    const next = e.relatedTarget as HTMLElement | null;
    if (next?.closest?.('[data-link-popover]')) return;
    if (linkPopoverMode === 'hover' && !linkPopoverHoverRef.current) {
      scheduleLinkHoverClose();
    }
  }, [linkPopoverMode, scheduleLinkHoverClose]);

  const closeLinkPopover = useCallback(() => {
    if (linkHoverTimerRef.current) {
      clearTimeout(linkHoverTimerRef.current);
      linkHoverTimerRef.current = null;
    }
    setLinkPopoverMode(null);
    setSelectedLink(null);
    setLinkDraftUrl('');
    setLinkDisplayDraft('');
    // The popover unmounts under the pointer, so its mouseleave never fires.
    linkPopoverHoverRef.current = false;
  }, []);

  const scanPageLinks = useCallback(() => {
    if (!doc || !engineRef.current) return;
    try {
      setPageLinks(engineRef.current.listPageLinks(doc, currentPage));
      setLinksHighlighted(true);
      setLinkCreatePending(false);
      closeLinkPopover();
    } catch (err) {
      console.warn('[Editor] Scan links failed:', err);
    }
  }, [doc, currentPage, closeLinkPopover]);

  /**
   * Toolbar selection. Link is not a separate canvas mode: it opens Edit Text
   * with the page's links highlighted, where links are added and edited.
   */
  const selectTool = useCallback((tool: EditorTool) => {
    if (tool === 'link') {
      setActiveTool('text');
      setIsPanelOpen(true);
      scanPageLinks();
      return;
    }
    setActiveTool(tool);
    // On phones the options cover the page: open them only where they come first.
    setIsPanelOpen(!isMobile || !['select', 'text', 'addtext'].includes(tool));
  }, [scanPageLinks, isMobile]);

  const handleApplyRedactions = useCallback(async (): Promise<boolean> => {
    if (!doc || !engineRef.current) return false;
    const okRedact = await confirmDialog({
      title: 'Remove what you marked?',
      description: 'The marked text and pictures are taken out of the PDF, not just covered. This can\'t be undone once you download it.',
      confirmLabel: 'Remove for good',
      destructive: true,
    });
    if (!okRedact) return false;
    try {
      setIsSaving(true);
      const pages = [...new Set(redactionMarks.map((m) => m.pageIndex))];
      for (const p of pages) if (!historyRef.current.hasPage(p)) pushEditorHistory('baseline', undefined, p);
      const batchId = `redact-${Date.now()}`;
      for (const p of pages) {
        await engineRef.current.applyRedactions(doc, p);
        pushEditorHistory('apply-redactions', undefined, p, batchId);
      }
      setIsDirty(true);
      setRenderKey(k => k + 1);
      setThumbnailKey(k => k + 1);
      return true;
    } catch (err) {
      setError(actionErrorMessage('Couldn\'t remove the marked content', err));
      return false;
    } finally {
      setIsSaving(false);
    }
  }, [doc, redactionMarks, pushEditorHistory, setIsDirty]);

  // ── Forms: making and filling them ──
  const formTools = useFormTools({
    engineRef, doc, currentPage, fileName, fields: formFields, setFields: setFormFields,
    settle: settleEdits, makeUpright, ensureBaseline: ensureHistoryBaseline,
    record: useCallback((label: string, page: number, batchId?: string) => pushEditorHistory(label, undefined, page, batchId), [pushEditorHistory]),
    changed: bumpRender,
    onError: useCallback((what: string, err: unknown) => {
      console.error('[Editor] Form change failed:', err);
      setError(actionErrorMessage(what, err));
    }, []),
  });
  const buildingForm = activeTool === 'forms' && formTools.mode === 'build';
  useFormShortcuts(buildingForm, formTools.shortcuts);
  /** Every field in the document; only the Forms panel needs them. */
  const allFormFields = useMemo(() => {
    void renderKey;
    void formFields;
    return doc && engineModule && activeTool === 'forms' ? engineModule.listAllFormWidgets(doc) : [];
  }, [doc, engineModule, activeTool, renderKey, formFields]);

  const handleFormSign = useCallback((field: AcroFormWidget) => {
    const target = pdfSignatureFields.find(f => f.id === field.ref.toKey());
    selectTool('sign');
    if (!target) return;
    setSelectedPdfSigFieldId(target.id);
    void placeLibrarySignatureIntoField(target);
  }, [pdfSignatureFields, selectTool, placeLibrarySignatureIntoField]);

  const handleFormPress = useCallback((field: AcroFormWidget) => {
    if (!doc || !engineRef.current) return;
    const { action } = engineRef.current.readFieldSettings(doc, field);
    if (action.type === 'reset') void formTools.clear();
    // Only ordinary addresses: a PDF can carry anything here.
    else if (action.type === 'link' && /^(https?:|mailto:)/i.test(action.url)) window.open(action.url, '_blank', 'noopener,noreferrer');
    else if (action.type === 'print') void noticeDialog({ title: 'Print button', description: 'This button prints the form when it is opened in a PDF reader.' });
  }, [doc, formTools]);

  const saveLinkFromPopover = useCallback(async (andClose = true) => {
    if (!doc || !engineRef.current || !selectedLink) {
      if (andClose) closeLinkPopover();
      return;
    }
    const url = linkDraftUrl.trim();
    if (!url || url === 'https://') {
      if (andClose) closeLinkPopover();
      return;
    }

    try {
      const display = resolveLinkDisplay(selectedLink);
      // Update display text in the PDF if the user changed it
      if (display.line && linkDisplayDraft !== display.text && display.end > display.start) {
        const line = display.line;
        const nextText =
          line.text.slice(0, display.start) + linkDisplayDraft + line.text.slice(display.end);
        const page = doc.pages[currentPage];
        const bytes = engineRef.current.getPageContentBytes(page, doc.objects);
        const editResult = engineRef.current.applyLineTextEdit(
          bytes, page, doc.objects, line, nextText, renderResult?.documentFlow,
        );
        await engineRef.current.updatePageContent(
          page.contentRefs, editResult.newContentBytes, doc.objects,
        );
      }

      if (url !== selectedLink.url) {
        engineRef.current.updatePageLinkUrl(doc, currentPage, selectedLink, url);
      }
      setIsDirty(true);
      setRenderKey(k => k + 1);
      if (andClose) closeLinkPopover();
    } catch (err) {
      console.warn('[Editor] Save link failed:', err);
    }
  }, [
    doc, selectedLink, linkDraftUrl, linkDisplayDraft, resolveLinkDisplay,
    currentPage, renderResult, closeLinkPopover,
  ]);

  const removeLinkFromPopover = useCallback(() => {
    if (!doc || !engineRef.current || !selectedLink) {
      closeLinkPopover();
      return;
    }
    try {
      engineRef.current.removePageLink(doc, currentPage, selectedLink.ref);
      setIsDirty(true);
      setRenderKey(k => k + 1);
      closeLinkPopover();
    } catch (err) {
      console.warn('[Editor] Remove link failed:', err);
    }
  }, [doc, selectedLink, currentPage, closeLinkPopover]);

  const handleFloatingTextPointerDown = useCallback((e: React.PointerEvent, id: string) => {
    e.stopPropagation();
    if (activeFloatingTextIdRef.current !== id) focusFloatingTextIdRef.current = id;
    setActiveFloatingTextId(id);
    setActiveFloatingImageId(null);
    const box = floatingTexts.find(b => b.id === id);
    if (!box) return;
    dragInfo.current = {
      id,
      type: 'text',
      startX: e.clientX,
      startY: e.clientY,
      startPdfX: box.pdfX,
      startPdfY: box.pdfY
    };
    let moved = false;

    const handleMove = (me: PointerEvent) => {
      if (!dragInfo.current || !doc || !renderResult) return;
      const dx = me.clientX - dragInfo.current.startX;
      const dy = me.clientY - dragInfo.current.startY;
      const pdfDx = dx / scale;
      const pdfDy = -dy / scale;

      const { startPdfX, startPdfY } = dragInfo.current;

      moved = true;
      updateFloatingTexts(prev => prev.map(p => p.id === id ? {
        ...p,
        pdfX: startPdfX + pdfDx,
        pdfY: startPdfY + pdfDy,
      } : p));
    };

    const handleUp = () => {
      dragInfo.current = null;
      if (moved) recordFloatingTexts('move-text-box');
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
  }, [floatingTexts, scale, doc, renderResult, updateFloatingTexts, recordFloatingTexts]);

  const handleFloatingImagePointerDown = useCallback((e: React.PointerEvent, id: string) => {
    e.stopPropagation();
    setActiveFloatingImageId(id);
    setActiveFloatingTextId(null);
    const box = floatingImages.find(b => b.id === id);
    if (!box) return;
    dragInfo.current = {
      id,
      type: 'image',
      startX: e.clientX,
      startY: e.clientY,
      startPdfX: box.pdfX,
      startPdfY: box.pdfY
    };
    let moved = false;

    const handleMove = (me: PointerEvent) => {
      if (!dragInfo.current || !doc || !renderResult) return;
      const dx = me.clientX - dragInfo.current.startX;
      const dy = me.clientY - dragInfo.current.startY;
      const pdfDx = dx / scale;
      const pdfDy = -dy / scale;

      const { startPdfX, startPdfY } = dragInfo.current;

      moved = true;
      updateFloatingImages(prev => prev.map(p => p.id === id ? {
        ...p,
        pdfX: startPdfX + pdfDx,
        pdfY: startPdfY + pdfDy,
      } : p));
    };

    const handleUp = () => {
      dragInfo.current = null;
      if (moved) recordFloatingImages('move-image');
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
  }, [floatingImages, scale, doc, renderResult, updateFloatingImages, recordFloatingImages]);

  const handleFloatingImageRotateDown = useCallback((e: React.PointerEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();

    const parentEl = (e.currentTarget as HTMLElement).closest('.floating-image-container');
    if (!parentEl) return;

    const rect = parentEl.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;

    const fi = floatingImagesRef.current.find(f => f.id === id);
    const initialRot = fi?.rotation || 0;
    const startAngle = Math.atan2(e.clientY - centerY, e.clientX - centerX) * (180 / Math.PI);
    let rotated = false;

    const onPointerMove = (ev: PointerEvent) => {
      const currentAngle = Math.atan2(ev.clientY - centerY, ev.clientX - centerX) * (180 / Math.PI);
      const diff = currentAngle - startAngle;
      let newRot = Math.round((initialRot + diff) % 360);
      if (newRot < 0) newRot += 360;
      if (ev.shiftKey) {
        newRot = Math.round(newRot / 15) * 15;
      }
      rotated = true;
      updateFloatingImages(prev => prev.map(p => p.id === id ? { ...p, rotation: newRot } : p));
    };

    const onPointerUp = () => {
      if (rotated) recordFloatingImages('rotate-image');
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
  }, [updateFloatingImages, recordFloatingImages]);

  const handleImageUpload = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      const dataUrl = event.target?.result as string;
      const img = new window.Image();
      img.onload = async () => {
        // Always convert to JPEG — engine image XObjects use DCTDecode
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0);
        const jpegDataUrl = canvas.toDataURL('image/jpeg', 0.92);

        // Replace embedded PDF image in-place (same cm / bbox)
        if (replacingEmbeddedImageRef.current && doc && engineRef.current) {
          const target = replacingEmbeddedImageRef.current;
          replacingEmbeddedImageRef.current = null;
          try {
            await engineRef.current.replaceImageXObject(doc, currentPage, target, jpegDataUrl);
            pushEditorHistory('replace-image');
            setIsDirty(true);
            setSelectedDisplayItem(null);
            setRenderKey(k => k + 1);
          } catch (err) {
            console.error('[Editor] Replace embedded image failed:', err);
            setError(actionErrorMessage('Couldn\'t replace the text', err));
          }
          return;
        }

        if (replacingImageIdRef.current) {
          const replacingId = replacingImageIdRef.current;
          updateFloatingImages(prev => prev.map(p => p.id === replacingId ? { ...p, dataUrl: jpegDataUrl } : p), 'replace-image');
          replacingImageIdRef.current = null;
          return;
        }

        // Add new floating image
        if (!doc) return;
        const page = doc.pages[currentPage];
        if (!page) return;

        let pdfWidth = img.width;
        let pdfHeight = img.height;
        const maxDim = 200;
        if (pdfWidth > maxDim || pdfHeight > maxDim) {
          const ratio = Math.min(maxDim / pdfWidth, maxDim / pdfHeight);
          pdfWidth *= ratio;
          pdfHeight *= ratio;
        }

        const pdfX = page.mediaBox.width / 2 - pdfWidth / 2;
        const pdfY = page.mediaBox.height / 2 + pdfHeight / 2;

        const newImg: FloatingImage = {
          id: Math.random().toString(36).substr(2, 9),
          pdfX,
          pdfY,
          pdfWidth,
          pdfHeight,
          dataUrl: jpegDataUrl,
        };
        updateFloatingImages(prev => [...prev, newImg], 'add-image');
        setActiveFloatingImageId(newImg.id);
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [doc, currentPage, renderResult, pushEditorHistory, updateFloatingImages]);

  const toEditableImage = useCallback((item: ImageItem): EditableObject => ({
    id: `sel-image-${item.name}`,
    kind: 'image',
    bbox: { x: item.x, y: item.y, width: item.width, height: item.height },
    ctm: item.ctm
      ? [item.ctm.a, item.ctm.b, item.ctm.c, item.ctm.d, item.ctm.e, item.ctm.f]
      : [item.width, 0, 0, item.height, item.x, item.y],
    source: item,
  }), []);

  const handleEmbeddedImageMove = useCallback(async (pdfDx: number, pdfDy: number) => {
    if (!doc || !engineRef.current || selectedDisplayItem?.type !== 'image') return;
    const item = selectedDisplayItem as ImageItem;
    const editable = toEditableImage(item);
    const moved = transformObject(editable, { dx: pdfDx, dy: pdfDy });
    await applyObjectTransform(doc, currentPage, editable, moved.ctm);
    pushEditorHistory('move-image');
    setIsDirty(true);
    setSelectedDisplayItem(null);
    setRenderKey(k => k + 1);
  }, [doc, currentPage, selectedDisplayItem, toEditableImage, pushEditorHistory]);

  const handleEmbeddedImageResize = useCallback(async (newWidth: number, newHeight: number) => {
    if (!doc || !engineRef.current || selectedDisplayItem?.type !== 'image') return;
    const item = selectedDisplayItem as ImageItem;
    const editable = toEditableImage(item);
    // Keep screen top-left fixed → PDF x fixed, top (y+h) fixed
    const top = item.y + item.height;
    const newY = top - newHeight;
    const newCtm = [newWidth, 0, 0, newHeight, item.x, newY];
    await applyObjectTransform(doc, currentPage, editable, newCtm);
    pushEditorHistory('resize-image');
    setIsDirty(true);
    setSelectedDisplayItem(null);
    setRenderKey(k => k + 1);
  }, [doc, currentPage, selectedDisplayItem, toEditableImage, pushEditorHistory]);

  const handleReplaceEmbeddedImage = useCallback(() => {
    if (selectedDisplayItem?.type !== 'image') return;
    replacingEmbeddedImageRef.current = selectedDisplayItem as ImageItem;
    replacingImageIdRef.current = null;
    fileInputRef.current?.click();
  }, [selectedDisplayItem]);

  const handleCopyEmbeddedImage = useCallback(async () => {
    if (!doc || !selectedDisplayItem || selectedDisplayItem.type !== 'image') return;
    const item = selectedDisplayItem as ImageItem;
    const page = doc.pages[currentPage];
    try {
      const dataUrl = await extractImageItemDataUrl(item, page, doc.objects);
      if (!dataUrl) return;

      // 1. Copy image to system clipboard if supported
      try {
        const res = await fetch(dataUrl);
        const blob = await res.blob();
        if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
          await navigator.clipboard.write([
            new ClipboardItem({ [blob.type || 'image/png']: blob }),
          ]);
        }
      } catch (clipErr) {
        console.warn('[Editor] System clipboard copy failed:', clipErr);
      }

      // 2. Duplicate as a floating image overlay on the page
      const newImg: FloatingImage = {
        id: `copy-img-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
        pdfX: item.x + 20,
        pdfY: (item.y + item.height) - 20,
        pdfWidth: item.width,
        pdfHeight: item.height,
        dataUrl,
      };

      updateFloatingImages(prev => [...prev, newImg], 'copy-image');
      setActiveFloatingImageId(newImg.id);
    } catch (e) {
      console.error('[Editor] Copy image failed:', e);
    }
  }, [doc, currentPage, selectedDisplayItem, updateFloatingImages]);

  // ── Hidden / line input — preview only; PDF commits on submit ──
  const handleHiddenInput = useCallback((e: React.FormEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    if (!editingLine) return;
    const el = e.target as HTMLTextAreaElement | HTMLInputElement;
    const newVal = el.value;
    const oldVal = editTextRef.current;
    const sel = el.selectionStart ?? newVal.length;
    const delta = newVal.length - oldVal.length;
    const editAt = Math.min(sel - Math.max(0, delta), oldVal.length);


    if (delta !== 0 || newVal !== oldVal) {
      setEditStyleOverrides(prev => prev.flatMap(ov => {
        const next = remapStyleRange(ov.start, ov.end, editAt, delta);
        return next ? [{ ...ov, ...next }] : [];
      }).filter(ov => ov.end > ov.start));
      pendingStylesRef.current = pendingStylesRef.current.flatMap(p => {
        const next = remapStyleRange(p.start, p.end, editAt, delta);
        return next ? [{ ...p, ...next }] : [];
      }).filter(p => p.end > p.start);
    }

    // Inherit caret-local style, then let explicit typingStyle (sidebar) win.
    // Never inherit fontFamily — seeded display names strip Bold and would
    // force synthetic weight over the PDF face in the overlay.
    const anchor = editAnchorLineRef.current;
    const inherited = anchor
      ? resolveTypingStyleFromCaret(
          anchor,
          editAt,
          renderResult?.fonts,
          strokePaths,
          pendingStylesRef.current.map(p => ({
            start: p.start,
            end: p.end,
            bold: p.patch.bold,
            italic: p.patch.italic,
            underline: p.patch.underline,
            color: p.patch.color,
            fontSize: p.patch.fontSize,
          })),
          oldVal,
          initialRunTextRef.current || anchor.text,
        )
      : {};
    const explicit = typingStyleRef.current;
    const ts: TypingStyle = {
      ...inherited,
      ...explicit,
      // Only apply a font family the user picked in the sidebar
      ...(explicit.fontFamily != null ? { fontFamily: explicit.fontFamily } : { fontFamily: undefined }),
    };
    if (explicit.fontFamily == null) delete ts.fontFamily;

    // After deleting out of a sized override, drop sticky fontSize so neighbors
    // and further typing return to the surrounding size.
    if (delta < 0 && explicit.fontSize != null) {
      const stillInSized = pendingStylesRef.current.some(
        p => sel >= p.start && sel < p.end && p.patch.fontSize != null,
      );
      if (!stillInSized && inherited.fontSize != null && explicit.fontSize !== inherited.fontSize) {
        typingStyleRef.current = { ...explicit, fontSize: inherited.fontSize };
        ts.fontSize = inherited.fontSize;
        setTextFontSize(inherited.fontSize);
      }
    }

    // Only paint live overrides when style differs from the caret run.
    // Matching inserts stay in the run's span (no 1-glyph splits that break
    // bold face / underline continuity). Drawn underlines
    // grow with the text when the engine lays the line out again.
    if (delta > 0) {
      const styleIdx = editAt > 0 ? editAt - 1 : 0;
      // Redistribute current text onto frozen runs — do NOT use raw anchor
      // indices (they walk into later segments as the caret advances).
      const destRun = anchor
        ? runAtDistributedEditIndex(
            anchor,
            initialRunTextRef.current || anchor.text,
            oldVal,
            styleIdx,
          )
        : null;
      const destFd = destRun && renderResult ? renderResult.fonts.get(destRun.fontName) : undefined;
      const destFlags = destRun
        ? resolveRunStyleFlags(destRun.fontName, destFd)
        : { bold: false, italic: false };
      const destUl = destRun
        ? !!(destRun.isUnderline || runHasPathUnderline(destRun, strokePaths))
        : false;
      const destFs = destRun ? visualFontSize(destRun) : 0;
      const colorDiffers = (() => {
        if (ts.color == null || !destRun?.fillColor) return ts.color != null && !destRun?.fillColor;
        const [r, g, b] = destRun.fillColor;
        const runHex = '#' + [r, g, b].map(c => Math.round(c * 255).toString(16).padStart(2, '0')).join('');
        return ts.color.toLowerCase() !== runHex.toLowerCase();
      })();
      // Compare against the destination run — inherited color/size that already
      // match must NOT force live overrides (that split every glyph into its
      // own span and breaks bold/underline continuity).
      const differs =
        (ts.bold != null && ts.bold !== destFlags.bold)
        || (ts.italic != null && ts.italic !== destFlags.italic)
        || (ts.underline != null && ts.underline !== destUl)
        || (ts.fontSize != null && Math.abs(ts.fontSize - destFs) > 0.5)
        || (explicit.fontFamily != null)
        || colorDiffers;

      const insertStart = sel - delta;
      const insertEnd = sel;
      const insertedText = newVal.slice(insertStart, insertEnd);
      const onlyWhitespace = /^\s+$/.test(insertedText);

      if (differs) {
        // Only queue properties that actually differ from the destination run.
        // Seeded typingStyle always carries bold/italic/color — piggybacking those
        // onto a fontSize-only insert created per-glyph bold overrides and, for
        // spaces, bold-only commit patches that flipped neighboring unbold runs.
        const patch: Partial<TextStyleUI> = {};
        if (ts.bold != null && ts.bold !== destFlags.bold) patch.bold = ts.bold;
        if (ts.italic != null && ts.italic !== destFlags.italic) patch.italic = ts.italic;
        if (ts.underline != null && ts.underline !== destUl) patch.underline = ts.underline;
        if (ts.color != null && colorDiffers) patch.color = ts.color;
        // Spaces: never commit a larger fontSize (that invents rivers via trailing
        // shifts). Still paint typing-size spaces in the live overlay so the
        // caret doesn't look like it's arrow-skipping through the next word.
        if (ts.fontSize != null && !onlyWhitespace && Math.abs(ts.fontSize - destFs) > 0.5) {
          patch.fontSize = ts.fontSize;
        }
        if (explicit.fontFamily != null) patch.fontFamily = ts.fontFamily;
        const hasPatch = Object.keys(patch).length > 0;
        if (hasPatch) {
          pendingStylesRef.current = [...pendingStylesRef.current, { patch, start: insertStart, end: insertEnd }];
          setEditStyleOverrides(prev => [
            ...prev,
            {
              start: insertStart,
              end: insertEnd,
              bold: patch.bold,
              italic: patch.italic,
              underline: patch.underline,
              color: patch.color,
              fontSize: patch.fontSize,
              fontFamily: patch.fontFamily,
            },
          ]);
        }
        if (
          onlyWhitespace
          && ts.fontSize != null
          && Math.abs(ts.fontSize - destFs) > 0.5
        ) {
          setEditStyleOverrides(prev => [
            ...prev,
            { start: insertStart, end: insertEnd, fontSize: ts.fontSize },
          ]);
        }
      }
    }

    // Do NOT live-collapse spaces while typing — rewriting the textarea mid-
    // keystroke made Space feel broken (2nd+ press) and jumped the caret.
    // Rivers are still collapsed on commit (see handleEditSubmit).
    editTextRef.current = newVal;
    setEditText(newVal);
    setCaretPos(sel);
    const selEnd = el.selectionEnd ?? sel;
    editSelRef.current = { start: sel, end: selEnd };
    setEditSel({ start: sel, end: selEnd });
    caretVisibleRef.current = true;
  }, [editingLine, renderResult, strokePaths]);

  const handleHiddenKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Let the browser handle Ctrl+Z / Ctrl+Y for in-progress typing (native textarea undo).
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'y')) {
      e.stopPropagation();
      return;
    }
    if (!editingLine) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleEditSubmit();
    } else if (e.key === 'Enter' && e.shiftKey) {
      e.preventDefault();
      void handleDuplicateLineBelow();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      handleEditCancel();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
      setTimeout(() => {
        const el = hiddenInputRef.current;
        if (!el) return;
        const start = el.selectionStart ?? caretPos;
        const end = el.selectionEnd ?? start;
        setCaretPos(start);
        editSelRef.current = { start, end };
        setEditSel({ start, end });
        caretVisibleRef.current = true;
      }, 0);
    }
  }, [editingLine, caretPos, handleEditSubmit, handleEditCancel, handleDuplicateLineBelow]);

  const handleHiddenBlur = useCallback(() => {
    if (!editingLine) return;
    if (blurTimeoutRef.current) {
      clearTimeout(blurTimeoutRef.current);
    }
    blurTimeoutRef.current = setTimeout(() => {
      blurTimeoutRef.current = null;
      // Sidebar / font <select> uses data-keep-text-edit — keep edit open.
      // Do NOT refocus the textarea here or the native dropdown closes instantly.
      const active = document.activeElement as HTMLElement | null;
      if (active?.closest?.('[data-keep-text-edit]')) {
        return;
      }
      if (editingLineRef.current) {
        handleEditSubmit();
      }
    }, 150);
  }, [editingLine, handleEditSubmit]);

  // ── Navigation handlers ──
  const goToPrev = useCallback(async () => {
    await settleEdits();
    await commitDrawingsToPdf();
    closeLinkPopover();
    setLinkCreatePending(false);
    setCurrentPage(p => Math.max(0, p - 1));
  }, [settleEdits, commitDrawingsToPdf, closeLinkPopover]);

  const goToPage = useCallback(async (index: number) => {
    await settleEdits();
    await commitDrawingsToPdf();
    closeLinkPopover();
    setLinkCreatePending(false);
    if (index === currentPage) scrollToPage(index);
    setCurrentPage(index);
  }, [settleEdits, commitDrawingsToPdf, closeLinkPopover, currentPage, scrollToPage]);

  /** Work on a page that is on screen already: the view stays where it is. */
  const takeUpPage = useCallback(async (index: number) => {
    if (index === currentPage) { viewPageRef.current = null; return; }
    if (viewPageRef.current === index) return;
    viewPageRef.current = index;
    await settleEdits();
    await commitDrawingsToPdf();
    if (viewPageRef.current !== index) return;
    closeLinkPopover();
    setLinkCreatePending(false);
    setCurrentPage(index);
  }, [settleEdits, commitDrawingsToPdf, closeLinkPopover, currentPage]);

  /** The page that takes up most of the view becomes the current one. */
  const handleViewScroll = useCallback(() => {
    const viewport = scrollViewportRef.current;
    const stack = stackRef.current;
    if (!viewport || !stack || editingLineRef.current || activeFloatingTextId || isDrawing) return;
    if (Math.abs(viewport.scrollTop - ownScrollRef.current) < 1.5) return;
    ownScrollRef.current = -1;
    const top = viewport.getBoundingClientRect().top - stack.getBoundingClientRect().top;
    const seen = ({ top: t, height }: { top: number; height: number }) => Math.min(t + height, top + viewport.clientHeight) - Math.max(t, top);
    let best = currentPage;
    pageLayout.places.forEach((p, i) => { if (seen(p) > seen(pageLayout.places[best] ?? p) + 1) best = i; });
    const now = pageLayout.places[currentPage];
    if (now && best !== currentPage && (seen(now) >= now.height - 2 || seen(now) >= seen(pageLayout.places[best]) * 0.5)) return;
    void takeUpPage(best);
  }, [activeFloatingTextId, isDrawing, currentPage, pageLayout, takeUpPage]);

  /** A click on another page works there at once, as if it had been the current one. */
  const handleSlotClick = useCallback(async (index: number, e: React.MouseEvent) => {
    if (panDragRef.current?.moved || isPanning) return;
    const at = { clientX: e.clientX, clientY: e.clientY, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey };
    const wanted = takeUpPage(index);
    await wanted;
    for (let i = 0; i < 100 && readyPageRef.current !== index; i++) await new Promise(r => setTimeout(r, 30));
    if (readyPageRef.current !== index || ['draw', 'highlight', 'erase', 'redact'].includes(activeTool)) return;
    const target = document.elementsFromPoint(at.clientX, at.clientY).find(el => canvasContainerRef.current?.contains(el));
    if (target instanceof HTMLElement) target.focus();
    target?.dispatchEvent(new MouseEvent('click', { ...at, bubbles: true, cancelable: true }));
  }, [takeUpPage, isPanning, activeTool]);

  /** Go to a field, on whichever page it is, and start typing in it. */
  const goToFormField = useCallback(async (field: AcroFormWidget) => {
    if (!doc || !engineRef.current) return;
    const key = field.ref.toKey();
    const engine = engineRef.current;
    const page = doc.pages.findIndex((_, i) => engine.detectFormFieldsOnPage(doc, i).some(f => f.ref.toKey() === key));
    if (page < 0) return;
    if (page !== currentPage) await goToPage(page);
    if (isMobile) setIsPanelOpen(false);
    // The page may still be drawing: wait for the field to turn up.
    for (let i = 0; i < 40; i++) {
      const el = document.querySelector<HTMLElement>(`[data-form-key="${key}"]`);
      if (el) { el.scrollIntoView({ block: 'center', inline: 'nearest' }); el.focus({ preventScroll: true }); return; }
      await new Promise(r => setTimeout(r, 50));
    }
  }, [doc, currentPage, goToPage, isMobile]);

  const goToNext = useCallback(async () => {
    await settleEdits();
    await commitDrawingsToPdf();
    closeLinkPopover();
    setLinkCreatePending(false);
    setCurrentPage(p => Math.min(totalPages - 1, p + 1));
  }, [settleEdits, totalPages, commitDrawingsToPdf, closeLinkPopover]);

  const zoomIn = useCallback(() => {
    setScale(s => Math.min(4, Math.round((s + 0.25) * 100) / 100));
  }, []);

  const zoomOut = useCallback(() => {
    setScale(s => Math.max(0.5, Math.round((s - 0.25) * 100) / 100));
  }, []);

  const fitWidth = useCallback(() => {
    const viewport = scrollViewportRef.current;
    const page = doc?.pages[currentPage];
    if (!viewport || !page) return;
    const width = page.rotate % 180 === 0 ? page.mediaBox.width : page.mediaBox.height;
    const margin = isMobile ? 16 : 64;
    setScale(Math.min(4, Math.max(0.5, Math.floor(((viewport.clientWidth - margin) / width) * 100) / 100)));
  }, [doc, currentPage, isMobile]);

  /** A page whose content is one big picture, with no text to click on. */
  const isScannedPage = useMemo(() => {
    if (!renderResult || renderResult.textLines.length > 0) return false;
    const area = renderResult.pageWidth * renderResult.pageHeight;
    return displayItems.some(item => item.type === 'image' && Math.abs(item.width * item.height) > area * 0.5);
  }, [renderResult, displayItems]);
  const [scanHintDismissed, setScanHintDismissed] = useState(false);

  // On phones, open the document fitted to the screen width instead of at 100%.
  const fittedDocRef = useRef<PDFDocumentData | null>(null);
  useEffect(() => {
    if (!isMobile || !doc || fittedDocRef.current === doc) return;
    const viewport = scrollViewportRef.current;
    const firstPage = doc.pages[0];
    if (!viewport || !firstPage) return;
    fittedDocRef.current = doc;
    const fit = (viewport.clientWidth - 16) / firstPage.mediaBox.width;
    if (fit < 1) setScale(Math.max(0.5, Math.floor(fit * 100) / 100));
  }, [isMobile, doc]);

  // Trackpad pinch / Ctrl+wheel zoom (browsers fire wheel+ctrlKey for pinch)
  useEffect(() => {
    if (isLoading || !doc) return;
    const viewport = scrollViewportRef.current;
    if (!viewport) return;

    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      e.stopPropagation();

      const intensity = Math.max(0.05, Math.min(0.25, Math.abs(e.deltaY) * 0.012));
      const direction = e.deltaY < 0 ? 1 : -1;
      const view = viewport.getBoundingClientRect();
      zoomAtRef.current = { x: e.clientX - view.left, y: e.clientY - view.top };
      setScale(s => {
        const next = s + direction * intensity;
        const clamped = Math.min(4, Math.max(0.5, next));
        return Math.round(clamped * 100) / 100;
      });
    };

    viewport.addEventListener('wheel', onWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', onWheel);
  }, [doc, isLoading]);
  // ── Watermark Handlers ──
  const handleWatermarkImageUpload = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // The original file stays the preview and the label; the PDF gets a JPEG
    // plus, for images with transparency, a soft mask built from the alpha.
    // All of it is set together once ready, so "Loaded" means "can apply".

    const reader = new FileReader();
    reader.onload = async (ev) => {
      const dataUrl = ev.target?.result as string;
      const img = new window.Image();
      img.onload = () => {
        // Convert the image to JPEG using a canvas because the simplified PDF engine
        // only correctly supports image/jpeg (DCTDecode) without complex FlateDecode logic.
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          // Fill with white background in case of transparent PNG
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0);

          // Transparency (a logo on a clear background) becomes a soft mask,
          // so the white the JPEG is flattened onto doesn't cover the page.
          const alphaCanvas = document.createElement('canvas');
          alphaCanvas.width = canvas.width;
          alphaCanvas.height = canvas.height;
          const actx = alphaCanvas.getContext('2d');
          let alpha: { widthPx: number; heightPx: number; data: Uint8Array; samples: Uint8Array } | null = null;
          if (actx) {
            actx.drawImage(img, 0, 0);
            const rgba = actx.getImageData(0, 0, canvas.width, canvas.height).data;
            const samples = new Uint8Array(canvas.width * canvas.height);
            let translucent = false;
            for (let i = 0; i < samples.length; i++) {
              samples[i] = rgba[i * 4 + 3];
              if (samples[i] < 255) translucent = true;
            }
            if (translucent) alpha = { widthPx: canvas.width, heightPx: canvas.height, data: pako.deflate(samples), samples };
          }

          canvas.toBlob(blob => {
            if (blob) {
              blob.arrayBuffer().then(buf => {
                setWatermarkImageBytes(new Uint8Array(buf));
                setWatermarkImageDims({ width: img.naturalWidth, height: img.naturalHeight });
                setWatermarkImageAlpha(alpha);
                setWatermarkImageFile(file);
              });
            }
          }, 'image/jpeg', 0.9);
        }
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  }, []);

  const handleWatermarkImageClear = useCallback(() => {
    setWatermarkImageFile(null);
    setWatermarkImageBytes(null);
    setWatermarkImageDims(null);
    setWatermarkImageAlpha(null);
  }, []);

  const changeWatermark = useCallback((c: Partial<WatermarkSettings>) => {
    setWatermarkAddedTo(null);
    if (c.type !== undefined) setWatermarkType(c.type);
    if (c.text !== undefined) setWatermarkText(c.text);
    if (c.fontName !== undefined) setWatermarkFontName(c.fontName);
    if (c.color !== undefined) setWatermarkColor(c.color);
    if (c.shape !== undefined) setWatermarkShapeType(c.shape);
    if (c.shapeColor !== undefined) setWatermarkShapeColor(c.shapeColor);
    if (c.opacity !== undefined) setWatermarkOpacity(c.opacity);
    if (c.rotation !== undefined) setWatermarkRotation(c.rotation);
    if (c.size !== undefined) setWatermarkSize(c.size);
    if (c.position !== undefined) setWatermarkPosition(c.position);
    if (c.tile !== undefined) setWatermarkMosaic(c.tile);
    if (c.layer !== undefined) setWatermarkLayer(c.layer);
    if (c.blendMode !== undefined) setWatermarkBlendMode(c.blendMode);
    if (c.pageFrom !== undefined) setWatermarkPageFrom(c.pageFrom);
    if (c.pageTo !== undefined) setWatermarkPageTo(c.pageTo);
  }, []);

  const handleApplyWatermark = useCallback(async () => {
    if (!doc || !engineRef.current) return;
    try {
      let wm: Watermark;

      const pageIndices: number[] = [];
      const totalPages = doc.pages.length;
      const fromIdx = Math.max(0, watermarkPageFrom - 1);
      const toIdx = Math.min(totalPages - 1, watermarkPageTo - 1);
      for (let i = fromIdx; i <= toIdx; i++) {
        pageIndices.push(i);
      }

      // Shrink a single oversized watermark to fit the smallest target page,
      // exactly as the preview does (BE-314).
      let fittedSize = watermarkSize;
      if (!watermarkMosaic) {
        const natural = watermarkNaturalSize(watermarkType, watermarkText, watermarkSize, watermarkImageDims, watermarkShapeType);
        let fit = 1;
        for (const idx of pageIndices) {
          const pg = doc.pages[idx];
          if (!pg) continue;
          const rot = ((pg.rotate % 360) + 360) % 360;
          const sideways = rot === 90 || rot === 270;
          const pw = sideways ? pg.mediaBox.height : pg.mediaBox.width;
          const ph = sideways ? pg.mediaBox.width : pg.mediaBox.height;
          fit = Math.min(fit, watermarkFitScale(natural.width, natural.height, watermarkRotation, pw, ph));
        }
        fittedSize = watermarkSize * fit;
      }

      if (watermarkType === 'text') {
        const r = parseInt(watermarkColor.slice(1, 3), 16) / 255;
        const g = parseInt(watermarkColor.slice(3, 5), 16) / 255;
        const b = parseInt(watermarkColor.slice(5, 7), 16) / 255;

        wm = {
          id: Date.now().toString(36),
          type: 'text',
          text: watermarkText,
          opacity: watermarkOpacity / 100,
          blendMode: watermarkBlendMode,
          color: [r, g, b],
          rotation: watermarkRotation,
          tile: watermarkMosaic,
          layer: watermarkLayer,
          fontName: watermarkFontName,
          fontSize: Math.max(1, Math.round(72 * (fittedSize / 100))),
          position: watermarkPosition,
          pageIndices
        };
        // Text the standard fonts can't encode (Hindi, CJK…) is shaped by the browser.
        if (!engineRef.current.isWinAnsiEncodable(watermarkText)) {
          wm.raster = rasterizeTextLine(watermarkText, wm.fontSize, wm.color) ?? undefined;
        }
      } else if (watermarkType === 'shape') {
        const r = parseInt(watermarkColor.slice(1, 3), 16) / 255;
        const g = parseInt(watermarkColor.slice(3, 5), 16) / 255;
        const b = parseInt(watermarkColor.slice(5, 7), 16) / 255;

        const sr = parseInt(watermarkShapeColor.slice(1, 3), 16) / 255;
        const sg = parseInt(watermarkShapeColor.slice(3, 5), 16) / 255;
        const sb = parseInt(watermarkShapeColor.slice(5, 7), 16) / 255;

        const fontSizePt = Math.max(1, Math.round(72 * (fittedSize / 100)));
        const textWidth = watermarkText.length * fontSizePt * 0.5;

        let finalWidth = textWidth + 40;
        let finalHeight = fontSizePt + 40;
        if (watermarkShapeType === 'circle') {
          const maxDim = Math.max(finalWidth, finalHeight);
          finalWidth = maxDim;
          finalHeight = maxDim;
        }

        wm = {
          id: Date.now().toString(36),
          type: 'shape',
          shape: watermarkShapeType,
          text: watermarkText,
          fontName: watermarkFontName,
          fontSize: fontSizePt,
          textColor: [r, g, b],
          shapeColor: [sr, sg, sb],
          width: finalWidth,
          height: finalHeight,
          opacity: watermarkOpacity / 100,
          blendMode: watermarkBlendMode,
          rotation: watermarkRotation,
          tile: watermarkMosaic,
          layer: watermarkLayer,
          position: watermarkPosition,
          pageIndices
        };
        if (watermarkText && !engineRef.current.isWinAnsiEncodable(watermarkText)) {
          wm.raster = rasterizeTextLine(watermarkText, fontSizePt, [r, g, b]) ?? undefined;
        }
      } else {
        if (!watermarkImageBytes || !watermarkImageDims || !watermarkImageFile) {
          setError('Please upload an image first');
          return;
        }

        wm = {
          id: Date.now().toString(36),
          type: 'image',
          // The upload handler always re-encodes the image as JPEG.
          imageBytes: watermarkImageBytes,
          mimeType: 'image/jpeg',
          softMask: watermarkImageAlpha ?? undefined,
          width: watermarkImageDims.width * (fittedSize / 100),
          height: watermarkImageDims.height * (fittedSize / 100),
          opacity: watermarkOpacity / 100,
          blendMode: watermarkBlendMode,
          rotation: watermarkRotation,
          tile: watermarkMosaic,
          layer: watermarkLayer,
          position: watermarkPosition,
          pageIndices
        };
      }

      const engine = engineRef.current;
      const targets = pageIndices?.length ? pageIndices : doc.pages.map((_, i) => i);
      for (const p of targets) if (doc.pages[p]) await makeUpright(doc, p);
      for (const p of targets) {
        if (doc.pages[p] && !historyRef.current.hasPage(p)) pushEditorHistory('baseline', undefined, p);
      }
      const batchId = `watermark-${Date.now()}`;
      for (const [p, bytes] of engine.applyWatermarks(doc, [wm], () => engine.getNextObjNum(doc))) {
        await engine.updatePageContent(doc.pages[p].contentRefs, bytes, doc.objects);
        pushEditorHistory('watermark', undefined, p, batchId);
      }
      setDoc({ ...doc });
      setRenderKey(k => k + 1);
      setWatermarkAddedTo(targets.length);
      setDetectedWatermarks(null);
      setIsDirty(true);
    } catch (e) {
      console.error('[Editor] Apply watermark failed:', e);
      setError(actionErrorMessage('Couldn\'t apply the watermark', e));
    }
  }, [doc, watermarkType, watermarkText, watermarkFontName, watermarkOpacity, watermarkRotation, watermarkSize, watermarkPosition, watermarkMosaic, watermarkPageFrom, watermarkPageTo, watermarkLayer, watermarkColor, watermarkShapeColor, watermarkShapeType, watermarkImageBytes, watermarkImageDims, watermarkImageFile, watermarkImageAlpha, watermarkBlendMode, makeUpright, pushEditorHistory]);

  // ── Signature handlers ──
  const resolveSignatureImage = useCallback((sig: VisualSignature): string | null => {
    const entry = getSignatureLibrary().get(sig.appearanceId);
    return entry?.imageDataUrl ?? null;
  }, []);

  const handleSignatureSelect = useCallback((id: string) => {
    setSelectedSignatureId(id);
    setSelectedDisplayItem(null);
  }, []);

  const handleSignatureMove = useCallback((id: string, dx: number, dy: number) => {
    const next = updateSignature(signaturesRef.current, id, (s) => moveSignature(s, dx, dy));
    pushSignatureSnapshot(next, 'move-signature');
  }, [pushSignatureSnapshot]);

  const handleSignatureResize = useCallback((id: string, width: number, height: number) => {
    const next = updateSignature(signaturesRef.current, id, (s) => resizeSignature(s, width, height));
    pushSignatureSnapshot(next, 'resize-signature');
  }, [pushSignatureSnapshot]);

  const handleSignatureRotate = useCallback((id: string, degrees: number) => {
    const next = updateSignature(signaturesRef.current, id, (s) => rotateSignature(s, degrees));
    pushSignatureSnapshot(next, 'rotate-signature');
  }, [pushSignatureSnapshot]);

  const handleSignatureDelete = useCallback((id: string) => {
    const next = deleteSignature(signaturesRef.current, id);
    pushSignatureSnapshot(next, 'delete-signature');
    if (selectedSignatureId === id) setSelectedSignatureId(null);
  }, [pushSignatureSnapshot, selectedSignatureId]);

  const handleSignatureOpacity = useCallback((id: string, opacity: number) => {
    const next = updateSignature(signaturesRef.current, id, (s) => setSignatureOpacity(s, opacity));
    pushSignatureSnapshot(next, 'opacity-signature');
  }, [pushSignatureSnapshot]);

  const handleSignatureLockToggle = useCallback((id: string) => {
    const next = updateSignature(signaturesRef.current, id, (s) => setSignatureLocked(s, !s.locked));
    pushSignatureSnapshot(next, 'lock-signature');
  }, [pushSignatureSnapshot]);

  const handleSignatureCreateSave = useCallback((result: SignatureCreateResult) => {
    const entry = getSignatureLibrary().add({
      ...result.entry,
      favorite: false,
    });
    refreshSignatureLibrary();
    setActiveLibraryId(entry.id);
  }, [refreshSignatureLibrary]);

  const handleLibraryRename = useCallback((id: string, name: string) => {
    getSignatureLibrary().rename(id, name);
    refreshSignatureLibrary();
  }, [refreshSignatureLibrary]);

  const handleLibraryDelete = useCallback((id: string) => {
    getSignatureLibrary().delete(id);
    if (activeLibraryId === id) setActiveLibraryId(null);
    refreshSignatureLibrary();
  }, [activeLibraryId, refreshSignatureLibrary]);

  const handleLibraryDuplicate = useCallback((id: string) => {
    const dup = getSignatureLibrary().duplicate(id);
    if (dup) {
      setActiveLibraryId(dup.id);
      refreshSignatureLibrary();
    }
  }, [refreshSignatureLibrary]);

  const handleLibraryFavorite = useCallback((id: string) => {
    getSignatureLibrary().toggleFavorite(id);
    refreshSignatureLibrary();
  }, [refreshSignatureLibrary]);

  const handleScanWatermarks = useCallback(async (scope: 'all' | 'page') => {
    if (!doc || !engineRef.current) return;
    setIsScanningWatermarks(true);
    setWatermarksRemoved(null);
    // Long documents take a moment: let "Looking…" show first.
    await new Promise(resolve => setTimeout(resolve, 30));
    try {
      const found = engineRef.current.detectWatermarks(doc)
        .filter(d => isVisibleWatermark(d) && (scope === 'all' || d.pageIndex === currentPage));
      const groups = groupWatermarks(found);
      setDetectedWatermarks(found);
      setSelectedWatermarks(groups.filter(g => g.sure).map(g => g.key));
      // Show the first one if there is none on this page.
      const first = (groups.find(g => g.sure) ?? groups[0])?.pages;
      if (first && !groups.some(g => g.pages.includes(currentPage))) setCurrentPage(first[0]);
    } catch (e) {
      console.error('[Editor] Scan watermarks failed:', e);
      setError(actionErrorMessage('Couldn\'t look for watermarks', e));
    } finally {
      setIsScanningWatermarks(false);
    }
  }, [doc, currentPage]);

  const foundWatermarks = useMemo(() => detectedWatermarks && groupWatermarks(detectedWatermarks), [detectedWatermarks]);
  const chosenWatermarks = foundWatermarks?.filter(g => selectedWatermarks.includes(g.key)) ?? [];
  /** Watermarks in the page content come back with Undo; annotations don't. */
  const undoableRemoval = chosenWatermarks.length > 0 && chosenWatermarks.every(g => g.undoable);

  const executeRemoveWatermarks = () => {
    if (!doc || !engineRef.current || chosenWatermarks.length === 0) return;
    setIsConfirmingRemoval(false);
    try {
      // Looked up again: the pages may have changed since the scan.
      const targets = engineRef.current.detectWatermarks(doc)
        .filter(d => isVisibleWatermark(d) && chosenWatermarks.some(g => g.key === watermarkKey(d) && g.pages.includes(d.pageIndex)));
      const pages = [...new Set(targets.map(d => d.pageIndex))];
      if (undoableRemoval) for (const p of pages) if (!historyRef.current.hasPage(p)) pushEditorHistory('baseline', undefined, p);
      const result = engineRef.current.removeWatermarks(doc, targets, { keepResources: undoableRemoval });
      if (result.removed === 0) {
        setError('Couldn\'t take that watermark off. Try selecting it on the page and pressing Delete.');
        return;
      }
      if (undoableRemoval) {
        const batchId = `remove-watermark-${Date.now()}`;
        for (const p of pages) pushEditorHistory('remove-watermark', undefined, p, batchId);
      }
      setDoc({ ...doc });
      setRenderKey(k => k + 1);
      const rest = detectedWatermarks?.filter(d => !selectedWatermarks.includes(watermarkKey(d))) ?? [];
      setDetectedWatermarks(rest.length ? rest : null);
      setSelectedWatermarks([]);
      setWatermarksRemoved({ count: chosenWatermarks.length, undoable: undoableRemoval });
      setIsDirty(true);
    } catch (e) {
      console.error('[Editor] Remove watermarks failed:', e);
      setError(actionErrorMessage('Couldn\'t remove the watermarks', e));
    }
  };

  /** Current edited PDF for Bloom structure conversion (Export → Document convert). */
  const getPdfBytesForConvert = useCallback(async (): Promise<Uint8Array> => {
    if (!doc || !engineRef.current) {
      throw new Error('No document loaded');
    }
    await settleEdits();
    // Prefer original PDF bytes when there are no edits. saveQuick() re-serializes
    // content and currently drops non-black text fill colors / some vector paints,
    // which destroys green headings and table fills in Word export.
    const raw = doc.rawBytes;
    const encrypted = isEncryptedDocument(doc);
    if (!editedRef.current && !encrypted && raw && raw.byteLength > 5) {
      return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    }
    const exportDoc = await createExportDocWithOverlays(
      doc,
      currentPage,
      drawnPathsRef.current,
      floatingTextsRef.current,
      floatingImagesRef.current
    );
    // The converter can't decrypt: give it the opened document without encryption.
    if (encrypted) return pdfBytesForConversion(exportDoc, engineRef.current);
    const bytes = await getPdfBackend().save(exportDoc, 'quick');
    return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  }, [settleEdits, doc, currentPage, createExportDocWithOverlays]);

  // Asks before a download rewrites a signed PDF (compression, or edits after signing).
  const [signedCompressOpen, setSignedCompressOpen] = useState(false);
  const [signedDialogReason, setSignedDialogReason] = useState<'compress' | 'edit'>('compress');
  const signedCompressResolveRef = useRef<((choice: SignedCompressChoice) => void) | null>(null);
  const chooseSignedCompress = useCallback((choice: SignedCompressChoice) => {
    setSignedCompressOpen(false);
    signedCompressResolveRef.current?.(choice);
    signedCompressResolveRef.current = null;
  }, []);

  // ── Download / Save ──
  const handleDownload = useCallback(async () => {
    if (!doc || !engineRef.current) return;
    await settleEdits();
    // A mark only covers: don't let a file leave with the words still under it.
    if (redactionMarks.length > 0 && !(await handleApplyRedactions())) return;
    try {
      setIsSaving(true);
      const raw = doc.rawBytes;
      const noOverlays =
        drawnPathsRef.current.length === 0 &&
        floatingTextsRef.current.length === 0 &&
        floatingImagesRef.current.length === 0;
      // Nothing changed (or only a signature was just added): return the file
      // byte-for-byte, which keeps existing digital signatures valid.
      const untouched =
        noOverlays &&
        !!raw && raw.byteLength > 5 &&
        (signedPristineRef.current || (!editedRef.current && signaturesRef.current.length === 0));
      let bytes: Uint8Array;
      // Rewriting a digitally signed file breaks its signature: ask first.
      let keepSignedFile = false;
      if (!untouched && hasDigitalSignature(raw)) {
        setIsSaving(false);
        const choice = await new Promise<SignedCompressChoice>((resolve) => {
          signedCompressResolveRef.current = resolve;
          setSignedDialogReason('edit');
          setSignedCompressOpen(true);
        });
        if (choice === 'cancel') return;
        keepSignedFile = choice === 'signed';
        setIsSaving(true);
      }
      if (untouched || keepSignedFile) {
        bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw!);
      } else {
        const exportDoc = await createExportDocWithOverlays(
          doc,
          currentPage,
          drawnPathsRef.current,
          floatingTextsRef.current,
          floatingImagesRef.current
        );
        bytes = await getPdfBackend().save(exportDoc, 'optimized');
      }
      const blob = new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName || 'edited.pdf';
      a.click();
      URL.revokeObjectURL(url);
      // The edits were not in the signed copy, so they still need saving.
      if (!keepSignedFile) {
        const keepSigned = signedPristineRef.current;
        setIsDirty(false);
        signedPristineRef.current = keepSigned;
      }
    } catch (e) {
      console.error('[Editor] Download failed:', e);
      setError(actionErrorMessage('Couldn\'t prepare the download', e));
    } finally {
      setIsSaving(false);
    }
  }, [settleEdits, doc, currentPage, fileName, setIsDirty, createExportDocWithOverlays, redactionMarks, handleApplyRedactions]);

  /** One click to an editable Word file of the whole document. */
  const handleDownloadWord = useCallback(async () => {
    try {
      setIsSaving(true);
      setError(null);
      const { blob, filename } = await convertAndDownload(await getPdfBytesForConvert(), fileName || 'document.pdf', 'docx');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      console.error('[Editor] Word download failed:', e);
      setError(actionErrorMessage('Couldn\'t make the Word file', e));
    } finally {
      setIsSaving(false);
    }
  }, [fileName, getPdfBytesForConvert]);

  // ── Compressed Download ──

  const [compressRequest, setCompressRequest] = useState<CompressRequest | null>(null);

  const handleCompress = useCallback(async () => {
    if (!doc || !engineRef.current) return;
    await settleEdits();
    if (redactionMarks.length > 0 && !(await handleApplyRedactions())) return;
    if (hasDigitalSignature(doc.rawBytes)) {
      const choice = await new Promise<SignedCompressChoice>((resolve) => {
        signedCompressResolveRef.current = resolve;
        setSignedDialogReason('compress');
        setSignedCompressOpen(true);
      });
      if (choice === 'cancel') return;
      if (choice === 'signed') {
        await handleDownload();
        return;
      }
    }
    try {
      setError(null);
      const exportDoc = await createExportDocWithOverlays(
        doc,
        currentPage,
        drawnPathsRef.current,
        floatingTextsRef.current,
        floatingImagesRef.current
      );
      const edited = editedRef.current || drawnPathsRef.current.length + floatingTextsRef.current.length
        + floatingImagesRef.current.length + signaturesRef.current.length > 0;
      const size = doc.rawBytes?.length || (await getPdfBackend().save(exportDoc, 'optimized')).length;
      setCompressRequest({ doc: engineRef.current.withoutDeletedPages(exportDoc), original: edited || !doc.rawBytes?.length ? null : doc.rawBytes, currentSize: size });
    } catch (e) {
      console.error('[Editor] Compression could not start:', e);
      setError(actionErrorMessage('Couldn\'t compress the PDF', e));
    }
  }, [settleEdits, doc, currentPage, createExportDocWithOverlays, handleDownload, redactionMarks, handleApplyRedactions]);

  const saveCompressed = useCallback((bytes: Uint8Array) => {
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    const base = (fileName || 'document.pdf').replace(/\.pdf$/i, '');
    a.download = bytes.length < (compressRequest?.currentSize ?? 0) * 0.98 ? `${base}_compressed.pdf` : `${base}.pdf`;
    a.click();
    URL.revokeObjectURL(url);
    setCompressRequest(null);
    setIsDirty(false);
  }, [fileName, compressRequest]);

  /** Another PDF takes this one's place. Reloading starts the editor clean, as from the home page. */
  const handleNewPdf = useCallback(async (file: File) => {
    setNewPdfError(null);
    setNewPdfBusy(true);
    try {
      const buffer = await file.arrayBuffer();
      if (!looksLikePdf(new Uint8Array(buffer, 0, Math.min(1029, buffer.byteLength)))) {
        setNewPdfError(`"${file.name}" isn't a PDF. Please choose a PDF file.`);
        setNewPdfBusy(false);
        return;
      }
      leavingRef.current = true;
      await savePdfToStorage(buffer, file.name);
      flushSync(() => setIsDirty(false));
      window.location.reload();
    } catch (e) {
      leavingRef.current = false;
      setNewPdfError(actionErrorMessage('Couldn\'t open the file', e));
      setNewPdfBusy(false);
    }
  }, [setIsDirty]);

  const handleClose = useCallback(async () => {
    leavingRef.current = true;
    await clearEditorSession();
    await clearPdfFromStorage();
    router.push('/');
  }, [router]);

  // ── Page Operations ──
  const refreshAfterPageOp = useCallback((
    nextDoc: PDFDocumentData,
    nextCurrentPage?: number,
    pageChange?: Parameters<EditorHistory['applyPageChange']>[0],
    /** When the page went to the bin, or came out of it. */
    nextBin?: BinnedPage<VisualSignature>[],
  ) => {
    // Undo entries are keyed by page index: renumber them with the pages.
    if (pageChange) {
      historyRef.current.applyPageChange(pageChange);
      syncTxState();
      // Signatures lie over a page by number, and go or move with it.
      const moved = signaturesRef.current.flatMap((sig) => {
        const pageIndex = mapPageIndex(pageChange, sig.pageIndex);
        return pageIndex == null ? [] : [{ ...sig, pageIndex }];
      });
      signaturesRef.current = moved;
      setSignatures(moved);
      setPageBin(nextBin ?? shiftBin(pageBinRef.current, pageChange));
      setDetectedWatermarks(null);
    }
    setDoc({ ...nextDoc });
    setTotalPages(nextDoc.pages.length);
    if (nextCurrentPage != null) {
      setCurrentPage(Math.max(0, Math.min(nextCurrentPage, nextDoc.pages.length - 1)));
    } else if (currentPage >= nextDoc.pages.length) {
      setCurrentPage(Math.max(0, nextDoc.pages.length - 1));
    }
    setIsDirty(true);
    setRenderKey((k) => k + 1);
    setThumbnailKey((k) => k + 1);
  }, [currentPage, syncTxState, setPageBin]);

  const downloadPdfBytes = useCallback((bytes: Uint8Array, name: string) => {
    const blob = new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  }, []);

  const handleDeletePage = useCallback((index: number) => {
    if (!doc || !engineRef.current) return;
    try {
      const { ref } = doc.pages[index];
      engineRef.current.deletePage(doc, index);
      const bin = addToBin(pageBinRef.current, {
        id: crypto.randomUUID(),
        ref: { objNum: ref.objNum, genNum: ref.genNum },
        number: index + 1,
        slot: index,
        thumbnail: thumbnails[index],
        signatures: signaturesRef.current.filter(sig => sig.pageIndex === index),
      });
      // Until they are drawn again, thumbnails must still match their pages.
      setThumbnails(prev => prev.filter((_, i) => i !== index));
      let nextPage = currentPage;
      if (currentPage === index) {
        nextPage = Math.min(index, doc.pages.length - 1);
      } else if (currentPage > index) {
        nextPage = currentPage - 1;
      }
      refreshAfterPageOp(doc, nextPage, { kind: 'delete', index }, bin);
    } catch (e) {
      setError(actionErrorMessage('Couldn\'t delete the page', e));
    }
  }, [doc, currentPage, thumbnails, refreshAfterPageOp]);

  const handleRestorePage = useCallback((id: string) => {
    const engine = engineRef.current;
    const item = pageBinRef.current.find(b => b.id === id);
    if (!doc || !engine || !item) return;
    try {
      const { slot } = item;
      engine.restorePage(doc, new engine.PDFRef(item.ref.objNum, item.ref.genNum), slot);
      setThumbnails(prev => (item.thumbnail ? [...prev.slice(0, slot), item.thumbnail, ...prev.slice(slot)] : prev));
      refreshAfterPageOp(doc, slot, { kind: 'insert', index: slot, count: 1 }, takeFromBin(pageBinRef.current, id));
      const back = [...signaturesRef.current, ...item.signatures.map(sig => ({ ...sig, pageIndex: slot }))];
      signaturesRef.current = back;
      setSignatures(back);
    } catch (e) {
      setError(actionErrorMessage('Couldn\'t bring the page back', e));
    }
  }, [doc, refreshAfterPageOp]);

  /** Finish what is being typed or drawn on this page before pages move. */
  const settlePage = async () => {
    await settleEdits();
    await commitDrawingsToPdf();
  };

  const handleRotatePage = useCallback((index: number) => {
    if (!doc || !engineRef.current) return;
    try {
      engineRef.current.rotatePageBy(doc, index, 90);
      refreshAfterPageOp(doc);
    } catch (e) {
      setError(actionErrorMessage('Couldn\'t rotate the page', e));
    }
  }, [doc, refreshAfterPageOp]);

  const handleReorderPages = useCallback((fromIndex: number, toIndex: number) => {
    if (!doc || !engineRef.current || fromIndex === toIndex) return;
    try {
      engineRef.current.movePage(doc, fromIndex, toIndex);
      let nextPage = currentPage;
      if (currentPage === fromIndex) {
        nextPage = toIndex;
      } else if (fromIndex < toIndex) {
        if (currentPage > fromIndex && currentPage <= toIndex) nextPage = currentPage - 1;
      } else if (currentPage >= toIndex && currentPage < fromIndex) {
        nextPage = currentPage + 1;
      }
      refreshAfterPageOp(doc, nextPage, { kind: 'move', from: fromIndex, to: toIndex });
    } catch (e) {
      setError(actionErrorMessage('Couldn\'t reorder the pages', e));
    }
  }, [doc, currentPage, refreshAfterPageOp]);

  const handleMergePdf = useCallback(async (file: File) => {
    if (!doc || !engineRef.current) return;
    try {
      const sourceDoc = await loadPdfToInsert(file);
      const insertAt = doc.pages.length;
      engineRef.current.insertPagesFromDocument(doc, sourceDoc, insertAt);
      refreshAfterPageOp(doc);
    } catch (e) {
      setError(actionErrorMessage('Couldn\'t merge the PDF', e));
    }
  }, [doc, refreshAfterPageOp]);

  const handleSplitCurrentPage = useCallback(async () => {
    if (!doc || !engineRef.current) return;
    await settleEdits();
    if (isEncryptedDocument(doc) && !(await confirmDialog({
      title: 'Save this page without a password?',
      description: 'This PDF is protected, but the page you save on its own will open for anyone.',
      confirmLabel: 'Save without password',
    }))) return;
    try {
      setIsSaving(true);
      const exportDoc = await createExportDocWithOverlays(
        doc,
        currentPage,
        drawnPathsRef.current,
        floatingTextsRef.current,
        floatingImagesRef.current
      );
      const [bytes] = await getPdfBackend().extractPages(exportDoc, [[currentPage]]);
      const base = (fileName || 'document').replace(/\.pdf$/i, '');
      downloadPdfBytes(bytes, `${base}-page-${currentPage + 1}.pdf`);
    } catch (e) {
      setError(actionErrorMessage('Couldn\'t split the page', e));
    } finally {
      setIsSaving(false);
    }
  }, [settleEdits, doc, currentPage, fileName, downloadPdfBytes, createExportDocWithOverlays]);

  const handleSplitAllPages = useCallback(async () => {
    if (!doc || !engineRef.current) return;
    if (doc.pages.length < 2) return;
    await settleEdits();
    const ok = await confirmDialog({
      title: 'Split into separate files?',
      description: `This downloads ${doc.pages.length} PDF files, one for each page.${isEncryptedDocument(doc) ? ' This PDF is protected, but the separate files will open for anyone.' : ''}`,
      confirmLabel: `Download ${doc.pages.length} files`,
    });
    if (!ok) return;
    try {
      setIsSaving(true);
      const exportDoc = await createExportDocWithOverlays(
        doc,
        currentPage,
        drawnPathsRef.current,
        floatingTextsRef.current,
        floatingImagesRef.current
      );
      const base = (fileName || 'document').replace(/\.pdf$/i, '');
      // Extract in small batches: one trip to the worker per batch, without holding every
      // page's PDF in memory at once on large documents.
      const BATCH = 8;
      for (let start = 0; start < exportDoc.pages.length; start += BATCH) {
        const end = Math.min(start + BATCH, exportDoc.pages.length);
        const groups: number[][] = [];
        for (let i = start; i < end; i++) groups.push([i]);
        const batch = await getPdfBackend().extractPages(exportDoc, groups);
        for (let j = 0; j < batch.length; j++) {
          downloadPdfBytes(batch[j], `${base}-page-${start + j + 1}.pdf`);
          // Brief pause so the browser doesn't coalesce / block downloads
          await new Promise((r) => setTimeout(r, 120));
        }
      }
    } catch (e) {
      setError(actionErrorMessage('Couldn\'t split the pages', e));
    } finally {
      setIsSaving(false);
    }
  }, [settleEdits, doc, currentPage, fileName, downloadPdfBytes, createExportDocWithOverlays]);

  const handleRemoveCurrentPage = useCallback(async () => {
    if (!doc || doc.pages.length <= 1) return;
    const ok = await confirmDialog({
      title: `Remove page ${currentPage + 1}?`,
      description: 'You can bring it back from the recycle bin.',
      confirmLabel: 'Remove page',
      destructive: true,
    });
    if (!ok) return;
    handleDeletePage(currentPage);
  }, [doc, currentPage, handleDeletePage]);

  /** Puts a copy of an image in the bin before it is removed. Asks first when it is most of the page. */
  const keepRemovedImage = useCallback(async (pageIndex: number, item: ImageItem): Promise<boolean> => {
    if (!doc) return false;
    const page = doc.pages[pageIndex];
    // Common for scanned certificates: the image is the whole page.
    if (Math.abs(item.width * item.height) / Math.max(1, page.mediaBox.width * page.mediaBox.height) >= 0.5) {
      const ok = await confirmDialog({
        title: 'Delete this image?',
        description: 'This image covers most of the page, so deleting it removes most of what you see.',
        confirmLabel: 'Delete image',
        destructive: true,
      });
      if (!ok) return false;
    }
    try {
      const dataUrl = await extractImageItemDataUrl(item, page, doc.objects);
      if (dataUrl) {
        const record: RemovedImageRecord = {
          id: `removed-img-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
          dataUrl,
          name: item.name,
          fileName,
          sourceType: 'embedded',
          originalPage: pageIndex,
          originalBounds: { x: item.x, y: item.y, width: item.width, height: item.height },
          deletedAt: Date.now(),
        };
        setRemovedImages(prev => {
          if (prev.some(r => r.dataUrl === dataUrl)) return prev;
          const updated = [record, ...prev.filter(r => !(r.originalPage === pageIndex && r.name === item.name))];
          saveRemovedImages(updated);
          return updated;
        });
      }
    } catch (extractErr) {
      console.warn('[Editor] Failed to extract image for removed bin:', extractErr);
    }
    return true;
  }, [doc, fileName]);

  const handleDeleteSelectedDisplayItem = useCallback(async () => {
    if (!doc || !engineRef.current || !selectedDisplayItem) return;
    try {
      const item = selectedDisplayItem;
      if (item.type === 'image' && !(await keepRemovedImage(currentPage, item))) return;

      const editable: EditableObject = {
        id: `sel-${item.type}`,
        kind: item.type,
        bbox: { x: item.x, y: item.y, width: item.width, height: item.height },
        ctm:
          item.type === 'image' && item.ctm
            ? [item.ctm.a, item.ctm.b, item.ctm.c, item.ctm.d, item.ctm.e, item.ctm.f]
            : [1, 0, 0, 1, 0, 0],
        source: item,
      };

      await deleteObject(doc, currentPage, editable);
      pushEditorHistory(`delete-${item.type}`);
      setSelectedDisplayItem(null);
      setIsDirty(true);
      setRenderKey(k => k + 1);
      setThumbnailKey(k => k + 1);
    } catch (e) {
      console.error('[Editor] Delete object failed:', e);
      setError(actionErrorMessage('Couldn\'t delete that', e));
    }
  }, [doc, currentPage, selectedDisplayItem, keepRemovedImage, pushEditorHistory]);

  const handleRestoreRemovedImage = useCallback((record: RemovedImageRecord) => {
    if (!doc) return;
    const targetPage = (record.originalPage >= 0 && record.originalPage < doc.pages.length)
      ? record.originalPage
      : currentPage;

    if (targetPage !== currentPage) {
      setCurrentPage(targetPage);
    }

    const pdfY = record.sourceType === 'floating'
      ? record.originalBounds.y
      : record.originalBounds.y + record.originalBounds.height;

    const newFloatingImage: FloatingImage = {
      id: `restored-img-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
      pdfX: record.originalBounds.x,
      pdfY: pdfY,
      pdfWidth: record.originalBounds.width,
      pdfHeight: record.originalBounds.height,
      dataUrl: record.dataUrl,
    };

    updateFloatingImages(prev => [...prev, newFloatingImage], 'restore-image');
    setActiveFloatingImageId(newFloatingImage.id);
    // A restored image leaves the bin, so it can't be restored twice (BE-310).
    setRemovedImages(prev => {
      const next = prev.filter(r => r.id !== record.id);
      void saveRemovedImages(next);
      return next;
    });
  }, [doc, currentPage, updateFloatingImages]);

  const handleInsertRemovedImage = useCallback((record: RemovedImageRecord) => {
    if (!doc) return;
    const page = doc.pages[currentPage];
    const pageW = page?.mediaBox.width || 612;
    const pageH = page?.mediaBox.height || 792;

    const fitW = Math.min(record.originalBounds.width || 200, pageW * 0.7);
    const fitH = (fitW / (record.originalBounds.width || 1)) * (record.originalBounds.height || fitW);

    const pdfX = Math.max(20, (pageW - fitW) / 2);
    const pdfY = Math.max(20, (pageH + fitH) / 2);

    const newFloatingImage: FloatingImage = {
      id: `inserted-img-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
      pdfX,
      pdfY,
      pdfWidth: fitW,
      pdfHeight: fitH,
      dataUrl: record.dataUrl,
    };

    updateFloatingImages(prev => [...prev, newFloatingImage], 'restore-image');
    setActiveFloatingImageId(newFloatingImage.id);
  }, [doc, currentPage, updateFloatingImages]);

  const handleDeleteRemovedImage = useCallback((id: string) => {
    setRemovedImages(prev => {
      const updated = prev.filter(r => r.id !== id);
      saveRemovedImages(updated);
      return updated;
    });
  }, []);

  const handleClearRemovedImages = useCallback(() => {
    setRemovedImages([]);
    clearRemovedImages();
  }, []);

  const handleInsertBlankPage = useCallback((index: number) => {
    if (!doc || !engineRef.current) return;
    try {
      engineRef.current.insertBlankPage(doc, index);
      const nextPage = currentPage >= index ? currentPage + 1 : currentPage;
      refreshAfterPageOp(doc, nextPage, { kind: 'insert', index, count: 1 });
    } catch (e) {
      setError(actionErrorMessage('Couldn\'t insert a blank page', e));
    }
  }, [doc, currentPage, refreshAfterPageOp]);

  // ── AI assistant ──
  // A request goes on over many renders, so it always works through the newest functions here.
  const aiHostRef = useRef<AiHost | null>(null);
  const aiRunRef = useRef<{ id: string; touched: Set<number>; latest: number[]; changed: boolean }>({ id: '', touched: new Set(), latest: [], changed: false });
  const goToAiPage = (p: number) => { if (p === currentPage) scrollToPage(p); else setCurrentPage(p); };
  const aiFlush = () => {
    const run = aiRunRef.current;
    for (const p of [...run.touched].sort((a, b) => a - b)) pushEditorHistory('ai', undefined, p, run.id);
    run.touched.clear();
  };
  const aiPageOp = (change: () => void) => {
    // Undo steps are kept by page number: finish them before the numbers move.
    aiFlush();
    // The next change needs the document this one leaves behind.
    flushSync(change);
  };
  useLayoutEffect(() => {
    const engine = engineModule;
    aiHostRef.current = !doc || !engine ? null : {
      engine,
      doc: () => doc,
      upright: p => makeUpright(doc, p),
      touch: async (p) => {
        await makeUpright(doc, p);
        const run = aiRunRef.current;
        if (!run.touched.has(p) && !historyRef.current.hasPage(p)) pushEditorHistory('baseline', undefined, p);
        run.touched.add(p);
        run.latest.push(p);
        run.changed = true;
      },
      show: goToAiPage,
      keepPicture: keepRemovedImage,
      changed: () => {
        const run = aiRunRef.current;
        // The person sees what was changed, also when it is on another page.
        const { latest } = run;
        run.latest = [];
        if (latest.length && !latest.includes(currentPage)) goToAiPage(latest[0]);
        if (!run.touched.size) return;
        bumpRender();
        setThumbnailKey(k => k + 1);
      },
      confirmDelete: pages => confirmDialog({
        title: pages.length === 1 ? `Delete page ${pages[0]}?` : `Delete ${pages.length} pages?`,
        description: `The AI wants to delete ${pages.length === 1 ? 'this page' : `pages ${pages.join(', ')}`}. You can bring ${pages.length === 1 ? 'it' : 'them'} back from the recycle bin.`,
        confirmLabel: 'Delete',
        destructive: true,
      }),
      pages: {
        delete: p => aiPageOp(() => handleDeletePage(p)),
        rotate: (p, degrees) => aiPageOp(() => { engine.rotatePageBy(doc, p, degrees as 90 | 180 | 270); refreshAfterPageOp(doc); }),
        move: (from, to) => aiPageOp(() => handleReorderPages(from, to)),
        insertBlank: at => aiPageOp(() => handleInsertBlankPage(at)),
      },
      picture: async (p) => {
        const { width, height } = doc.pages[p].mediaBox;
        const { canvas } = await engine.renderPage(doc, p, { scale: Math.min(2, 1400 / Math.max(width, height)), devicePixelRatio: 1 });
        return canvas.toDataURL('image/jpeg', 0.8).split(',')[1];
      },
    };
  });
  const aiFlushRef = useRef(aiFlush);
  useLayoutEffect(() => { aiFlushRef.current = aiFlush; });
  const ai = useAiAssistant({
    hostRef: aiHostRef, currentPage,
    prepare: useCallback(async (id: string) => {
      aiRunRef.current = { id, touched: new Set(), latest: [], changed: false };
      await settleEdits();
      await commitDrawingsToPdf();
    }, [settleEdits, commitDrawingsToPdf]),
    finish: useCallback(() => {
      aiFlushRef.current();
      return aiRunRef.current.changed;
    }, []),
  });
  // While it works, the page can be read and scrolled but not changed.
  const aiBusy = ai.busy;
  useEffect(() => {
    if (!aiBusy) return;
    const hold = (e: KeyboardEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('textarea, [data-testid="ai-panel"] input')) return;
      if (target?.closest('[data-testid="ai-panel"], [data-ai-status], [role="dialog"], [role="alertdialog"]') && ['Tab', 'Enter', ' ', 'Escape'].includes(e.key)) return;
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', hold, true);
    return () => window.removeEventListener('keydown', hold, true);
  }, [aiBusy]);
  const holdPointer = aiBusy ? (e: React.SyntheticEvent) => { e.stopPropagation(); } : undefined;
  const holdDrop = aiBusy ? (e: React.DragEvent) => { e.stopPropagation(); e.preventDefault(); } : undefined;

  const handleInsertPdf = useCallback(async (index: number, file: File) => {
    if (!doc || !engineRef.current) return;
    try {
      const sourceDoc = await loadPdfToInsert(file);
      engineRef.current.insertPagesFromDocument(doc, sourceDoc, index);
      const nextPage = currentPage >= index ? currentPage + sourceDoc.pages.length : currentPage;
      refreshAfterPageOp(doc, nextPage, { kind: 'insert', index, count: sourceDoc.pages.length });
    } catch (e) {
      setError(actionErrorMessage('Couldn\'t insert the PDF', e));
    }
  }, [doc, currentPage, refreshAfterPageOp]);


  // ── Keyboard shortcuts (global — NOT during editing) ──
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // Zoom works everywhere, including while a line or text box is being edited (BE-111).
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === '+' || e.key === '=' || e.key === '-' || e.key === '_')) {
        e.preventDefault();
        if (e.key === '-' || e.key === '_') zoomOut();
        else zoomIn();
        return;
      }
      // Don't intercept when the hidden input has focus (editing)
      if (editingLine) return;

      // Don't intercept when the user is typing in any text box, input or dropdown
      const focusedTag = document.activeElement?.tagName;
      if (focusedTag === 'INPUT' || focusedTag === 'TEXTAREA' || focusedTag === 'SELECT') return;
      if ((document.activeElement as HTMLElement | null)?.isContentEditable) return;

      if (e.key.startsWith('Arrow') && drawingFrame && drawingFrame.type !== 'text-mark') {
        e.preventDefault();
        const step = (e.shiftKey ? 10 : 1) * scale;
        const [dx, dy] = ({ ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] } as Record<string, number[]>)[e.key] ?? [0, 0];
        const { place } = drawingFrame;
        changeSelectedDrawing({ place: {
          ...place, left: place.left + dx, top: place.top + dy,
          line: place.line && [{ x: place.line[0].x + dx, y: place.line[0].y + dy }, { x: place.line[1].x + dx, y: place.line[1].y + dy }],
        } });
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault(); goToPrev();
      } else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault(); goToNext();
      } else if (e.key === '+' || e.key === '=') {
        if (e.metaKey || e.ctrlKey) { e.preventDefault(); zoomIn(); }
      } else if (e.key === '-') {
        if (e.metaKey || e.ctrlKey) { e.preventDefault(); zoomOut(); }
      } else if ((e.key === 'v' || e.key === 'V') && e.shiftKey && !e.metaKey && !e.ctrlKey && activeTool === 'sign') {
        // SIGNATURE_SHORTCUTS.validate (undo/redo live in the document-level handler above)
        e.preventDefault();
        void handleValidateSignatures();
      } else if (e.key === 'v' || e.key === 'V') {
        if (!e.metaKey && !e.ctrlKey) setActiveTool('select');
      } else if (e.key === 't' || e.key === 'T') {
        if (!e.metaKey && !e.ctrlKey) setActiveTool('text');
      } else if (e.key === 'd' || e.key === 'D') {
        if (!e.metaKey && !e.ctrlKey) setActiveTool('draw');
      } else if (e.key === 'h' || e.key === 'H') {
        if (!e.metaKey && !e.ctrlKey) setActiveTool('highlight');
      } else if (e.key === 'p' || e.key === 'P') {
        if (!e.metaKey && !e.ctrlKey) setActiveTool('draw');
      } else if (e.key === 'e' || e.key === 'E') {
        if (!e.metaKey && !e.ctrlKey) setActiveTool('erase');
      } else if (e.key === 's' || e.key === 'S') {
        if (!e.metaKey && !e.ctrlKey && !e.shiftKey) setActiveTool('sign');
      } else if (e.key === 'Escape' && selectedDrawing) {
        setSelectedDrawing(null);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedDrawing) {
        e.preventDefault();
        handleDeleteSelectedDrawing();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedSignatureId) {
        e.preventDefault();
        handleSignatureDelete(selectedSignatureId);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedDisplayItem) {
        e.preventDefault();
        void handleDeleteSelectedDisplayItem();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && activeFloatingImageId) {
        e.preventDefault();
        const fi = floatingImages.find(f => f.id === activeFloatingImageId);
        if (fi && fi.dataUrl) {
          const record: RemovedImageRecord = {
            id: `removed-fi-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
            dataUrl: fi.dataUrl,
            name: `Image ${fi.id}`,
            fileName,
            sourceType: 'floating',
            originalPage: currentPage,
            originalBounds: {
              x: fi.pdfX,
              y: fi.pdfY,
              width: fi.pdfWidth,
              height: fi.pdfHeight,
            },
            deletedAt: Date.now(),
          };
          setRemovedImages(prev => {
            const isDuplicate = prev.some(r => r.dataUrl === fi.dataUrl);
            if (isDuplicate) return prev;
            const updated = [record, ...prev];
            saveRemovedImages(updated);
            return updated;
          });
        }
        updateFloatingImages(prev => prev.filter(p => p.id !== activeFloatingImageId), 'delete-image');
        setActiveFloatingImageId(null);
      } else if (e.key === 'r' || e.key === 'R') {
        if (!e.metaKey && !e.ctrlKey) setActiveTool('redact');
      } else if (e.key === 'l' || e.key === 'L') {
        if (!e.metaKey && !e.ctrlKey) selectTool('link');
      } else if ((e.key === 'f' || e.key === 'F') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        selectTool('forms');
      } else if ((e.key === 'i' || e.key === 'I') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // Otherwise the letter lands in the assistant's box, which takes the keyboard.
        e.preventDefault();
        selectTool('ai');
      } else if (e.key === 'w' || e.key === 'W') {
        if (!e.metaKey && !e.ctrlKey) setActiveTool('watermark');
      } else if (e.key === 'x' || e.key === 'X') {
        if (!e.metaKey && !e.ctrlKey) {
          setActiveTool('security');
          setIsPanelOpen(true);
        }
      } else if ((e.key === 'f' || e.key === 'F') && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setIsSearchOpen(v => !v);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectTool, goToPrev, goToNext, zoomIn, zoomOut, editingLine, selectedSignatureId, handleSignatureDelete, selectedDisplayItem, handleDeleteSelectedDisplayItem, activeFloatingImageId, floatingImages, fileName, currentPage, activeTool, handleValidateSignatures, updateFloatingImages, selectedDrawing, handleDeleteSelectedDrawing, drawingFrame, changeSelectedDrawing, scale]);

  // ── Global clipboard paste listener for images (Ctrl+V on Windows / Cmd+V on Mac) ──
  useEffect(() => {
    const handlePaste = (e: ClipboardEvent) => {
      // Don't intercept when user is typing in an input or textarea
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
         target.tagName === 'TEXTAREA' ||
         target.isContentEditable)
      ) {
        return;
      }

      if (!doc) return;
      const page = doc.pages[currentPage];
      if (!page) return;

      const items = e.clipboardData?.items;
      if (!items) return;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type.startsWith('image/')) {
          e.preventDefault();
          const file = item.getAsFile();
          if (!file) continue;

          const reader = new FileReader();
          reader.onload = (re) => {
            const dataUrl = re.target?.result as string;
            if (!dataUrl) return;

            const img = new window.Image();
            img.onload = () => {
              let pdfWidth = img.width;
              let pdfHeight = img.height;
              const maxDim = 200;
              if (pdfWidth > maxDim || pdfHeight > maxDim) {
                const ratio = Math.min(maxDim / pdfWidth, maxDim / pdfHeight);
                pdfWidth *= ratio;
                pdfHeight *= ratio;
              }

              // Center on the page
              const pdfX = Math.max(0, page.mediaBox.width / 2 - pdfWidth / 2);
              const pdfY = Math.min(page.mediaBox.height, page.mediaBox.height / 2 + pdfHeight / 2);

              let jpegDataUrl = dataUrl;
              try {
                const canvas = document.createElement('canvas');
                canvas.width = img.naturalWidth || pdfWidth;
                canvas.height = img.naturalHeight || pdfHeight;
                const ctx = canvas.getContext('2d');
                if (ctx) {
                  ctx.fillStyle = '#ffffff';
                  ctx.fillRect(0, 0, canvas.width, canvas.height);
                  ctx.drawImage(img, 0, 0);
                  jpegDataUrl = canvas.toDataURL('image/jpeg', 0.95);
                }
              } catch {}

              const newImg: FloatingImage = {
                id: Math.random().toString(36).substr(2, 9),
                pdfX,
                pdfY,
                pdfWidth,
                pdfHeight,
                dataUrl: jpegDataUrl,
                rotation: 0,
              };

              updateFloatingImages(prev => [...prev, newImg], 'paste-image');
              setActiveFloatingImageId(newImg.id);
            };
            img.src = dataUrl;
          };
          reader.readAsDataURL(file);
          break;
        }
      }
    };

    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [doc, currentPage, updateFloatingImages]);

  const eraserCursorUrl = eraserCursor(eraserSize);

  // Hyper-Realistic 3D Apple Pencil Replica Cursor with active drawColor tip, chrome collar, ceramic cylinder body, and color cap band
  const drawPenSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><defs><filter id="pen3d-shadow" x="-30%" y="-30%" width="160%" height="160%"><feDropShadow dx="1" dy="1.2" stdDeviation="1" flood-color="#000000" flood-opacity="0.5"/></filter><linearGradient id="pen3d-chrome" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#E5E5EA"/><stop offset="25%" stop-color="#FFFFFF"/><stop offset="50%" stop-color="#A2A2A7"/><stop offset="80%" stop-color="#636366"/><stop offset="100%" stop-color="#2C2C2E"/></linearGradient><linearGradient id="pen3d-body" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#FFFFFF"/><stop offset="45%" stop-color="#F2F2F7"/><stop offset="80%" stop-color="#E5E5EA"/><stop offset="100%" stop-color="#D1D1D6"/></linearGradient><linearGradient id="pen3d-cap-ring" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#F2F2F7"/><stop offset="50%" stop-color="#A2A2A7"/><stop offset="100%" stop-color="#3A3A3C"/></linearGradient></defs><g filter="url(#pen3d-shadow)"><path d="M 1 31 L 5 21 L 9 16 L 23 2 L 30 9 L 16 23 L 11 27 Z" fill="none" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" stroke-opacity="0.95"/><path d="M 9 16 L 23 2 L 30 9 L 16 23 Z" fill="url(#pen3d-body)" stroke="#2C2C2E" stroke-width="0.7" stroke-linejoin="round"/><path d="M 9 16 L 23 2 L 26 5 L 12 19 Z" fill="#FFFFFF" fill-opacity="0.6"/><line x1="12" y1="19" x2="26" y2="5" stroke="#D1D1D6" stroke-width="0.5"/><path d="M 12 19 L 26 5 L 30 9 L 16 23 Z" fill="#000000" fill-opacity="0.12"/><path d="M 18 7 L 23 2 L 28 7 L 23 12 Z" fill="${drawColor}" stroke="#2C2C2E" stroke-width="0.7" stroke-linejoin="round"/><path d="M 18 7 L 23 2 L 25.5 4.5 L 20.5 9.5 Z" fill="#FFFFFF" fill-opacity="0.4"/><path d="M 20.5 9.5 L 25.5 4.5 L 28 7 L 23 12 Z" fill="#000000" fill-opacity="0.25"/><path d="M 23 2 L 25 -0.5 C 27 -0.5 30 2.5 30.5 4.5 L 28 7 Z" fill="url(#pen3d-cap-ring)" stroke="#1C1C1E" stroke-width="0.7"/><path d="M 5 21 L 9 16 L 16 23 L 11 27 Z" fill="url(#pen3d-chrome)" stroke="#2C2C2E" stroke-width="0.7" stroke-linejoin="round"/><path d="M 1 31 L 5 21 L 11 27 Z" fill="#F4F4F6" stroke="#2C2C2E" stroke-width="0.7" stroke-linejoin="round"/><path d="M 1 31 L 5 21 L 8 24 Z" fill="#FFFFFF" fill-opacity="0.5"/><path d="M 1 31 L 3.5 25 L 7 28.5 Z" fill="${drawColor}" stroke="#1C1C1E" stroke-width="0.6" stroke-linejoin="round"/><path d="M 1 31 L 3.5 25 L 5.25 26.75 Z" fill="#FFFFFF" fill-opacity="0.45"/><path d="M 1 31 L 5.25 26.75 L 7 28.5 Z" fill="#000000" fill-opacity="0.2"/><circle cx="1" cy="31" r="0.75" fill="#FFFFFF" stroke="#000000" stroke-width="0.4"/></g></svg>`;
  const penCursorUrl = `url('data:image/svg+xml;utf8,${encodeURIComponent(drawPenSvg)}') 1 31, crosshair`;

  // Hyper-Realistic 3D Apple-style Highlighter Marker Replica Cursor with active highlightColor chisel tip, ribbed grip, and glass ink chamber
  const highlighterMarkerSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><defs><filter id="hl3d-shadow" x="-30%" y="-30%" width="160%" height="160%"><feDropShadow dx="1" dy="1.2" stdDeviation="1" flood-color="#000000" flood-opacity="0.5"/></filter><linearGradient id="hl3d-barrel" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#545456"/><stop offset="35%" stop-color="#3A3A3C"/><stop offset="70%" stop-color="#2C2C2E"/><stop offset="100%" stop-color="#1C1C1E"/></linearGradient><linearGradient id="hl3d-grip" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#8E8E93"/><stop offset="40%" stop-color="#636366"/><stop offset="80%" stop-color="#3A3A3C"/><stop offset="100%" stop-color="#1C1C1E"/></linearGradient><linearGradient id="hl3d-cap" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#AEAEB2"/><stop offset="50%" stop-color="#636366"/><stop offset="100%" stop-color="#2C2C2E"/></linearGradient></defs><g filter="url(#hl3d-shadow)"><path d="M 2 28 L 7 20 L 12 14 L 23 3 L 29 9 L 18 20 L 12 26 L 6 30 Z" fill="none" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" stroke-opacity="0.95"/><path d="M 12 14 L 23 3 L 29 9 L 18 20 Z" fill="url(#hl3d-barrel)" stroke="#1C1C1E" stroke-width="0.7" stroke-linejoin="round"/><path d="M 12 14 L 23 3 L 25.5 5.5 L 14.5 16.5 Z" fill="#FFFFFF" fill-opacity="0.18"/><path d="M 16 10 L 21 5 L 25.5 9.5 L 20.5 14.5 Z" fill="${highlightColor}" stroke="#1C1C1E" stroke-width="0.7" stroke-linejoin="round"/><path d="M 16 10 L 21 5 L 23.25 7.25 L 18.25 12.25 Z" fill="#FFFFFF" fill-opacity="0.5"/><path d="M 18.25 12.25 L 23.25 7.25 L 25.5 9.5 L 20.5 14.5 Z" fill="#000000" fill-opacity="0.2"/><path d="M 23 3 L 25.5 0.5 C 27.5 0.5 30.5 3.5 31 5.5 L 29 9 Z" fill="url(#hl3d-cap)" stroke="#1C1C1E" stroke-width="0.7"/><path d="M 7 20 L 12 14 L 18 20 L 12 26 Z" fill="url(#hl3d-grip)" stroke="#1C1C1E" stroke-width="0.7" stroke-linejoin="round"/><line x1="8.5" y1="18.5" x2="13.5" y2="23.5" stroke="#1C1C1E" stroke-width="0.6"/><line x1="10" y1="16.5" x2="15" y2="21.5" stroke="#1C1C1E" stroke-width="0.6"/><path d="M 2 28 L 7 20 L 12 26 L 6 30 Z" fill="${highlightColor}" stroke="#1C1C1E" stroke-width="0.7" stroke-linejoin="round"/><path d="M 2 28 L 7 20 L 9.5 23 Z" fill="#FFFFFF" fill-opacity="0.6"/><path d="M 2 28 L 9.5 23 L 12 26 L 6 30 Z" fill="#000000" fill-opacity="0.22"/><line x1="2" y1="28" x2="6" y2="30" stroke="#FFFFFF" stroke-width="1.2" stroke-linecap="round"/></g></svg>`;
  const highlightCursorUrl = `url('data:image/svg+xml;utf8,${encodeURIComponent(highlighterMarkerSvg)}') 2 28, pointer`;

  const cursorForTool = isPanning ? 'grabbing'
    : spacePanHeld || (scale > 1 && !['draw', 'highlight', 'erase', 'redact', 'sign'].includes(activeTool)) ? 'grab'
    : activeTool === 'text' ? 'text'
      : activeTool === 'draw' ? penCursorUrl
        : activeTool === 'highlight' ? highlightCursorUrl
          : activeTool === 'erase' ? eraserCursorUrl
            : activeTool === 'sign' ? 'default'
              : activeTool === 'select' ? 'grab'
                : 'default';

  const renderInk = (index: number) => {
    const box = inkBox(index);
    if (!box) return null;
    const settled = settledInk[index];
    const live = index === currentPage;
    const signed = signatures.filter(s => s.pageIndex === index).flatMap((s) => {
      const href = resolveSignatureImage(s);
      return href ? [{ id: s.id, href, x: s.x - box.x, y: box.top - s.y - s.height, width: s.width, height: s.height, rotation: s.rotation, opacity: s.opacity }] : [];
    });
    return (
      <>
        {settled && <PageInk ink={settled} />}
        {(live || signed.length > 0) && (
          <PageInk
            ink={{ paths: live ? drawnPaths : [], texts: live ? floatingTexts : [], images: live ? floatingImages : [], signatures: signed, box, scale }}
            liveRef={live ? liveInkRef : undefined}
          />
        )}
      </>
    );
  };

  const isPanIgnoreTarget = useCallback((target: EventTarget | null) => {
    if (!(target instanceof Element)) return false;
    return !!target.closest(
      'textarea, input, button, a, [data-no-pan], [contenteditable="true"]',
    );
  }, []);

  const endPanDrag = useCallback((pointerId?: number) => {
    const drag = panDragRef.current;
    if (!drag) return false;
    if (pointerId != null && drag.pointerId !== pointerId) return false;
    const didPan = drag.moved;
    panDragRef.current = null;
    setIsPanning(false);
    const viewport = scrollViewportRef.current;
    try {
      viewport?.releasePointerCapture(drag.pointerId);
    } catch {
      // ignore
    }
    return didPan;
  }, []);

  const handleViewportPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    if (isPanIgnoreTarget(e.target)) return;

    const middle = e.button === 1;
    const leftPan =
      e.button === 0 &&
      (spacePanHeld ||
        (scale > 1 && !['draw', 'highlight', 'erase', 'redact'].includes(activeTool)));
    if (!middle && !leftPan) return;

    const viewport = scrollViewportRef.current;
    if (!viewport) return;

    if (
      e.button === 0 &&
      !spacePanHeld &&
      (e.target as Element).closest?.('.absolute.z-20, [data-edit-box], [data-resize-handle]')
    ) {
      return;
    }

    panDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: viewport.scrollLeft,
      scrollTop: viewport.scrollTop,
      moved: false,
    };

    if (middle || spacePanHeld) {
      setIsPanning(true);
      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      e.preventDefault();
    }
  }, [activeTool, scale, spacePanHeld, isPanIgnoreTarget]);

  const handleViewportPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = panDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const viewport = scrollViewportRef.current;
    if (!viewport) return;

    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.abs(dx) <= 3 && Math.abs(dy) <= 3) return;
      drag.moved = true;
      setIsPanning(true);
      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
    // Flex + justify-center breaks scrollLeft; pan via scroll on a max-content wrapper.
    viewport.scrollLeft = drag.scrollLeft - dx;
    viewport.scrollTop = drag.scrollTop - dy;
  }, []);

  const handleViewportPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const didPan = endPanDrag(e.pointerId);
    if (didPan) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, [endPanDrag]);

  // Space = temporary hand tool (Photoshop-style)
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.code !== 'Space' || e.repeat) return;
      if (editingLine) return;
      if (document.activeElement?.tagName === 'INPUT' || document.activeElement?.tagName === 'TEXTAREA') return;
      e.preventDefault();
      setSpacePanHeld(true);
    }
    function onKeyUp(e: KeyboardEvent) {
      if (e.code !== 'Space') return;
      setSpacePanHeld(false);
      if (!panDragRef.current) setIsPanning(false);
    }
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [editingLine]);

  // ── Loading state ──
  if (isLoading) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-background bg-paper text-muted-foreground">
        <Lotus size={56} className="text-primary animate-pulse-glow" />
        <p className="mt-3 font-hand text-[24px] text-primary">opening your PDF…</p>
      </div>
    );
  }

  // ── Password prompt for encrypted PDFs ──
  if (needsPassword && !doc) {
    return (
      <div className="min-h-screen bg-surface">
        <PasswordDialog
          fileName={fileName}
          error={passwordError}
          isVerifying={isVerifyingPassword}
          onSubmit={handlePasswordSubmit}
          onCancel={handleClose}
        />
      </div>
    );
  }

  // ── Error state ──
  if (error && !doc) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center px-6 font-sans bg-background bg-paper text-foreground">
        <LostPageIllustration className="w-56 h-auto text-primary" />
        <h1 className="mt-4 text-xl font-extrabold tracking-tight">We couldn&apos;t open this PDF</h1>
        <p role="alert" className="mt-2 text-destructive text-sm max-w-[420px] text-center leading-relaxed">
          {error}
        </p>
        <button
          onClick={handleClose}
          className="mt-6 h-10 px-5 rounded-full bg-primary text-primary-foreground text-[13px] font-semibold shadow-sm hover:brightness-105 transition flex items-center gap-1.5"
        >
          <ChevronLeft size={16} /> Go Back
        </button>
      </div>
    );
  }

  // Cleaning the document of hidden data takes deleted pages with it.
  const binnedPages = pageBin.filter(b => doc?.objects.has(`${b.ref.objNum}_${b.ref.genNum}`));

  // ── Main editor UI ──
  return (
    <div className="flex flex-col h-screen font-sans bg-surface text-app selection:bg-primary/30 overflow-hidden">

      <div inert={aiBusy} className="contents">
      <Header
        fileName={fileName}
        isDirty={isDirty}
        isSaving={isSaving}
        canUndo={canUndo || formEditPending || (!!editingLine && editText !== editingLine.text)}
        canRedo={canRedo}
        isSearchOpen={isSearchOpen}
        doc={doc}
        onClose={handleClose}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onToggleSearch={() => setIsSearchOpen(!isSearchOpen)}
        onDownload={handleDownload}
        onDownloadWord={() => void handleDownloadWord()}
        onCompress={handleCompress}
        onMoreFormats={() => setShowExportPanel(true)}
      />

      <ToolBar
        activeTool={activeTool}
        setActiveTool={selectTool}
        onAddImage={() => {
          replacingImageIdRef.current = null;
          replacingEmbeddedImageRef.current = null;
          fileInputRef.current?.click();
        }}
        onNewPdf={() => { setNewPdfError(null); void settleEdits().then(() => setNewPdfOpen(true)); }}
        isPanelOpen={isPanelOpen}
        onTogglePanel={() => setIsPanelOpen(!isPanelOpen)}
        isMobile={isMobile}
        inks={{ highlight: highlightColor, draw: drawColor }}
      />
      </div>

      <div className="flex-1 flex relative min-h-0 overflow-hidden">

        {/* ── Pages (a drawer on phones) ── */}
        {!isMobile && (
          <div inert={aiBusy} className="contents">
          <ThumbnailsSidebar
            totalPages={totalPages}
            currentPage={currentPage}
            thumbnails={thumbnails}
            isGeneratingThumbnails={isGeneratingThumbnails}
            renderInk={renderInk}
            onPageSelect={(i) => {
              void goToPage(i);
            }}
            onDeletePage={(...args) => void settlePage().then(() => handleDeletePage(...args))}
            bin={binnedPages}
            onRestorePage={(id) => void settlePage().then(() => handleRestorePage(id))}
            onEmptyBin={() => setPageBin([])}
            onInsertBlankPage={(...args) => void settleEdits().then(() => handleInsertBlankPage(...args))}
            onInsertPdf={(...args) => void settleEdits().then(() => handleInsertPdf(...args))}
            onRotatePage={(...args) => void settleEdits().then(() => handleRotatePage(...args))}
            onReorderPages={(...args) => void settleEdits().then(() => handleReorderPages(...args))}
            onMergePdf={(...args) => void settleEdits().then(() => handleMergePdf(...args))}
            onSplitCurrentPage={handleSplitCurrentPage}
            onSplitAllPages={handleSplitAllPages}
            onRemoveCurrentPage={(...args) => void settlePage().then(() => handleRemoveCurrentPage(...args))}
          />
          </div>
        )}

        <input
          type="file"
          accept="image/*"
          ref={fileInputRef}
          className="hidden"
          onChange={handleImageUpload}
        />

        {/* ── Canvas area ── */}
        <div
          className="relative flex-1 min-w-0 flex flex-col"
          onPointerDownCapture={holdPointer} onMouseDownCapture={holdPointer} onClickCapture={holdPointer} onDoubleClickCapture={holdPointer}
          onDropCapture={holdDrop}
        >
          {/* Floating Search & OCR Panel (viewport-fixed) */}
          {isSearchOpen && (
            <div className="absolute top-4 left-4 right-4 md:left-auto z-40 flex flex-col items-end gap-3 pointer-events-none animate-in fade-in slide-in-from-top-4 duration-200">
              <div className="pointer-events-auto w-full md:w-auto">
                <FindReplacePanel
                  onRecognizeText={() => void handleRecognizeText()}
                  findText={findText}
                  onFindTextChange={setFindText}
                  replaceText={replaceText}
                  onReplaceTextChange={setReplaceText}
                  matchCount={searchResults.length}
                  currentMatchIndex={activeMatchIndex}
                  onNextMatch={handleNextMatch}
                  onPrevMatch={handlePrevMatch}
                  onReplaceCurrent={handleReplaceCurrent}
                  onReplaceAll={handleReplaceAll}
                  caseSensitive={caseSensitive}
                  onToggleCaseSensitive={() => setCaseSensitive(v => !v)}
                  onClose={() => setIsSearchOpen(false)}
                  busy={searchBusy}
                />
              </div>
            </div>
          )}
          {isRendering && doc && !pageCanvases.drawnPage(doc, currentPage) && (
            <div className="absolute top-4 right-4 z-30 bg-popover backdrop-blur border border-border shadow-lg rounded-full px-4 py-2 flex items-center gap-2 text-foreground/90 text-sm font-medium animate-in slide-in-from-top-4 fade-in">
              <Loader2 size={16} className="animate-spin text-primary" />
              Rendering…
            </div>
          )}

        <div
          ref={scrollViewportRef}
          className="flex-1 min-h-0 overflow-auto relative bg-canvas-bg"
          style={{ cursor: cursorForTool, touchAction: isMobile ? 'manipulation' : (scale > 1 || spacePanHeld ? 'none' : undefined), paddingBottom: isMobile ? '110px' : undefined }}
          onPointerDown={handleViewportPointerDown}
          onPointerMove={handleViewportPointerMove}
          onPointerUp={handleViewportPointerUp}
          onPointerCancel={handleViewportPointerUp}
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }}
          onDrop={handleCanvasDrop}
          onScroll={handleViewScroll}
        >
          {/*
            Centering wrapper: minWidth 100% + width max-content so overflow scroll
            works left/right after zoom (flex justify-center on the scroller breaks scrollLeft).
          */}
          <div
            className="flex justify-center items-start pt-6 md:pt-8 pb-28"
            style={{ minWidth: '100%', width: 'max-content', minHeight: '100%' }}
          >
          <div ref={stackRef} className="relative shrink-0" style={{ width: pageLayout.width, height: pageLayout.height }}>
          {doc && pageLayout.places.map((place, i) => (
            <div
              key={i}
              onClick={i === currentPage ? undefined : e => void handleSlotClick(i, e)}
              // Drawing starts with a drag, so the page has to be ready before the button goes down.
              onPointerMove={i === currentPage ? undefined : (e) => {
                if (!e.buttons && !isDrawing && (e.movementX || e.movementY) && (['draw', 'highlight', 'erase', 'redact'].includes(activeTool) || buildingForm)) void takeUpPage(i);
              }}
              onPointerDown={i === currentPage ? undefined : (e) => {
                if (e.pointerType !== 'mouse' && ['draw', 'highlight', 'erase', 'redact'].includes(activeTool)) void takeUpPage(i);
              }}
              onDragEnter={i === currentPage ? undefined : () => void takeUpPage(i)}
            >
              <PageSlot index={i} place={place} canvas={pageCanvases.drawnPage(doc, i)?.canvas ?? null} thumbnail={thumbnails[i]} live={i === currentPage} />
            </div>
          ))}
          <div
            ref={canvasContainerRef}
            data-testid="page-canvas"
            data-page={currentPage + 1}
            data-text-lines={renderResult?.textLines.length ?? 0}
            className="absolute z-[1]"
            style={{ cursor: cursorForTool, ...pageLayout.places[currentPage] }}
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
            }}
            onDrop={handleCanvasDrop}
            onClick={(e) => {
              if (panDragRef.current?.moved || isPanning) {
                e.preventDefault();
                e.stopPropagation();
                return;
              }
              handleCanvasClick(e);
            }}
            onDoubleClick={handleCanvasDoubleClick}
            onMouseDown={handleDrawStart}
            onMouseMove={handleCanvasMouseMove}
            onMouseLeave={handleCanvasMouseLeave}
          >
            {/* PDF canvas is prepended here by the render effect */}

            {/* Overlay canvas for caret / drawings */}
            <canvas
              ref={overlayRef}
              className="absolute top-0 left-0 z-10"
              style={{
                pointerEvents: ['draw', 'highlight', 'erase', 'redact'].includes(activeTool) ? 'auto' : 'none',
                // A finger draws instead of scrolling; two fingers still zoom.
                touchAction: ['draw', 'highlight', 'erase', 'redact'].includes(activeTool) ? 'pinch-zoom' : undefined,
                cursor: cursorForTool,
              }}
              onPointerDown={(e) => { if (e.pointerType !== 'mouse' && e.isPrimary) { e.currentTarget.setPointerCapture(e.pointerId); handleDrawStart(e); } }}
              onPointerMove={(e) => { if (e.pointerType !== 'mouse' && e.isPrimary) handleDrawMove(e); }}
              onPointerUp={(e) => { if (e.pointerType !== 'mouse' && e.isPrimary) handleDrawEnd(); }}
              onPointerCancel={(e) => { if (e.pointerType !== 'mouse' && e.isPrimary) handleDrawEnd(); }}
            />

            {/* Search matches highlights overlay */}
            {isSearchOpen && searchResults.length > 0 && searchResults
              .filter(m => m.pageIndex === currentPage)
              .map((m) => {
                const isCurrent = searchResults[activeMatchIndex]?.id === m.id;
                const pageInfo = doc?.pages[currentPage];
                if (!pageInfo) return null;
                // Turned with the page on /Rotate pages, like the renderer does.
                const rect = pdfBoxToCanvasRect(
                  { x: m.pdfX, y: m.pdfY, width: m.pdfWidth, height: m.pdfHeight },
                  pageInfo,
                  scale,
                );

                return (
                  <div
                    key={m.id}
                    className={`absolute rounded-sm pointer-events-none transition-all duration-150 ${
                      isCurrent
                        ? 'bg-amber-400/80 border-2 border-amber-600 ring-4 ring-amber-400/40 shadow-lg scale-[1.04] z-30'
                        : 'bg-yellow-300/45 border border-yellow-500/80 shadow-sm z-20 hover:bg-yellow-300/70'
                    }`}
                    data-testid="search-highlight"
                    style={{
                      left: rect.left,
                      top: rect.top,
                      width: Math.max(rect.width, 4),
                      height: Math.max(rect.height, 4),
                    }}
                  />
                );
              })}

            {/* DOM overlays for FloatingText */}
            {/* Preview only on pages the watermark will be applied to (BE-314). */}
            {activeTool === 'watermark' && watermarkTab === 'add' && watermarkLivePreview && watermarkAddedTo === null &&
              currentPage + 1 >= watermarkPageFrom && currentPage + 1 <= watermarkPageTo && (
              <WatermarkPreview
                doc={doc}
                currentPage={currentPage}
                scale={scale}
                watermarkType={watermarkType}
                watermarkText={watermarkText}
                watermarkFontName={watermarkFontName}
                watermarkSize={watermarkSize}
                watermarkColor={watermarkColor}
                watermarkOpacity={watermarkOpacity}
                watermarkRotation={watermarkRotation}
                watermarkMosaic={watermarkMosaic}
                watermarkPosition={watermarkPosition}
                watermarkImageDims={watermarkImageDims}
                watermarkImageFile={watermarkImageFile}
                watermarkShapeType={watermarkShapeType}
                watermarkShapeColor={watermarkShapeColor}
                watermarkBlendMode={watermarkBlendMode}
              />
            )}

            {/* Detected watermarks dotted boxes */}
            {activeTool === 'watermark' && watermarkTab === 'remove' && detectedWatermarks?.filter(d => d.pageIndex === currentPage).map(dw =>
              dw.positions.map((pos, i) => {
                const { cssX, cssY } = pdfToCanvas(
                  pos.x,
                  pos.y,
                  scale,
                  doc?.pages[currentPage]?.mediaBox.height || 0,
                  doc?.pages[currentPage]?.mediaBox.x || 0,
                  doc?.pages[currentPage]?.mediaBox.y || 0
                );
                const boxW = (pos.width || 120) * scale;
                const boxH = (pos.height || 60) * scale;
                const rot = pos.rotation ?? dw.rotation ?? 0;

                return (
                  <div
                    key={`det-${dw.id}-${i}`}
                    data-testid="found-watermark"
                    className={`absolute border-2 border-dashed ${selectedWatermarks.includes(watermarkKey(dw)) ? 'border-red-500 bg-red-500/20' : 'border-muted-foreground/60'} rounded z-50 pointer-events-none animate-in fade-in zoom-in duration-200`}
                    style={{
                      left: cssX,
                      top: cssY,
                      width: boxW,
                      height: boxH,
                      transform: `translate(-50%, -50%) rotate(${-rot}deg)`
                    }}
                  />
                );
              })
            )}

            {drawingFrame && !editingLine && (
              <ShapeFrame
                {...drawingFrame}
                scale={scale}
                dragInside={activeTool === 'select'}
                onChange={place => changeSelectedDrawing({ place })}
                onColor={color => changeSelectedDrawing({ color })}
                onThickness={thickness => changeSelectedDrawing({ thickness })}
                onDelete={handleDeleteSelectedDrawing}
                onDone={() => setSelectedDrawing(null)}
              />
            )}

            {/* Interactive overlay for selected embedded PDF image */}
            {selectedDisplayItem?.type === 'image' && renderResult && doc && (() => {
              const item = selectedDisplayItem as ImageItem;
              const page = doc.pages[currentPage];
              const { mediaBox } = page;
              return (
                <EmbeddedImageOverlay
                  item={item}
                  scale={scale}
                  toCss={(b) => {
                    const tl = pdfToCanvas(
                      b.x, b.y + b.height,
                      scale, renderResult.pageHeight, mediaBox.x, mediaBox.y,
                    );
                    const br = pdfToCanvas(
                      b.x + b.width, b.y,
                      scale, renderResult.pageHeight, mediaBox.x, mediaBox.y,
                    );
                    return {
                      left: Math.min(tl.cssX, br.cssX),
                      top: Math.min(tl.cssY, br.cssY),
                      width: Math.abs(br.cssX - tl.cssX),
                      height: Math.abs(br.cssY - tl.cssY),
                    };
                  }}
                  onCommitMove={handleEmbeddedImageMove}
                  onCommitResize={handleEmbeddedImageResize}
                  onReplace={handleReplaceEmbeddedImage}
                  onCopy={handleCopyEmbeddedImage}
                  onDelete={handleDeleteSelectedDisplayItem}
                  onDeselect={() => setSelectedDisplayItem(null)}
                />
              );
            })()}

            {renderResult && doc && formFields.length > 0 && !editingLine && (activeTool === 'select' || activeTool === 'text' || (activeTool === 'forms' && formTools.mode === 'fill')) && (
              <FormFieldsLayer
                fields={formFields}
                mediaBox={doc.pages[currentPage].mediaBox}
                rotation={doc.pages[currentPage].rotate}
                scale={scale}
                selectedKey={selectedFormField?.ref.toKey() ?? null}
                draft={formFieldDraft}
                onSelect={handleFormFieldSelect}
                onChange={changeFormField}
                onDone={commitFormEdit}
                onSign={handleFormSign}
                onPress={handleFormPress}
              />
            )}
            {renderResult && doc && buildingForm && (
              <FormBuilderLayer
                fields={formFields}
                mediaBox={doc.pages[currentPage].mediaBox}
                scale={scale}
                selected={formTools.selected}
                armed={formTools.armed}
                showOrder={formTools.showOrder}
                onSelect={formTools.setSelected}
                onCreate={(kind, rect) => void formTools.create(kind, rect)}
                onChangeRects={formTools.setRects}
                onDuplicate={formTools.duplicate}
                onDelete={formTools.remove}
                onOpenOptions={() => setIsPanelOpen(true)}
              />
            )}

            {/* Visual signatures — render above page contents */}
            {renderResult && doc && signatures.filter((s) => s.pageIndex === currentPage).map((sig) => {
              const page = doc.pages[currentPage];
              const { mediaBox } = page;
              return (
                <SignatureOverlay
                  key={sig.id}
                  signature={sig}
                  imageDataUrl={resolveSignatureImage(sig)}
                  scale={scale}
                  selected={selectedSignatureId === sig.id}
                  toCss={(b) => {
                    const tl = pdfToCanvas(
                      b.x, b.y + b.height,
                      scale, renderResult.pageHeight, mediaBox.x, mediaBox.y,
                    );
                    const br = pdfToCanvas(
                      b.x + b.width, b.y,
                      scale, renderResult.pageHeight, mediaBox.x, mediaBox.y,
                    );
                    return {
                      left: Math.min(tl.cssX, br.cssX),
                      top: Math.min(tl.cssY, br.cssY),
                      width: Math.abs(br.cssX - tl.cssX),
                      height: Math.abs(br.cssY - tl.cssY),
                    };
                  }}
                  onSelect={handleSignatureSelect}
                  onCommitMove={handleSignatureMove}
                  onCommitResize={handleSignatureResize}
                  onCommitRotate={handleSignatureRotate}
                  onDelete={handleSignatureDelete}
                  onDeselect={() => setSelectedSignatureId(null)}
                />
              );
            })}

            {/* PDF AcroForm signature field widgets */}
            {(activeTool === 'sign' || selectedPdfSigFieldId) && renderResult && doc &&
              pdfSignatureFields.map((field) => {
                const page = doc.pages[currentPage];
                const { mediaBox } = page;
                const tl = pdfToCanvas(
                  field.rect.x, field.rect.y + field.rect.height,
                  scale, renderResult.pageHeight, mediaBox.x, mediaBox.y,
                );
                const br = pdfToCanvas(
                  field.rect.x + field.rect.width, field.rect.y,
                  scale, renderResult.pageHeight, mediaBox.x, mediaBox.y,
                );
                const selected = selectedPdfSigFieldId === field.id;
                return (
                  <div
                    key={`pdf-sig-${field.id}`}
                    className={`absolute z-35 pointer-events-none border-2 border-dashed ${
                      selected ? 'border-emerald-400 bg-emerald-400/10' : 'border-sky-400/80 bg-sky-400/5'
                    }`}
                    style={{
                      left: Math.min(tl.cssX, br.cssX),
                      top: Math.min(tl.cssY, br.cssY),
                      width: Math.abs(br.cssX - tl.cssX),
                      height: Math.abs(br.cssY - tl.cssY),
                    }}
                  >
                    <span className="absolute -top-5 left-0 text-[9px] px-1 rounded bg-sky-700 text-white whitespace-nowrap">
                      {joinParts(field.fieldName, field.signed ? 'Signed' : field.hasAppearance && 'Visible')}
                    </span>
                  </div>
                );
              })}

            {floatingTexts.map(ft => {
              const { cssX, cssY } = pdfToCanvas(
                ft.pdfX,
                ft.pdfY,
                scale,
                doc?.pages[currentPage]?.mediaBox.height || 0,
                doc?.pages[currentPage]?.mediaBox.x || 0,
                doc?.pages[currentPage]?.mediaBox.y || 0
              );
              const isActive = activeFloatingTextId === ft.id;
              const st = resolveTextBoxStyle(ft);
              const layout = layoutTextBox(ft.text, st, ft.pdfWidth);

              return (
                <div
                  key={ft.id}
                  data-testid="text-box"
                  className={`absolute z-20 cursor-move border-2 ${isActive ? 'border-primary border-dashed' : 'border-transparent hover:border-border-strong hover:border-dashed'} p-1 -m-1`}
                  style={{
                    left: cssX,
                    top: cssY - (ft.fontSize * scale),
                  }}
                  onPointerDown={(e) => handleFloatingTextPointerDown(e, ft.id)}
                  onClick={(e) => e.stopPropagation()}
                >
                  {isActive && (
                    <button
                      type="button"
                      aria-label="Delete text box"
                      title="Delete text box"
                      className="absolute -top-3 -right-3 bg-red-500 text-white rounded-full p-1 shadow hover:bg-red-600 transition-colors z-30"
                      onClick={(e) => {
                        e.stopPropagation();
                        updateFloatingTexts(prev => prev.filter(p => p.id !== ft.id), 'delete-text-box');
                        if (activeFloatingTextId === ft.id) setActiveFloatingTextId(null);
                      }}
                    >
                      <X size={12} />
                    </button>
                  )}
                  {isActive ? (
                  <textarea
                    ref={(el) => {
                      if (el) floatingTextAreaRefs.current.set(ft.id, el);
                      else floatingTextAreaRefs.current.delete(ft.id);
                      // Focus a just-created box so typing goes into it instead
                      // of triggering tool shortcuts.
                      if (el && focusFloatingTextIdRef.current === ft.id) {
                        focusFloatingTextIdRef.current = null;
                        el.focus();
                        el.select();
                      }
                    }}
                    aria-label="Text box"
                    data-testid="text-box-input"
                    value={ft.text}
                    spellCheck={false}
                    onChange={(e) => {
                      const text = e.target.value;
                      // Other scripts need a bundled font: fetch it, then lay the box
                      // out again, and say so if no font has the letters typed.
                      if (unsupportedStandardFontChars(text).length > 0) {
                        void loadTextBoxFonts(text, st).then(() => {
                          setTextBoxFontsVersion(v => v + 1);
                          const missing = unsupportedTextBoxChars(text, st);
                          if (missing.length > unsupportedTextBoxChars(ft.text, st).length) setError(unsupportedCharsWarning(missing));
                        });
                      }
                      updateFloatingTexts(prev => prev.map(p => p.id === ft.id ? { ...p, text } : p));
                    }}
                    onFocus={() => {
                      floatingTextAtFocusRef.current = { id: ft.id, text: ft.text };
                      setActiveFloatingTextId(ft.id);
                    }}
                    onBlur={() => {
                      const atFocus = floatingTextAtFocusRef.current;
                      floatingTextAtFocusRef.current = null;
                      const now = floatingTextsRef.current.find(p => p.id === ft.id);
                      if (now && !now.text.trim()) {
                        // Left empty: nothing to keep.
                        updateFloatingTexts(prev => prev.filter(p => p.id !== ft.id), atFocus?.text.trim() ? 'delete-text-box' : undefined);
                        return;
                      }
                      if (atFocus?.id === ft.id && now && now.text !== atFocus.text) recordFloatingTexts('edit-text-box');
                    }}
                    className="bg-transparent outline-none overflow-hidden block resize p-0 m-0 border-0"
                    style={{
                      fontFamily: textBoxCssFamily(st.fontFamily),
                      fontSize: st.fontSize * scale,
                      fontWeight: st.bold ? 700 : 400,
                      fontStyle: st.italic ? 'italic' : 'normal',
                      textDecorationLine: [st.underline ? 'underline' : '', st.strikethrough ? 'line-through' : ''].filter(Boolean).join(' ') || 'none',
                      backgroundColor: st.highlight ?? 'transparent',
                      textAlign: st.align,
                      lineHeight: st.lineHeight,
                      letterSpacing: `${st.letterSpacing * scale}px`,
                      paddingLeft: layout.indent * scale,
                      color: st.color,
                      fontKerning: 'none',
                      fontVariantLigatures: 'none',
                      minWidth: '100px',
                      width: ft.pdfWidth ? `${ft.pdfWidth * scale}px` : `${(layout.width + st.fontSize) * scale}px`,
                      height: ft.pdfHeight ? `${ft.pdfHeight * scale}px` : `${layout.height * scale}px`,
                    }}
                    onPointerDown={e => {
                      e.stopPropagation();
                    }}
                    onMouseUp={e => {
                      // Capture size after resize handle is released
                      const target = e.target as HTMLTextAreaElement;
                      const w = target.offsetWidth / scale;
                      const h = target.offsetHeight / scale;
                      const changed = Math.abs(w - (ft.pdfWidth ?? layout.width + st.fontSize)) > 0.5
                        || Math.abs(h - (ft.pdfHeight ?? layout.height)) > 0.5;
                      if (changed) updateFloatingTexts(prev => prev.map(p => p.id === ft.id ? { ...p, pdfWidth: w, pdfHeight: h } : p), 'resize-text-box');
                    }}
                  />
                  ) : (
                    <div
                      role="button"
                      tabIndex={0}
                      aria-label="Text box"
                      onFocus={() => {
                        focusFloatingTextIdRef.current = ft.id;
                        setActiveFloatingTextId(ft.id);
                      }}
                      style={{ minWidth: 8, minHeight: st.fontSize * scale }}
                    >
                      <TextBoxPreview text={ft.text} style={st} maxWidth={ft.pdfWidth} scale={scale} />
                    </div>
                  )}
                </div>
              );
            })}

            {/* DOM overlays for FloatingImage */}
            {floatingImages.map(fi => {
              const { cssX, cssY } = pdfToCanvas(
                fi.pdfX,
                fi.pdfY,
                scale,
                doc?.pages[currentPage]?.mediaBox.height || 0,
                doc?.pages[currentPage]?.mediaBox.x || 0,
                doc?.pages[currentPage]?.mediaBox.y || 0
              );
              const isActive = activeFloatingImageId === fi.id;
              const rot = fi.rotation || 0;

              // Upright panel beside the image's rotated bounding box.
              const frameW = fi.pdfWidth * scale + 8;
              const frameH = fi.pdfHeight * scale + 8;
              const rad = (rot * Math.PI) / 180;
              const halfW = (frameW * Math.abs(Math.cos(rad)) + frameH * Math.abs(Math.sin(rad))) / 2;
              const halfH = (frameW * Math.abs(Math.sin(rad)) + frameH * Math.abs(Math.cos(rad))) / 2;
              const panelLeft = cssX + frameW / 2 + halfW + 10;
              const panelTop = cssY + frameH / 2 - halfH;

              return (
                <Fragment key={fi.id}>
                <div
                  className={`floating-image-container absolute z-20 cursor-move border-2 ${isActive ? 'border-primary border-dashed' : 'border-transparent hover:border-border-strong hover:border-dashed'} p-1 -m-1`}
                  style={{
                    left: cssX,
                    top: cssY,
                    width: fi.pdfWidth * scale + 8, // +8 for padding/border
                    height: fi.pdfHeight * scale + 8,
                    transform: `rotate(${rot}deg)`,
                    transformOrigin: 'center center',
                  }}
                  onPointerDown={(e) => handleFloatingImagePointerDown(e, fi.id)}
                  onClick={(e) => e.stopPropagation()}
                >
                  <img
                    src={fi.dataUrl}
                    alt="floating"
                    className="w-full h-full object-fill pointer-events-none"
                  />

                  {isActive && (
                    <>
                      {/* Rotation Handle */}
                      <div
                        className="absolute -top-8 left-1/2 -translate-x-1/2 flex flex-col items-center cursor-grab active:cursor-grabbing z-30"
                        onPointerDown={(e) => handleFloatingImageRotateDown(e, fi.id)}
                        title="Drag to rotate image (Hold Shift for 15° steps)"
                      >
                        <div className="w-5 h-5 rounded-full bg-primary text-white flex items-center justify-center shadow-md hover:scale-110 transition-transform">
                          <RotateCw size={11} />
                        </div>
                        <div className="w-0.5 h-3 bg-primary" />
                      </div>

                      <button
                        className="absolute -top-3 -right-3 bg-red-500 text-white rounded-full p-1 shadow hover:bg-red-600 transition-colors z-30"
                        title="Delete Image"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (fi.dataUrl) {
                            const record: RemovedImageRecord = {
                              id: `removed-fi-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
                              dataUrl: fi.dataUrl,
                              name: `Image ${fi.id}`,
                              fileName,
                              sourceType: 'floating',
                              originalPage: currentPage,
                              originalBounds: {
                                x: fi.pdfX,
                                y: fi.pdfY,
                                width: fi.pdfWidth,
                                height: fi.pdfHeight,
                              },
                              deletedAt: Date.now(),
                            };
                            setRemovedImages(prev => {
                              const isDuplicate = prev.some(r => r.dataUrl === fi.dataUrl);
                              if (isDuplicate) return prev;
                              const updated = [record, ...prev];
                              saveRemovedImages(updated);
                              return updated;
                            });
                          }
                          updateFloatingImages(prev => prev.filter(p => p.id !== fi.id), 'delete-image');
                          if (activeFloatingImageId === fi.id) setActiveFloatingImageId(null);
                        }}
                      >
                        <X size={12} />
                      </button>
                      <button
                        className="absolute -top-3 -left-3 bg-muted text-foreground border border-border-strong rounded-full p-1 shadow hover:bg-border transition-colors z-30"
                        title="Copy Image (Duplicate & clipboard)"
                        onClick={async (e) => {
                          e.stopPropagation();
                          if (fi.dataUrl) {
                            try {
                              const res = await fetch(fi.dataUrl);
                              const blob = await res.blob();
                              if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
                                await navigator.clipboard.write([
                                  new ClipboardItem({ [blob.type || 'image/png']: blob }),
                                ]);
                              }
                            } catch {}
                            const dup: FloatingImage = {
                              id: `dup-fi-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
                              dataUrl: fi.dataUrl,
                              pdfX: fi.pdfX + 20,
                              pdfY: fi.pdfY - 20,
                              pdfWidth: fi.pdfWidth,
                              pdfHeight: fi.pdfHeight,
                              rotation: fi.rotation,
                            };
                            updateFloatingImages(prev => [...prev, dup], 'duplicate-image');
                            setActiveFloatingImageId(dup.id);
                          }
                        }}
                      >
                        <Copy size={12} />
                      </button>
                      <button
                        className="absolute -bottom-3 -left-3 bg-primary text-white rounded-full p-1 shadow hover:bg-bloom-600 transition-colors z-30"
                        title="Replace Image"
                        onClick={(e) => {
                          e.stopPropagation();
                          replacingImageIdRef.current = fi.id;
                          fileInputRef.current?.click();
                        }}
                      >
                        <Image size={12} />
                      </button>

                    </>
                  )}

                  {/* Resize handle: shown only while the image is selected (BE-313) */}
                  {isActive && (
                  <div
                    title="Drag to resize"
                    className="absolute -bottom-1.5 -right-1.5 w-3.5 h-3.5 cursor-se-resize rounded-sm border border-white bg-primary shadow z-30"
                    onPointerDown={e => {
                      e.stopPropagation(); // prevent dragging
                      const startX = e.clientX;
                      const startY = e.clientY;
                      const startW = fi.pdfWidth * scale;
                      const startH = fi.pdfHeight * scale;

                      let resized = false;
                      const handleMove = (me: PointerEvent) => {
                        const newW = startW + (me.clientX - startX);
                        const newH = startH + (me.clientY - startY);
                        resized = true;
                        updateFloatingImages(prev => prev.map(p => p.id === fi.id ? { ...p, pdfWidth: Math.max(10, newW / scale), pdfHeight: Math.max(10, newH / scale) } : p));
                      };

                      const handleUp = () => {
                        if (resized) recordFloatingImages('resize-image');
                        window.removeEventListener('pointermove', handleMove);
                        window.removeEventListener('pointerup', handleUp);
                      };

                      window.addEventListener('pointermove', handleMove);
                      window.addEventListener('pointerup', handleUp);
                    }}
                  />
                  )}
                </div>
                {/* Transform panel, outside the rotated frame so it stays upright (BE-309) */}
                {isActive && (
                  <div
                    className="absolute bg-popover text-foreground rounded-lg p-2 shadow-xl border border-border text-xs flex flex-col gap-2 z-30 w-32"
                    style={{ left: panelLeft, top: panelTop }}
                    onClick={e => e.stopPropagation()}
                    onPointerDown={e => e.stopPropagation()}
                  >
                    <div className="text-[12px] font-semibold">Size and turn</div>
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-muted-foreground w-3 text-center">W</span>
                      <input
                        type="number"
                        aria-label="Width"
                        value={Math.round(fi.pdfWidth)}
                        onChange={e => {
                          const newW = parseFloat(e.target.value);
                          if (newW > 0) updateFloatingImages(prev => prev.map(p => p.id === fi.id ? { ...p, pdfWidth: newW } : p), 'resize-image');
                        }}
                        className="w-14 bg-muted rounded px-1.5 py-0.5 text-right no-spinners outline-none focus:ring-1 focus:ring-primary"
                        step="1"
                      />
                      <span className="text-muted-foreground text-[10px]">pt</span>
                    </div>
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-muted-foreground w-3 text-center">H</span>
                      <input
                        type="number"
                        aria-label="Height"
                        value={Math.round(fi.pdfHeight)}
                        onChange={e => {
                          const newH = parseFloat(e.target.value);
                          if (newH > 0) updateFloatingImages(prev => prev.map(p => p.id === fi.id ? { ...p, pdfHeight: newH } : p), 'resize-image');
                        }}
                        className="w-14 bg-muted rounded px-1.5 py-0.5 text-right no-spinners outline-none focus:ring-1 focus:ring-primary"
                        step="1"
                      />
                      <span className="text-muted-foreground text-[10px]">pt</span>
                    </div>
                    <div className="flex items-center justify-between gap-1 border-t border-border pt-1.5 mt-0.5">
                      <span className="text-muted-foreground w-3 text-center">↻</span>
                      <input
                        type="number"
                        aria-label="Turn (degrees)"
                        value={Math.round(rot)}
                        onChange={e => {
                          const val = (parseFloat(e.target.value) || 0) % 360;
                          updateFloatingImages(prev => prev.map(p => p.id === fi.id ? { ...p, rotation: (val + 360) % 360 } : p), 'rotate-image');
                        }}
                        className="w-14 bg-muted rounded px-1.5 py-0.5 text-right no-spinners outline-none focus:ring-1 focus:ring-primary"
                      />
                      <button
                        type="button"
                        title="Rotate 90° clockwise"
                        className="p-1 hover:bg-muted rounded text-foreground/90 hover:text-primary transition-colors"
                        onClick={(e) => {
                          e.stopPropagation();
                          updateFloatingImages(prev => prev.map(p => p.id === fi.id ? { ...p, rotation: ((p.rotation || 0) + 90) % 360 } : p), 'rotate-image');
                        }}
                      >
                        <RotateCw size={11} />
                      </button>
                    </div>
                  </div>
                )}
                </Fragment>
              );
            })}

            {/* Word-like line editor — same size/position as canvas text */}
            {editingLine && editAnchorLine && renderResult && doc && (() => {
              const anchor = editAnchorLine;
              const bounds = getLineBounds(anchor);
              const page = doc.pages[currentPage];
              const { mediaBox } = page;
              const primaryRun = anchor.runs[0];
              const visualSize = primaryRun ? visualFontSize(primaryRun) : anchor.fontSize;
              // Box height follows the tallest glyph on the line (mixed sizes / overrides)
              let maxFontSizeCss = visualSize * scale;
              for (const run of anchor.runs) {
                maxFontSizeCss = Math.max(maxFontSizeCss, visualFontSize(run) * scale);
              }
              for (const ov of editStyleOverrides) {
                if (ov.fontSize != null) {
                  maxFontSizeCss = Math.max(maxFontSizeCss, ov.fontSize * scale);
                }
              }
              // Include sidebar size while typing so the box grows with the caret style
              if (editSel.end <= editSel.start && textFontSize > 0) {
                maxFontSizeCss = Math.max(maxFontSizeCss, textFontSize * scale);
              }
              const fontSizeCss = maxFontSizeCss;
              const baseline = anchor.baseline;
              const ascent = fontSizeCss * 0.85;
              const lineHasUnderline = textUnderline || anchor.runs.some(r =>
                !!r.isUnderline || runHasPathUnderline(r, strokePaths),
              ) || editStyleOverrides.some(o => o.underline);
              const descent = fontSizeCss * (lineHasUnderline ? 0.45 : 0.25);
              const origin = pdfToCanvas(
                bounds.x,
                baseline,
                scale, renderResult.pageHeight, mediaBox.x, mediaBox.y,
              );
              const left = origin.cssX;
              const top = origin.cssY - ascent;
              const naturalWidth = Math.max(20, bounds.width * scale);
              const naturalHeight = ascent + descent;
              const fontData = primaryRun ? renderResult.fonts.get(primaryRun.fontName) : undefined;
              const [r, g, b] = primaryRun?.fillColor || [0, 0, 0];
              const colorCss = textColor.startsWith('#')
                ? textColor
                : `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;

              const pathItems = strokePaths;
              const edits = distributeTextChangeToSegments(
                anchor,
                anchor.text,
                editText,
                caretPos,
              );

              type Piece = {
                start: number;
                end: number;
                text: string;
                run: TextRun;
              };
              let pieces: Piece[] = [];
              {
                let pos = 0;
                for (const edit of edits) {
                  pieces.push({
                    start: pos,
                    end: pos + edit.newText.length,
                    text: edit.newText,
                    run: edit.run,
                  });
                  pos += edit.newText.length;
                }
              }

              // Split pieces at override boundaries so bold-off only affects the selection
              for (const ov of editStyleOverrides) {
                if (ov.end <= ov.start) continue;
                const next: Piece[] = [];
                for (const p of pieces) {
                  if (ov.end <= p.start || ov.start >= p.end) {
                    next.push(p);
                    continue;
                  }
                  if (ov.start > p.start) {
                    next.push({
                      ...p,
                      end: ov.start,
                      text: p.text.slice(0, ov.start - p.start),
                    });
                  }
                  const midStart = Math.max(p.start, ov.start);
                  const midEnd = Math.min(p.end, ov.end);
                  next.push({
                    ...p,
                    start: midStart,
                    end: midEnd,
                    text: p.text.slice(midStart - p.start, midEnd - p.start),
                  });
                  if (ov.end < p.end) {
                    next.push({
                      ...p,
                      start: ov.end,
                      text: p.text.slice(ov.end - p.start),
                    });
                  }
                }
                pieces = next.filter(p => p.text.length > 0 || p.end > p.start);
              }

              const overlaySegments: OverlaySegmentStyle[] = pieces.map((piece) => {
                const run = piece.run;
                const fd = renderResult.fonts.get(run.fontName);
                const flags = resolveRunStyleFlags(run.fontName, fd);
                const faceStyle = getOverlayFontStyle(run.fontName, fd);
                // Embedded faces already carry weight — don't synthesize extra bold
                // (matches canvas renderer). Fall back to flag-based weight otherwise.
                let bold = fd?.fontBytes
                  ? faceStyle.fontWeight === 'bold' || flags.bold
                  : flags.bold;
                let italic = fd?.fontBytes
                  ? faceStyle.fontStyle === 'italic' || flags.italic
                  : flags.italic;
                let underline = !!run.isUnderline || runHasPathUnderline(run, pathItems);
                let color = run.fillColor
                  ? `rgb(${Math.round(run.fillColor[0] * 255)}, ${Math.round(run.fillColor[1] * 255)}, ${Math.round(run.fillColor[2] * 255)})`
                  : colorCss;
                let segFontSize = visualFontSize(run) * scale;
                let segFontFamily = getOverlayFontFamily(run.fontName, fd);

                for (const ov of editStyleOverrides) {
                  if (piece.start >= ov.start && piece.end <= ov.end) {
                    if (ov.bold != null) bold = ov.bold;
                    if (ov.italic != null) italic = ov.italic;
                    if (ov.underline != null) underline = ov.underline;
                    if (ov.color) color = ov.color.startsWith('#') ? ov.color : color;
                    if (ov.fontSize != null) segFontSize = ov.fontSize * scale;
                    if (ov.fontFamily) {
                      segFontFamily = cssFontFamilyFromUI(ov.fontFamily);
                    }
                  }
                }

                const fontWeight = bold ? 'bold' : 'normal';
                const fontStyle = italic ? 'italic' : 'normal';

                return {
                  text: piece.text,
                  fontFamily: segFontFamily,
                  fontSizeCss: segFontSize,
                  fontWeight,
                  fontStyle,
                  underline,
                  color,
                };
              });

              return (
                <EditableLineBox
                  left={left}
                  top={top}
                  naturalWidth={naturalWidth}
                  naturalHeight={naturalHeight}
                  fontSizeCss={fontSizeCss}
                  fontFamily={getOverlayFontFamily(primaryRun?.fontName || '', fontData)}
                  fontWeight={textBold ? 'bold' : 'normal'}
                  fontStyle={textItalic ? 'italic' : 'normal'}
                  underline={textUnderline}
                  color={colorCss}
                  segments={overlaySegments}
                  text={editText}
                  caretStart={editSel.start}
                  caretEnd={editSel.end}
                  textRef={hiddenInputRef}
                  onTextInput={handleHiddenInput}
                  onKeyDown={handleHiddenKeyDown}
                  onSelect={handleEditSelection}
                  onBlur={handleHiddenBlur}
                  offsetCssX={editOffsetCss.x}
                  offsetCssY={editOffsetCss.y}
                  onOffsetChange={(x, y) => setEditOffsetCss({ x, y })}
                  onWiden={(dx) => void widenParagraph(dx / scale)}
                  maxWidth={renderResult.pageWidth * scale - left - editOffsetCss.x - 4 * scale}
                />
              );
            })()}

            {/* Link hover / edit popovers on the PDF (after Scan for links) */}
            {linksHighlighted && selectedLink && linkPopoverMode && renderResult && doc && (() => {
              const page = doc.pages[currentPage];
              const { mediaBox } = page;
              const topLeft = pdfToCanvas(
                selectedLink.rect.x,
                selectedLink.rect.y + selectedLink.rect.height,
                scale, renderResult.pageHeight, mediaBox.x, mediaBox.y,
              );
              const bottomRight = pdfToCanvas(
                selectedLink.rect.x + selectedLink.rect.width,
                selectedLink.rect.y,
                scale, renderResult.pageHeight, mediaBox.x, mediaBox.y,
              );
              const bx = Math.min(topLeft.cssX, bottomRight.cssX);
              const by = Math.min(topLeft.cssY, bottomRight.cssY);
              const bw = Math.abs(bottomRight.cssX - topLeft.cssX);
              const bh = Math.abs(bottomRight.cssY - topLeft.cssY);
              return (
                <LinkPopover
                  mode={linkPopoverMode}
                  anchorX={bx + bw / 2}
                  anchorY={by + bh}
                  url={linkDraftUrl}
                  displayText={linkDisplayDraft}
                  onUrlChange={setLinkDraftUrl}
                  onDisplayChange={setLinkDisplayDraft}
                  onEdit={() => {
                    if (linkHoverTimerRef.current) {
                      clearTimeout(linkHoverTimerRef.current);
                      linkHoverTimerRef.current = null;
                    }
                    setLinkPopoverMode('edit');
                  }}
                  onOpen={() => {
                    const url = (linkDraftUrl || selectedLink.url || '').trim();
                    if (url) window.open(url, '_blank', 'noopener,noreferrer');
                  }}
                  onRemove={removeLinkFromPopover}
                  onClose={() => { void saveLinkFromPopover(true); }}
                  onPopoverEnter={() => {
                    linkPopoverHoverRef.current = true;
                    if (linkHoverTimerRef.current) {
                      clearTimeout(linkHoverTimerRef.current);
                      linkHoverTimerRef.current = null;
                    }
                  }}
                  onPopoverLeave={() => {
                    linkPopoverHoverRef.current = false;
                    if (linkPopoverMode === 'hover') scheduleLinkHoverClose();
                  }}
                />
              );
            })()}
          </div>
          </div>
          </div>
        </div>

          {!isRendering && isScannedPage && !scanHintDismissed && (
            <div data-testid="scan-hint" className="absolute top-3 left-1/2 -translate-x-1/2 z-20 w-max max-w-[calc(100%-1.5rem)] flex items-center gap-3 pl-4 pr-2 py-2 rounded-xl bg-popover border border-border shadow-[0_8px_24px_-8px_rgba(0,0,0,0.28)] text-[13.5px]">
              <span>This page is a picture. Read its text to search and edit it.</span>
              <button type="button" onClick={() => void handleRecognizeText()} className="h-8 px-3 rounded-lg bg-primary text-primary-foreground text-[13px] font-semibold shrink-0">Read text</button>
              <button type="button" onClick={() => setScanHintDismissed(true)} aria-label="Hide this tip" className="w-8 h-8 flex items-center justify-center rounded-lg text-muted-foreground hover:bg-muted shrink-0"><X size={16} /></button>
            </div>
          )}

          {isMobile && !isPanelOpen && (activeFloatingTextId || selectedLine) ? (
            <MobileFormatBar
              bold={textBold}
              setBold={handleTextBold}
              italic={textItalic}
              setItalic={handleTextItalic}
              underline={textUnderline}
              setUnderline={handleTextUnderline}
              size={textFontSize}
              setSize={handleTextFontSize}
              color={textColor}
              setColor={handleTextColor}
              onMore={() => setIsPanelOpen(true)}
            />
          ) : (
            <ViewControls
              currentPage={currentPage}
              totalPages={totalPages}
              scale={scale}
              onPrevPage={goToPrev}
              onNextPage={goToNext}
              onZoomIn={zoomIn}
              onZoomOut={zoomOut}
              onFit={fitWidth}
              onShowPages={isMobile ? () => setShowMobileThumbnails(true) : undefined}
              isMobile={isMobile}
            />
          )}
        </div>

        {aiBusy && !(isPanelOpen && activeTool === 'ai') && (
          <div data-ai-status role="status" className="absolute bottom-28 left-1/2 -translate-x-1/2 z-40 flex items-center gap-2 whitespace-nowrap rounded-full bg-popover border border-border shadow-lg pl-4 pr-1.5 py-1.5 text-[13px] font-medium">
            <Loader2 size={14} className="animate-spin text-primary" /> The AI is working
            <button type="button" onClick={() => setIsPanelOpen(true)} className="rounded-full px-2.5 py-1 text-primary hover:bg-muted">Show</button>
            <button type="button" onClick={ai.stop} className="rounded-full px-2.5 py-1 hover:bg-muted">Stop</button>
          </div>
        )}

        {/* ── Options for the current tool ── */}
        {isPanelOpen && (
          activeTool === 'security' ? (
            <SecurityPanel
              doc={doc}
              engine={engineModule}
              onDocChange={(d) => {
                setDoc(d);
                setIsDirty(true);
              }}
              markDirty={() => setIsDirty(true)}
              onClose={() => setIsPanelOpen(false)}
              isMobile={isMobile}
            />
          ) : activeTool === 'ai' ? (
            <AiPanel
              ai={ai}
              hasFields={formFields.length > 0}
              isEmpty={pageEmpty}
              totalPages={totalPages}
              canUndo={runId => historyRef.current.peek()?.batchId === runId}
              onUndo={() => void handleUndo()}
              marks={redactionMarks.length}
              onRemoveMarked={() => void handleApplyRedactions()}
              onGoToPage={(i) => {
                void goToPage(i);
                if (isMobile) setIsPanelOpen(false);
              }}
              onClose={() => setIsPanelOpen(false)}
              isMobile={isMobile}
            />
          ) : activeTool === 'forms' && doc ? (
            <FormsPanel
              tools={formTools}
              doc={doc}
              fields={formFields}
              allFields={allFormFields}
              totalPages={totalPages}
              onGoTo={(f) => void goToFormField(f)}
              onClose={() => setIsPanelOpen(false)}
              isMobile={isMobile}
            />
          ) : (
            <PropertiesSidebar
              activeTool={activeTool}
              onClose={() => setIsPanelOpen(false)}
              selectedRun={selectedLine?.runs[0] ?? null}
          textFontFamily={textFontFamily}
          setTextFontFamily={handleTextFontFamily}
          textFontSize={textFontSize}
          setTextFontSize={handleTextFontSize}
          textBold={textBold}
          setTextBold={handleTextBold}
          textItalic={textItalic}
          setTextItalic={handleTextItalic}
          textUnderline={textUnderline}
          setTextUnderline={handleTextUnderline}
          textColor={textColor}
          setTextColor={handleTextColor}
          textAlign={textAlign}
          setTextAlign={handleTextAlign}
          textStrikethrough={textStrikethrough}
          setTextStrikethrough={handleTextStrikethrough}
          textHighlight={textHighlight}
          setTextHighlight={handleTextHighlight}
          textLineHeight={textLineHeight}
          setTextLineHeight={handleTextLineHeight}
          textLetterSpacing={textLetterSpacing}
          setTextLetterSpacing={handleTextLetterSpacing}
          textList={textList}
          setTextList={handleTextList}
          formattingTarget={activeFloatingTextId ? 'textbox' : selectedLine ? 'line' : null}
          drawColor={drawColor}
          setDrawColor={setDrawColor}
          drawSize={drawSize}
          setDrawSize={setDrawSize}
          drawMode={drawMode}
          setDrawMode={(mode) => { setDrawMode(mode); setSelectedDrawing(null); }}
          highlightColor={highlightColor}
          setHighlightColor={setHighlightColor}
          highlightSize={highlightSize}
          setHighlightSize={setHighlightSize}
          eraserSize={eraserSize}
          setEraserSize={setEraserSize}
          onClearDrawings={() => {
          setDrawnPaths([]);
          drawnPathsRef.current = [];
          if (doc && engineRef.current) {
            const page = doc.pages[currentPage];
            engineRef.current.clearMarkupAnnotationsOnPage(page.dict, doc.objects);
          }
          pushEditorHistory('clear-markup', { drawnPaths: [] });
          setIsDirty(true);
          setRenderKey(k => k + 1);
          }}
          pageLinkCount={pageLinks.length}
          linksHighlighted={linksHighlighted}
          onScanLinks={scanPageLinks}
          linkCreatePending={linkCreatePending}
          selectedLinkUrl={linkDraftUrl}
          onSelectedLinkUrlChange={setLinkDraftUrl}
          onSaveSelectedLink={() => {
            if (!doc || !engineRef.current) return;
            const url = linkDraftUrl.trim();
            if (!url || url === 'https://') return;

            // Create from current text selection / line
            const line = editAnchorLineRef.current ?? selectedLine ?? editingLine;
            if (!line) {
              void noticeDialog({ title: 'Select text first', description: LINK_NEEDS_SELECTION });
              return;
            }
            const sel = editSelRef.current;
            let start = 0;
            let end = line.text.length;
            if (editingLine && sel.end > sel.start) {
              start = sel.start;
              end = sel.end;
            } else if (editingLine) {
              const range = resolveEditStyleRange(line, sel.start, sel.end);
              start = range.start;
              end = range.end;
            }
            try {
              const ref = engineRef.current.addLinkFromLineSelection(
                doc, currentPage, line, start, end, url,
              );
              if (ref) {
                setLinkCreatePending(false);
                setLinkDraftUrl('');
                setLinksHighlighted(true);
                setIsDirty(true);
                setRenderKey(k => k + 1);
              } else {
                void noticeDialog({ title: 'Select text first', description: LINK_NEEDS_SELECTION });
              }
            } catch (err) {
              console.warn('[Editor] Add link failed:', err);
            }
          }}
          onRemoveSelectedLink={() => {
            setLinkCreatePending(false);
            setLinkDraftUrl('');
          }}
          onAddLink={() => {
            const line = editAnchorLineRef.current ?? selectedLine ?? editingLine;
            // Validate before asking for a URL: while editing, a collapsed caret
            // has nothing to link.
            const sel = editSelRef.current;
            if (!line || (editingLine && sel.end <= sel.start)) {
              void noticeDialog({ title: 'Select text first', description: LINK_NEEDS_SELECTION });
              return;
            }
            closeLinkPopover();
            setLinkCreatePending(true);
            setLinkDraftUrl('https://');
            setActiveTool('text');
          }}
          selectedDisplayItem={selectedDisplayItem}
          setSelectedDisplayItem={setSelectedDisplayItem}
          onDeleteSelectedDisplayItem={handleDeleteSelectedDisplayItem}
          onReplaceSelectedImage={handleReplaceEmbeddedImage}
          onCopySelectedImage={handleCopyEmbeddedImage}
          removedImages={removedImages}
          onRestoreRemovedImage={handleRestoreRemovedImage}
          onInsertRemovedImage={handleInsertRemovedImage}
          onDeleteRemovedImage={handleDeleteRemovedImage}
          onClearRemovedImages={handleClearRemovedImages}
          formFields={formFields}
          selectedFormField={selectedFormField}
          formFieldDraft={formFieldDraft}
          onFormFieldSelect={handleFormFieldSelect}
          onFormFieldChange={handleFormFieldChange}
          onFormFieldDone={commitFormEdit}
          onFlattenForms={handleFlattenForms}
          onDuplicateLineBelow={handleDuplicateLineBelow}
          onRecognizeText={() => void handleRecognizeText()}
          redactionMarkCount={redactionMarks.length}
          onApplyRedactions={() => void handleApplyRedactions()}
          tableInfo={selectedTableCell ? {
            rows: selectedTableCell.table.rows,
            cols: selectedTableCell.table.cols,
            row: selectedTableCell.cell.row,
            col: selectedTableCell.cell.col,
          } : null}
          onAddTableRow={handleAddTableRow}
          onAddTableColumn={handleAddTableColumn}
          watermarkPanel={activeTool === 'watermark' && (
            <WatermarkPanel
              tab={watermarkTab}
              onTabChange={(tab) => { setWatermarkTab(tab); setWatermarkAddedTo(null); setWatermarksRemoved(null); }}
              totalPages={totalPages}
              currentPage={currentPage}
              settings={{
                type: watermarkType, text: watermarkText, fontName: watermarkFontName, color: watermarkColor,
                shape: watermarkShapeType, shapeColor: watermarkShapeColor, opacity: watermarkOpacity, rotation: watermarkRotation,
                size: watermarkSize, position: watermarkPosition, tile: watermarkMosaic, layer: watermarkLayer, blendMode: watermarkBlendMode,
                pageFrom: watermarkPageFrom, pageTo: watermarkPageTo,
              }}
              onChange={changeWatermark}
              imageFile={watermarkImageFile}
              onImageUpload={(e) => { setWatermarkAddedTo(null); handleWatermarkImageUpload(e); }}
              onImageClear={handleWatermarkImageClear}
              livePreview={watermarkLivePreview}
              onLivePreviewChange={setWatermarkLivePreview}
              addedTo={watermarkAddedTo}
              onAdd={() => void handleApplyWatermark()}
              onAddAnother={() => setWatermarkAddedTo(null)}
              scanning={isScanningWatermarks}
              found={foundWatermarks}
              selected={selectedWatermarks}
              onSelect={setSelectedWatermarks}
              onScan={(scope) => void handleScanWatermarks(scope)}
              onRemove={() => { if (undoableRemoval) executeRemoveWatermarks(); else setIsConfirmingRemoval(true); }}
              removed={watermarksRemoved}
              onGoToPage={setCurrentPage}
              onPickByHand={() => setActiveTool('select')}
            />
          )}
          // Signature tool
          signatureLibraryEntries={signatureLibraryEntries}
          activeLibraryId={activeLibraryId}
          setActiveLibraryId={setActiveLibraryId}
          selectedSignature={signatures.find((s) => s.id === selectedSignatureId) ?? null}
          onOpenSignatureCreate={() => setSignatureCreateOpen(true)}
          onSignatureDelete={handleSignatureDelete}
          onSignatureOpacity={handleSignatureOpacity}
          onSignatureLockToggle={handleSignatureLockToggle}
          onSignatureRotate={handleSignatureRotate}
          onLibraryRename={handleLibraryRename}
          onLibraryDelete={handleLibraryDelete}
          onLibraryDuplicate={handleLibraryDuplicate}
          onLibraryFavorite={handleLibraryFavorite}
          pdfSignatureFields={pdfSignatureFields}
          selectedPdfSigFieldId={selectedPdfSigFieldId}
          setSelectedPdfSigFieldId={setSelectedPdfSigFieldId}
          onPlaceIntoSelectedField={() => {
            const field = pdfSignatureFields.find((f) => f.id === selectedPdfSigFieldId);
            if (field) void placeLibrarySignatureIntoField(field);
          }}
          certificateIdentities={certificateIdentities}
          selectedCertificateId={selectedCertificateId}
          onOpenCertificateImport={() => setCertificateImportOpen(true)}
          onSelectCertificate={handleSelectCertificate}
          onCryptographicSign={() => void handleCryptographicSign()}
          cryptoSignBusy={cryptoSignBusy}
          enableTimestamp={enableTimestamp}
          setEnableTimestamp={setEnableTimestamp}
          onValidateSignatures={() => void handleValidateSignatures()}
          validationBusy={validationBusy}
          validationReport={validationReport}
          onEnableLtv={handleEnableLtv}
          ltvStatus={ltvStatus}
          managedSignatures={managedSignatures}
          revisionEntries={revisionEntries}
          isMobile={isMobile}
        />
      )
    )}

        {/* ── Mobile: Thumbnails drawer ── */}
        {isMobile && showMobileThumbnails && (
          <ThumbnailsSidebar
            totalPages={totalPages}
            currentPage={currentPage}
            thumbnails={thumbnails}
            isGeneratingThumbnails={isGeneratingThumbnails}
            renderInk={renderInk}
            onPageSelect={(i) => {
              void goToPage(i);
              setShowMobileThumbnails(false);
            }}
            onDeletePage={(...args) => void settlePage().then(() => handleDeletePage(...args))}
            bin={binnedPages}
            onRestorePage={(id) => void settlePage().then(() => handleRestorePage(id))}
            onEmptyBin={() => setPageBin([])}
            onInsertBlankPage={(...args) => void settleEdits().then(() => handleInsertBlankPage(...args))}
            onInsertPdf={(...args) => void settleEdits().then(() => handleInsertPdf(...args))}
            onRotatePage={(...args) => void settleEdits().then(() => handleRotatePage(...args))}
            onReorderPages={(...args) => void settleEdits().then(() => handleReorderPages(...args))}
            onMergePdf={(...args) => void settleEdits().then(() => handleMergePdf(...args))}
            onSplitCurrentPage={handleSplitCurrentPage}
            onSplitAllPages={handleSplitAllPages}
            onRemoveCurrentPage={(...args) => void settlePage().then(() => handleRemoveCurrentPage(...args))}
            isMobile={true}
            onClose={() => setShowMobileThumbnails(false)}
          />
        )}
      </div>

      {/* Error toast */}
      {error && (
        <div role="alert" data-testid="error-toast" className="fixed bottom-20 left-1/2 -translate-x-1/2 w-max max-w-[calc(100vw-2rem)] bg-popover border border-destructive/30 text-destructive px-4 py-3 rounded-xl text-sm font-medium flex items-center gap-4 shadow-[0_12px_32px_-8px_rgba(0,0,0,0.25)] z-[100] animate-fade-up">
          {error}
          <button onClick={() => setError(null)} aria-label="Dismiss" className="text-destructive/80 hover:text-destructive transition-colors shrink-0">
            <X size={16} />
          </button>
        </div>
      )}
      {isConfirmingRemoval && (
        <div className="fixed inset-0 z-50 bg-[var(--scrim)] backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in">
          <div role="dialog" aria-label="Remove watermarks" className="bg-popover border border-border rounded-2xl p-6 shadow-2xl max-w-sm w-full animate-scale-in">
            <h3 className="text-foreground font-bold text-lg mb-2">Remove watermarks</h3>
            <p className="text-muted-foreground text-sm mb-6">
              This also removes stamps that Undo can’t bring back. Your original file stays as it is.
            </p>
            <div className="flex gap-3 justify-end">
              <button
                onClick={() => setIsConfirmingRemoval(false)}
                className="px-4 py-2 rounded-lg font-semibold text-sm text-foreground/90 hover:text-foreground hover:bg-muted transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={executeRemoveWatermarks}
                className="px-4 py-2 rounded-lg font-semibold text-sm bg-destructive hover:brightness-110 text-destructive-foreground transition-colors"
              >
                Yes, Remove
              </button>
            </div>
          </div>
        </div>
      )}

      <NewPdfDialog
        open={newPdfOpen}
        onOpenChange={setNewPdfOpen}
        fileName={fileName}
        isDirty={isDirty}
        binnedPages={binnedPages.length}
        isSaving={isSaving}
        isOpening={newPdfBusy}
        error={newPdfError}
        onDownload={() => void handleDownload()}
        onFile={(file) => void handleNewPdf(file)}
      />
      <SignatureCreateDialog
        open={signatureCreateOpen}
        onOpenChange={setSignatureCreateOpen}
        onSave={handleSignatureCreateSave}
      />
      <CertificateImportDialog
        open={certificateImportOpen}
        onOpenChange={setCertificateImportOpen}
        onChange={(list) => {
          setCertificateIdentities(list);
          setSelectedCertificateId(getCertificateManager().getSelected()?.id ?? null);
        }}
      />

      {/* ── Export Panel ── */}
      <ConfirmDialogHost />
      <CompressDialog request={compressRequest} onClose={() => setCompressRequest(null)} onDownload={saveCompressed} />
      <SignedCompressDialog open={signedCompressOpen} onChoose={chooseSignedCompress} reason={signedDialogReason} />
      <ExportPanel
        isOpen={showExportPanel}
        onClose={() => setShowExportPanel(false)}
        doc={doc}
        engine={engineModule}
        fileName={fileName}
        totalPages={totalPages}
        currentPage={currentPage}
        getPdfBytes={getPdfBytesForConvert}
      />
    </div>
  );
}

/** True when the file contains a digital signature (a signature dictionary with /ByteRange). */
function hasDigitalSignature(bytes: Uint8Array | ArrayBuffer | null | undefined): boolean {
  if (!bytes) return false;
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const needle = [0x2f, 0x42, 0x79, 0x74, 0x65, 0x52, 0x61, 0x6e, 0x67, 0x65]; // "/ByteRange"
  outer: for (let i = 0; i <= view.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (view[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}
