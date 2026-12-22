import React, { useEffect, useState } from 'react';
import { Navigate, NavLink, useLocation } from 'react-router-dom';
import useSWR from 'swr';
import toast from 'react-hot-toast';
import { authFetch } from '../utils/authFetch';
import { getApiBaseUrl } from '../utils/apiBase';
import { useAuth } from '../context/AuthContext';
import { isAdminRole } from '../utils/roles';
import { ConfirmDialog } from '../components/ui';

const base = getApiBaseUrl();
const admin = `${base}/api/admin/integrations`;
const button = 'min-h-11 px-4 py-2 rounded-lg border border-border-subtle hover:bg-surface-container transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
const field = 'block w-full min-h-11 mt-1 rounded-lg border border-border-subtle bg-surface-bg px-3 py-2 text-on-surface';
const panel = 'rounded-2xl border border-border-subtle bg-surface-card p-4 md:p-6 space-y-4';
async function load(url: string) {
  const res = await authFetch(url);
  const body = await res.json();
  if (!res.ok) throw new Error(body.error?.message || body.error || 'Request failed');
  return body;
}
type ApiKey = {
  id: string; name: string; key_prefix: string; permissions: string[]; expires_at: string | null;
  disabled: boolean; revoked_at: string | null; created_at: string; last_used_at: string | null;
  request_count: string; rate_limit: number;
};
const date = (value: string | null) => value ? new Date(value).toLocaleString() : 'Never';

