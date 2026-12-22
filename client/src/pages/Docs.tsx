import { useEffect, useMemo, useState } from 'react';
import { BookOpen, Check, Copy, Download, LogIn, RefreshCw } from 'lucide-react';

type GuideBlock =
  | { type: 'heading'; level: number; text: string; id: string }
  | { type: 'paragraph' | 'quote' | 'code'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'table'; rows: string[][] }
  | { type: 'rule' };

function slugForHeading(text: string): string {
  return text.toLowerCase().trim().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-');
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index] || '';
  return /^#{1,3}\s/.test(line)
    || /^\s*[-*]\s+/.test(line)
    || /^\s*\d+\.\s+/.test(line)
    || /^\s*\|/.test(line)
    || /^```/.test(line)
    || /^>\s?/.test(line)
    || /^---+\s*$/.test(line);
}

function parseGuide(markdown: string): GuideBlock[] {
  const lines = markdown.replace(/\r/g, '').split('\n');
  const blocks: GuideBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index].trim();
    if (!line) { index += 1; continue; }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2], id: slugForHeading(heading[2]) });
      index += 1;
      continue;
    }
    if (/^---+\s*$/.test(line)) { blocks.push({ type: 'rule' }); index += 1; continue; }
    if (/^```/.test(line)) {
      index += 1;
      const code: string[] = [];
      while (index < lines.length && !/^```/.test(lines[index].trim())) code.push(lines[index++]);
      if (index < lines.length) index += 1;
      blocks.push({ type: 'code', text: code.join('\n') });
      continue;
    }
    if (/^\|/.test(line)) {
      const rows: string[][] = [];
      while (index < lines.length && /^\s*\|/.test(lines[index])) {
        const cells = lines[index].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
        if (!cells.every((cell) => /^:?-{3,}:?$/.test(cell))) rows.push(cells);
        index += 1;
      }
      blocks.push({ type: 'table', rows });
      continue;
    }
    if (/^>\s?/.test(line)) {
      const quote: string[] = [];
      while (index < lines.length && /^>\s?/.test(lines[index].trim())) quote.push(lines[index++].trim().replace(/^>\s?/, ''));
      blocks.push({ type: 'quote', text: quote.join(' ') });
      continue;
    }
    if (/^[-*]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      const ordered = /^\d+\./.test(line);
      const items: string[] = [];
      const pattern = ordered ? /^\d+\.\s+(.*)$/ : /^[-*]\s+(.*)$/;
      while (index < lines.length) {
        const match = pattern.exec(lines[index].trim());
        if (!match) break;
        items.push(match[1]);
        index += 1;
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }
    const paragraph: string[] = [];
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines, index)) paragraph.push(lines[index++].trim());
    if (paragraph.length === 0) { index += 1; continue; }
    blocks.push({ type: 'paragraph', text: paragraph.join(' ') });
  }
  return blocks;
}

function renderInline(value: string) {
  const tokens = value.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g).filter(Boolean);
  return tokens.map((token, index) => {
    if (token.startsWith('**') && token.endsWith('**')) return <strong key={index} className="font-semibold text-on-surface">{token.slice(2, -2)}</strong>;
    if (token.startsWith('`') && token.endsWith('`')) return <code key={index} className="rounded bg-surface-container px-1.5 py-0.5 font-mono text-[0.92em]">{token.slice(1, -1)}</code>;
    const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
    if (link) {
      const href = link[2];
      if (href.startsWith('#') || /^https:\/\//i.test(href)) {
        return <a key={index} href={href} className="text-primary underline underline-offset-4 hover:opacity-80">{link[1]}</a>;
      }
    }
    return <span key={index}>{token}</span>;
  });
}

function GuideArticle({ markdown }: { markdown: string }) {
  const blocks = useMemo(() => parseGuide(markdown), [markdown]);
  const sections = blocks.filter((block): block is Extract<GuideBlock, { type: 'heading' }> => block.type === 'heading' && block.level === 2);
  return (
    <>
      {sections.length > 0 && (
        <nav aria-label="Guide sections" className="mb-8 rounded-xl border border-border-subtle bg-surface-container-low p-5">
          <h2 className="font-headline-2 text-headline-2 text-on-surface">In this guide</h2>
          <ul className="mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
            {sections.map((section) => (
              <li key={section.id}><a className="inline-flex min-h-11 items-center text-primary underline-offset-4 hover:underline" href={`#${section.id}`}>{section.text}</a></li>
            ))}
          </ul>
        </nav>
      )}
      <article aria-label="PVMS user guide" className="space-y-5">
        {blocks.map((block, index) => {
          if (block.type === 'heading') {
            const className = block.level === 1
              ? 'font-headline-1 text-headline-1 tracking-tight text-on-surface mt-2'
              : block.level === 2
                ? 'font-headline-2 text-headline-2 text-on-surface mt-10 border-b border-border-subtle pb-2'
                : 'font-semibold text-lg text-on-surface mt-6';
            if (block.level === 1) return <h1 key={index} id={block.id} className={className}>{block.text}</h1>;
            if (block.level === 2) return <h2 key={index} id={block.id} className={className}>{block.text}</h2>;
            return <h3 key={index} id={block.id} className={className}>{block.text}</h3>;
          }
          if (block.type === 'paragraph') return <p key={index} className="font-body text-body leading-7 text-on-surface-variant">{renderInline(block.text)}</p>;
          if (block.type === 'quote') return <blockquote key={index} className="border-l-4 border-primary pl-4 font-body text-body leading-7 text-on-surface-variant">{renderInline(block.text)}</blockquote>;
          if (block.type === 'rule') return <hr key={index} className="my-6 border-border-subtle" />;
          if (block.type === 'code') return <pre key={index} className="overflow-x-auto rounded-lg bg-inverse-surface p-4 font-mono text-sm text-on-inverse-surface"><code>{block.text}</code></pre>;
          if (block.type === 'list') {
            const List = block.ordered ? 'ol' : 'ul';
            return <List key={index} className={`${block.ordered ? 'list-decimal' : 'list-disc'} space-y-2 pl-6 font-body text-body leading-7 text-on-surface-variant`}>
              {block.items.map((item, itemIndex) => <li key={itemIndex}>{renderInline(item)}</li>)}
            </List>;
          }
          if (block.type !== 'table') return null;
          return <div key={index} className="overflow-x-auto rounded-xl border border-border-subtle">
            <table className="w-full min-w-[540px] border-collapse text-left font-body-sm text-body-sm">
              <thead className="bg-surface-container-low text-on-surface">
                <tr>{(block.rows[0] || []).map((cell, cellIndex) => <th key={cellIndex} scope="col" className="border-b border-border-subtle px-4 py-3 font-semibold">{renderInline(cell)}</th>)}</tr>
              </thead>
              <tbody>{block.rows.slice(1).map((row, rowIndex) => <tr key={rowIndex} className="odd:bg-surface-card even:bg-surface-container-low/50">
                {row.map((cell, cellIndex) => <td key={cellIndex} className="border-b border-border-subtle px-4 py-3 align-top text-on-surface-variant">{renderInline(cell)}</td>)}
              </tr>)}</tbody>
            </table>
          </div>;
        })}
      </article>
    </>
  );
}

