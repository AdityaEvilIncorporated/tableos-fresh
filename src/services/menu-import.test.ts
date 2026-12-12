import { describe, expect, it } from 'vitest';
import { parseCsv } from '../core/csv.ts';
import { TOO_LARGE, parseAddons, planImport, rupeesToPaise } from './menu-import.ts';

const H = 'category,item,variant,price,gst_rate,addons';
const csv = (...rows: string[]) => [H, ...rows].join('\n');
const errors = (text: string) => {
  const p = planImport(text);
  return p.ok ? [] : p.errors;
};

describe('CSV reader', () => {
  it('handles quotes, doubled quotes, CRLF and a byte order mark', () => {
    expect(parseCsv('﻿a,"b, c","say ""hi"""\r\nd,,\n')).toEqual([['a', 'b, c', 'say "hi"'], ['d', '', '']]);
    expect(parseCsv('a,"line\nbreak"')).toEqual([['a', 'line\nbreak']]);
  });
});

describe('menu import plan', () => {
  it('converts rupees to paise', () => {
    expect(rupeesToPaise('250')).toBe(25000);
    expect(rupeesToPaise('250.5')).toBe(25050);
    expect(rupeesToPaise('250.50')).toBe(25050);
    expect(rupeesToPaise('0.05')).toBe(5);
    for (const bad of ['', 'abc', '-1', '1.234', '₹250', '1e3']) expect(rupeesToPaise(bad)).toBeNull();
  });

  it('parses add-ons', () => {
    expect(parseAddons('Extra butter:15; Raita:40')).toEqual([
      { name: 'Extra butter', pricePaise: 1500 },
      { name: 'Raita', pricePaise: 4000 },
    ]);
    expect(parseAddons('')).toEqual([]);
    expect(parseAddons('Butter')).toBeNull();
    expect(parseAddons('Butter:x')).toBeNull();
  });

  it('groups variant rows into one item and counts categories and items', () => {
    const p = planImport(csv('Mains,Dal Makhani,Half,180,5,', 'mains,dal makhani,Full,300,5,"Butter:20"', 'Drinks,Tea,,50,12,'));
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.categories).toEqual(['Mains', 'Drinks']);
    expect(p.items).toHaveLength(2);
    expect(p.items[0]).toMatchObject({ name: 'Dal Makhani', pricePaise: 18000, gstRate: 5, addons: [{ name: 'Butter', pricePaise: 2000 }] });
    expect(p.items[0].variants.map((v) => v.name)).toEqual(['Half', 'Full']);
  });

  it('lists every row error with the spec wording', () => {
    expect(
      errors(csv('Tmp,Good,,100,5,', 'Tmp,BadPrice,,abc,5,', 'Tmp,BadGst,,100,7,', ',NoCat,,10,5,', 'X,,,10,5,', 'X,Y,,10,5,Bad addon')),
    ).toEqual([
      'Row 3: price must be a number like 250 or 250.50.',
      'Row 4: gst_rate must be 0, 5, 12 or 18.',
      'Row 5: category is required.',
      'Row 6: item is required.',
      'Row 7: add-ons must look like Extra butter:15; Raita:40.',
    ]);
  });

  it('checks the rows of one item agree', () => {
    expect(errors(csv('Mains,Dal Makhani,Half,180,5,', 'Mains,Dal Makhani,,300,5,'))).toEqual([
      'Row 3: Dal Makhani has rows with and without a variant. Give every row a variant, or use a single row.',
    ]);
    expect(errors(csv('Mains,Dal Makhani,Half,180,5,', 'Mains,Dal Makhani,half,200,5,'))).toEqual(['Row 3: Dal Makhani already has a variant named half.']);
    expect(errors(csv('Mains,Dal Makhani,Half,180,5,', 'Mains,Dal Makhani,Full,300,12,'))).toEqual([
      'Row 3: gst_rate for Dal Makhani differs from row 2. Use one GST rate per item.',
    ]);
    expect(errors(csv('Mains,Dal Makhani,Half,180,5,"A:1"', 'Mains,Dal Makhani,Full,300,5,"B:1"'))).toEqual([
      'Row 3: add-ons for Dal Makhani differ from row 2. List the add-ons on one row.',
    ]);
    expect(errors(csv('Mains,Dal Makhani,Half,180,5,"A:1; B:2"', 'Mains,Dal Makhani,Full,300,5,"B:2;A:1"'))).toEqual([]);
  });

  it('needs the header and enforces the size limits', () => {
    expect(errors('item,price\nTea,10')).toEqual(['Row 1: the header must be category,item,variant,price,gst_rate,addons.']);
    const many = csv(...Array.from({ length: 1001 }, (_, i) => `C,Item ${i},,10,5,`));
    expect(errors(many)).toEqual([TOO_LARGE]);
    const ok = csv(...Array.from({ length: 1000 }, (_, i) => `C,Item ${i},,10,5,`));
    expect(planImport(ok).ok).toBe(true);
    expect(errors(H + '\n' + 'x'.repeat(1024 * 1024))).toEqual([TOO_LARGE]);
  });
});
