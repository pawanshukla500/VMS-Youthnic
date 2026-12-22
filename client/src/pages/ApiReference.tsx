import { useCallback, useEffect, useMemo, useState } from 'react';
import { BookOpen, Braces, ChevronRight, Download, LogIn, RefreshCw, Search } from 'lucide-react';
import { getApiBaseUrl } from '../utils/apiBase';
import { exampleText, groupOperations, matchesFilter, type ApiOperation, type PublicSpec } from '../utils/apiReference';

// Public page behind /docs/api. It reads one public document that holds only
// route descriptions and made-up examples: no login, no account data, no keys.
const METHOD_TONE: Record<string, string> = {
  get: 'bg-primary/10 text-primary',
  post: 'bg-success/15 text-on-surface',
  put: 'bg-warning/20 text-on-surface',
  patch: 'bg-warning/20 text-on-surface',
  delete: 'bg-critical/15 text-on-surface',
};

const button = 'inline-flex min-h-11 items-center gap-2 rounded-lg px-4 py-2 font-semibold transition-transform hover:-translate-y-px active:translate-y-0';
const card = 'rounded-xl border border-border-subtle bg-surface-card';

function Code({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <h4 className="mb-1 text-sm font-semibold text-on-surface">{label}</h4>
      <pre tabIndex={0} aria-label={label} className="max-h-96 overflow-auto rounded-lg bg-surface-bg p-3 text-sm"><code>{value}</code></pre>
    </div>
  );
}

