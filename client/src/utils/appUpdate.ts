// Open web tabs keep running the bundle they loaded, so a deployed fix never
// reaches a station that is left open for days. The app compares its own entry
// script with the one in the freshly served index.html and reloads itself once
// nothing local would be interrupted. Desktop (app://) updates via its updater.

const ENTRY_SCRIPT = /\/assets\/index-[A-Za-z0-9_-]+\.js/;

export function entryScriptFromHtml(html: string): string | null {
  return html.match(ENTRY_SCRIPT)?.[0] ?? null;
}

export function entryScriptFromDocument(doc: Document): string | null {
  for (const script of Array.from(doc.querySelectorAll('script[src]'))) {
    const match = (script.getAttribute('src') || '').match(ENTRY_SCRIPT);
    if (match) return match[0];
  }
  return null;
}

/** A new build exists only when both entry scripts are known and differ. */
export function isNewBuild(current: string | null, latest: string | null): boolean {
  return Boolean(current && latest && current !== latest);
}

const blockers = new Set<() => boolean>();

/** A blocker returns true while reloading would interrupt local work. */
export function registerReloadBlocker(blocker: () => boolean): () => void {
  blockers.add(blocker);
  return () => { blockers.delete(blocker); };
}

export function isReloadBlocked(): boolean {
  for (const blocker of blockers) {
    try {
      if (blocker()) return true;
    } catch {
      return true;
    }
  }
  return false;
}
