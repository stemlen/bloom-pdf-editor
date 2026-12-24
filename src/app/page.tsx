'use client';

import { useCallback, useState, useId } from 'react';
import { useRouter } from 'next/navigation';
import { AlertCircle, ArrowUpRight, Heart, Loader2 } from 'lucide-react';
import { savePdfToStorage } from '@/lib/pdfStorage';
import { looksLikePdf, actionErrorMessage } from '@/lib/pdfErrors';
import { Logo } from '@/components/art/Logo';
import { UploadDoodle } from '@/components/art/Illustrations';
import { CategoryIcon } from '@/components/art/CategoryIcon';
import { Lotus } from '@/components/art/Doodles';
import { ThemeToggle } from '@/components/layout/ThemeToggle';
import { cn } from '@/lib/utils';

const SITE_URL = 'https://bloompdf.app';

const FEATURES = [
  { cat: 'edit', title: 'Edit the text', body: 'Click any line and type. The font, spacing and layout stay as they were.' },
  { cat: 'organize', title: 'Arrange pages and pictures', body: 'Add, move, rotate and delete pages. Place, resize and replace images.' },
  { cat: 'security', title: 'Fill, sign and protect', body: 'Complete forms, add your signature, black out private details, set a password.' },
  { cat: 'convert-from', title: 'Save as Word and more', body: 'Download as PDF, Word, Excel, PowerPoint, pictures or plain text.' },
];

