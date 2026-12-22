import { describe, expect, it, vi } from 'vitest';
import { attachMarketplaceSkus, pickMarketplaceSku, type ListingSkuRow } from '../marketplaceSku';

const row = (sku_name: string, marketplace: string, extra: Partial<ListingSkuRow> = {}): ListingSkuRow => ({
  sku_name,
  sku_key: sku_name.toUpperCase(),
  match_key: sku_name.toUpperCase().replace(/_AI\d*(?=_|$)/g, ''),
  oms_sku_id: null,
  marketplace,
  channel_name: null,
  ...extra,
});

const meesho = { marketplace: 'Meesho', channelName: 'Tulip Prints - Meesho' };

describe('pickMarketplaceSku', () => {
  it('uses the listing of the channel the order came from', () => {
    const listings = [
      row('T86-RED_XL_AI1', 'Meesho', { channel_name: 'Tulip Prints - Meesho' }),
      row('T86-RED_XL_AI2', 'Meesho', { channel_name: 'Other Shop - Meesho' }),
      row('T86-RED_XL', 'Ajio'),
    ];
    expect(pickMarketplaceSku('T86-Red_XL', listings, meesho)).toBe('T86-RED_XL_AI1');
  });

  it('falls back to the marketplace when the channel is unknown', () => {
    const listings = [row('T86-RED_XL_AI1', 'Meesho'), row('T86-RED_XL', 'Ajio')];
    expect(pickMarketplaceSku('T86-RED_XL', listings, { marketplace: 'Meesho', channelName: null })).toBe('T86-RED_XL_AI1');
  });

  it('follows the OMS SKU id to a differently named listing', () => {
    const listings = [
      row('T86-RED_XXL', 'Amazon', { oms_sku_id: '77' }),
      row('ZX-99-2XL', 'Meesho', { oms_sku_id: '77' }),
    ];
    expect(pickMarketplaceSku('T86-RED_XXL', listings, meesho)).toBe('ZX-99-2XL');
  });

  it('shows every alias instead of guessing one', () => {
    const listings = [row('A_S_AI2', 'Meesho'), row('A_S_AI1', 'Meesho')];
    expect(pickMarketplaceSku('A_S', listings, meesho)).toBe('A_S_AI1, A_S_AI2');
  });

  it('says nothing when the marketplace has no listing or is unknown', () => {
    const listings = [row('A_S', 'Ajio')];
    expect(pickMarketplaceSku('A_S', listings, meesho)).toBeNull();
    expect(pickMarketplaceSku('A_S', listings, { marketplace: null, channelName: null })).toBeNull();
    expect(pickMarketplaceSku('UNKNOWN', listings, { marketplace: 'Ajio', channelName: null })).toBeNull();
  });
});

describe('attachMarketplaceSkus', () => {
  it('queries once for the organization and annotates each line', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [row('A_S_AI1', 'Meesho')] });
    const items = await attachMarketplaceSkus({ query }, 'org-1', meesho, [{ sku: 'a_s' }, { sku: 'B' }]);
    expect(items).toEqual([{ sku: 'a_s', marketplaceSku: 'A_S_AI1' }, { sku: 'B', marketplaceSku: null }]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1][0]).toBe('org-1');
  });

  it('does not query without a usable SKU', async () => {
    const query = vi.fn();
    expect(await attachMarketplaceSkus({ query }, 'org-1', meesho, [{ sku: null }])).toEqual([{ sku: null, marketplaceSku: null }]);
    expect(query).not.toHaveBeenCalled();
  });
});
