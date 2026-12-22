// Flipkart and Myntra (Ethnic Junction and VB Export) parcels are packed in the
// separate "Flipkart VMS" application. Their orders are still copied, listed
// and reported here; only recording a packing video for one is refused.
//
// The decision, in order:
//   1. anything that names Flipkart or Myntra (order copy, Order Imports,
//      or the client's own claim) refuses;
//   2. else anything that names another marketplace allows (data beats shape);
//   3. else the barcode's own shape decides (a label packed minutes after it
//      was made is not in the copy yet).

export const SCAN_BLOCK_CODE = 'scan_blocked';
export const SCAN_BLOCK_MESSAGE =
  'Scanning Not Allowed: Flipkart and Myntra (EJ & VB) orders must be scanned using the Flipkart VMS application.';
/** Videos recorded before the rule started may still upload for this long. */
export const SCAN_BLOCK_GRACE_HOURS = 72;

export type BlockedPlatform = 'Flipkart' | 'Myntra';

export interface ScanBlock {
  code: typeof SCAN_BLOCK_CODE;
  marketplace: BlockedPlatform;
  /** Seller account from the channel label, e.g. "VB EXPORT"; null when unknown. */
  account: string | null;
  message: string;
}

export interface ShipmentNames {
  tracking_id?: string | null;
  marketplace?: string | null;
  channel_marketplace?: string | null;
  channel_name?: string | null;
}

export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
}

export const SCAN_BLOCK_SCHEMA = `
  CREATE TABLE IF NOT EXISTS app_rules (
    name TEXT PRIMARY KEY,
    active_since TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  INSERT INTO app_rules (name) VALUES ('marketplace_scan_block') ON CONFLICT (name) DO NOTHING;
  CREATE INDEX IF NOT EXISTS idx_marketplace_orders_org_upper_order ON marketplace_orders (organization_id, upper(order_id));
  CREATE INDEX IF NOT EXISTS idx_marketplace_order_mappings_org_upper_order ON marketplace_order_mappings (organization_id, upper(order_id));
`;

const SHAPES: Array<[RegExp, BlockedPlatform]> = [
  [/^FMP[A-Z0-9]{6,}$/, 'Flipkart'], // Ekart tracking id
  [/^OD\d{18}$/, 'Flipkart'], // Flipkart order id
  [/^MY[SE][A-Z0-9]{6,}$/, 'Myntra'],
];

export function platformFromShape(code: string): BlockedPlatform | null {
  return SHAPES.find(([shape]) => shape.test(code))?.[1] ?? null;
}

function platformFromName(value: unknown): BlockedPlatform | null {
  if (typeof value !== 'string') return null;
  if (/flipkart/i.test(value)) return 'Flipkart';
  return /myntra/i.test(value) ? 'Myntra' : null;
}

function block(marketplace: BlockedPlatform, account: string | null): ScanBlock {
  return { code: SCAN_BLOCK_CODE, marketplace, account, message: SCAN_BLOCK_MESSAGE };
}

function accountFrom(channelName: unknown): string | null {
  if (typeof channelName !== 'string') return null;
  const cut = channelName.lastIndexOf(' - ');
  return cut > 0 ? channelName.slice(0, cut).trim() || null : null;
}

function isMarketplaceName(value: unknown): boolean {
  return typeof value === 'string' && !['', 'unassigned', 'unknown'].includes(value.trim().toLowerCase());
}

export function decideScanBlock(
  codes: string[],
  records: ShipmentNames[],
  claimedMarketplace?: unknown,
): ScanBlock | null {
  let platform: BlockedPlatform | null = null;
  let account: string | null = null;
  let namesAnother = false;
  for (const record of records) {
    const names = [record.marketplace, record.channel_marketplace, record.channel_name];
    const found = names.map(platformFromName).find(Boolean) ?? null;
    if (found) {
      // Marketplace and account must come from the same platform's records.
      platform = platform ?? found;
      if (found === platform) account = account ?? accountFrom(record.channel_name);
    } else if ([record.marketplace, record.channel_marketplace].some(isMarketplaceName)) {
      namesAnother = true;
    }
  }
  platform = platform ?? platformFromName(claimedMarketplace);
  if (platform) return block(platform, account);
  if (namesAnother) return null;
  const shaped = codes.map(platformFromShape).find(Boolean);
  return shaped ? block(shaped, null) : null;
}

