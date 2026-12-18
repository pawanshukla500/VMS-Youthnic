import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';

describe('patched ExcelJS ZIP reader compatibility', () => {
  it('loads an exported import/report workbook with the patched unzipper', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Orders');
    sheet.addRow(['Tracking ID', 'Order ID', 'Marketplace']);
    sheet.addRow(['SF4729054594FPL', 'FN6042808575', 'Ajio']);
    const bytes = await workbook.xlsx.writeBuffer();
    const imported = new ExcelJS.Workbook();
    await imported.xlsx.load(bytes);
    expect(imported.getWorksheet('Orders')!.getRow(2).values).toEqual([
      undefined, 'SF4729054594FPL', 'FN6042808575', 'Ajio',
    ]);
  });
});
