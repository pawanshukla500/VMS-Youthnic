import { describe, expect, it, vi } from 'vitest';
import { backdropClose } from '../components/ui';

// The shared modal backdrop handler used by every dialog in the app:
// a click that lands on the backdrop itself closes; a click that starts
// inside the panel (target is a child) must not.
describe('backdropClose', () => {
  it('closes when the backdrop itself is the click target', () => {
    const onClose = vi.fn();
    const backdrop = {};
    backdropClose(onClose)({ target: backdrop, currentTarget: backdrop } as any);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores clicks originating inside the panel', () => {
    const onClose = vi.fn();
    backdropClose(onClose)({ target: {}, currentTarget: {} } as any);
    expect(onClose).not.toHaveBeenCalled();
  });
});