// Four indexed lookups rather than one OR across two columns. $2 is upper case.
const LOOKUP = `
  (SELECT tracking_id, marketplace, channel_marketplace, channel_name FROM marketplace_orders
    WHERE organization_id = $1 AND tracking_id = ANY($2::text[]) LIMIT 10)
  UNION ALL
  (SELECT tracking_id, marketplace, channel_marketplace, channel_name FROM marketplace_orders
    WHERE organization_id = $1 AND upper(order_id) = ANY($2::text[]) LIMIT 10)
  UNION ALL
  (SELECT tracking_id, marketplace, NULL, NULL FROM marketplace_order_mappings
    WHERE organization_id = $1 AND tracking_id = ANY($2::text[]) LIMIT 10)
  UNION ALL
  (SELECT tracking_id, marketplace, NULL, NULL FROM marketplace_order_mappings
    WHERE organization_id = $1 AND upper(order_id) = ANY($2::text[]) LIMIT 10)`;

function upperCodes(values: Array<unknown>): string[] {
  const codes = values
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim().toUpperCase())
    .filter((value) => value !== '' && value !== 'UNKNOWN' && value.length <= 128);
  return [...new Set(codes)];
}

export interface ScanBlockInput {
  /** The barcode, plus other spellings of the same parcel (courier suffix removed, canonical id). */
  codes: Array<unknown>;
  /** Order rows the caller already loaded. */
  records?: Array<ShipmentNames | null | undefined>;
  claimedMarketplace?: unknown;
  /** Shipments an incomplete scan could be: refused when every one of them is. */
  candidates?: string[];
}

export async function findScanBlock(db: Queryable, organizationId: string, input: ScanBlockInput): Promise<ScanBlock | null> {
  const codes = upperCodes(input.codes);
  const known = (input.records ?? []).filter((record): record is ShipmentNames => Boolean(record));
  const candidates = upperCodes(input.candidates ?? []);
  let records = known;
  let candidateRows: ShipmentNames[] = [];
  try {
    const lookup = [...new Set([...codes, ...candidates])];
    const rows: ShipmentNames[] = lookup.length ? (await db.query(LOOKUP, [organizationId, lookup])).rows : [];
    candidateRows = rows.filter((row) => candidates.includes(String(row.tracking_id)));
    // A row belongs to this scan unless it was fetched only for another candidate.
    records = [...known, ...rows.filter((row) => !candidates.includes(String(row.tracking_id)) || codes.includes(String(row.tracking_id)))];
  } catch (err) {
    // The order copy cannot be read: decide from what is in hand, so packing goes on.
    console.warn('[scan-block] order lookup failed:', err instanceof Error ? err.message : err);
  }
  const direct = decideScanBlock(codes, records, input.claimedMarketplace);
  if (direct || records.length > 0 || candidates.length < 2) return direct;
  const each = candidates.map((candidate) => decideScanBlock([candidate], candidateRows.filter((row) => row.tracking_id === candidate)));
  return each.every(Boolean) ? each[0] : null;
}

let activeSince: number | null = null;

export async function scanBlockActiveSince(db: Queryable): Promise<number> {
  if (activeSince === null) {
    const res = await db.query(`SELECT active_since FROM app_rules WHERE name = 'marketplace_scan_block'`);
    const value = res.rows[0]?.active_since;
    if (!value) throw new Error('marketplace_scan_block rule is missing');
    activeSince = new Date(value).getTime();
  }
  return activeSince;
}

/** For tests: forget the cached start time. */
export function resetScanBlockCache(): void {
  activeSince = null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether an upload of this recording must be refused. Accepted all the same:
 * videos recorded before the rule started (still in a station's queue), ones the
 * server already knew as queued before it started (however long they take to
 * arrive) and re-sends of a video already saved.
 */
export async function refuseUpload(
  db: Queryable,
  organizationId: string,
  upload: { recordingId: unknown; recordedAtMs: unknown; scan: ScanBlockInput },
  now = Date.now(),
): Promise<ScanBlock | null> {
  const found = await findScanBlock(db, organizationId, upload.scan);
  if (!found) return null;
  const since = await scanBlockActiveSince(db);
  const recordedAt = Number(upload.recordedAtMs);
  if (recordedAt > 0 && recordedAt < since && now < since + SCAN_BLOCK_GRACE_HOURS * 3_600_000) return null;
  const recordingId = String(upload.recordingId ?? '');
  if (!UUID.test(recordingId)) return found;
  // queue row created_at is the server's own clock: a client cannot backdate it.
  const known = await db.query(
    `(SELECT 1 FROM video_assets
       WHERE organization_id = $1 AND id = $2::uuid AND upload_status IN ('completed', 'uploaded') LIMIT 1)
     UNION ALL
     (SELECT 1 FROM video_upload_queue_status
       WHERE organization_id = $1 AND recording_id = $2::uuid AND created_at < $3 LIMIT 1)`,
    [organizationId, recordingId, new Date(since)],
  );
  return known.rows.length > 0 ? null : found;
}

export function scanBlockedBody(found: ScanBlock) {
  return { error: found.message, code: found.code, marketplace: found.marketplace, account: found.account };
}
