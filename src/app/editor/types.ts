import {
  ClipboardList, EyeOff, Eraser, Highlighter, Link2, MousePointer2, Pencil, ShieldCheck, Signature, Sparkles, Stamp, TextCursorInput, Type,
  type LucideIcon,
} from 'lucide-react';

export type EditorTool = 'ai' | 'select' | 'text' | 'addtext' | 'highlight' | 'draw' | 'erase' | 'watermark' | 'redact' | 'sign' | 'link' | 'forms' | 'security';

export interface ToolDef {
  id: EditorTool;
  label: string;
  icon: LucideIcon;
  shortcut: string;
  /** What to do next, shown at the top of the options panel. */
  hint: string;
  /** The icon's colour on light and on dark, so tools are told apart at a glance. */
  color?: [string, string];
}

/** Toolbar groups, in the order most people need them. */
export const TOOL_GROUPS: ToolDef[][] = [
  [
    { id: 'ai', label: 'Ask AI', icon: Sparkles, shortcut: 'I', hint: 'Ask about this PDF, or say what to change.' },
  ],
  [
    { id: 'select', label: 'Select', icon: MousePointer2, shortcut: 'V', hint: 'Click an image, shape or signature to move, resize or delete it.' },
    { id: 'text', label: 'Edit text', icon: Type, color: ['#2563EB', '#7DB0FF'], shortcut: 'T', hint: 'Click any text on the page and type. Click an empty spot to write something new.' },
    { id: 'addtext', label: 'Add text', icon: TextCursorInput, color: ['#0E7C98', '#4CC9E6'], shortcut: 'A', hint: 'Click where the new text should go.' },
  ],
  [
    { id: 'highlight', label: 'Highlight', icon: Highlighter, shortcut: 'H', hint: 'Click a line to highlight it, or drag freely.' },
    { id: 'draw', label: 'Draw', icon: Pencil, shortcut: 'D', hint: 'Drag on the page to draw.' },
    { id: 'erase', label: 'Erase', icon: Eraser, color: ['#DB2777', '#F77FB9'], shortcut: 'E', hint: 'Drag over drawings and highlights to remove them.' },
  ],
  [
    { id: 'sign', label: 'Sign', icon: Signature, color: ['#7C3AED', '#B794F6'], shortcut: 'S', hint: 'Create a signature, then click the page where it should go.' },
    { id: 'forms', label: 'Forms', icon: ClipboardList, color: ['#0D857B', '#2DD4BF'], shortcut: 'F', hint: 'Make a form people can fill in, or fill one in.' },
    { id: 'link', label: 'Link', icon: Link2, color: ['#2563EB', '#7DB0FF'], shortcut: 'L', hint: 'Find the links on this page or add one to selected text.' },
    { id: 'redact', label: 'Redact', icon: EyeOff, color: ['#DC2626', '#FF8080'], shortcut: 'R', hint: 'Click a line or drag a box over what to remove, then confirm. It is gone for good.' },
    { id: 'watermark', label: 'Watermark', icon: Stamp, color: ['#C2570A', '#FBA94C'], shortcut: 'W', hint: 'Add or take off a watermark.' },
    { id: 'security', label: 'Protect', icon: ShieldCheck, color: ['#15803D', '#4ADE80'], shortcut: 'X', hint: 'Passwords, permissions and hidden data.' },
  ],
];

export const TOOLS: ToolDef[] = TOOL_GROUPS.flat();

export type PathType = 'draw' | 'highlight';

/** Sub-modes for the Draw tool */
export type DrawMode = 'freehand' | 'line' | 'arrow' | 'rectangle' | 'ellipse';

export interface DrawnPath {
  id: string;
  type: PathType;
  /** Geometry kind; defaults to freehand when omitted */
  kind?: DrawMode;
  color: string;
  size: number;
  /** Freehand stroke points (canvas CSS px) */
  points: { x: number; y: number }[];
  /** Shape endpoints (canvas CSS px) — used when kind !== freehand */
  start?: { x: number; y: number };
  end?: { x: number; y: number };
}

export interface FloatingText {
  id: string;
  pdfX: number;
  pdfY: number;
  pdfWidth?: number;
  pdfHeight?: number;
  text: string;
  fontSize: number;
  fontFamily: string;
  color: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  /** Highlight colour (#rrggbb) behind the text, or null for none. */
  highlight?: string | null;
  align?: 'left' | 'center' | 'right' | 'justify';
  /** Line height as a multiple of the font size. */
  lineHeight?: number;
  /** Extra space after each character, in points. */
  letterSpacing?: number;
  list?: 'none' | 'bullet' | 'numbered';
}

export interface FloatingImage {
  id: string;
  pdfX: number;
  pdfY: number;
  pdfWidth: number;
  pdfHeight: number;
  dataUrl: string;
  rotation?: number;
}

export interface RemovedImageRecord {
  id: string;
  dataUrl: string;
  name?: string;
  fileName?: string;
  sourceType: 'embedded' | 'floating';
  originalPage: number; // 0-indexed page number
  originalBounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  pixelWidth?: number;
  pixelHeight?: number;
  deletedAt: number; // unix timestamp
}
