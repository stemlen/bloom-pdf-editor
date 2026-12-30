/** Office Open XML for single pieces: runs, paragraphs, tables and drawings. */

import type { Border, CharStyle, Drawing, Inline, Para, Picture, Segment, Shape, SideText, TabStop } from './model';

export const PAGE_FIELD = '\ue123';

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Points → twentieths of a point. */
export const tw = (pt: number) => Math.round(pt * 20);
/** Points → English Metric Units. */
export const emu = (pt: number) => Math.round(pt * 12700);

const COMPLEX = /[\u0590-\u08ff\u0900-\u0dff\u0e00-\u0fff\u1000-\u109f\u1780-\u17ff]/;

export interface Defaults { font: string; size: number }

/** Files a part links to: images and web addresses. */
export class Relations {
  readonly entries: Array<{ id: string; type: string; target: string; external: boolean }> = [];
  add(type: string, target: string, external = false): string {
    const found = this.entries.find(e => e.type === type && e.target === target);
    if (found) return found.id;
    const id = `rId${this.entries.length + 1}`;
    this.entries.push({ id, type, target, external });
    return id;
  }
  toXml(): string {
    const base = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
    return `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${this.entries.map(e =>
      `<Relationship Id="${e.id}" Type="${base}${e.type}" Target="${esc(e.target)}"${e.external ? ' TargetMode="External"' : ''}/>`).join('')}</Relationships>`;
  }
}

export const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** Per-part state while writing. */
export interface PartContext {
  rels: Relations;
  defaults: Defaults;
  /** Returns the package path of an image. */
  media: (p: Picture) => string;
  nextId: () => number;
}

export function runProps(s: CharStyle, d: Defaults, sample = ''): string {
  const complex = COMPLEX.test(sample);
  let x = '';
  const font = esc(s.font);
  if (complex) x += `<w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="${font}" w:cs="${font}"/>`;
  else if (s.font !== d.font) x += `<w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="${font}" w:cs="${font}"/>`;
  if (s.bold) x += '<w:b/><w:bCs/>';
  if (s.italic) x += '<w:i/><w:iCs/>';
  if (s.strike) x += '<w:strike/>';
  if (s.color !== '000000') x += `<w:color w:val="${s.color}"/>`;
  if (s.spacing) x += `<w:spacing w:val="${tw(s.spacing)}"/>`;
  if (s.stretch) x += `<w:w w:val="${Math.max(1, Math.min(600, Math.round(s.stretch * 100)))}"/>`;
  if (s.rise) x += `<w:position w:val="${Math.round(s.rise * 2)}"/>`;
  const half = Math.max(2, Math.round(s.size * 2));
  if (s.size !== d.size || complex) x += `<w:sz w:val="${half}"/><w:szCs w:val="${half}"/>`;
  if (s.underline) x += '<w:u w:val="single"/>';
  if (s.shade) x += `<w:shd w:val="clear" w:color="auto" w:fill="${s.shade}"/>`;
  if (complex) x += `<w:lang w:bidi="${/[\u0900-\u097f]/.test(sample) ? 'hi-IN' : 'ar-SA'}"/>`;
  if (s.hidden) x += '<w14:textFill><w14:solidFill><w14:srgbClr w14:val="000000"><w14:alpha w14:val="100000"/></w14:srgbClr></w14:solidFill></w14:textFill>';
  return x ? `<w:rPr>${x}</w:rPr>` : '';
}

export function inlinesXml(inlines: Inline[], ctx: PartContext): string {
  let out = '';
  for (let i = 0; i < inlines.length;) {
    const link = inlines[i].style.link;
    let j = i;
    let body = '';
    for (; j < inlines.length && inlines[j].style.link === link; j++) body += runXml(inlines[j], ctx);
    out += link ? `<w:hyperlink r:id="${ctx.rels.add('hyperlink', link, true)}" w:history="1">${body}</w:hyperlink>` : body;
    i = j;
  }
  return out;
}

function runXml(item: Inline, ctx: PartContext): string {
  if ('tab' in item) return `<w:r>${runProps({ ...item.style, underline: false, strike: false }, ctx.defaults)}<w:tab/></w:r>`;
  if ('softHyphen' in item) return `<w:r>${runProps(item.style, ctx.defaults)}<w:softHyphen/></w:r>`;
  const props = runProps(item.style, ctx.defaults, item.text);
  return item.text.split(PAGE_FIELD).map((text, i) => (i === 0 ? '' :
    `<w:r>${props}<w:fldChar w:fldCharType="begin"/></w:r><w:r>${props}<w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>`
    + `<w:r>${props}<w:fldChar w:fldCharType="separate"/></w:r><w:r>${props}<w:t>1</w:t></w:r><w:r>${props}<w:fldChar w:fldCharType="end"/></w:r>`)
    + (text ? `<w:r>${props}${text.split('\u2011').map(t => (t ? `<w:t xml:space="preserve">${esc(t)}</w:t>` : '')).join('<w:noBreakHyphen/>')}</w:r>` : '')).join('');
}

