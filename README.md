<div align="center">

# 🌸 Bloom PDF Editor

### A Pure-Engine, Open-Source PDF Editor & Document Intelligence Platform

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Next.js](https://img.shields.io/badge/Next.js-16-000000?logo=next.js&logoColor=white)](https://nextjs.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

**Edit PDFs in the browser. Convert to 12+ formats. Zero external dependencies for the core engine.**

[Quick Start](#-quick-start) · [Architecture](#-architecture) · [Engine Deep Dive](docs/ENGINE.md) · [Contributing](CONTRIBUTING.md)

---

</div>

## ✨ What is Bloom?

Bloom is a **full-featured PDF editor** built with Next.js and React, powered by a **custom-written, dependency-free TypeScript PDF engine**. Unlike other PDF tools that wrap native C/C++ libraries or call external APIs, Bloom parses, renders, edits, and serializes PDFs using **pure TypeScript** — from the binary lexer all the way to the Canvas renderer.

The project has two major subsystems:

| Subsystem | Location | Purpose |
|-----------|----------|---------|
| **Client Engine** | `src/engine/` | PDF parsing, rendering, editing, signatures, security, forms, OCR layout, and more — runs in the browser |
| **Document Engine** | `server/src/engines/` | Document intelligence pipeline — structure-preserving conversion to DOCX, XLSX, PPTX, HTML, Markdown, EPUB, and 6 more formats. Runs in the editor's Web Worker, or as an optional standalone server |

> **🚧 Export Engine Status:** The export/conversion pipeline is **currently in progress**. The full pipeline (Parse → Layout → IDM → Semantic → Tables → Graphics → Structure → UDM → Export) is architecturally complete, and all 12 exporter plugins are wired up. Active work continues on improving conversion fidelity and edge-case handling.

---

## 🏗️ Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                        Browser (Client)                         │
│                                                                 │
│  ┌──────────────┐  ┌──────────────┐  ┌────────────────────────┐│
│  │  React UI    │  │  Zustand     │  │   Client PDF Engine    ││
│  │  (Radix +   │──│  Store       │──│   (src/engine/)        ││
│  │   Fabric.js) │  │              │  │                        ││
│  └──────────────┘  └──────────────┘  │  Parser → Renderer    ││
│                                       │  Editor → Writer      ││
│                                       │  Signatures → Security││
│                                       │  Forms → Flow → Bloom ││
│                                       └────────────────────────┘│
│                            │                                    │
│                  Web Worker (in the tab)                         │
├─────────────────────────────────────────────────────────────────┤
│          Bloom engine (server/dist) — no network hop            │
│                                                                 │
│  ┌─────────────────────────────────────────────────────────────┐│
│  │              Bloom Document Intelligence Engine             ││
│  │                                                             ││
│  │  Parse → OCR → Layout → IDM → Typography → Semantic        ││
│  │  → Tables → Graphics → Structure → UDM → Export            ││
│  │                                                             ││
│  │  Priority Queue (high/normal/low) │ Retry + Dead Letter     ││
│  │  Telemetry │ Storage │ Job Manager │ DI Container           ││
│  └─────────────────────────────────────────────────────────────┘│
└─────────────────────────────────────────────────────────────────┘
```

The editor and the document engine run **inside the browser tab**, conversion in a Web Worker — editing and converting never send the PDF anywhere, and need no server, no API key and no second terminal. The one exception is the optional AI assistant, which sends what it reads to an AI service, and only after the person agrees (see below). The same engine package can also run as an optional standalone HTTP server (`npm run server:dev` on `:8787`) for Docker/ops deployments.

### AI assistant

**Ask AI** answers questions about the open PDF and edits it: rewriting and translating text, find and replace, styles, new text and page numbers, highlights, redaction marks, forms, watermarks and pages. The model decides what to do; the browser does it, with the same engine calls as the editor's own tools (`src/lib/ai/tools.ts`), and one Undo takes a request back (except changes to whole pages).

It can run in two ways:

- **On the site's key**, with [Sarvam AI](https://www.sarvam.ai), within a small daily allowance. `src/app/api/ai` passes conversations on and counts what the replies really cost, at Sarvam's current prices. It needs the `SARVAM_API_KEY` secret and the `AI_USAGE` KV namespace, and is off if either is missing.
- **On the visitor's own key**, for people who want another model: Claude, OpenAI, Google Gemini, OpenRouter, Sarvam, or any service with an OpenAI-compatible address (`src/lib/ai/services.ts`). The key is kept in their browser and sent only to the service they chose. This also works on a static export (`npm run build:static`), which has no server.

To turn on the site's allowance on Cloudflare:

1. `npx wrangler secret put SARVAM_API_KEY`, or add it as a **Secret** under the Worker's *Settings → Variables and Secrets*. Never put it in `wrangler.json`.
2. In your Sarvam account, opt out of having your data used to train its models. The editor tells visitors that Sarvam can use what they send; change that text in `AiPanel.tsx` only if you have opted out.
3. Change these in `wrangler.json` if you like:

| Variable | Default | |
| --- | --- | --- |
| `SARVAM_MODEL` | `sarvam-105b` | Any chat model of Sarvam's that can use tools. `sarvam-105b` can't see pictures, so it can't read scans; `glm5.3-flash`, for example, can. |
| `AI_VISITOR_DAILY_INR` | 5 | Rupees a day for one visitor (by IP address). |
| `AI_SITE_DAILY_INR` | 100 | Rupees a day for everyone together. |

Days are in UTC; `0` turns the allowance off. Usage is counted in KV, which can lag by up to a minute, so a busy moment can go a little over. All visitors share the rate limit of your Sarvam plan.

---

## 🔧 Built with Pure Engines — No Wrappers

Bloom's core differentiator is that the **entire PDF engine is hand-written in TypeScript**. Here's what that means:

### Client-Side Engine (`src/engine/`)

The client engine handles everything from raw binary parsing to pixel-perfect Canvas rendering:

| Module | What It Does | Key Data Structures |
|--------|-------------|-------------------|
| **Parser** (`parser/`) | Binary lexer tokenizes raw PDF bytes → cross-reference table resolution → object graph construction | `PDFDict`, `PDFArray`, `PDFStream`, `PDFRef`, `XRefTable`, `PDFDocumentData` (all custom classes, no wrappers) |
| **Content Interpreter** (`content/`) | Walks PDF content streams, executing operators (Tj, TJ, cm, re, m, l…) to produce positioned text runs, path items, and images | `TextRun`, `GlyphPosition`, `PathItem`, `GraphicsState`, `Matrix` (6-element affine transform array) |
| **Font System** (`fonts/`) | Parses TrueType/OpenType binary tables, CMap encodings, GSUB ligature substitution, and GPOS pair kerning | `TTFFont`, `FontData`, `CMapData`, `LigatureRule`, `GPOSPairAdjustment` |
| **Renderer** (`render/`) | Full Canvas 2D rendering pipeline — color spaces (DeviceRGB, DeviceCMYK, ICCBased), transparency, soft masks, tiling patterns, shading, clipping paths, Type 3 fonts | `GraphicsStateStack`, `ColorSpace`, `TilingPattern`, `SoftMaskInfo`, `Shading` |
| **Flow Engine** (`flow/`) | Line reconstruction → paragraph detection → Knuth-Plass line breaking → BiDi text reordering → justification → grapheme cluster segmentation | `TextLine`, `Paragraph`, `StyledSegment`, `DocumentFlow`, `ShapedGlyph`, `DetectedTable` |
| **Bloom Model** (`bloom/`) | Word-processor-like document model — ingests parsed PDF pages into editable blocks with runs, layout, and hit-testing | `BloomBlock`, `BloomRun`, `BloomPage`, `BloomDocument`, `BloomCaret` |
| **Editor** (`editor/`) | Text editing, image insertion, object transforms, redaction, highlights, annotations (9 types), links, invisible text layers | `TextEdit`, `Annotation` (union of 10 subtypes), `EditableObject`, `Affine` |
| **Writer** (`writer/`) | Incremental PDF save (append-only updates), full serialization, page operations (insert, delete, reorder, rotate, extract) | `IncrementalUpdateSession`, `RevisionChain`, `OffsetManager` |
| **Signatures** (`signatures/`) | Complete digital signature engine — visual signatures (draw/type/upload), signature fields, DER/CMS parsing, PKCS#12 import, timestamp authority, LTV, DSS, ByteRange finalization | `VisualSignature`, `CMSSignedData`, `CertificateInfo`, `SignatureField`, `SignatureLibrary` |
| **Security** (`security/`) | Full PDF encryption/decryption engine — RC4, AES, password auth, permissions, public-key encryption, metadata stripping, JavaScript scanning, redaction verification, integrity scanning | `EncryptionContext`, `PdfPermissions`, `SecurityPolicy`, `FullSecurityReport` |
| **Forms** (`forms/`) | AcroForm parsing, widget detection, field value setting, appearance stream generation, checkbox/radio/choice support, calculation order. Builds forms too: finds the places to fill in on a printed page (`find-fields.ts`), creates and edits fields (`build-fields.ts`), number and date formats and totals stored as Acrobat's own scripts, which are recognised but never run (`field-format.ts`), and XFDF/CSV answers (`form-data.ts`) | `AcroFormWidget`, `NewField`, `FieldSettings`, `FieldFormat` |
| **Editing Infrastructure** (`editing/`) | QuadTree spatial index, undo/redo transaction stack, scene graph, affine transforms, snap-to-guide alignment | `QuadTree`, `TransactionStack`, `EditorHistory`, `SceneGraph`, `SnapGuide` |
| **Color** (`color/`) | ICC profile parsing, LUT-based color transforms, DeviceCMYK→RGB conversion | `ICCProfile`, `ICCLutInfo`, `Mft2Table` |
| **Watermark** (`watermark/`) | Text/image/pattern watermark creation, detection, and removal | `Watermark`, `DetectedWatermark`, `RemovalResult` |
| **AI** (`ai/`) | Document chunking, semantic search index (TF-IDF), text diff/compare | `DocumentChunk`, `SemanticSearchIndex`, `DocumentCompareResult` |
| **Optimize** (`optimize/`) | Garbage collection of unreferenced objects, stream deduplication, compression by level or to an exact size | `PdfCompressor`, `GarbageCollectResult`, `DeduplicateResult` |
| **OCR** (`ocr/`) | Page layout analysis — projection profiles, region detection, deskew angle computation | `LayoutRegion`, `PageLayout`, `ProjectionProfile` |
| **Accessibility** (`accessibility/`) | Scaffolded for tagged PDF structure | — |

### Server-Side Engine (`server/src/engines/`)

The conversion pipeline transforms PDF binary data into editable document formats through a **12-stage pipeline**:

```
PDF bytes
  │
  ▼
┌──────────────────┐
│  1. ParserEngine  │  PDF → RawDocument + ObjectGraph + PageSpatialIndex
│                    │  Binary lexer, object resolver, content extractor
│                    │  Data: Map<string, GraphNode> (directed object graph)
│                    │       PageSpatialIndex (grid-based spatial lookup)
└────────┬─────────┘
         ▼
┌──────────────────┐
│  2. OCR/Fusion   │  Pluggable OCR provider + recognition fusion
│                    │  Merges OCR text with parser-extracted text
└────────┬─────────┘
         ▼
┌──────────────────┐
│  3. LayoutEngine │  RawDocument → LayoutDocument
│                    │  Normalize → SpatialIndex → Cluster → Whitespace
│                    │  → XY-Cut Segment → Classify → Reading Order
│                    │  Data: LayoutRegion[], ReadingOrderGraph
└────────┬─────────┘
         ▼
┌──────────────────┐
│  4. IDM Engine   │  Layout → IntermediateDocument
│                    │  Canonical, format-independent document tree
│                    │  Section → Page → Block → Run → Word → Character
│                    │  Data: IntermediateDocument (immutable tree + nodeIndex)
└────────┬─────────┘
         ▼
┌──────────────────┐
│  5. Typography   │  Style profiling and clustering
│                    │  Font/size/weight clustering → style graph
│                    │  Data: TypographyAnalysis { profiles[], graph }
└────────┬─────────┘
         ▼
┌──────────────────┐
│  6. Semantic     │  Heading detection, list detection, quote detection
│                    │  Produces semantic node graph + reading order
│                    │  Data: SemanticDocument { nodes{}, readingOrder[] }
└────────┬─────────┘
         ▼
┌──────────────────┐
│  7. Table Engine │  Bordered + borderless table detection
│                    │  Grid reconstruction → cell merging → header detection
│                    │  Data: LogicalTable { rows[], columns[], cells[] }
└────────┬─────────┘
         ▼
┌──────────────────┐
│  8. Graphics     │  Image/vector/chart reconstruction
│                    │  Caption association, text wrapping analysis
│                    │  Data: GraphicsModel { objects[], resources }
└────────┬─────────┘
         ▼
┌──────────────────┐
│  9. Structure    │  Headers/footers, TOC, bookmarks, footnotes,
│                    │  page numbers, sections, hyperlinks
│                    │  Data: DocumentStructureModel
└────────┬─────────┘
         ▼
┌──────────────────┐
│ 10. UDM Assembly │  Merges IDM + Semantic + Tables + Graphics +
│                    │  Structure + Recognition + Typography
│                    │  into UnifiedDocumentModel
│                    │  → Sole input to all exporters
└────────┬─────────┘
         ▼
┌──────────────────┐
│ 11. Export       │  Plugin SDK — each format is an IExportPlugin
│  (In Progress)   │  DOCX │ XLSX │ PPTX │ HTML │ Markdown │ EPUB
│                    │  RTF │ ODT │ TXT │ JSON │ XML │ SVG
└──────────────────┘
```

> **Architecture rule:** Exporters depend **only** on the UDM — they never touch the PDF parser, raw model, or layout objects. This clean separation means adding a new export format requires zero knowledge of PDF internals.

### Key Data Structures

| Structure | Module | Implementation |
|-----------|--------|---------------|
| **ObjectGraph** | Server Parser | Directed graph (`Map<string, GraphNode>`) linking every extracted PDF object with parent/child/sibling relationships and spatial metadata |
| **PageSpatialIndex** | Server Parser | Grid-based spatial index (configurable cell size, default 72pt) for O(1) nearest-neighbor and rectangle queries |
| **QuadTree** | Client Editing | Recursive quadrant subdivision for spatial hit-testing of display items on the canvas |
| **XRefTable** | Client Parser | Cross-reference table (`Map<string, XRefEntry>`) mapping object numbers to byte offsets, supporting both cross-reference tables and cross-reference streams |
| **TransactionStack** | Client Editing | Undo/redo stack storing immutable snapshots of document state for each editing operation |
| **ReadingOrderGraph** | Server Layout | Directed acyclic graph of region reading order with weighted edges and topological sort |
| **IntermediateDocument** | Server IDM | Immutable tree (Section → Page → Block → Run → Word → Character) with flat `nodeIndex` for O(1) lookup by ID |
| **UnifiedDocumentModel** | Server UDM | Composite model merging IDM + semantic + tables + graphics + structure + recognition + typography — the single source of truth for all exporters |
| **InMemoryJobQueue** | Server Queue | Priority queue with three lanes (high/normal/low), automatic retry with exponential backoff, and dead-letter queue for failed jobs |

---

## 🚀 Quick Start

### Prerequisites

- **Node.js** ≥ 18
- **npm** ≥ 9

### Installation

```bash
# Clone the repository
git clone https://github.com/stemlen/bloom-pdf-editor.git
cd bloom-pdf-editor

# Install dependencies
npm install
npm --prefix server install   # Server engine dependencies (one-time)

# Start development server
npm run dev                   # Builds engine → starts Next.js
```

Open [http://localhost:3000](http://localhost:3000) — that's it. No API keys, no second terminal, no external services.

### How It Works

```
Export panel → src/lib/bloom-api.ts → Web Worker (src/lib/bloom-engine/bloom.worker.ts) → server/dist (compiled engine)
```

The compiled engine is bundled into a Web Worker, so document conversion runs entirely in the browser. It has no static Node.js imports: zlib is handed in at runtime (`provideZlib` — pako in the browser, `node:zlib` on the server) and the disk storage backend looks up `node:fs` only when used.

### Convert a PDF

1. Upload a PDF in the editor
2. Toolbar → **Export** → **Document Convert**
3. Pick a target format → Convert → Download

Client-side exports (PNG, JPEG, SVG render, plain text) are rendered directly by the editor engine. OCR downloads the tesseract.js worker and English language data from the jsDelivr CDN on first use; the optional RFC 3161 timestamp when digitally signing calls public timestamp servers, which browsers may block (signing then continues without a timestamp).

### Run Tests

```bash
npm test                      # Client engine tests (Vitest)
npm run server:test           # Server engine tests

# End-to-end tests (Playwright) against a production build
npx playwright install chromium   # once
npm run fixtures                  # regenerate tests/fixtures (sample.pdf, form.pdf, small.png)
npm run build:static              # static export → out/ (BLOOM_STATIC_EXPORT=1)
npm run test:e2e                  # serves out/ on :4174 and runs tests/*.spec.ts
```

The end-to-end suite covers every editor feature — text editing, pages, annotations, images, forms, watermarks, signatures (visual and cryptographic), security, find & replace, OCR, exports and all 12 document conversions — plus light / dark / mobile smoke tests that fail on console errors or horizontal overflow. OCR needs network access to the jsDelivr CDN.

### Deploy (Cloudflare Workers, OpenNext)

The live site (editor.bloompdf.app) is the Worker `bloom-pdf-editor`, built with [`@opennextjs/cloudflare`](https://opennext.js.org/cloudflare) (pinned to the release that supports Next.js 16.2.x — bump it together with `next`). `wrangler.json` points `main` at `.open-next/worker.js` and serves `.open-next/assets` (including `public/_headers`) as the `ASSETS` binding. All routes are prerendered, so no KV/R2/D1 cache bindings are needed.

```bash
npm run preview               # OpenNext build + local Worker (wrangler dev)
npm run deploy                # OpenNext build + wrangler deploy (production — needs Cloudflare login)
npx opennextjs-cloudflare build && npx wrangler deploy --dry-run   # validate without deploying
```

`npm run build` is the plain Next.js build that OpenNext invokes internally; do not use it as a deploy command. `npm run build:static` emits the old static export in `out/` for the Playwright suite.

**CI (GitHub Actions)**

- `.github/workflows/preview.yml` — on every PR from this repo: OpenNext build, then `wrangler versions upload --preview-alias pr-<N>`. The preview URL is posted (and updated) as a PR comment. Previews never touch production traffic.
- `.github/workflows/deploy.yml` — production deploy (`wrangler deploy`), manual `workflow_dispatch` from `main`. Add a `push: branches: [main]` trigger to deploy on merge.

Required repository secrets (Settings → Secrets and variables → Actions):

| Secret | Value |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | API token with **Workers Scripts: Edit** on the account (the "Edit Cloudflare Workers" template works) |
| `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account ID that owns the `bloom-pdf-editor` Worker |

Preview URLs also need the Worker's workers.dev subdomain and Preview URLs enabled (`"preview_urls": true` in `wrangler.json`; check Worker → Settings → Domains & Routes). Without the secrets, the preview job logs a warning and skips. If the Worker is also connected to Cloudflare Workers Builds, disable one of the two deploy paths.

### Docker (Optional, standalone engine server)

```bash
cd server
docker build -t bloom-engine .
docker run --rm -p 8787:8787 bloom-engine
```

---

## 📁 Project Structure

```
bloom-pdf-editor/
├── src/
│   ├── app/                  # Next.js app router (pages, layouts)
│   ├── engine/               # ★ Client-side PDF engine (pure TypeScript)
│   │   ├── parser/           #   Binary PDF lexer + parser
│   │   ├── content/          #   Content stream interpreter
│   │   ├── fonts/            #   TrueType/CMap/GSUB/GPOS
│   │   ├── render/           #   Canvas 2D renderer
│   │   ├── flow/             #   Line/paragraph/Knuth-Plass
│   │   ├── bloom/            #   Word-processor document model
│   │   ├── editor/           #   Text/image/object editing
│   │   ├── writer/           #   PDF serialization + incremental save
│   │   ├── signatures/       #   Digital signature engine
│   │   ├── security/         #   Encryption/decryption/permissions
│   │   ├── forms/            #   AcroForm support
│   │   ├── editing/          #   QuadTree, undo/redo, scene graph
│   │   ├── color/            #   ICC profiles, color transforms
│   │   ├── image/            #   Image decoding
│   │   ├── watermark/        #   Watermark create/detect/remove
│   │   ├── ai/               #   Semantic search, text compare
│   │   ├── optimize/         #   GC, dedup, image compression
│   │   ├── ocr/              #   Layout analysis
│   │   ├── accessibility/    #   Tagged PDF (scaffolded)
│   │   ├── qa/               #   Quality assurance tests
│   │   ├── index.ts          #   Public API (730+ exports)
│   │   └── types.ts          #   Core PDF object types
│   ├── components/           # Shared art (logo, doodles, illustrations) + layout bits from bloompdf.app
│   └── lib/                  # Shared utilities
│       └── bloom-engine/     #   Web Worker that runs the document engine in the browser
├── tests/                    # Playwright end-to-end tests + fixtures
├── server/
│   └── src/
│       ├── engines/          # ★ Document intelligence engines (browser worker or server)
│       │   ├── parser/       #   PDF → RawDocument + ObjectGraph
│       │   ├── layout/       #   Layout analysis (XY-Cut, clustering)
│       │   ├── ocr/          #   Recognition fusion
│       │   ├── idm/          #   Intermediate Document Model
│       │   ├── typography/   #   Style profiling
│       │   ├── semantic/     #   Semantic structure detection
│       │   ├── table/        #   Table detection + reconstruction
│       │   ├── graphics/     #   Graphics reconstruction
│       │   ├── structure/    #   Document structure (TOC, headers…)
│       │   ├── udm/          #   Unified Document Model assembly
│       │   ├── exporter/     #   12 format exporters + plugin SDK
│       │   └── common/       #   Shared geometry + interfaces
│       ├── api/              # HTTP API (Hono)
│       ├── workers/          # Conversion pipeline worker
│       ├── queues/           # Priority queue + retry + DLQ
│       ├── jobs/             # Job lifecycle management
│       ├── storage/          # Local filesystem / in-memory storage
│       ├── cache/            # Cache layer
│       ├── telemetry/        # Observability + metrics
│       └── container.ts      # Dependency injection container
├── docs/
│   └── ENGINE.md             # Deep dive into every engine
├── CONTRIBUTING.md           # How to contribute
├── CODE_OF_CONDUCT.md        # Community guidelines
└── LICENSE                   # Apache License 2.0
```

---

## 🔌 Server API

When running the standalone server (`npm run server:dev`):

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Liveness + queue depth + supported formats |
| `GET` | `/metrics` | Queue stats + telemetry averages |
| `POST` | `/convert` | Upload PDF (multipart `file` + `target`, or raw body + `x-target` header) |
| `POST` | `/batch` | JSON `{ items: [{ filename, target, contentBase64 }] }` → batch job IDs |
| `GET` | `/jobs/:id` | Job status + progress |
| `GET` | `/download/:id` | Download converted file |
| `DELETE` | `/jobs/:id` | Cancel a pending job |

**Optional headers:** `x-api-key` (when `BLOOM_API_KEY` is set), `x-correlation-id`, `x-priority` (`high` | `normal` | `low`).

```bash
# Convert a PDF to HTML
curl -F file=@document.pdf -F target=html http://localhost:8787/convert

# Check job status
curl http://localhost:8787/jobs/<id>

# Health check
curl http://localhost:8787/health
```

---

## 🗺️ Roadmap

- [x] Pure TypeScript PDF parser (binary lexer, xref, object graph)
- [x] Full Canvas 2D renderer (color spaces, transparency, patterns, shading)
- [x] Text editing with Knuth-Plass line breaking and BiDi support
- [x] Complete digital signature engine (visual, cryptographic, LTV)
- [x] PDF encryption/decryption (RC4, AES, public-key)
- [x] AcroForm support (text, checkbox, radio, choice, calculation order)
- [x] Form builder: automatic field detection, eight kinds of field, totals, Tab order, XFDF/CSV import and export
- [x] Incremental save + full serialization
- [x] Server conversion pipeline (12-stage)
- [x] 12 export format plugins (DOCX, XLSX, PPTX, HTML, MD, EPUB, RTF, ODT, TXT, JSON, XML, SVG)
- [x] Priority job queue with retry + dead-letter
- [x] Docker support
- [ ] 🚧 Improve export fidelity across all formats
- [ ] Accessibility — tagged PDF structure
- [ ] Plugin marketplace for third-party exporters
- [ ] Collaborative editing
- [ ] Mobile-optimized UI

---

## 🤝 Contributing

We'd love your help! Whether it's fixing a bug, improving docs, or building a new exporter plugin — all contributions are welcome.

**See [CONTRIBUTING.md](CONTRIBUTING.md) for the full guide**, including:

- Setting up the development environment
- Code style and conventions
- How to write an exporter plugin
- How to submit a pull request

---

## 📄 License

This project is licensed under the **Apache License 2.0** — see the [LICENSE](LICENSE) file for details.

---

<div align="center">

**Built with ❤️ by the Bloom community**

[⬆ Back to top](#-bloom-pdf-editor)

</div>
