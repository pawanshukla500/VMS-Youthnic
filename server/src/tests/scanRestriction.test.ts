import { beforeEach, describe, expect, it } from 'vitest';
import {
  decideScanBlock, findScanBlock, refuseUpload, resetScanBlockCache,
  SCAN_BLOCK_GRACE_HOURS, SCAN_BLOCK_MESSAGE, type Queryable, type ShipmentNames,
} from '../scanRestriction';

const order = (channelName: string, marketplace = channelName.split(' - ')[1]): ShipmentNames => ({
  tracking_id: 'SF1234567890', marketplace, channel_marketplace: marketplace, channel_name: channelName,
});

const ORG = 'c8c7089c-40b5-4eeb-a596-976bde1c2073';
const SINCE = Date.parse('2026-12-22T00:00:00Z');

function db(rows: ShipmentNames[] = [], saved = false): Queryable & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    async query(text: string, values: unknown[] = []) {
      calls.push(values);
      if (text.includes('app_rules')) return { rows: [{ active_since: new Date(SINCE) }] };
      if (text.includes('video_assets')) return { rows: saved ? [{}] : [] };
      return { rows };
    },
  };
}

beforeEach(() => resetScanBlockCache());

describe('marketplace scan restriction', () => {
  it.each([
    ['ETHNIC JUNCTION - Flipkart', 'Flipkart', 'ETHNIC JUNCTION'],
    ['ETHNIC JUNCTION - Myntra Youthnic', 'Myntra', 'ETHNIC JUNCTION'],
    ['VB EXPORT - Myntra PPMP', 'Myntra', 'VB EXPORT'],
  ])('refuses %s', async (channel, marketplace, account) => {
    const found = await findScanBlock(db([order(channel)]), ORG, { codes: ['SF1234567890'] });
    expect(found).toEqual({ code: 'scan_blocked', marketplace, account, message: SCAN_BLOCK_MESSAGE });
    expect(found!.message).toBe('Scanning Not Allowed: Flipkart and Myntra (EJ & VB) orders must be scanned using the Flipkart VMS application.');
  });

  it.each(['ETHNIC JUNCTION - Amazon', 'VB EXPORT - Meesho', 'VB EXPORT - Ajio Api', 'Youthnic - Shopify'])(
    'lets %s through', async (channel) => {
      expect(await findScanBlock(db([order(channel)]), ORG, { codes: ['SF1234567890'] })).toBeNull();
    });

  it('knows an uncopied parcel by the shape of its barcode', async () => {
    for (const code of ['FMPP1234567890', 'fmpc0001234567', 'MYSC123456789', 'MYEP987654321', 'OD123456789012345678']) {
      expect(await findScanBlock(db(), ORG, { codes: [code] }), code).not.toBeNull();
    }
    for (const code of ['SF1234567890', '408-1234567-1234567', '1490812345678', 'FN0000000001']) {
      expect(await findScanBlock(db(), ORG, { codes: [code] }), code).toBeNull();
    }
  });

  it('trusts the order over the shape, and a claim only to refuse', () => {
    expect(decideScanBlock(['FMPP1234567890'], [{ marketplace: 'Amazon' }])).toBeNull();
    expect(decideScanBlock(['SF1234567890'], [{ marketplace: 'Ajio' }], 'ETHNIC JUNCTION - Flipkart')?.marketplace).toBe('Flipkart');
    expect(decideScanBlock(['SF1'], [{ marketplace: 'Amazon' }, { marketplace: 'Flipkart' }])?.marketplace).toBe('Flipkart');
    // Claiming another marketplace does not open the door.
    expect(decideScanBlock(['FMPP1234567890'], [], 'Amazon')).not.toBeNull();
  });

  it('looks codes up in capitals and ignores UNKNOWN', async () => {
    const fake = db();
    await findScanBlock(fake, ORG, { codes: [' sf12 ', 'UNKNOWN', null, 'SF12'] });
    expect(fake.calls[0]).toEqual([ORG, ['SF12']]);
  });

  it('refuses an incomplete scan only when every shipment it could be is refused', async () => {
    const rows = [{ ...order('VB EXPORT - Myntra PPMP'), tracking_id: 'MYSC000111' }, { ...order('ETHNIC JUNCTION - Flipkart'), tracking_id: 'FMPP000111' }];
    const input = { codes: ['000111'], candidates: ['MYSC000111', 'FMPP000111'] };
    expect(await findScanBlock(db(rows), ORG, input)).not.toBeNull();
    const mixed = [rows[0], { ...order('ETHNIC JUNCTION - Amazon'), tracking_id: 'FMPP000111' }];
    expect(await findScanBlock(db(mixed), ORG, input)).toBeNull();
  });

  it('keeps deciding from what it holds when the copy cannot be read', async () => {
    const broken: Queryable = { query: async () => { throw new Error('down'); } };
    expect(await findScanBlock(broken, ORG, { codes: ['FMPP1234567890'] })).not.toBeNull();
    expect(await findScanBlock(broken, ORG, { codes: ['SF1234567890'] })).toBeNull();
  });
});