export interface ParaExtras {
  before: number;
  after: number;
  /** Exact line height; 0 lets the content decide. */
  line: number;
  pageBreak?: boolean;
  numId?: number;
  sectPr?: string;
  /** Runs put in front of the text (anchored drawings). */
  lead?: string;
}

export function paraXml(p: Para | null, extras: ParaExtras, ctx: PartContext, content = ''): string {
  let pr = '';
  if (p?.heading) pr += `<w:pStyle w:val="Heading${p.heading}"/>`;
  if (extras.pageBreak) pr += '<w:pageBreakBefore/>';
  if (extras.numId) pr += `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${extras.numId}"/></w:numPr>`;
  if (p?.tabs.length) pr += `<w:tabs>${tabsXml(p.tabs)}</w:tabs>`;
  const line = extras.line > 0 ? ` w:line="${Math.max(1, tw(extras.line))}" w:lineRule="exact"` : ' w:line="240" w:lineRule="auto"';
  pr += `<w:spacing w:before="${Math.max(0, tw(extras.before))}" w:after="${Math.max(0, tw(extras.after))}"${line}/>`;
  if (p) {
    const left = tw(p.indLeft);
    const right = tw(p.indRight);
    const hanging = p.list ? tw(p.indLeft - p.list.markerX) : -tw(p.firstLine);
    if (left || right || hanging) {
      pr += `<w:ind w:left="${left}" w:right="${right}"${hanging > 0 ? ` w:hanging="${hanging}"` : hanging < 0 ? ` w:firstLine="${-hanging}"` : ''}/>`;
    }
    if (p.align !== 'left') pr += `<w:jc w:val="${p.align}"/>`;
  }
  const mark = p?.inlines[p.inlines.length - 1];
  // Word gives a list's number the look of the paragraph mark: use the number's own, not the last word's.
  const markStyle = mark && (p?.list ? { ...p.list.style, font: mark.style.font } : mark.style);
  const markProps = markStyle ? runProps({ ...markStyle, underline: false, strike: false, shade: undefined, link: undefined, rise: undefined }, ctx.defaults) : '<w:rPr><w:sz w:val="2"/><w:szCs w:val="2"/></w:rPr>';
  pr += markProps;
  if (extras.sectPr) pr += extras.sectPr;
  return `<w:p><w:pPr>${pr}</w:pPr>${extras.lead ?? ''}${content || (p ? inlinesXml(p.inlines, ctx) : '')}</w:p>`;
}

const tabsXml = (tabs: TabStop[]) => [...tabs].sort((a, b) => a.pos - b.pos)
  .map(t => `<w:tab w:val="${t.align}"${t.dots ? ' w:leader="dot"' : ''} w:pos="${Math.max(1, tw(t.pos))}"/>`).join('');

export const borderXml = (side: string, b: Border | undefined) => (b
  ? `<w:${side} w:val="${b.dashed ? 'dashSmallGap' : 'single'}" w:sz="${Math.max(2, Math.min(96, Math.round(b.w * 8)))}" w:space="0" w:color="${b.color}"/>`
  : `<w:${side} w:val="nil"/>`);

// ─── Drawings ───────────────────────────────────────────────────────────────

function anchor(x: number, y: number, w: number, h: number, behind: boolean, z: number, id: number, name: string, graphic: string): string {
  return `<w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${251658240 + z * 1024}" behindDoc="${behind ? 1 : 0}" locked="0" layoutInCell="1" allowOverlap="1">`
    + `<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${emu(x)}</wp:posOffset></wp:positionH>`
    + `<wp:positionV relativeFrom="page"><wp:posOffset>${emu(y)}</wp:posOffset></wp:positionV>`
    + `<wp:extent cx="${Math.max(1, emu(w))}" cy="${Math.max(1, emu(h))}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>`
    + `<wp:docPr id="${id}" name="${name} ${id}"/><wp:cNvGraphicFramePr/>${graphic}</wp:anchor></w:drawing>`;
}

