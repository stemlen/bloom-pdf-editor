/** Put everything a reader sees on the page into its content: stamps, comments' drawings and filled-in form fields. */

import { inlineDocumentForms } from '../../editor/inline-forms';
import { flattenFormFieldsOnPage } from '../../forms/apply-field';
import { listAllFormWidgets } from '../../forms/detect-fields';
import { parseWidgetRect } from '../../forms/flatten-field';
import type { AcroFormWidget } from '../../forms/types';
import { resolveRef } from '../../parser/parser';
import { uprightPage } from '../../writer/upright-page';
import { PDFArray, PDFDict, PDFName, PDFRef, type PDFDocumentData } from '../../types';

/** Changes `doc`: give it a copy that isn't used for anything else. */
export async function prepareForExport(doc: PDFDocumentData, pages: number[]): Promise<void> {
  const widgets = new Map(listAllFormWidgets(doc).map(w => [w.ref.toKey(), w]));
  for (const index of pages) {
    // Turned pages are set upright first, so that words and lines read across.
    await uprightPage(doc, index);
    const list = resolveRef(doc.pages[index].dict.get('Annots') as PDFRef, doc.objects);
    if (!(list instanceof PDFArray)) continue;
    const visible: AcroFormWidget[] = [];
    for (const ref of list.items) {
      const dict = resolveRef(ref, doc.objects);
      if (!(ref instanceof PDFRef) || !(dict instanceof PDFDict)) continue;
      const subtype = dict.get('Subtype');
      const kind = subtype instanceof PDFName ? subtype.name : '';
      if (kind === 'Link' || kind === 'Popup' || kind === 'Text') continue;
      const widget = widgets.get(ref.toKey());
      if (widget) visible.push(widget);
      // Any other annotation is drawn the same way, from its appearance.
      else if (dict.has('AP')) visible.push({ ref, dict, rect: parseWidgetRect(dict) } as AcroFormWidget);
    }
    await flattenFormFieldsOnPage(doc, index, visible);
  }
  await inlineDocumentForms(doc);
}
