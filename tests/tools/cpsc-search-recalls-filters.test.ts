/** Verify the recall search criteria through the tool contract and the real CPSC request builder. */

import { z } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cpscSearchRecalls } from '@/mcp-server/tools/definitions/cpsc-search-recalls.tool.js';
import { initCpscRecallService } from '@/services/cpsc-recall/cpsc-recall-service.js';
import type { RawRecall } from '@/services/cpsc-recall/types.js';

function recall(recallNumber: string, fields: Partial<RawRecall> = {}): RawRecall {
  return {
    RecallID: Number(recallNumber),
    RecallNumber: recallNumber,
    RecallDate: '2026-10-10T00:00:00',
    LastPublishDate: '2026-10-11T00:00:00',
    Title: 'Product recalled',
    Description: null,
    URL: 'https://www.cpsc.gov/Recalls/2026/toys',
    ConsumerContact: null,
    SoldAtLabel: null,
    Products: [],
    Inconjunctions: [],
    Images: [],
    Injuries: [],
    Manufacturers: [],
    Retailers: [],
    Importers: [],
    Distributors: [],
    ManufacturerCountries: [],
    ProductUPCs: [],
    Hazards: [],
    Remedies: [],
    RemedyOptions: [],
    ...fields,
  };
}

describe('classified remedy, barcode, and incident searches', () => {
  const fetchCpsc = vi.fn<typeof fetch>();
  const markdown = new MarkdownIt('commonmark');

  beforeEach(() => {
    fetchCpsc.mockReset();
    vi.stubGlobal('fetch', fetchCpsc);
    initCpscRecallService();
  });

  afterEach(() => vi.unstubAllGlobals());

  async function search(input: Record<string, unknown>, ...rows: RawRecall[]) {
    fetchCpsc.mockResolvedValueOnce(Response.json(rows));
    const result = await runToolContract(cpscSearchRecalls, input as never);
    const text = (result.content ?? [])
      .map((block) => ('text' in block ? block.text : ''))
      .join('\n');
    return { ...result, text, html: markdown.render(text) };
  }

  function query() {
    return new URL(String(fetchCpsc.mock.lastCall?.[0])).searchParams;
  }

  it('advertises remedy choices and the UPC pattern and includes incidents in the output schema', () => {
    expect(z.toJSONSchema(cpscSearchRecalls.input, { io: 'input' })).toMatchObject({
      properties: {
        remedy_option: {
          enum: [
            'Refund',
            'Repair',
            'Replace',
            'New Instructions',
            'Dispose',
            'Label',
            'No Remedy Available',
            'Inspect',
          ],
        },
        upc: { pattern: '^(?:[0-9][ -]?){5,13}[0-9]$' },
        injury_search: { type: 'string' },
      },
    });
    expect(z.toJSONSchema(cpscSearchRecalls.output)).toMatchObject({
      properties: { recalls: { items: { properties: { injuries: { type: 'string' } } } } },
    });
  });

  it('keeps the legacy remedy criterion bound to instructions, not classification', async () => {
    const disposal = recall('27042', {
      Remedies: [{ Name: 'Send a disposal photo.' }],
      RemedyOptions: [{ Option: 'Refund' }],
    });
    const textRefund = recall('27043', { Remedies: [{ Name: 'Ask for a refund.' }] });

    const result = await search({ remedy: 'refund' }, disposal, textRefund);

    expect(result.structuredContent).toMatchObject({
      total_found: 1,
      recalls: [{ recall_number: '27043' }],
    });
    expect(query().get('Remedy')).toBe('refund');
    expect(query().has('RemedyOption')).toBe(false);
  });

  it.each(['Refund', ' refund '])(
    'matches classified %j before counting and paging',
    async (option) => {
      const result = await search(
        { remedy_option: option, date_start: '2026-10-01', offset: 1 },
        recall('27021', { RemedyOptions: [{ Option: 'Refund' }, { Option: 'Replace' }] }),
        recall('27041', { RemedyOptions: [{ Option: 'Refund instructions' }] }),
        recall('27042', {
          Remedies: [{ Name: 'Send a disposal photo.' }],
          RemedyOptions: [{ Option: 'Refund' }],
        }),
      );

      expect(Object.fromEntries(query())).toEqual({
        format: 'json',
        RecallDateStart: '2026-10-01',
        RemedyOption: 'Refund',
      });
      expect(result.structuredContent).toMatchObject({
        total_found: 2,
        effectiveQuery: 'remedy_option="Refund" AND date_start=2026-10-01',
        recalls: [{ recall_number: '27042', remedy_options: ['Refund'] }],
      });
      expect(result.html).toContain('[27042]');
    },
  );

  it('keeps multiple source remedy classifications and matches any exact option', async () => {
    const result = await search(
      { remedy_option: 'Replace' },
      recall('27021', { RemedyOptions: [{ Option: 'Refund' }, { Option: 'Replace' }] }),
    );
    expect(result.structuredContent).toMatchObject({
      total_found: 1,
      recalls: [{ recall_number: '27021', remedy_options: ['Refund', 'Replace'] }],
    });
    expect(result.html).toContain('Refund, Replace');
  });

  it('rejects an unknown remedy option while blank alone triggers missing_criteria', async () => {
    const invalid = await search({ remedy_option: 'Rebate' });
    expect(invalid.structuredContent).toMatchObject({ error: { code: -32602 } });
    expect(invalid.text).toContain('No Remedy Available');
    const blank = await search({ remedy_option: ' ' });
    expect(blank.structuredContent).toMatchObject({
      error: { data: { reason: 'missing_criteria' } },
    });
    expect(blank.text).toContain('remedy_option');
    expect(fetchCpsc).not.toHaveBeenCalled();
  });

  it('explains classification coverage when a prose option is the only candidate', async () => {
    const result = await search(
      { remedy_option: 'Repair' },
      recall('25326', {
        RemedyOptions: [{ Option: 'A certified technician will install the repair.' }],
      }),
    );
    expect(result.structuredContent).toMatchObject({
      total_found: 0,
      notice: expect.stringContaining('unclassified'),
    });
    expect(result.html).toContain('unclassified');
  });

  it.each([
    ['812355036227', '26536'],
    ['036227', '26536'],
    ['0-82294-319754', '03051'],
    ['082294319754', '03051'],
    ['0 82294 319754', '03051'],
    ['319754', '03051'],
    ['810002862779', '27069'],
    ['266045', '07114'],
  ])('matches UPC candidate %j on %s', async (upc, recallNumber) => {
    const result = await search(
      { upc },
      recall('26536', { ProductUPCs: [{ UPC: '812355036227' }] }),
      recall('03051', { Description: 'UPC numbers 0-82294-319754 (white).' }),
      recall('27069', { Description: 'Model number GTF7530 and UPC Code 810002862779.' }),
      recall('07114', { ProductUPCs: [{ UPC: '1524100121266045' }] }),
      recall('26801', { ProductUPCs: [{ UPC: '812355136227' }] }),
    );
    expect(Object.fromEntries(query())).toEqual({ format: 'json', RecallDateStart: '1970-01-01' });
    expect(result.structuredContent).toMatchObject({
      total_found: 1,
      effectiveQuery: `upc=${JSON.stringify(upc)}`,
      recalls: [{ recall_number: recallNumber }],
    });
    expect(result.html).toContain(`[${recallNumber}]`);
    expect(result.html).toContain('confirm');
  });

  it.each([
    ['0 82294 31975 4', '082294319754'],
    ['0 82294-31975 4', '082294319754'],
    ['0-82294 31975-4', '082294319754'],
    ['UPC: 035011 937052', '035011937052'],
    ['UPC #035011 937052', '035011937052'],
    ['0 82294 31975 4', '319754'],
    ['0 82294 319754', '082294319754'],
    ['UPC #0 4038801113 7', '040388011137'],
    ['072000 72970 0', '072000729700'],
    ['UPC 61526 09253', '6152609253'],
    ['UPC number 3 086120 600020', '3086120600020'],
    ['UPC code number "084036 102204"', '084036102204'],
    ['84931848528', '084931848528'],
    ['1524100121266045', '266045'],
  ])('keeps formatted or padded %j searchable by %s', async (Description, upc) => {
    const result = await search({ upc }, recall('12345', { Description }));
    expect(result.structuredContent).toMatchObject({ total_found: 1 });
    expect(result.html).toContain('[12345]');
  });

  it.each([
    ['24002', '8683363414008'],
    ['24002', '8683363414367'],
    ['24002', '8683363414176'],
    ['24002', '414008'],
    ['24002', '08683363414008'],
    ['20110', '084931848528'],
    ['20110', '084931845725'],
    ['26227', '850022858529'],
    ['25170', '849398065655'],
    ['01111', '074590875416'],
    ['02550', '011501'],
    ['02097', '81010001'],
    ['01199', '731015044719'],
    ['16163', '9420015754155'],
    ['14198', '942001574004'],
    ['13157', '035011937052'],
    ['10343', '076501222733'],
    ['12125', '733132417926'],
    ['12125', '32445066'],
    ['07239', '698567910681'],
    ['07239', '698567910742'],
    ['08097', '769662308021'],
    ['13259', '24245159'],
    ['11302', '046677137076'],
    ['07231', '77704403301'],
  ])('finds %s by %s from description alone', async (number, upc) => {
    const result = await search(
      { upc },
      recall('24002', { Description: '8683363414008 8683363414367 8683363414176' }),
      recall('20110', { Description: '084931848528 084931845725', ProductUPCs: [] }),
      recall('26227', { Description: '850022858529 70024' }),
      recall('25170', { Description: '115 8-49398-06565-5 4' }),
      recall('01111', { Description: '0-74590- 87541-6' }),
      recall('02550', { Description: '011501- 092101' }),
      recall('02097', { Description: '81010001- 81119999' }),
      recall('01199', { Description: '7-31015-04471- 9' }),
      recall('16163', { Description: 'Black 9 420015754 155 DASH_V5_5' }),
      recall('14198', { Description: 'UPC "9 420015 7 4004"' }),
      recall('13157', { Description: 'UPC code 035011 937052' }),
      recall('10343', { Description: '(orange) UPC 076501 222733,' }),
      recall('12125', { Description: '7331324 17926 7331324 45066 7331324 45202' }),
      recall('07239', { Description: '91068 91074 6 98567 91068 1 6 98567 91074 2' }),
      recall('08097', { Description: '769662 30802 1 05/2006' }),
      recall('13259', { Description: 'UPC number 2424 5159.' }),
      recall('11302', { Description: '46677 13 7076 and 46677 15 0419' }),
      recall('07231', { Description: 'UPC number 7 7704 40330 1' }),
    );
    expect(result.structuredContent).toMatchObject({
      total_found: 1,
      recalls: [{ recall_number: number, upcs: [] }],
      notice: expect.stringContaining('confirm'),
    });
    expect(result.html).toContain(`[${number}]`);
    expect(result.html).toContain('confirm');
  });

  it.each([
    ['8683363414008 8683363414367 8683363414176', '78683363414176'],
    ['8683363414008 8683363414367', '0414008'],
    ['123456 789012', '123456789012'],
    ['011501- 092101', '011501092101'],
    ['81010001- 81119999', '181119999'],
    ['1234567 8901234', '12345678901234'],
    ['0 82294 31975 4', '8229431975'],
    ['0 82294-31975 4', '8229431975'],
    ['UPC: 035011 937052', '035011'],
    ['UPCs: 035011 937052', '035011937052'],
    ['0-82294-319754', '8229431975'],
    ['0 4038801113 7', '4038801113'],
    ['UPC number 3 086120 600020', '3086120'],
    ['12345 54321 123456', '54321123456'],
    ['12345, 54321', '1234554321'],
    ['12345  54321', '1234554321'],
    ['7331324 17926 7331324 45066', '179267331324'],
    ['7331324 17926 7331324 45066', '7331324'],
    ['UPC code 035011 937052', '035011'],
    ['9 420015754 155', '420015754'],
    ['9 420015 7 4004', '420015'],
    ['850022858529 70024', '970024'],
  ])('rejects joins and interior matches in %j for %s', async (Description, upc) => {
    const result = await search({ upc }, recall('12345', { Description }));
    expect(result.structuredContent).toMatchObject({ total_found: 0, recalls: [] });
    expect(result.html).toContain('brand and product');
  });

  it('counts adjacent code matches before applying the page cap and offset', async () => {
    const rows = Array.from({ length: 501 }, (_, i) =>
      recall(String(10000 + i), { Description: '123456 789012' }),
    );
    const page = await search({ upc: '123456', limit: 501 }, ...rows);
    expect(page.structuredContent).toMatchObject({
      total_found: 501,
      has_more: true,
      notice: expect.stringContaining('offset 500'),
    });
    expect(page.html).toContain('[10499]');
    expect(page.html).not.toContain('[10500]');
    expect(page.html).toContain('confirm');
    const past = await search({ upc: '123456', offset: 501 }, ...rows);
    expect(past.structuredContent).toMatchObject({ total_found: 501, recalls: [] });
    expect(past.html).toContain('Offset 501 is past');
    expect(past.html).not.toContain('confirm the UPC');
  });

  it.each(['12345', 'abc', '036\t227'])(
    'rejects malformed UPC %j with a usable shape',
    async (upc) => {
      const result = await search({ upc });
      expect(result.structuredContent).toMatchObject({ error: { code: -32602 } });
      expect(result.text).toContain('6–14');
      expect(fetchCpsc).not.toHaveBeenCalled();
    },
  );

  it('does not treat an interior digit run as a suffix and explains sparse coverage', async () => {
    const result = await search(
      { upc: '355036' },
      recall('26536', { ProductUPCs: [{ UPC: '812355036227' }] }),
    );
    expect(result.structuredContent).toMatchObject({
      total_found: 0,
      notice: expect.stringContaining('brand and product'),
    });
    expect(result.html).toContain('brand and product');
  });

  it('does not interpret a one-digit quantity as a zero-padded UPC', async () => {
    const result = await search(
      { upc: '000001' },
      recall('26536', { Description: 'Only 1 product was recalled.' }),
    );
    expect(result.structuredContent).toMatchObject({ total_found: 0, recalls: [] });
    expect(result.html).toContain('brand and product');
  });

  it('matches every injury word across incident entries and preserves reported denials', async () => {
    const shared = [
      recall('10051', { Injuries: [{ Name: 'The death of a girl.' }] }),
      recall('14161', {
        Injuries: [{ Name: 'An infant was involved.' }, { Name: 'A death was reported.' }],
      }),
      recall('20713', {
        Injuries: [{ Name: 'No collisions, crashes, injuries or deaths have been reported.' }],
      }),
      recall('25000', { Title: 'Death of infant', Injuries: [] }),
    ];
    const result = await search({ injury_search: 'death infant' }, ...shared);
    expect(query().get('Injury')).toBe('infant');
    expect(result.structuredContent).toMatchObject({
      total_found: 1,
      effectiveQuery: 'injury_search="death infant"',
      recalls: [
        { recall_number: '14161', injuries: 'An infant was involved. A death was reported.' },
      ],
    });
    expect(result.html).toContain('An infant was involved. A death was reported.');
    const withDenial = await search({ injury_search: 'death' }, ...shared);
    expect(withDenial.structuredContent).toMatchObject({ total_found: 3 });
    expect(withDenial.html).toContain(
      'No collisions, crashes, injuries or deaths have been reported.',
    );
  });

  it('combines every new criterion before offset and preserves exhausted-page guidance', async () => {
    const result = await search(
      { injury_search: 'death _', remedy_option: 'Refund', upc: '036227', offset: 1 },
      recall('27041', {
        Injuries: [{ Name: 'A death _ was reported.' }],
        ProductUPCs: [{ UPC: '812355036227' }],
        RemedyOptions: [{ Option: 'Repair' }],
      }),
      recall('27042', {
        Injuries: [{ Name: 'A death _ was reported.' }],
        ProductUPCs: [{ UPC: '812355036227' }],
        RemedyOptions: [{ Option: 'Refund' }],
      }),
      recall('27043', {
        Injuries: [{ Name: 'A death was reported.' }],
        ProductUPCs: [{ UPC: '812355036227' }],
        RemedyOptions: [{ Option: 'Refund' }],
      }),
      recall('27044', {
        Injuries: [{ Name: 'A death _ was reported.' }],
        ProductUPCs: [{ UPC: '812355136227' }],
        RemedyOptions: [{ Option: 'Refund' }],
      }),
    );
    expect(query().get('Injury')).toBe('death');
    expect(result.structuredContent).toMatchObject({
      total_found: 1,
      recalls: [],
      has_more: false,
      notice: expect.stringContaining('Offset 1 is past'),
    });
    expect(result.html).toContain('Offset 1 is past');
  });

  it('explains missing narratives and leaves an unreported narrative empty on other searches', async () => {
    const result = await search({ injury_search: 'death' }, recall('25000'));
    expect(result.structuredContent).toMatchObject({
      total_found: 0,
      notice: expect.stringContaining('incident narrative'),
    });
    expect(result.html).toContain('incident narrative');
    const broad = await search({ date_start: '2026-10-01' }, recall('25000'));
    expect(broad.structuredContent).toMatchObject({ recalls: [{ injuries: '' }] });
  });
});
