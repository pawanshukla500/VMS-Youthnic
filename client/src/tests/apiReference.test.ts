import { describe, expect, it } from 'vitest';
import { exampleText, groupOperations, matchesFilter, type PublicSpec } from '../utils/apiReference';

const spec: PublicSpec = {
  'x-guide': [],
  paths: {
    '/api/v1/videos': { get: { tags: ['Integration API'], summary: 'Search video records', responses: {} } },
    '/api/videos/upload': { post: { tags: ['Station API', 'videos'], summary: 'Save a recording', responses: {} } },
  },
};

describe('API reference page', () => {
  it('groups operations by API', () => {
    expect(groupOperations(spec).map((g) => [g.name, g.operations.length])).toEqual([['Integration API', 1], ['Station API', 1]]);
  });

  it('filters by any words of method, path and summary', () => {
    const [video] = groupOperations(spec)[0].operations;
    expect(matchesFilter(video, '')).toBe(true);
    expect(matchesFilter(video, 'get videos')).toBe(true);
    expect(matchesFilter(video, 'upload')).toBe(false);
  });

  it('shows text examples as they are and objects as JSON', () => {
    expect(exampleText('data: 1')).toBe('data: 1');
    expect(exampleText({ a: 1 })).toContain('"a": 1');
    expect(exampleText(undefined)).toBeNull();
  });
});
