// Shape of the public API document (/api/public/openapi.json) and how the
// reference page groups and filters it.
export interface OpenApiOperation {
  tags?: string[];
  summary?: string;
  description?: string;
  'x-rate-limit'?: string;
  security?: Array<Record<string, unknown>>;
  parameters?: Array<{ name: string; in: string; required?: boolean; description?: string; schema?: { type?: string } }>;
  requestBody?: { content: Record<string, { example?: unknown }> };
  responses: Record<string, { description?: string; content?: Record<string, { example?: unknown }> }>;
}

export interface PublicSpec {
  'x-guide': Array<{ title: string; body: string; code?: string }>;
  paths: Record<string, Record<string, OpenApiOperation>>;
}

export interface ApiOperation {
  method: string;
  path: string;
  operation: OpenApiOperation;
}

export function groupOperations(spec: PublicSpec): Array<{ name: string; operations: ApiOperation[] }> {
  const groups = new Map<string, ApiOperation[]>();
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      const name = operation.tags?.[0] ?? 'Other';
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name)!.push({ method, path, operation });
    }
  }
  return [...groups].map(([name, operations]) => ({ name, operations }));
}

export function matchesFilter(entry: ApiOperation, filter: string): boolean {
  const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = `${entry.method} ${entry.path} ${entry.operation.summary ?? ''}`.toLowerCase();
  return words.every((word) => text.includes(word));
}

/** An example as the text to show, or null when there is none. */
export function exampleText(example: unknown): string | null {
  if (example === undefined) return null;
  return typeof example === 'string' ? example : JSON.stringify(example, null, 2);
}