describe('uploads of refused parcels', () => {
  const upload = (recordedAtMs: number) => ({
    recordingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', recordedAtMs,
    scan: { codes: ['FMPP1234567890'] },
  });
  const hours = (n: number) => n * 3_600_000;

  it('refuses a video recorded after the rule started', async () => {
    expect(await refuseUpload(db(), ORG, upload(SINCE + 1000), SINCE + hours(1))).not.toBeNull();
  });

  it('takes a video that was already queued when the rule started, for a while', async () => {
    expect(await refuseUpload(db(), ORG, upload(SINCE - 1000), SINCE + hours(1))).toBeNull();
    expect(await refuseUpload(db(), ORG, upload(SINCE - 1000), SINCE + hours(SCAN_BLOCK_GRACE_HOURS + 1))).not.toBeNull();
  });

  it('refuses a Flipkart order id sent without a tracking id', async () => {
    const fake = db();
    const found = await refuseUpload(fake, ORG, {
      ...upload(SINCE + 1000), scan: { codes: ['UNKNOWN', 'OD123456789012345678'] },
    }, SINCE + hours(1));
    expect(found?.marketplace).toBe('Flipkart');
  });

  it('asks the queue for rows the server saw before the rule, by its own clock', async () => {
    const fake = db();
    await refuseUpload(fake, ORG, upload(SINCE + 1000), SINCE + hours(500));
    expect(fake.calls.at(-1)).toEqual([ORG, expect.any(String), new Date(SINCE)]);
  });

  it('counts the channel marketplace as naming another, and ignores a placeholder', () => {
    const named = { tracking_id: 'FMPP1234567890', marketplace: null, channel_marketplace: 'Amazon' };
    expect(decideScanBlock(['FMPP1234567890'], [named])).toBeNull();
    const placeholder = { tracking_id: 'FMPP1234567890', marketplace: 'Unassigned' };
    expect(decideScanBlock(['FMPP1234567890'], [placeholder])?.marketplace).toBe('Flipkart');
  });

  it('never pairs one marketplace with another one\'s account', () => {
    const rows = [order('ETHNIC JUNCTION - Flipkart'), order('VB EXPORT - Myntra PPMP')];
    expect(decideScanBlock(['SF1234567890'], rows)).toMatchObject({ marketplace: 'Flipkart', account: 'ETHNIC JUNCTION' });
  });

  it('takes the re-send of a video that is already saved', async () => {
    expect(await refuseUpload(db([], true), ORG, upload(SINCE + 1000), SINCE + hours(500))).toBeNull();
  });

  it('does not ask anything more about other marketplaces', async () => {
    const fake = db([order('ETHNIC JUNCTION - Amazon')]);
    expect(await refuseUpload(fake, ORG, { ...upload(SINCE + 1000), scan: { codes: ['SF1234567890'] } })).toBeNull();
    expect(fake.calls).toHaveLength(1);
  });
});
