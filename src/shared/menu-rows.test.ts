import { describe, expect, it } from 'vitest';
import { readFirstSheet, writeSheet } from '../core/xlsx.ts';
import { checkRows, cleanPrice, guessMapping, parseList, readCells, rowsFromTable, rowsToCsv, type DraftRow } from './menu-rows.ts';
import { planImport } from '../services/menu-import.ts';

const row = (o: Partial<DraftRow>): DraftRow => ({ category: 'Mains', item: 'Dal', variant: '', price: '200', gst_rate: '5', addons: '', ...o });

describe('fast menu import: reading sources', () => {
  it('guesses columns from common header names', () => {
    expect(guessMapping(['Item Name', 'Rate', 'Tax %', 'Section'])).toEqual({ category: 3, item: 0, variant: null, price: 1, gst_rate: 2, addons: null });
    expect(guessMapping(['Category', 'Dish', 'Size', 'Price (Rs)', 'GST', 'Extras'])).toEqual({ category: 0, item: 1, variant: 2, price: 3, gst_rate: 4, addons: 5 });
    expect(guessMapping(['Foo', 'Bar']).item).toBeNull();
  });

  it('reads tab-separated cells pasted from a spreadsheet and maps them', () => {
    const cells = readCells('Item Name\tRate\tCategory\nPaneer Tikka\t₹1,250\tStarters\n\t\t\nMasala Chai\t30\tBeverages\n');
    expect(cells).toHaveLength(4);
    const rows = rowsFromTable(cells, guessMapping(cells[0]));
    expect(rows.map((r) => [r.category, r.item, r.price])).toEqual([['Starters', 'Paneer Tikka', '₹1,250'], ['Beverages', 'Masala Chai', '30']]);
    expect(cleanPrice('₹1,250')).toBe('1250');
    expect(cleanPrice('Rs. 250/-')).toBe('250');
  });

  it('reads a food-app style list: headings, prices, Half/Full variants', () => {
    const rows = parseList(`Starters
Paneer Butter Masala ₹280
• Hara Bhara Kabab - Rs 210
Dal Makhani (Half ₹150 / Full ₹260)

Beverages:
Lassi (Sweet/Salted) 60/55
Fresh Lime Soda 80.50
Chef's special of the day 2`);
    expect(rows.map((r) => [r.category, r.item, r.variant, r.price])).toEqual([
      ['Starters', 'Paneer Butter Masala', '', '280'],
      ['Starters', 'Hara Bhara Kabab', '', '210'],
      ['Starters', 'Dal Makhani', 'Half', '150'],
      ['Starters', 'Dal Makhani', 'Full', '260'],
      ['Beverages', 'Lassi', 'Sweet', '60'],
      ['Beverages', 'Lassi', 'Salted', '55'],
      ['Beverages', 'Fresh Lime Soda', '', '80.50'],
      ['Beverages', "Chef's special of the day", '', '2'],
    ]);
    expect(parseList('Masala Dosa ₹120')[0].category).toBe('Menu');
    // A heading may hold digits; a last line without a price is an item to price, not a heading.
    expect(parseList('Combo 2 Meals\nThali ₹250\nPapad').map((r) => [r.category, r.item, r.price])).toEqual([['Combo 2 Meals', 'Thali', '250'], ['Combo 2 Meals', 'Papad', '']]);
  });

  it('reads the first sheet of an .xlsx file, and writes the sample file', () => {
    const buf = writeSheet('Menu', [['Item', 'Price', 'Category'], ['Paneer & Peas <Special>', '250', 'Mains'], ['Chai', '30.5', 'Drinks']]);
    expect(readFirstSheet(buf)).toEqual([['Item', 'Price', 'Category'], ['Paneer & Peas <Special>', '250', 'Mains'], ['Chai', '30.5', 'Drinks']]);
    expect(() => readFirstSheet(Buffer.from('not a zip at all, just some text that is long enough'))).toThrow('This is not an Excel (.xlsx) file.');
  });
});

describe('fast menu import: review checks', () => {
  it('flags duplicates, zero and huge prices, missing variant prices and unknown GST; fills missing GST in amber', () => {
    const { rows, errors, warnings } = checkRows([
      row({ item: 'Dal', price: '200' }),
      row({ item: 'DAL', price: '210' }),
      row({ item: 'Rice', price: '0' }),
      row({ item: 'Thali', price: '150000' }),
      row({ item: 'Naan', variant: 'Butter', price: '' }),
      row({ item: 'Kulcha', gst_rate: '7' }),
      row({ item: 'Roti', gst_rate: '' }),
    ]);
    const text = (i: number) => rows[i].issues.map((x) => `${x.level}:${x.text}`);
    expect(text(1)).toEqual(['error:Same as row 1. Remove one or change the name.']);
    expect(text(2)).toEqual(['error:Price is 0. Type the real price.']);
    expect(text(3)).toEqual(['error:Price is above ₹1,00,000. Check it.']);
    expect(text(4)).toEqual(['error:Add a price for Butter.']);
    expect(text(5)).toEqual(['error:GST must be 0, 5, 12 or 18.']);
    expect(text(6)).toEqual(['warn:GST filled in as 5%. Check it.']);
    expect(rows[6].gst_rate).toBe('5');
    expect(errors).toBe(5);
    expect(warnings).toBe(1);
  });

  it('warns when a price is 10 times the category usual (likely a typo) and uses the category GST', () => {
    const { rows } = checkRows([
      row({ item: 'A', price: '200', gst_rate: '18' }), row({ item: 'B', price: '220', gst_rate: '18' }), row({ item: 'C', price: '2400', gst_rate: '' }),
    ]);
    expect(rows[2].issues.map((x) => x.text)).toEqual(['Much higher than other items in Mains (usual ₹220). Check for a typo.', 'GST filled in as 18%. Check it.']);
  });

  it('checked rows become the import CSV the existing import accepts', () => {
    const { rows } = checkRows(parseList('Snacks\nSamosa, 2 pcs ₹40\nDal Makhani (Half ₹150 / Full ₹260)'));
    const plan = planImport(rowsToCsv(rows));
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.items.map((i) => [i.name, i.pricePaise, i.variants.length])).toEqual([['Samosa, 2 pcs', 4000, 0], ['Dal Makhani', 15000, 2]]);
  });
});
