// Incomplete-scan resolution (unit-tested).
//
// Scanners and operators sometimes read only part of a courier AWB:
//   4729054594FPL  -> SF4729054594FPL   (missing carrier prefix: suffix)
//   068905FPL      -> ...068905FPL...   (fragment, leading zero intact)
//   SF4717812001F  -> SF4717812001FPL   (truncated: prefix)
//
// Rules: exact match first. Otherwise prefix/suffix fragments may link
// ONLY when they identify exactly one verified shipment in scope (the
// caller scopes candidates to the operator's organization, which is the
// tenancy boundary for marketplace + seller account). Zero or multiple
// plausible shipments never auto-link. IDs stay strings end to end so
// leading zeros survive; values are never coerced through Number().

export type TrackingMatchKind = 'exact' | 'prefix' | 'suffix' | 'ambiguous' | 'none';

export interface TrackingMatch {
  kind: TrackingMatchKind;
  /** The single verified shipment tracking id, or null when not linked. */
  canonicalTrackingId: string | null;
  /** Every plausible candidate when ambiguous (sorted); else [] or [canonical]. */
  candidates: string[];
}

// A fragment shorter than this could hit unrelated AWBs by chance; the
// packing page already rejects scans under 8 chars, this guards API paths.
export const MIN_FUZZY_FRAGMENT_LENGTH = 6;
export const MIN_FUZZY_FRAGMENT_DIGITS = 4;

export function normalizeTrackingCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toUpperCase();
  return clean.length > 0 ? clean : null;
}

export function isFuzzyEligible(scanned: unknown): boolean {
  const code = normalizeTrackingCode(scanned);
  if (!code || code.length < MIN_FUZZY_FRAGMENT_LENGTH) return false;
  return (code.match(/\d/g) || []).length >= MIN_FUZZY_FRAGMENT_DIGITS;
}

// Escape a literal fragment for `LIKE ... ESCAPE '\'` (bound params keep
// the SQL itself injection-safe; this stops `%`/`_` in a scan matching
// more than the literal text).
export function escapeLikeLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

export function classifyTrackingMatch(scanned: unknown, candidateIds: readonly unknown[]): TrackingMatch {
  const code = normalizeTrackingCode(scanned);
  if (!code) return { kind: 'none', canonicalTrackingId: null, candidates: [] };

  const candidates = [...new Set(
    candidateIds
      .map((c) => normalizeTrackingCode(c))
      .filter((c): c is string => Boolean(c)),
  )];

  const exact = candidates.filter((c) => c === code);
  if (exact.length === 1) {
    return { kind: 'exact', canonicalTrackingId: exact[0], candidates: [exact[0]] };
  }
  if (exact.length > 1) {
    // Same id stored under two spellings in scope: never guess.
    return { kind: 'ambiguous', canonicalTrackingId: null, candidates: exact.sort() };
  }

  if (!isFuzzyEligible(code)) {
    return { kind: 'none', canonicalTrackingId: null, candidates: [] };
  }

  const prefixHits = candidates.filter((c) => c.startsWith(code));
  const suffixHits = candidates.filter((c) => c.endsWith(code));
  const union = [...new Set([...prefixHits, ...suffixHits])].sort();

  if (union.length === 0) return { kind: 'none', canonicalTrackingId: null, candidates: [] };
  if (union.length > 1) return { kind: 'ambiguous', canonicalTrackingId: null, candidates: union };

  const canonical = union[0];
  return {
    kind: prefixHits.includes(canonical) ? 'prefix' : 'suffix',
    canonicalTrackingId: canonical,
    candidates: [canonical],
  };
}