export default function Docs() {
  const [markdown, setMarkdown] = useState('');
  const [loadError, setLoadError] = useState('');
  const [copied, setCopied] = useState(false);
  const [loadVersion, setLoadVersion] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetch(new URL('/user-guide.md', window.location.href), { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Could not load the guide (HTTP ${response.status}).`);
        return response.text();
      })
      .then((content) => { if (!cancelled) { setMarkdown(content); setLoadError(''); } })
      .catch((error: unknown) => { if (!cancelled) setLoadError(error instanceof Error ? error.message : 'Could not load the guide.'); });
    return () => { cancelled = true; };
  }, [loadVersion]);

  const copyGuide = async () => {
    if (!markdown) return;
    try {
      await navigator.clipboard.writeText(markdown);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setLoadError('Clipboard access is unavailable in this browser. Use Download Markdown instead.');
    }
  };

  return (
    <div className="min-h-screen bg-surface-bg text-on-surface">
      <header className="border-b border-border-subtle bg-surface-card">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6 lg:px-8">
          <a href="/docs" className="inline-flex min-h-11 items-center gap-2 font-semibold text-on-surface" aria-label="PVMS user guide home">
            <BookOpen className="h-5 w-5 text-primary" aria-hidden="true" />
            PVMS User Guide
          </a>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={copyGuide} disabled={!markdown} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-outline-variant px-4 py-2 font-semibold text-on-surface transition-transform hover:-translate-y-px active:translate-y-0 disabled:opacity-50">
              {copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
              {copied ? 'Copied' : 'Copy Markdown'}
            </button>
            <a href="/user-guide.md" download="pvms-user-guide.md" className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-primary px-4 py-2 font-semibold text-on-primary transition-transform hover:-translate-y-px active:translate-y-0">
              <Download className="h-4 w-4" aria-hidden="true" />
              Download .md
            </a>
            <a href="/docs/api" className="inline-flex min-h-11 items-center gap-2 rounded-lg px-3 py-2 font-semibold text-primary hover:bg-primary/5">
              API reference
            </a>
            <a href="/login" className="inline-flex min-h-11 items-center gap-2 rounded-lg px-3 py-2 font-semibold text-primary hover:bg-primary/5">
              <LogIn className="h-4 w-4" aria-hidden="true" />
              Sign in
            </a>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
        <div className="mb-6 max-w-3xl">
          <p className="font-metadata text-metadata uppercase tracking-wider text-primary">Packing · recording · recovery</p>
          <p className="mt-2 font-body text-body text-secondary">A practical guide to scanning parcels, recording packing, checking uploads, and getting help. This public guide contains no organization's video, order, account, or key data.</p>
        </div>
        {loadError && <div role="alert" className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-critical/20 bg-critical/10 p-4 text-critical">
          <span>{loadError}</span>
          <button type="button" onClick={() => setLoadVersion((value) => value + 1)} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-critical/30 px-3 font-semibold">
            <RefreshCw className="h-4 w-4" aria-hidden="true" /> Retry
          </button>
        </div>}
        {!markdown && !loadError && <div role="status" className="rounded-xl border border-border-subtle bg-surface-card p-6 text-secondary">Loading user guide…</div>}
        {markdown && <div className="rounded-2xl border border-border-subtle bg-surface-card p-5 shadow-sm sm:p-8"><GuideArticle markdown={markdown} /></div>}
        <footer className="py-8 text-center font-metadata text-metadata text-secondary">Public help content only. Sign in to access your organization's PVMS workspace.</footer>
      </main>
    </div>
  );
}