/** An anchored drawing as a run, placed from the page corner. */
export function drawingRun(d: Drawing, z: number, ctx: PartContext, text = ''): string {
  const id = ctx.nextId();
  if (d.kind === 'picture') {
    return `<w:r>${anchor(d.x, d.y, d.w, d.h, d.behind, z, id, 'Picture', pictureGraphic(d, id, ctx))}</w:r>`;
  }
  if (d.kind === 'side-text' && !rightAngle(d)) return wordArt(d, id);
  const inner = d.kind === 'shape' ? shapeGraphic(d, text) : sideTextGraphic(d, ctx);
  const { x, y, w, h } = d;
  return `<w:r><mc:AlternateContent><mc:Choice Requires="wps">${anchor(x, y, w, h, d.kind === 'shape' && !text, z, id, d.kind === 'shape' ? 'Shape' : 'Text', inner)}</mc:Choice></mc:AlternateContent></w:r>`;
}

/** A picture that flows with the text. */
export function inlinePicture(p: Picture, ctx: PartContext): string {
  const id = ctx.nextId();
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${emu(p.w)}" cy="${emu(p.h)}"/>`
    + `<wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${id}" name="Picture ${id}"/><wp:cNvGraphicFramePr/>${pictureGraphic(p, id, ctx)}</wp:inline></w:drawing></w:r>`;
}

function pictureGraphic(p: Picture, id: number, ctx: PartContext): string {
  const rel = ctx.rels.add('image', ctx.media(p));
  const crop = p.crop ? `<a:srcRect ${(['l', 't', 'r', 'b'] as const).map((k, i) => `${k}="${Math.round(p.crop![i] * 100000)}"`).join(' ')}/>` : '';
  const turn = `${p.rotation ? ` rot="${Math.round((((p.rotation % 360) + 360) % 360) * 60000)}"` : ''}${p.flipH ? ' flipH="1"' : ''}${p.flipV ? ' flipV="1"' : ''}`;
  return '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
    + `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="Picture ${id}"/><pic:cNvPicPr/></pic:nvPicPr>`
    + `<pic:blipFill><a:blip r:embed="${rel}"/>${crop}<a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
    + `<pic:spPr><a:xfrm${turn}><a:off x="0" y="0"/><a:ext cx="${emu(p.w)}" cy="${emu(p.h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>`;
}

const wsp = (body: string) => '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">'
  + `<wps:wsp>${body}</wps:wsp></a:graphicData></a:graphic>`;

