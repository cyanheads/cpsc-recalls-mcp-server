/**
 * @fileoverview Unit and linear-time tests for the RFC-4180 mixed-width CSV parser.
 * @module tests/services/cpsc-recall/csv-parser.test
 */

import { describe, expect, it } from 'vitest';
import { buildColumnIndex, parseCsvRows } from '@/services/cpsc-recall/csv-parser.js';

describe('parseCsvRows', () => {
  it('strips a leading UTF-8 BOM and parses quoted commas, escaped quotes, and embedded newlines', () => {
    const csv =
      '\uFEFF"Recall Number","Description","Notes"\r\n' +
      '"26-282","Weber ""Metal"" Grill,\nLine 2","ok"\r\n' +
      '25-466,Plain text,done\n';
    expect(parseCsvRows(csv)).toEqual([
      ['Recall Number', 'Description', 'Notes'],
      ['26-282', 'Weber "Metal" Grill,\nLine 2', 'ok'],
      ['25-466', 'Plain text', 'done'],
    ]);
  });

  it('preserves mixed row widths across disclaimer, recall, and report rows', () => {
    const csv = [
      'Disclaimer: CPSC does not guarantee accuracy, completeness, or adequacy.',
      'Title,Date,Summary,Recall Number,Recall URL',
      '"Recall Title",10/15/2020 ,"Summary",21-011,https://www.cpsc.gov/example',
      '20210520-001,5/20/2021 ,5/24/2021 ,6/8/2021 ,Consumer,Product',
    ].join('\r\n');
    const rows = parseCsvRows(csv);
    expect(rows.map((r) => r.length)).toEqual([3, 5, 5, 6]);
    expect(rows[3]?.[0]).toBe('20210520-001');
  });

  it('handles empty input, trailing empty fields, and unterminated quoted fields at EOF', () => {
    expect(parseCsvRows('')).toEqual([]);
    expect(parseCsvRows('a,b,\n1,2,')).toEqual([
      ['a', 'b', ''],
      ['1', '2', ''],
    ]);
    expect(parseCsvRows('"unterminated')).toEqual([['unterminated']]);
    expect(parseCsvRows('a,"unterminated ""quote')).toEqual([['a', 'unterminated "quote']]);
  });

  it('stays linear on large quoted inputs with embedded breaks', { timeout: 0 }, () => {
    const timePerCall = (input: string): number => {
      const calls = Math.max(1, Math.ceil(320_000 / input.length));
      const start = process.threadCpuUsage();
      for (let i = 0; i < calls; i++) parseCsvRows(input);
      const elapsed = process.threadCpuUsage(start);
      return (elapsed.user + elapsed.system) / 1_000 / calls;
    };
    const make = (n: number) => `"${'a,""b\r\n'.repeat(Math.floor(n / 7))}"`;
    const small = make(5_000);
    timePerCall(small);
    let minRatio = Number.POSITIVE_INFINITY;
    const large = make(320_000);
    timePerCall(large);
    for (let trial = 0; trial < 3; trial++) {
      const tSmall = timePerCall(small);
      const tLarge = timePerCall(large);
      minRatio = Math.min(minRatio, tLarge / Math.max(tSmall, 0.001));
      expect(tLarge).toBeLessThan(1_000);
    }
    expect(minRatio).toBeLessThan(256);
  });
});

describe('buildColumnIndex', () => {
  it('maps trimmed header names without prototype collisions', () => {
    const idx = buildColumnIndex([' Name ', 'constructor', 'toString', 'Name']);
    expect(idx.get('Name')).toBe(0);
    expect(idx.get('constructor')).toBe(1);
    expect(idx.get('toString')).toBe(2);
    expect(idx.get('__proto__')).toBeUndefined();
  });
});