export default function ApiAdministration() {
  const { role } = useAuth();
  const allowed = isAdminRole(role);
  const location = useLocation();
  const tab = location.pathname.split('/').pop();
  const { data: config, error: configError, mutate: retryConfig } = useSWR(allowed ? admin : null, load);
  const { data: keys, error: keysError, mutate } = useSWR(allowed && (tab === 'keys' || tab === 'management') ? `${admin}/keys` : null, load);
  const [name, setName] = useState('');
  const [permissions, setPermissions] = useState<string[]>([]);
  const [never, setNever] = useState(false);
  const [expires, setExpires] = useState('');
  const [rate, setRate] = useState(60);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [confirmation, setConfirmation] = useState<{ key: ApiKey; action: string } | null>(null);
  useEffect(() => { setSecret(''); setFailure(''); }, [location.pathname]);
  async function write(path: string, method: string, body = {}) {
    setBusy(true); setFailure('');
    try {
      const res = await authFetch(`${admin}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error?.message || 'Action failed');
      if (result.key) setSecret(result.key);
      await mutate();
      return true;
    } catch (err) { setFailure(err instanceof Error ? err.message : 'Action failed'); return false; }
    finally { setBusy(false); }
  }
  if (!allowed) return <main className="p-6">Administrator access required.</main>;
  if (!['management', 'keys', 'documentation', 'usage'].includes(tab || '')) return <Navigate to="/settings/api/management" replace />;
  return <main className="p-4 md:p-8 space-y-6 text-on-surface min-w-0">
    <header className="space-y-2">
      <p className="text-sm text-secondary">Settings / Integrations</p>
      <h1 className="text-2xl font-semibold">VMS API administration</h1>
      <p className="text-secondary">Read-only access for your applications. Video links expire after five minutes.</p>
    </header>
    <nav aria-label="API administration" className="flex flex-wrap gap-2 border-b border-border-subtle pb-4">
      {[['management', 'API Management'], ['keys', 'API Keys'], ['documentation', 'API Documentation'], ['usage', 'API Usage Logs']].map(([path, label]) =>
        <NavLink key={path} to={`/settings/api/${path}`} className={({ isActive }) => `${button} ${isActive ? 'bg-primary-container text-on-primary-container' : ''}`}>{label}</NavLink>)}
    </nav>
    {configError && <div role="alert" className={panel}>Could not load API configuration. <button className={button} onClick={() => void retryConfig()}>Retry configuration</button></div>}
    {!config && !configError && <p role="status">Loading API configuration…</p>}
    {failure && <p role="alert" className="text-critical">{failure}</p>}
    {secret && <section className={`${panel} border-primary`} aria-labelledby="new-api-key">
      <h2 id="new-api-key" className="text-lg font-semibold">Save your API key now</h2>
      <p>This is the only time the full key is shown. Store it in your application’s secret manager, never in browser code.</p>
      <code className="block break-all select-all font-mono">{secret}</code>
      <div className="flex flex-wrap gap-2"><button className={button} onClick={async () => {
        try { await navigator.clipboard.writeText(secret); toast.success('API key copied'); } catch { toast.error('Copy failed. Select the key and copy it manually.'); }
      }}>Copy API key</button><button className={button} onClick={() => setSecret('')}>Dismiss key</button></div>
    </section>}
    {tab === 'management' && config && <section className={panel}>
      <h2 className="text-lg font-semibold">Integration access</h2>
      <code className="break-all">{config.data.baseUrl}</code>
      <p>Create a named key for each application and grant only the endpoints it needs. The key is restricted to your organization.</p>
      <dl className="grid gap-4 sm:grid-cols-3">
        <div><dt className="text-secondary">Configured keys</dt><dd className="text-2xl">{keys?.data.length ?? '…'}</dd></div>
        <div><dt className="text-secondary">Available endpoints</dt><dd className="text-2xl">{config.data.endpoints.length}</dd></div>
        <div><dt className="text-secondary">Usage log retention</dt><dd className="text-2xl">90 days</dd></div>
      </dl>
      <p>Default allowance: 60 requests per minute per key, configurable up to 300. IP limits also apply. Rotation invalidates the old key immediately and retains permissions and expiry.</p>
      <p>Revocation cannot be undone. Signed URLs already issued remain usable until they expire. Order information is retained for 72 hours by default.</p>
    </section>}
    {keysError && <p role="alert">Could not load keys. <button className={button} onClick={() => void mutate()}>Retry keys</button></p>}
    {tab === 'keys' && config && <>
      <form className={panel} onSubmit={async e => {
        e.preventDefault();
        if (!permissions.length) { setFailure('Select at least one allowed endpoint.'); return; }
        const ok = await write('/keys', 'POST', { name, permissions, expiresAt: never ? null : new Date(expires).toISOString(), rateLimit: rate });
        if (ok) { setName(''); setPermissions([]); }
      }}>
        <h2 className="text-lg font-semibold">Generate an API key</h2>
        <div className="grid gap-4 lg:grid-cols-3">
          <label>Key name<input className={field} required maxLength={100} value={name} onChange={e => setName(e.target.value)} /></label>
          <label>Expiration date and time<input className={field} type="datetime-local" required={!never} disabled={never} value={expires} onChange={e => setExpires(e.target.value)} /></label>
          <label>Requests per minute<input className={field} type="number" min={1} max={300} required value={rate} onChange={e => setRate(Number(e.target.value))} /></label>
        </div>
        <label className="flex items-center gap-3 min-h-11"><input type="checkbox" checked={never} onChange={e => setNever(e.target.checked)} />Never expire</label>
        <fieldset><legend className="font-medium mb-2">Permissions and allowed endpoints</legend>
          <div className="grid gap-2 lg:grid-cols-2">{config.data.endpoints.map((endpoint: any) => <label key={endpoint.permission} className="flex items-start gap-3 min-h-11 py-2">
            <input type="checkbox" className="mt-1" checked={permissions.includes(endpoint.permission)} onChange={e => setPermissions(p => e.target.checked ? [...p, endpoint.permission] : p.filter(x => x !== endpoint.permission))} />
            <span><span className="block">{endpoint.summary}</span><code className="text-sm break-all">GET /api/v1{endpoint.path}</code></span>
          </label>)}</div>
        </fieldset>
        <button disabled={busy || !!secret} className={`${button} bg-primary text-white hover:bg-primary/90`}>{busy ? 'Saving key…' : 'Generate API key'}</button>
        {secret && <p role="status">Save and dismiss the displayed key before generating another.</p>}
      </form>
      <section className={panel}><h2 className="text-lg font-semibold">Application keys</h2>
        {!keys && !keysError && <p>Loading keys…</p>}
        {keys?.data.length === 0 && <p>No API keys yet. Generate one for your first integration.</p>}
        {keys?.data.map((key: ApiKey) => <article className="border-t border-border-subtle pt-4 space-y-3" key={key.id}>
          <div className="flex flex-wrap justify-between gap-2"><h3 className="font-semibold">{key.name}</h3>
            <span>{key.revoked_at ? 'Revoked' : key.disabled ? 'Disabled' : key.expires_at && Date.parse(key.expires_at) <= Date.now() ? 'Expired' : 'Active'}</span></div>
          <code>{key.key_prefix}…</code>
          <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
            {[['Created', date(key.created_at)], ['Last used', date(key.last_used_at)], ['Expires', date(key.expires_at)], ['Requests', key.request_count], ['Limit / minute', key.rate_limit], ['Permissions', key.permissions.join(', ')]].map(([label, value]) =>
              <div key={label}><dt className="text-secondary">{label}</dt><dd className="break-words">{value}</dd></div>)}
          </dl>
          {!key.revoked_at && <div className="flex flex-wrap gap-2">
            <button disabled={busy} className={button} onClick={() => void write(`/keys/${key.id}`, 'PATCH', { disabled: !key.disabled })}>{key.disabled ? 'Enable key' : 'Disable key'}</button>
            <button disabled={busy || !!secret || key.disabled || !!(key.expires_at && Date.parse(key.expires_at) <= Date.now())} className={button} onClick={() => setConfirmation({ key, action: 'rotate' })}>Rotate key</button>
            <button disabled={busy} className={`${button} text-critical`} onClick={() => setConfirmation({ key, action: 'revoke' })}>Revoke key</button>
          </div>}
        </article>)}
      </section>
    </>}
    {tab === 'documentation' && <ApiDocs />}
    {tab === 'usage' && <UsageLogs />}
    <ConfirmDialog open={!!confirmation} title={confirmation?.action === 'rotate' ? 'Rotate API key?' : 'Revoke API key?'}
      message={`The current credential for “${confirmation?.key.name || ''}” will stop working immediately. Issued video URLs expire within five minutes.`}
      confirmLabel={confirmation?.action === 'rotate' ? 'Rotate key' : 'Revoke key'} destructive
      onCancel={() => setConfirmation(null)} onConfirm={() => {
        if (confirmation) { const { key, action } = confirmation; setConfirmation(null); void write(`/keys/${key.id}/${action}`, 'POST'); }
      }} />
  </main>;
}

function UsageLogs() {
  const [offset, setOffset] = useState(0);
  const [keyId, setKeyId] = useState('');
  const [status, setStatus] = useState('');
  const { data: keys } = useSWR(`${admin}/keys`, load);
  const params = new URLSearchParams({ limit: '25', offset: String(offset) });
  if (keyId) params.set('keyId', keyId);
  if (status) params.set('status', status);
  const { data, error, mutate } = useSWR(`${admin}/usage?${params}`, load, { refreshInterval: 30000 });
  return <section className={panel}>
    <h2 className="text-lg font-semibold">API request logs</h2>
    <p className="text-secondary">Requests from recognized keys, including denied requests. Query values, API keys and video URLs are never stored here.</p>
    <div className="grid gap-4 sm:grid-cols-2">
      <label>Application key<select className={field} value={keyId} onChange={e => { setKeyId(e.target.value); setOffset(0); }}><option value="">All keys</option>
        {keys?.data.map((k: ApiKey) => <option key={k.id} value={k.id}>{k.name}</option>)}</select></label>
      <label>Response status<select className={field} value={status} onChange={e => { setStatus(e.target.value); setOffset(0); }}><option value="">All statuses</option>
        {['200', '400', '401', '403', '404', '429', '500', '503'].map(s => <option key={s}>{s}</option>)}</select></label>
    </div>
    {error && <p role="alert">Could not load usage. <button className={button} onClick={() => void mutate()}>Retry logs</button></p>}
    {!data && !error && <p role="status">Loading usage logs…</p>}
    {data?.data.length === 0 && <p>No requests match these filters.</p>}
    <div className="overflow-x-auto"><table className="w-full text-sm text-left"><caption className="sr-only">Integration API request history</caption>
      <thead><tr>{['Time', 'Key', 'Endpoint', 'Status', 'Duration', 'Request ID'].map(s => <th className="p-3" scope="col" key={s}>{s}</th>)}</tr></thead>
      <tbody>{data?.data.map((row: any) => <tr className="border-t border-border-subtle" key={row.id}>
        <td className="p-3 whitespace-nowrap">{date(row.created_at)}</td><td className="p-3">{keys?.data.find((k: ApiKey) => k.id === row.api_key_id)?.name || row.api_key_id}</td>
        <td className="p-3 font-mono">{row.method} {row.endpoint}</td><td className="p-3">{row.status_code}</td><td className="p-3">{row.duration_ms} ms</td><td className="p-3">{row.request_id}</td>
      </tr>)}</tbody>
    </table></div>
    <div className="flex gap-3 items-center"><button className={button} disabled={!offset} onClick={() => setOffset(o => Math.max(0, o - 25))}>Previous page</button>
      <span>Page {offset / 25 + 1}</span><button className={button} disabled={!data?.pagination.hasMore || offset >= 10000} onClick={() => setOffset(o => o + 25)}>Next page</button></div>
  </section>;
}

function ApiDocs() {
  const { data: spec, error, mutate } = useSWR(`${admin}/openapi.json`, load);
  const [selected, setSelected] = useState('/videos');
  const [values, setValues] = useState<Record<string, string>>({});
  const [key, setKey] = useState('');
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);
  const operation = spec?.paths[selected]?.get;
  const [staffSpecError, setStaffSpecError] = useState('');
  async function downloadStaffSpec() {
    setStaffSpecError('');
    try {
      // Fetched only when asked for, so opening this tab costs nothing extra.
      const document_ = await load(`${base}/api/openapi.json`);
      const link = document.createElement('a');
      const objectUrl = URL.createObjectURL(new Blob([JSON.stringify(document_, null, 2)], { type: 'application/json' }));
      link.href = objectUrl; link.download = 'vms-station-openapi.json'; link.click(); URL.revokeObjectURL(objectUrl);
    } catch (err) { setStaffSpecError(err instanceof Error ? err.message : 'Download failed'); }
  }
  const examples: Record<string, string> = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', trackingId: 'SF0000000001FPL', orderId: 'FN0000000001', limit: '25', offset: '0', marketplace: 'Ajio' };
  const sampleParams = operation?.parameters || [];
  let examplePath = selected.replace(/\{(\w+)\}/g, (_match, name) => encodeURIComponent(values[name] || examples[name] || 'value'));
  const query = new URLSearchParams();
  sampleParams.filter((p: any) => p.in === 'query').forEach((p: any) => { if (values[p.name]) query.set(p.name, values[p.name]); });
  if (selected === '/videos' && !query.size) query.set('trackingId', examples.trackingId);
  if (selected === '/orders' && !query.size) query.set('orderId', examples.orderId);
  const url = `https://vms.youthnic.shop/api/v1${examplePath}${query.size ? `?${query}` : ''}`;
  async function test() {
    setBusy(true); setResult('');
    try {
      let path = selected;
      for (const p of sampleParams.filter((p: any) => p.in === 'path')) {
        if (!values[p.name]) throw new Error(`Enter ${p.name} to test this endpoint.`);
        path = path.replace(`{${p.name}}`, encodeURIComponent(values[p.name]));
      }
      const qs = new URLSearchParams();
      sampleParams.filter((p: any) => p.in === 'query').forEach((p: any) => { if (values[p.name]) qs.set(p.name, values[p.name]); });
      const res = await fetch(`${base}/api/v1${path}?${qs}`, { headers: { 'X-API-Key': key }, cache: 'no-store', signal: AbortSignal.timeout(15000) });
      setResult(`HTTP ${res.status}\n${JSON.stringify(await res.json(), null, 2)}`);
    } catch (err) { setResult(err instanceof Error ? err.message : 'Request failed'); }
    finally { setBusy(false); }
  }
  const responseExample = operation?.responses['200'].content['application/json'].example;
  return <div className="space-y-6">
    <section className={panel}><h2 className="text-lg font-semibold">Integration API documentation</h2>
      {error && <p role="alert">Could not load OpenAPI. <button className={button} onClick={() => void mutate()}>Retry documentation</button></p>}
      {!spec && !error && <p>Loading documentation…</p>}
      <p>Developers without a VMS account can read the same reference at <a className="font-semibold text-primary underline" href="/docs/api" target="_blank" rel="noopener">/docs/api</a>. It holds examples only: no records and no keys.</p>
      <p>{spec?.info.description}</p>
      <p>Send <code>X-API-Key: YOUR_API_KEY</code> over HTTPS. Generate keys in the API Keys tab. A key is never a Firebase login token.</p>
      <h3 className="font-semibold">Find a video by tracking ID or order ID</h3>
      <ol className="list-decimal pl-6 space-y-2">
        <li>Grant videos:list, videos:read and videos:playback to the integration.</li>
        <li>Call <code className="break-all">GET /api/v1/videos?trackingId=SF0000000001FPL</code> or <code className="break-all">GET /api/v1/videos?orderId=FN0000000001</code>.</li>
        <li>Read the video ID in <code>data[].id</code>, then call <code className="break-all">GET /api/v1/videos/VIDEO_ID/playback</code>. Use <code>data.url</code> before <code>data.expiresAt</code>.</li>
        <li>Advance offset by limit while pagination.hasMore is true. Split large searches into date ranges; offset is capped at 10,000. Concurrent additions may shift offset pages.</li>
      </ol>
      <p>Tracking history requires tracking:read. Related videos additionally require videos:list; orders require orders:list. No matches return empty lists. No fuzzy or cross-organization matching is performed.</p>
      <p>Video records include recording session ID, tracking ID, order ID, marketplace, station ID, timestamps, dimensions, MIME type, duration (milliseconds), size (bytes), upload state, review state, legal hold and retention. Large byte/duration values may be decimal strings. Orders include SKU/quantity lines, carrier, statuses and dates. Staff and buyer details and permanent storage paths are excluded.</p>
      <button className={button} disabled={!spec} onClick={() => {
        const link = document.createElement('a'); const objectUrl = URL.createObjectURL(new Blob([JSON.stringify(spec, null, 2)], { type: 'application/json' }));
        link.href = objectUrl; link.download = 'vms-openapi.json'; link.click(); URL.revokeObjectURL(objectUrl);
      }}>Download OpenAPI specification</button>
      <h3 className="font-semibold pt-2">Web and station app API</h3>
      <p>Login, scanning, recording upload, live monitoring, video library and administration, with request and response examples, the role each call needs and its error codes. Also available from <code>GET /api/openapi.json</code> with a staff Bearer token; integrations can read their own document from <code>GET /api/v1/openapi.json</code> with an API key.</p>
      <button className={button} onClick={() => void downloadStaffSpec()}>Download web and station API specification</button>
      {staffSpecError && <p role="alert">{staffSpecError}</p>}
      <details className="border-t border-border-subtle pt-4"><summary className="min-h-11 cursor-pointer font-semibold">Staff administration endpoints</summary>
        <p className="my-3">All URLs below start with /api/admin/integrations and require a Firebase staff Bearer token with ADMIN role. API keys are never accepted. Responses use the same error envelope; 401 means login required, 403 means administrator access required, and 404 means the key is not eligible or not in your organization.</p>
        <ul className="space-y-3">
          <li><code>GET /</code>: endpoint catalog and available permissions.</li>
          <li><code>GET /openapi.json</code>: downloadable integration OpenAPI document.</li>
          <li><code>GET /keys</code>: key metadata, permissions, expiry, status and usage counters. Never returns hashes or full credentials. Maximum 500 keys per organization.</li>
          <li><code>POST /keys</code>: create a key. JSON fields: name (1–100 characters), permissions (nonempty array of endpoint permissions), expiresAt (future ISO timestamp or null for never), rateLimit (1–300, default 60). Returns 201 with data and a one-time key.</li>
          <li><code>PATCH /keys/KEY_ID</code>: body <code>{'{"disabled":true}'}</code> disables; false re-enables a non-revoked key. Returns data.</li>
          <li><code>POST /keys/KEY_ID/rotate</code>: body <code>{'{}'}</code>. Active, unexpired keys only. Returns data and one-time replacement key; old credential fails immediately.</li>
          <li><code>POST /keys/KEY_ID/revoke</code>: body <code>{'{}'}</code>. Permanently revokes the key and returns data.</li>
          <li><code>GET /usage</code>: filters keyId (UUID), from (inclusive), to (exclusive), status (HTTP status), limit and offset. Returns data and pagination. Unknown credentials are not attributed to a key.</li>
        </ul>
        <Code title="Administrative request (cURL)" value={'curl -X POST https://vms.youthnic.shop/api/admin/integrations/keys \\\n  -H "Authorization: Bearer $FIREBASE_ID_TOKEN" -H "Content-Type: application/json" \\\n  -d \'{"name":"Warehouse","permissions":["videos:list"],"expiresAt":null,"rateLimit":60}\''} />
      </details>
    </section>
    {spec && <section className={panel}>
      <h2 className="text-lg font-semibold">Endpoint reference and API explorer</h2>
      <label>Endpoint<select className={field} value={selected} onChange={e => { setSelected(e.target.value); setValues({}); setResult(''); }}>
        {Object.entries(spec.paths).map(([path, value]: [string, any]) => <option value={path} key={path}>GET {path} · {value.get.summary}</option>)}</select></label>
      <p>{operation?.description}</p><code className="block break-all">GET {url}</code>
      <p>Rate limit: the key’s own limit per minute (60 unless changed when the key is created). Past it the answer is 429 with Retry-After.</p>
      <div className="grid gap-4 md:grid-cols-2">{sampleParams.map((p: any) => <label key={p.name}>{p.name} {p.required ? '(required)' : '(optional)'}
        <input className={field} value={values[p.name] || ''} onChange={e => setValues(v => ({ ...v, [p.name]: e.target.value }))} />
        <span className="text-sm text-secondary">{p.in} · {p.schema.type}{p.schema.format ? ` · ${p.schema.format}` : ''}
          {p.schema.maximum != null ? ` · maximum ${p.schema.maximum}` : ''}{p.schema.enum ? ` · ${p.schema.enum.join(', ')}` : ''}</span>
      </label>)}</div>
      <h3 className="font-semibold">Request examples</h3>
      <p>Examples use a placeholder key. Replace path IDs with your own records. Query values are URL encoded.</p>
      <Code title="cURL" value={`curl --get '${url}' -H "X-API-Key: $VMS_API_KEY"`} />
      <Code title="JavaScript (server-side)" value={`const response = await fetch(${JSON.stringify(url)}, {\n  headers: { "X-API-Key": process.env.VMS_API_KEY }\n});\nconst body = await response.json();\nif (!response.ok) throw new Error(body.error.message);\nconsole.log(body.data);`} />
      <Code title="Python" value={`import os, requests\nresponse = requests.get(${JSON.stringify(url)},\n    headers={"X-API-Key": os.environ["VMS_API_KEY"]}, timeout=30)\nresponse.raise_for_status()\nprint(response.json()["data"])`} />
      <Code title="Response example (200)" value={JSON.stringify(responseExample, null, 2)} />
      <h3 className="font-semibold">Response codes</h3>
      <dl className="space-y-2">{Object.entries(operation?.responses || {}).map(([code, response]: [string, any]) =>
        <div key={code}><dt className="font-mono">{code}</dt><dd>{response.description}</dd></div>)}</dl>
      <Code title="Error response" value={'{"error":{"code":"FORBIDDEN","message":"This key does not allow this endpoint","requestId":"req-1"}}'} />
      <h3 className="font-semibold">Test this endpoint</h3>
      <p>Requests use the actual API and count against the key’s rate limit. The key stays in this page’s memory only. Responses can contain private data and signed video URLs.</p>
      <label>API key<input className={field} type="password" autoComplete="off" value={key} onChange={e => setKey(e.target.value)} /></label>
      <div className="flex gap-2 flex-wrap"><button className={`${button} bg-primary text-white hover:bg-primary/90`} disabled={busy || !key} onClick={() => void test()}>{busy ? 'Sending request…' : 'Send API request'}</button>
        <button className={button} onClick={() => { setKey(''); setResult(''); }}>Clear test credentials</button></div>
      {result && <pre role="status" className="max-h-96 overflow-auto whitespace-pre-wrap break-all bg-surface-bg p-4 rounded-lg text-sm">{result}</pre>}
    </section>}
  </div>;
}
function Code({ title, value }: { title: string; value: string }) {
  return <div><h4 className="text-sm font-medium mb-2">{title}</h4><pre className="whitespace-pre-wrap break-all bg-surface-bg p-4 rounded-lg text-sm overflow-x-auto"><code>{value}</code></pre></div>;
}
