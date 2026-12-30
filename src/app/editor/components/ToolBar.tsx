'use client';

import React, { type CSSProperties } from 'react';
import { FilePlus2, ImagePlus, SlidersHorizontal } from 'lucide-react';
import { TOOL_GROUPS, type EditorTool } from '../types';
import { visibleInk } from '../utils';

interface ToolBarProps {
  activeTool: EditorTool;
  setActiveTool: (tool: EditorTool) => void;
  onAddImage: () => void;
  /** Swap the open document for another one. On phones the back arrow does this. */
  onNewPdf: () => void;
  isPanelOpen: boolean;
  onTogglePanel: () => void;
  isMobile?: boolean;
  /** Colours chosen for the highlighter and the pencil: their icons show them. */
  inks: { highlight: string; draw: string };
}

const PICTURE: [string, string] = ['#15803D', '#4ADE80'];

const colorVars = ([light, dark]: [string, string]) => ({ '--ic': light, '--ic-d': dark }) as CSSProperties;

/** The labelled tools: a row under the header, or a strip at the bottom on phones. */
export function ToolBar({ activeTool, setActiveTool, onAddImage, onNewPdf, isPanelOpen, onTogglePanel, isMobile = false, inks }: ToolBarProps) {
  const base = 'relative flex flex-col items-center justify-center gap-1 rounded-lg shrink-0 transition-colors font-medium '
    + (isMobile ? 'h-[52px] min-w-[64px] px-2 text-[11.5px]' : 'h-[50px] min-w-[68px] px-2.5 text-[12px]');
  const idle = 'text-muted-foreground hover:text-foreground hover:bg-muted';
  const size = isMobile ? 20 : 19;

  return (
    <nav
      aria-label="Editing tools"
      className={isMobile
        ? 'fixed bottom-0 inset-x-0 z-30 bg-card border-t border-border pb-[env(safe-area-inset-bottom)]'
        : 'shrink-0 bg-card border-b border-border z-30'}
    >
      <div className={`flex items-center overflow-x-auto scrollbar-hide px-2 py-1 ${isMobile ? 'gap-0.5' : 'gap-0.5 md:px-3'}`}>
        {!isMobile && (
          <>
            <button type="button" onClick={onNewPdf} title="Close this file and edit another PDF" className={`${base} text-foreground hover:bg-muted`}>
              <FilePlus2 size={size} strokeWidth={1.9} />
              <span className="leading-none whitespace-nowrap">Edit new PDF</span>
            </button>
            <div className="flex-1" />
          </>
        )}
        {TOOL_GROUPS.map((group, g) => (
          <React.Fragment key={g}>
            {g > 0 && <span aria-hidden className="w-px h-7 bg-border mx-1.5 shrink-0" />}
            {group.map((tool) => {
              const active = activeTool === tool.id;
              const ink = tool.id === 'highlight' || tool.id === 'draw' ? inks[tool.id] : undefined;
              const color: [string, string] | undefined = ink ? [visibleInk(ink, false), visibleInk(ink, true)] : tool.color;
              return (
                <button
                  key={tool.id}
                  type="button"
                  data-tool={tool.id}
                  data-keep-text-edit={tool.id === 'link' ? '' : undefined}
                  aria-pressed={active}
                  aria-label={tool.label}
                  title={isMobile ? tool.label : `${tool.label} (${tool.shortcut})`}
                  onClick={() => setActiveTool(tool.id)}
                  className={`${base} ${active ? 'bg-primary/10 text-primary' : tool.id === 'ai' ? 'text-primary hover:bg-primary/10' : idle}`}
                >
                  <tool.icon
                    size={size}
                    strokeWidth={active ? 2.2 : 1.9}
                    {...(color ? { className: 'tool-icon', style: colorVars(color) } : {})}
                    {...(ink ? { fill: ink, 'data-ink': ink } : {})}
                  />
                  <span className="leading-none whitespace-nowrap">{tool.label}</span>
                </button>
              );
            })}
            {group[0].id === 'select' && (
              <button type="button" onClick={onAddImage} title="Add a picture to this page" className={`${base} ${idle}`}>
                <ImagePlus size={size} strokeWidth={1.9} className="tool-icon" style={colorVars(PICTURE)} />
                <span className="leading-none whitespace-nowrap">Add image</span>
              </button>
            )}
          </React.Fragment>
        ))}
        {!isMobile && <div className="flex-1" />}
        <button
          type="button"
          data-keep-text-edit
          onClick={onTogglePanel}
          aria-pressed={isPanelOpen}
          title={isPanelOpen ? 'Hide options panel' : 'Show options panel'}
          className={`${base} ${isPanelOpen ? 'text-foreground hover:bg-muted' : idle}`}
        >
          <SlidersHorizontal size={size} strokeWidth={1.9} />
          <span className="leading-none">Options</span>
        </button>
      </div>
    </nav>
  );
}
