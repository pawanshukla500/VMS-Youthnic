import { describe, expect, it } from 'vitest';
import { entryScriptFromHtml, isNewBuild, isReloadBlocked, registerReloadBlocker } from '../utils/appUpdate';

describe('web build update detection', () => {
  it('reads the hashed entry script from served index.html', () => {
    const html = '<script type="module" crossorigin src="/assets/index-CszxRz3M.js"></script><link href="/assets/index-D6.css">';
    expect(entryScriptFromHtml(html)).toBe('/assets/index-CszxRz3M.js');
    expect(entryScriptFromHtml('<html>maintenance</html>')).toBeNull();
  });

  it('reports a new build only when both versions are known and differ', () => {
    expect(isNewBuild('/assets/index-a.js', '/assets/index-b.js')).toBe(true);
    expect(isNewBuild('/assets/index-a.js', '/assets/index-a.js')).toBe(false);
    expect(isNewBuild('/assets/index-a.js', null)).toBe(false);
    expect(isNewBuild(null, '/assets/index-b.js')).toBe(false);
  });

  it('never reloads while a recording or save is in progress', () => {
    let recording = true;
    const release = registerReloadBlocker(() => recording);
    expect(isReloadBlocked()).toBe(true);
    recording = false;
    expect(isReloadBlocked()).toBe(false);
    recording = true;
    release();
    expect(isReloadBlocked()).toBe(false);
    const releaseBroken = registerReloadBlocker(() => { throw new Error('unmounted'); });
    expect(isReloadBlocked()).toBe(true);
    releaseBroken();
  });
});
