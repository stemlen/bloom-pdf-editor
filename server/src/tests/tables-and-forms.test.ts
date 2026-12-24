import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createContainer, type BloomContainer } from '../container.js';
import type { ConvertTarget } from '../jobs/types.js';

let container: BloomContainer;

beforeEach(() => {
  container = createContainer({ memoryStorage: true, configOverrides: { 'telemetry.enabled': false } });
  container.startWorkers();
});

afterEach(async () => {
  await container.stop();
});

const fixture = (name: string) =>
  new Uint8Array(readFileSync(new URL(`../../../tests/fixtures/${name}`, import.meta.url)));

async function convert(bytes: Uint8Array, target: ConvertTarget = 'markdown'): Promise<string> {
  const { id } = await container.documentEngine.enqueueConversion({ filename: 'x.pdf', target, options: {} }, bytes);
  for (let i = 0; i < 400; i++) {
    const job = await container.documentEngine.getJob(id);
    if (job?.state === 'Completed') {
      return new TextDecoder().decode((await container.documentEngine.getDownload(id))!.bytes);
    }
    if (job?.state === 'Failed') throw new Error(String(job.error));
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('conversion timed out');
}

/** One 400×300 page; `extra` holds more objects from number 6 on. */
function pdf(content: string, { resources = '', extra = [] as string[], info = '' } = {}): Uint8Array {
  const stream = (dict: string, body: string) => `<< ${dict} /Length ${body.length} >>\nstream\n${body}\nendstream`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${resources} >> >>`,
    stream('', content),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    ...extra,
    `<< ${info} >>`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Uint8Array.from(out, (c) => c.charCodeAt(0));
}

const say = (x: number, y: number, text: string, size = 10) => `BT /F1 ${size} Tf ${x} ${y} Td (${text}) Tj ET\n`;

describe('Tables', () => {
  it('without lines keep to their own columns, titles and notes outside', async () => {
    const md = await convert(fixture('sample.pdf'));
    expect(md).toContain('| Region | Q1 | Q2 | Growth |');
    expect(md).toContain('| North | 1,200.50 | 1,450.00 | 20.8% |');
    expect(md).not.toMatch(/\|[^\n]*Totals are unaudited/);
  });

  it('on a turned page read as shown', async () => {
    const md = await convert(fixture('rotated-table.pdf'));
    expect(md).toContain('| Week | Line A | Line B | Line C | Output |');
    expect(md).toContain('| 2 | Bottles | Lids | Labels | 13,150 |');
  });

  it('with cells joined across columns are not split at lines that are elsewhere', async () => {
    // A heading across three columns; the value box sits 5 pt below the label's.
    let c = '0.5 w 40 240 300 30 re S\n';
    c += say(60, 250, 'ONLINE TEST FOR ALL TRAINEES 2026', 12);
    for (const [i, [label, value]] of [['Name', 'Asha Example'], ['City', 'Pune'], ['Class', 'Nine']].entries()) {
      const y = 205 - i * 35;
      c += `40 ${y} 100 30 re S 140 ${y - 5} 120 30 re S ${say(45, y + 10, label!)}${say(145, y + 5, value!)}`;
    }
    c += '260 130 80 110 re S\n' + say(275, 180, 'Photo');
    const md = await convert(pdf(c));
    expect(md).toContain('| ONLINE TEST FOR ALL TRAINEES 2026 |');
    expect(md).toMatch(/\| Name \| Asha Example \|/);
    expect(md).toContain('| City | Pune |');
    expect(md).toContain('| Class | Nine |');
    expect(md).not.toMatch(/^\|[ |]*\|$/m);
  });
});

describe('Page content', () => {
  it('inside form XObjects is part of the page', async () => {
    const form = `<< /Type /XObject /Subtype /Form /BBox [0 0 200 50] /Matrix [1 0 0 1 40 230] /Length 60 /Resources << /Font << /F9 5 0 R >> >> >>\nstream\n${'BT /F9 14 Tf 0 10 Td (Sunrise Clinic) Tj ET'.padEnd(60)}\nendstream`;
    const md = await convert(pdf(`q /Fm1 Do Q\n${say(40, 150, 'Patient notes follow here.')}`, {
      resources: '/XObject << /Fm1 6 0 R >>',
      extra: [form],
    }));
    expect(md).toContain('Sunrise Clinic');
    expect(md).toContain('Patient notes follow here.');
  });

  it('after an inline picture is read, whatever bytes the picture holds', async () => {
    const data = ')}{ (EI\x00\xff) BT EI\x01>>';
    const md = await convert(pdf(
      `${say(40, 250, 'Above the picture.')}q 20 0 0 20 40 200 cm BI /W ${data.length} /H 1 /BPC 8 /CS /G ID ${data} EI Q\n${say(40, 150, 'Below the picture.')}`,
    ));
    expect(md).toContain('Above the picture.');
    expect(md).toContain('Below the picture.');
  });

  it('keeps list numbers and leaves out a file name stored as the title', async () => {
    const md = await convert(pdf(
      say(40, 250, '3. Third point of the list') + say(40, 236, '4. Fourth point of the list'),
      { info: '/Title (Card final.cdr)' },
    ));
    expect(md).toContain('3. Third point of the list');
    expect(md).toContain('4. Fourth point of the list');
    expect(md).not.toContain('.cdr');
  });
});