export default function Home() {
  const [isDragging, setIsDragging] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const router = useRouter();

  const handleFile = useCallback(async (file: File) => {
    if (file.size === 0) {
      setError(`"${file.name}" is empty.`);
      return;
    }
    // Decide by content, not by name: a renamed PNG is still not a PDF, and a
    // real PDF without the .pdf extension still opens.
    const head = new Uint8Array(await file.slice(0, 1029).arrayBuffer());
    if (!looksLikePdf(head)) {
      setError(`"${file.name}" isn't a PDF. Please choose a PDF file.`);
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      const buffer = await file.arrayBuffer();
      await savePdfToStorage(buffer, file.name);
      router.push('/editor');
    } catch (e) {
      setError(actionErrorMessage('Couldn\'t open the file', e));
      setIsLoading(false);
    }
  }, [router]);

  const openSample = useCallback(async () => {
    try {
      const res = await fetch('/sample.pdf');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await handleFile(new File([await res.blob()], 'sample.pdf', { type: 'application/pdf' }));
    } catch (e) {
      setError(actionErrorMessage('Couldn\'t open the sample', e));
    }
  }, [handleFile]);

  return (
    <div className="min-h-screen flex flex-col bg-background text-foreground">
      {/* ── Header (mirrors bloompdf.app) ── */}
      <header className="sticky top-0 z-50 h-[58px] bg-background/85 backdrop-blur-xl border-b border-border">
        <div className="max-w-screen-xl mx-auto h-full px-4 sm:px-6 flex items-center gap-3">
          <a href={SITE_URL} target="_blank" rel="noopener noreferrer" aria-label="BloomPDF home (opens in a new tab)" className="flex items-center flex-shrink-0 -ml-2 sm:-ml-1 mr-2 sm:mr-4 overflow-visible">
            <Logo />
          </a>
          <span className="hidden sm:inline-flex items-center h-7 px-2.5 rounded-full bg-primary/10 text-primary text-[12px] font-semibold">
            PDF Editor
          </span>
          <div className="flex-1" />
          <a
            href={SITE_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="All PDF tools (opens in a new tab)"
            className="h-9 px-3 inline-flex items-center gap-1 rounded-lg text-[13.5px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted/70 transition-colors"
          >
            <span className="hidden sm:inline">All PDF tools</span>
            <span className="sm:hidden">Tools</span>
            <ArrowUpRight className="w-3.5 h-3.5 opacity-60" />
          </a>
          <ThemeToggle />
        </div>
      </header>

      <main className="flex-1">
        <section className="max-w-screen-lg mx-auto px-4 sm:px-6 pt-10 sm:pt-16 pb-12 sm:pb-16">
          <div className="hero-in text-center">
            <h1 className="text-[36px] sm:text-[52px] font-bold tracking-[-0.03em] leading-[1.08] text-balance">Edit your PDF like a document</h1>
            <p className="mt-4 text-[17px] sm:text-[19px] leading-relaxed text-muted-foreground max-w-xl mx-auto text-pretty">
              Click any text and change it, or ask the AI to do it. Your file stays on your device unless you use the AI, and there is nothing to install or sign up for.
            </p>
          </div>

            {/* ── Upload zone ── */}
            <div className="hero-in mt-9 sm:mt-11 max-w-2xl mx-auto" style={{ animationDelay: '80ms' }}>
              <label
                htmlFor={inputId}
                data-testid="upload-zone"
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsDragging(false);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  const file = e.dataTransfer.files[0];
                  if (file) void handleFile(file);
                }}
                className={cn(
                  'group relative flex flex-col items-center justify-center text-center cursor-pointer rounded-2xl transition-colors',
                  'border-2 border-dashed bg-card p-8 sm:p-10 gap-4 min-h-[300px]',
                  isDragging ? 'border-primary bg-primary/5' : 'border-border-strong hover:border-primary',
                  isLoading && 'pointer-events-none',
                )}
              >
                <input
                  id={inputId}
                  type="file"
                  data-testid="file-input"
                  accept=".pdf,application/pdf"
                  className="sr-only"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleFile(file);
                    e.target.value = '';
                  }}
                />
                {isLoading ? (
                  <>
                    <Loader2 className="w-12 h-12 animate-spin text-primary" />
                    <p className="text-[15px] font-semibold">Opening your PDF…</p>
                  </>
                ) : (
                  <>
                    <UploadDoodle active={isDragging} className="w-36 h-28 text-primary" />
                    <span className="inline-flex items-center h-12 px-7 rounded-xl bg-primary text-primary-foreground text-[16px] font-semibold group-hover:brightness-105 transition">
                      Choose a PDF
                    </span>
                    <p className="text-[14.5px] text-muted-foreground">or drop it anywhere in this box</p>
                  </>
                )}
              </label>

              <p className="mt-4 text-center text-[14.5px] text-muted-foreground">
                No PDF at hand?{' '}
                <button type="button" onClick={() => void openSample()} disabled={isLoading} className="font-semibold text-primary underline-offset-4 hover:underline">
                  Try it with a sample
                </button>
              </p>

              {error && (
                <p
                  role="alert"
                  className="mt-4 flex items-start gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-4 py-3 text-[13px] font-medium text-destructive"
                >
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                  {error}
                </p>
              )}
            </div>
        </section>

        <section aria-label="What you can do" className="border-t border-border bg-card">
          <ul className="max-w-screen-lg mx-auto px-4 sm:px-6 py-10 sm:py-14 grid gap-x-12 gap-y-8 sm:grid-cols-2">
            {FEATURES.map((f) => (
              <li key={f.title} className="flex gap-4">
                <CategoryIcon id={f.cat} size={20} tile />
                <div>
                  <h2 className="text-[16.5px] font-semibold leading-snug">{f.title}</h2>
                  <p className="mt-1 text-[14.5px] leading-relaxed text-muted-foreground text-pretty">{f.body}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>
      </main>

      <footer className="relative border-t border-border overflow-hidden">
        <Lotus size={180} className="absolute -right-10 -bottom-14 text-primary/[0.06] pointer-events-none" />
        <div className="relative max-w-screen-xl mx-auto px-4 sm:px-6 py-6 flex flex-col sm:flex-row items-center justify-between gap-3 text-[12.5px] text-muted-foreground">
          <p>
            © {new Date().getFullYear()} BloomPDF · A product by{' '}
            <a href="https://stemlen.com" target="_blank" rel="noopener" className="font-semibold text-foreground hover:text-primary">
              Stemlen
            </a>
          </p>
          <p className="flex items-center gap-1.5">
            Made with <Heart size={14} className="text-primary fill-current shrink-0" role="img" aria-label="love" /> for everyone who just needs their PDF done.
          </p>
        </div>
      </footer>
    </div>
  );
}
