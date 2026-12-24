import {
  CalendarDays, ChevronDownSquare, CircleDot, List, MousePointerClick, Signature, SquareCheck, TextCursorInput, type LucideIcon,
} from 'lucide-react';
import type { FieldKind } from '@/engine';

/** What people call each kind of field, in the order they are offered. */
export const FIELD_KINDS: Record<FieldKind, { label: string; icon: LucideIcon; hint: string }> = {
  text: { label: 'Text', icon: TextCursorInput, hint: 'Click where the text field should go, or drag to set its size.' },
  checkbox: { label: 'Tick box', icon: SquareCheck, hint: 'Click where the tick box should go.' },
  radio: { label: 'Choice', icon: CircleDot, hint: 'Click once for each answer. People can pick only one of them. Press Esc when done.' },
  dropdown: { label: 'Dropdown', icon: ChevronDownSquare, hint: 'Click where the dropdown should go, or drag to set its size.' },
  list: { label: 'List', icon: List, hint: 'Drag a box for the list.' },
  date: { label: 'Date', icon: CalendarDays, hint: 'Click where the date should go.' },
  signature: { label: 'Signature', icon: Signature, hint: 'Drag a box where people should sign.' },
  button: { label: 'Button', icon: MousePointerClick, hint: 'Click where the button should go.' },
};
