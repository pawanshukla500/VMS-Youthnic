import { describe, it, expect } from 'vitest';
import {
  classifyTrackingMatch,
  isFuzzyEligible,
  escapeLikeLiteral,
  normalizeTrackingCode,
} from '../trackingMatch';

describe('classifyTrackingMatch', () => {
  it('resolves a missing carrier prefix as a suffix match', () => {
    const match = classifyTrackingMatch('4729054594FPL', ['SF4729054594FPL', 'SF0000000001FPL']);
    expect(match).toEqual({
      kind: 'suffix',
      canonicalTrackingId: 'SF4729054594FPL',
      candidates: ['SF4729054594FPL'],
    });
  });

  it('searches a leading-zero fragment as a suffix without dropping the zero', () => {
    const match = classifyTrackingMatch('068905FPL', ['SF12068905FPL', 'SF9999999999FPL']);
    expect(match.kind).toBe('suffix');
    expect(match.canonicalTrackingId).toBe('SF12068905FPL');
  });

  it('resolves a truncated scan as a prefix match', () => {
    const match = classifyTrackingMatch('SF4717812001F', ['SF4717812001FPL', 'SF4717812002FPL']);
    expect(match.kind).toBe('prefix');
    expect(match.canonicalTrackingId).toBe('SF4717812001FPL');
  });

  it('prefers an exact match over prefix/suffix relatives', () => {
    const match = classifyTrackingMatch('SF4729054594FPL', ['SF4729054594FPL', 'SF4729054594FPLX']);
    expect(match).toEqual({
      kind: 'exact',
      canonicalTrackingId: 'SF4729054594FPL',
      candidates: ['SF4729054594FPL'],
    });
  });

  it('normalizes case and whitespace on both sides', () => {
    const match = classifyTrackingMatch(' sf4717812001f ', ['sf4717812001fpl']);
    expect(match.kind).toBe('prefix');
    expect(match.canonicalTrackingId).toBe('SF4717812001FPL');
  });

  it('refuses to link when the fragment matches multiple shipments in scope', () => {
    // Cross-account / cross-marketplace collision inside one scope: two
    // verified shipments share the fragment, so nothing may auto-link.
    const match = classifyTrackingMatch('068905FPL', ['SF12068905FPL', 'VD4068905FPL']);
    expect(match.kind).toBe('ambiguous');
    expect(match.canonicalTrackingId).toBeNull();
    expect(match.candidates).toEqual(['SF12068905FPL', 'VD4068905FPL']);
  });

  it('links when the same fragment is unique inside the caller scope', () => {
    // The caller scopes candidates to the operator's organization, so a
    // fragment that collides only outside that scope still links.
    const match = classifyTrackingMatch('068905FPL', ['SF12068905FPL']);
    expect(match.kind).toBe('suffix');
    expect(match.canonicalTrackingId).toBe('SF12068905FPL');
  });

  it('returns none for an unmatched scan', () => {
    expect(classifyTrackingMatch('SF0000000000FPL', ['SF4717812001FPL'])).toEqual({
      kind: 'none',
      canonicalTrackingId: null,
      candidates: [],
    });
    expect(classifyTrackingMatch('SF4717812001FPL', [])).toEqual({
      kind: 'none',
      canonicalTrackingId: null,
      candidates: [],
    });
  });

  it('never fuzzy-links short or digit-poor fragments', () => {
    expect(isFuzzyEligible('068905FPL')).toBe(true);
    expect(isFuzzyEligible('SF47')).toBe(false);
    expect(isFuzzyEligible('ABCDEF')).toBe(false);
    expect(classifyTrackingMatch('905FPL', ['SF12068905FPL']).kind).toBe('none');
  });

  it('keeps ids as strings (leading zeros survive, numbers rejected)', () => {
    expect(normalizeTrackingCode('068905FPL')).toBe('068905FPL');
    expect(normalizeTrackingCode(68905)).toBeNull();
    expect(classifyTrackingMatch(68905, ['SF12068905FPL']).kind).toBe('none');
    expect(classifyTrackingMatch('', ['SF12068905FPL']).kind).toBe('none');
    expect(classifyTrackingMatch(null, ['SF12068905FPL']).kind).toBe('none');
  });
});

describe('escapeLikeLiteral', () => {
  it('escapes LIKE wildcards so a scan matches literally', () => {
    expect(escapeLikeLiteral('SF%_\\1')).toBe('SF\\%\\_\\\\1');
    expect(escapeLikeLiteral('SF4717812001F')).toBe('SF4717812001F');
  });
});
