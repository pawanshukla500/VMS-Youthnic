// Marketplace (channel) SKU for the packing station. Order lines carry only the
// master SKU, so the channel SKU is read from the OMSGuru listings already
// copied nightly, limited to the channel / marketplace the order came from.
import { marketplaceFromChannelLabel } from './forwardScan/mappers';
import { normalizeSkuKey } from './omsguru/mappers';
import { listingMatchKey } from './omsguru/skuImages';

export interface ListingSkuRow {
  sku_name: string;
  sku_key: string;
  match_key: string;
  oms_sku_id: string | null;
  marketplace: string | null;
  channel_name: string | null;
}

export interface OrderChannel {
  marketplace: string | null;
  channelName: string | null;
}

const MAX_NAMES = 3;

const same = (a: string | null, b: string | null) => Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());

// Several names mean the order could be any of them (aliases of one master SKU
// on one channel); they are all shown rather than guessing one.
export function pickMarketplaceSku(masterSku: unknown, listings: ListingSkuRow[], order: OrderChannel): string | null {
  const key = normalizeSkuKey(masterSku);
  if (!key || key === 'UNKNOWN') return null;
  const matchKey = listingMatchKey(key);
  const marketplace = marketplaceFromChannelLabel(order.marketplace);

  let pool = listings.filter((row) => same(row.channel_name, order.channelName));
  if (pool.length === 0) pool = listings.filter((row) => same(marketplaceFromChannelLabel(row.marketplace), marketplace));
  if (pool.length === 0) return null;

  const linkedIds = new Set(
    listings.filter((row) => row.sku_key === key || row.match_key === matchKey).map((row) => row.oms_sku_id).filter(Boolean),
  );
  const tiers = [
    pool.filter((row) => row.sku_key === key),
    pool.filter((row) => row.match_key === matchKey),
    pool.filter((row) => row.oms_sku_id !== null && linkedIds.has(row.oms_sku_id)),
  ];
  const best = tiers.find((rows) => rows.length > 0);
  if (!best) return null;
  return [...new Set(best.map((row) => row.sku_name))].sort().slice(0, MAX_NAMES).join(', ');
}

export const LISTING_SKU_SQL = `
  WITH direct AS (
    SELECT channel_id, listing_row_id, oms_sku_id FROM omsguru_listings
    WHERE organization_id = $1 AND (sku_key = ANY($2::text[]) OR match_key = ANY($3::text[]))
    LIMIT 500
  )
  SELECT l.sku_name, l.sku_key, l.match_key, l.oms_sku_id, l.marketplace, s.channel_name
  FROM omsguru_listings l
  LEFT JOIN omsguru_listing_sync_state s
    ON s.organization_id = l.organization_id AND s.channel_id = l.channel_id
  WHERE l.organization_id = $1
    AND (
      (l.channel_id, l.listing_row_id) IN (SELECT channel_id, listing_row_id FROM direct)
      OR l.oms_sku_id IN (SELECT oms_sku_id FROM direct WHERE oms_sku_id IS NOT NULL)
    )
  LIMIT 1000`;

export async function attachMarketplaceSkus<T extends { sku?: unknown }>(
  db: { query: (sql: string, params: unknown[]) => Promise<{ rows: any[] }> },
  organizationId: string,
  order: OrderChannel,
  items: T[],
): Promise<Array<T & { marketplaceSku: string | null }>> {
  const keys = [...new Set(items.map((item) => normalizeSkuKey(item.sku)).filter((key) => key && key !== 'UNKNOWN'))];
  const rows: ListingSkuRow[] = keys.length === 0
    ? []
    : (await db.query(LISTING_SKU_SQL, [organizationId, keys, [...new Set(keys.map(listingMatchKey))]])).rows;
  return items.map((item) => ({ ...item, marketplaceSku: pickMarketplaceSku(item.sku, rows, order) }));
}