function shapeGraphic(s: Shape, text: string): string {
  const [cx, cy] = [Math.max(1, emu(s.w)), Math.max(1, emu(s.h))];
  const alpha = s.fillAlpha < 0.99 ? `<a:alpha val="${Math.round(s.fillAlpha * 100000)}"/>` : '';
  const fill = s.gradient ? `<a:gradFill rotWithShape="1"><a:gsLst>${s.gradient.stops.map(g => `<a:gs pos="${Math.round(g.at * 100000)}"><a:srgbClr val="${g.color}"/></a:gs>`).join('')}</a:gsLst>${s.gradient.angle === null
    ? '<a:path path="circle"><a:fillToRect l="50000" t="50000" r="50000" b="50000"/></a:path>'
    : `<a:lin ang="${Math.round((((s.gradient.angle % 360) + 360) % 360) * 60000) % 21600000}" scaled="0"/>`}</a:gradFill>` : s.fill ? `<a:solidFill><a:srgbClr val="${s.fill}">${alpha}</a:srgbClr></a:solidFill>` : '<a:noFill/>';
  const line = s.stroke ? `<a:ln w="${emu(s.strokeWidth)}"><a:solidFill><a:srgbClr val="${s.stroke}"/></a:solidFill>${s.dash ? dashXml(s.dash, s.strokeWidth) : ''}${s.path || s.dash ? '' : '<a:miter lim="800000"/>'}</a:ln>` : '<a:ln><a:noFill/></a:ln>';
  const geometry = s.path
    ? `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst><a:path w="${cx}" h="${cy}">${pathXml(s.path, s.x, s.y)}</a:path></a:pathLst></a:custGeom>`
    : `<a:prstGeom prst="${s.dash ? 'line' : 'rect'}"><a:avLst/></a:prstGeom>`;
  return wsp(`<wps:cNvSpPr${text ? ' txBox="1"' : ''}/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>${geometry}${fill}${line}</wps:spPr>${text
    ? `<wps:txbx><w:txbxContent>${text}</w:txbxContent></wps:txbx><wps:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t"><a:noAutofit/></wps:bodyPr>` : '<wps:bodyPr/>'}`);
}

/** The named pattern closest to these dashes: every reader draws those. */
function dashXml([on, off]: [number, number], width: number): string {
  const patterns: Array<[string, number, number]> = [['sysDot', 1, 1], ['sysDash', 3, 1], ['dot', 1, 3], ['dash', 4, 3], ['lgDash', 8, 3]];
  const w = Math.max(0.1, width);
  const far = ([, a, b]: [string, number, number]) => Math.abs(Math.log(a * w / on)) + Math.abs(Math.log(b * w / off));
  return `<a:prstDash val="${patterns.sort((a, b) => far(a) - far(b))[0][0]}"/>`;
}

function pathXml(path: Segment[], x: number, y: number): string {
  const pt = (px: number, py: number) => `<a:pt x="${emu(px - x)}" y="${emu(py - y)}"/>`;
  let out = '';
  let open = false;
  for (const { type, points: p } of path) {
    if (type === 'M') { out += `<a:moveTo>${pt(p[0], p[1])}</a:moveTo>`; open = true; }
    else if (type === 'Z') { if (open) out += '<a:close/>'; }
    else if (!open) { out += `<a:moveTo>${pt(p[p.length - 2], p[p.length - 1])}</a:moveTo>`; open = true; }
    else if (type === 'L') out += `<a:lnTo>${pt(p[0], p[1])}</a:lnTo>`;
    else out += `<a:cubicBezTo>${pt(p[0], p[1])}${pt(p[2], p[3])}${pt(p[4], p[5])}</a:cubicBezTo>`;
  }
  return out;
}

const rightAngle = (d: SideText) => Math.abs(Math.abs(d.angle) - 90) < 1;

/** Text at an odd angle: the same WordArt Word makes for watermarks, which every reader turns correctly. */
function wordArt(d: SideText, id: number): string {
  const s = d.chars[0].style;
  const [w, h] = [d.length, s.size * 0.9];
  const style = `position:absolute;margin-left:${(d.x + d.w / 2 - w / 2).toFixed(1)}pt;margin-top:${(d.y + d.h / 2 - h / 2).toFixed(1)}pt;width:${w.toFixed(1)}pt;height:${h.toFixed(1)}pt;`
    + `rotation:${Math.round(((-d.angle % 360) + 360) % 360)};z-index:${d.faint ? '-' : ''}251658240;mso-position-horizontal-relative:page;mso-position-vertical-relative:page`;
  return '<w:r><w:pict><v:shapetype id="_x0000_t136" coordsize="21600,21600" o:spt="136" adj="10800" path="m@7,l@8,m@5,21600l@6,21600e"><v:formulas><v:f eqn="sum #0 0 10800"/><v:f eqn="prod #0 2 1"/><v:f eqn="sum 21600 0 @1"/>'
    + '<v:f eqn="sum 0 0 @2"/><v:f eqn="sum 21600 0 @3"/><v:f eqn="if @0 @3 0"/><v:f eqn="if @0 21600 @1"/><v:f eqn="if @0 0 @2"/><v:f eqn="if @0 @4 21600"/></v:formulas><v:path textpathok="t" o:connecttype="rect"/><v:textpath on="t" fitshape="t"/></v:shapetype>'
    + `<v:shape id="WordArt${id}" type="#_x0000_t136" style="${style}" fillcolor="#${s.color}" stroked="f"><v:textpath style="font-family:&quot;${esc(s.font)}&quot;;font-size:1pt${s.bold ? ';font-weight:bold' : ''}${s.italic ? ';font-style:italic' : ''}" string="${esc(d.chars.map(c => c.t).join('').trim())}"/></v:shape></w:pict></w:r>`;
}

function sideTextGraphic(d: SideText, ctx: PartContext): string {
  const inlines: Inline[] = [];
  for (const c of d.chars) {
    const prev = inlines[inlines.length - 1];
    if (prev && 'text' in prev && prev.style === c.style) prev.text += c.t;
    else inlines.push({ text: c.t, style: c.style });
  }
  const text = `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="${tw(d.height)}" w:lineRule="exact"/></w:pPr>${inlinesXml(inlines, ctx)}</w:p>`;
  return wsp(`<wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${emu(d.w)}" cy="${emu(d.h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></wps:spPr>`
    + `<wps:txbx><w:txbxContent>${text}</w:txbxContent></wps:txbx><wps:bodyPr vert="${d.angle > 0 ? 'vert270' : 'vert'}" wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t"><a:noAutofit/></wps:bodyPr>`);
}