function Endpoint({ entry }: { entry: ApiOperation }) {
  const [open, setOpen] = useState(false);
  const { method, path, operation } = entry;
  const request = operation.requestBody?.content;
  const requestType = request ? Object.keys(request)[0] : null;
  const success = operation.responses['200']?.content ?? {};
  const successType = Object.keys(success)[0];
  const response = successType ? exampleText(success[successType]?.example) : null;
  const errors = Object.entries(operation.responses).filter(([status]) => status !== '200');

  return (
    <details className={card} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="flex min-h-12 cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 rounded-xl px-4 py-3 hover:bg-surface-bg">
        <ChevronRight className={`h-4 w-4 shrink-0 text-secondary transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden="true" />
        <span className={`w-16 shrink-0 rounded px-2 py-0.5 text-center font-mono text-xs font-semibold uppercase ${METHOD_TONE[method] ?? ''}`}>{method}</span>
        <code className="min-w-0 break-all font-semibold text-on-surface">{path}</code>
        <span className="basis-full text-sm text-secondary lg:basis-auto lg:flex-1 lg:text-right">{operation.summary}</span>
      </summary>
      {/* Built only when opened: dozens of code blocks would make the page slow on a small PC. */}
      {open && (
        <div className="space-y-4 border-t border-border-subtle p-4">
          {operation.description && <p>{operation.description}</p>}
          <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[auto,1fr]">
            <dt className="font-semibold">Authentication</dt>
            <dd>{operation.security?.length ? (Object.keys(operation.security[0])[0] === 'ApiKey' ? 'X-API-Key header' : 'Authorization: Bearer <Firebase ID token>') : 'None'}</dd>
            <dt className="font-semibold">Rate limit</dt>
            <dd>{operation['x-rate-limit'] ?? 'Not stated'}</dd>
          </dl>
          {operation.parameters?.length ? (
            <div>
              <h4 className="mb-1 text-sm font-semibold">Parameters</h4>
              <ul className="divide-y divide-border-subtle text-sm">
                {operation.parameters.map((parameter) => (
                  <li key={`${parameter.in}-${parameter.name}`} className="flex flex-wrap gap-x-3 py-2">
                    <code className="font-semibold">{parameter.name}</code>
                    <span className="text-secondary">{parameter.in}, {parameter.required ? 'required' : 'optional'}{parameter.schema?.type ? `, ${parameter.schema.type}` : ''}</span>
                    {parameter.description && <span className="basis-full">{parameter.description}</span>}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="grid gap-4 lg:grid-cols-2">
            {requestType && (
              <Code label={`Request body (${requestType})`} value={exampleText(request![requestType]?.example) ?? 'Form field "image": the JPEG file.'} />
            )}
            <Code label={successType && successType !== 'application/json' ? `Response 200 (${successType})` : 'Response 200'} value={response ?? 'The file itself (or a redirect to it).'} />
          </div>
          <div>
            <h4 className="mb-1 text-sm font-semibold">Error codes</h4>
            <dl className="space-y-1 text-sm">
              {errors.map(([status, detail]) => (
                <div key={status} className="flex gap-3">
                  <dt className="w-10 shrink-0 font-mono font-semibold">{status}</dt>
                  <dd>{detail.description}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      )}
    </details>
  );
}

export default function ApiReference() {
  const [spec, setSpec] = useState<PublicSpec | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    setError(null);
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/public/openapi.json`, { signal: signal ?? AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(res.status === 429 ? 'Too many requests. Wait a minute, then retry.' : `The server answered ${res.status}.`);
      setSpec(await res.json());
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      setError(err instanceof Error && err.message ? err.message : 'The server could not be reached.');
    }
  }, []);

  useEffect(() => {
    const previous = document.title;
    document.title = 'VMS API reference';
    const controller = new AbortController();
    void load(controller.signal);
    return () => { controller.abort(); document.title = previous; };
  }, [load]);

  const groups = useMemo(() => (spec ? groupOperations(spec) : []), [spec]);
  const visible = useMemo(
    () => groups.map((group) => ({ ...group, operations: group.operations.filter((entry) => matchesFilter(entry, filter)) })),
    [groups, filter],
  );
  const found = visible.reduce((total, group) => total + group.operations.length, 0);

  function download() {
    const url = URL.createObjectURL(new Blob([JSON.stringify(spec, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'vms-openapi.json';
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="min-h-screen bg-surface-bg text-on-surface">
      <header className="border-b border-border-subtle bg-surface-card">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <span className="inline-flex min-h-11 items-center gap-2 font-semibold"><Braces className="h-5 w-5 text-primary" aria-hidden="true" /> VMS API</span>
          <nav className="flex flex-wrap items-center gap-2" aria-label="Documentation">
            <a href="/docs" className={`${button} text-primary hover:bg-primary/5`}><BookOpen className="h-4 w-4" aria-hidden="true" /> User guide</a>
            <button type="button" onClick={download} disabled={!spec} className={`${button} border border-outline-variant disabled:opacity-50`}><Download className="h-4 w-4" aria-hidden="true" /> OpenAPI file</button>
            <a href="/login" className={`${button} bg-primary text-on-primary`}><LogIn className="h-4 w-4" aria-hidden="true" /> Sign in</a>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-10 px-4 py-8 sm:px-6">
        <div>
          <h1 className="text-2xl font-semibold">VMS API reference</h1>
          <p className="mt-2 max-w-3xl text-secondary">How to connect your own systems to VMS and what the packing apps call. Every value on this page is an example.</p>
        </div>

        {error && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-critical/30 bg-critical/10 p-4">
            <span>Could not load the reference. {error}</span>
            <button type="button" onClick={() => void load()} className={`${button} border border-critical/40`}><RefreshCw className="h-4 w-4" aria-hidden="true" /> Retry</button>
          </div>
        )}
        {!spec && !error && <p role="status" className={`${card} p-6 text-secondary`}>Loading the reference…</p>}

        {spec && (
          <>
            <section aria-labelledby="integrate" className="space-y-5">
              <h2 id="integrate" className="text-xl font-semibold">How to integrate</h2>
              {spec['x-guide'].map((section) => (
                <div key={section.title} className="max-w-3xl space-y-2">
                  <h3 className="font-semibold">{section.title}</h3>
                  <p>{section.body}</p>
                  {section.code && <pre tabIndex={0} aria-label={`${section.title} example`} className="overflow-auto rounded-lg border border-border-subtle bg-surface-card p-3 text-sm"><code>{section.code}</code></pre>}
                </div>
              ))}
            </section>

            <section aria-labelledby="endpoints" className="space-y-4">
              <h2 id="endpoints" className="text-xl font-semibold">Endpoints</h2>
              <label className="block">
                <span className="mb-1 block text-sm font-semibold">Filter by path, method or summary</span>
                <span className="relative block">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-secondary" aria-hidden="true" />
                  <input type="search" value={filter} onChange={(event) => setFilter(event.target.value)} className="min-h-11 w-full rounded-lg border border-outline-variant bg-surface-card pl-9 pr-3" />
                </span>
              </label>
              <p role="status" className="sr-only">{found} endpoints shown</p>
              {found === 0 && <p className={`${card} p-6 text-secondary`}>No endpoint matches “{filter}”.</p>}
              {visible.map((group) => group.operations.length > 0 && (
                <div key={group.name} className="space-y-2">
                  <h3 className="pt-2 font-semibold">{group.name}</h3>
                  {group.operations.map((entry) => <Endpoint key={`${entry.method} ${entry.path}`} entry={entry} />)}
                </div>
              ))}
            </section>
          </>
        )}
      </main>
    </div>
  );
}
