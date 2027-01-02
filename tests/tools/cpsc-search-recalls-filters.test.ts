/** Verify the recall search criteria through the tool contract and the real CPSC request builder. */

import { z } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cpscSearchRecalls } from '@/mcp-server/tools/definitions/cpsc-search-recalls.tool.js';
import {
  getCpscListingService,
  type ListingRecall,
  type SafetyWarning,
} from '@/services/cpsc-recall/cpsc-listing-service.js';
import { initCpscRecallService } from '@/services/cpsc-recall/cpsc-recall-service.js';
import type { RawRecall } from '@/services/cpsc-recall/types.js';

vi.mock('@/services/cpsc-recall/cpsc-listing-service.js', async () => {
  const actual = await vi.importActual<
    typeof import('@/services/cpsc-recall/cpsc-listing-service.js')
  >('@/services/cpsc-recall/cpsc-listing-service.js');
  return {
    ...actual,
    getCpscListingService: vi.fn(),
  };
});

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
  const mockGetMissingRecallsForList = vi.fn();
  const mockGetNoRemedyOverrides = vi.fn();
  const mockGetWarningsForRecallCount = vi.fn();
  const mockGetWarnings = vi.fn();
  const markdown = new MarkdownIt('commonmark');

  beforeEach(() => {
    fetchCpsc.mockReset();
    vi.stubGlobal('fetch', fetchCpsc);
    initCpscRecallService();
    mockGetMissingRecallsForList.mockReset().mockResolvedValue({ recalls: [] });
    mockGetNoRemedyOverrides
      .mockReset()
      .mockResolvedValue({ overrides: new Map(), unavailable: false });
    mockGetWarningsForRecallCount.mockReset().mockResolvedValue({
      warnings: [],
      unavailable: false,
    });
    mockGetWarnings.mockReset().mockResolvedValue({
      warnings: [],
      crossLinksUnavailable: false,
    });
    vi.mocked(getCpscListingService).mockReturnValue({
      getMissingRecallsForList: mockGetMissingRecallsForList,
      getNoRemedyOverrides: mockGetNoRemedyOverrides,
      getWarningsForRecallCount: mockGetWarningsForRecallCount,
      getWarnings: mockGetWarnings,
    } as never);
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
    expect(query().get('Remedy')).toBe('r[eèéêë]f[uùúûü][nñ][dđ]');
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
    expect(query().get('Injury')).toBe('[iìíîïıİ][nñ]f[aàáâãäå][nñ]t');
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
    expect(query().get('Injury')).toBe('[dđ][eèéêë][aàáâãäå]th');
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

  describe('blank form-client inputs and padded UPCs (#51)', () => {
    it('treats blank upc alongside another filter as unset with no UPC notice', async () => {
      const crib = recall('27100', {
        Products: [
          {
            Name: 'Baby Crib',
            Description: '',
            Model: '',
            Type: '',
            CategoryID: '',
            NumberOfUnits: '100',
          },
        ],
      });
      const result = await search({ product_name: 'crib', upc: '' }, crib);

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        total_found: 1,
        effectiveQuery: 'product_name="crib"',
        recalls: [{ recall_number: '27100' }],
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(result.html).not.toContain('confirm the UPC');
    });

    it('rejects blank upc alone with missing_criteria before any upstream fetch', async () => {
      const result = await search({ upc: '' });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'missing_criteria' } },
      });
      expect(fetchCpsc).not.toHaveBeenCalled();
    });

    it.each([{ upc: '   ' }, { product_name: 'crib', upc: '   ' }])(
      'rejects whitespace-only upc %j with -32602 invalid_arguments',
      async (args) => {
        const result = await search(args);

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: -32602, data: { reason: 'invalid_arguments' } },
        });
        expect(fetchCpsc).not.toHaveBeenCalled();
      },
    );

    it('trims surrounding spaces on a valid padded upc and matches', async () => {
      const result = await search(
        { upc: ' 036227 ' },
        recall('26536', { ProductUPCs: [{ UPC: '812355036227' }] }),
      );

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        total_found: 1,
        effectiveQuery: 'upc="036227"',
        recalls: [{ recall_number: '26536' }],
      });
    });

    it('applies default limit and offset when passed blank strings', async () => {
      const rows = Array.from({ length: 25 }, (_, i) =>
        recall(String(27200 + i), {
          Products: [
            {
              Name: 'Baby Crib',
              Description: '',
              Model: '',
              Type: '',
              CategoryID: '',
              NumberOfUnits: '10',
            },
          ],
        }),
      );
      const result = await search({ product_name: 'crib', limit: '', offset: '' }, ...rows);

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        total_found: 25,
        offset: 0,
        has_more: true,
        truncated: true,
      });
      expect((result.structuredContent as { recalls: unknown[] }).recalls).toHaveLength(20);
    });

    it.each(['', ' '])(
      'treats blank or whitespace remedy_option %j alongside another filter as unset',
      async (remedy_option) => {
        const crib = recall('27101', {
          Products: [
            {
              Name: 'Baby Crib',
              Description: '',
              Model: '',
              Type: '',
              CategoryID: '',
              NumberOfUnits: '10',
            },
          ],
        });
        const result = await search({ product_name: 'crib', remedy_option }, crib);

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          total_found: 1,
          effectiveQuery: 'product_name="crib"',
          recalls: [{ recall_number: '27101' }],
        });
      },
    );
  });

  describe('descriptions, countries, coordinated notices, and manufacturer_country (#52)', () => {
    it('always returns manufacturer_countries and coordinated_recalls on both surfaces and omits description by default', async () => {
      const result = await search(
        { date_start: '2026-01-01' },
        recall('27050', {
          Description: 'Model A-100 sold nationwide.',
          ManufacturerCountries: [
            { Country: 'China (Mini Lunn, Beau Kid)' },
            { Country: 'Vietnam *Special*' },
            { Country: '' },
          ],
          Inconjunctions: [
            { URL: 'https://recalls-rappels.canada.ca/en/alert-recall/item_1' },
            { URL: 'https://example.org/foreign notice' },
            { URL: '' },
          ],
        }),
      );

      const row = (result.structuredContent as { recalls: Array<Record<string, unknown>> })
        .recalls[0]!;
      expect(row).toMatchObject({
        recall_number: '27050',
        manufacturer_countries: ['China (Mini Lunn, Beau Kid)', 'Vietnam *Special*'],
        coordinated_recalls: [
          'https://recalls-rappels.canada.ca/en/alert-recall/item_1',
          'https://example.org/foreign notice',
        ],
      });
      expect('description' in row).toBe(false);
      expect(result.text).toContain(
        '**Country of manufacture:** China (Mini Lunn, Beau Kid); Vietnam \\*Special\\*',
      );
      expect(result.text).toContain(
        '**Coordinated recalls:** [https://recalls-rappels.canada.ca/en/alert-recall/item_1](<https://recalls-rappels.canada.ca/en/alert-recall/item_1>); [https://example.org/foreign notice](<https://example.org/foreign notice>)',
      );
      expect(result.html).toContain('China (Mini Lunn, Beau Kid); Vietnam *Special*');
      expect(result.html).toContain(
        'href="https://recalls-rappels.canada.ca/en/alert-recall/item_1"',
      );
      expect(result.html).toContain('href="https://example.org/foreign%20notice"');
      expect(result.text).not.toContain('**Description:**');
    });

    it('includes description on every row when requested, preserving null and closing blockquotes cleanly', async () => {
      const result = await search(
        { date_start: '2026-01-01', include: ['description', 'description'] },
        recall('27051', {
          Description: 'Line 1 with *stars*\n- Bullet item',
          Images: [{ URL: 'https://example.com/p.jpg', Caption: 'Photo' }],
        }),
        recall('04084', { Description: null }),
      );

      const sc = result.structuredContent as {
        effectiveQuery: string;
        recalls: Array<Record<string, unknown>>;
      };
      expect(sc.effectiveQuery).toBe('date_start=2026-01-01');
      expect(sc.recalls).toMatchObject([
        { recall_number: '27051', description: 'Line 1 with *stars*\n- Bullet item' },
        { recall_number: '04084', description: null },
      ]);
      expect('description' in sc.recalls[1]!).toBe(true);
      expect(result.text).toContain(
        '**Description:**\n> Line 1 with \\*stars\\*\n> \\- Bullet item\n\n**Images (1):**',
      );
      expect(result.text).toContain('**Description:** _Not provided by CPSC._');
      // Verify CommonMark parses Images OUTSIDE the description blockquote (no lazy continuation).
      const blockquotes = [...result.html.matchAll(/<blockquote>([\s\S]*?)<\/blockquote>/g)].map(
        (m) => m[1]!,
      );
      expect(blockquotes.some((b) => b.includes('Line 1 with *stars*'))).toBe(true);
      expect(blockquotes.every((b) => !b.includes('Images'))).toBe(true);
    });

    it('treats include as non-criterion, keeps it out of effectiveQuery, and accepts [], "", single string, and case-folded entries', async () => {
      const alone = await runToolContract(cpscSearchRecalls, { include: ['description'] } as never);
      expect(alone.isError).toBe(true);
      expect(alone.structuredContent).toMatchObject({
        error: { data: { reason: 'missing_criteria' } },
      });
      expect(fetchCpsc).not.toHaveBeenCalled();

      const invalid = await runToolContract(cpscSearchRecalls, {
        date_start: '2026-01-01',
        include: ['unknown'],
      } as never);
      expect(invalid.isError).toBe(true);
      expect(invalid.structuredContent).toMatchObject({
        error: { code: -32602, data: { reason: 'invalid_arguments' } },
      });
      expect(fetchCpsc).not.toHaveBeenCalled();

      const emptyArr = await search(
        { date_start: '2026-01-01', include: [] },
        recall('27052', { Description: 'Secret detail' }),
      );
      expect(
        'description' in
          (emptyArr.structuredContent as { recalls: Record<string, unknown>[] }).recalls[0]!,
      ).toBe(false);
      expect(emptyArr.structuredContent).not.toHaveProperty('counts');

      const blankInclude = await search(
        { date_start: '2026-01-01', include: '' },
        recall('27052', { Description: 'Secret detail' }),
      );
      expect(
        'description' in
          (blankInclude.structuredContent as { recalls: Record<string, unknown>[] }).recalls[0]!,
      ).toBe(false);

      const singleString = await search(
        { date_start: '2026-01-01', include: 'description' },
        recall('27052', { Description: 'Single string detail' }),
      );
      expect(singleString.structuredContent).toMatchObject({
        effectiveQuery: 'date_start=2026-01-01',
        recalls: [{ recall_number: '27052', description: 'Single string detail' }],
      });

      const caseFolded = await search(
        { date_start: '2026-01-01', include: ['DESCRIPTION'] },
        recall('27052', { Description: 'Included detail' }),
      );
      expect(caseFolded.structuredContent).toMatchObject({
        effectiveQuery: 'date_start=2026-01-01',
        recalls: [{ recall_number: '27052', description: 'Included detail' }],
      });
    });

    it('filters by manufacturer_country locally with US aliases and whole-word per-entry matching', async () => {
      const dataset = [
        recall('30001', { ManufacturerCountries: [{ Country: 'United States' }] }),
        recall('30002', { ManufacturerCountries: [{ Country: 'U.S.' }] }),
        recall('30003', { ManufacturerCountries: [{ Country: 'USA' }] }),
        recall('30004', { ManufacturerCountries: [{ Country: 'United State' }] }),
        recall('30005', { ManufacturerCountries: [{ Country: 'United Stateso' }] }),
        recall('30006', {
          ManufacturerCountries: [{ Country: 'United States (crossbows), China (sensors)' }],
        }),
        recall('30013', {
          ManufacturerCountries: [{ Country: 'The United States and Taiwan.' }],
        }),
        recall('30007', { ManufacturerCountries: [{ Country: 'Austria' }] }),
        recall('30008', { ManufacturerCountries: [{ Country: 'Australia' }] }),
        recall('30014', { ManufacturerCountries: [{ Country: 'Cyprus' }] }),
        recall('30015', { ManufacturerCountries: [{ Country: 'Belarus' }] }),
        recall('30009', {
          ManufacturerCountries: [{ Country: 'United Kingdom' }, { Country: 'Federated States' }],
        }),
        recall('30010', { ManufacturerCountries: [{ Country: 'Vietnam (MMA008)' }] }),
        recall('30011', { ManufacturerCountries: [{ Country: 'South Korea' }] }),
        recall('30012', { ManufacturerCountries: [{ Country: 'Korea' }] }),
      ];

      for (const alias of [
        'US',
        'U.S',
        'U.S.',
        'U.S.A',
        'U.S.A.',
        'USA',
        'United States',
        'United State',
        'United Stateso',
      ]) {
        const result = await search({ manufacturer_country: alias }, ...dataset);
        expect(Object.fromEntries(query())).toEqual({
          format: 'json',
          RecallDateStart: '1970-01-01',
        });
        expect(
          (result.structuredContent as { recalls: Array<{ recall_number: string }> }).recalls.map(
            (r) => r.recall_number,
          ),
          alias,
        ).toEqual(['30001', '30002', '30003', '30004', '30005', '30006', '30013']);
        expect(result.structuredContent).toMatchObject({
          effectiveQuery: `manufacturer_country=${JSON.stringify(alias)}`,
        });
      }

      const vietnam = await search({ manufacturer_country: 'Vietnam' }, ...dataset);
      expect(
        (vietnam.structuredContent as { recalls: Array<{ recall_number: string }> }).recalls.map(
          (r) => r.recall_number,
        ),
      ).toEqual(['30010']);

      const korea = await search({ manufacturer_country: 'Korea' }, ...dataset);
      expect(
        (korea.structuredContent as { recalls: Array<{ recall_number: string }> }).recalls.map(
          (r) => r.recall_number,
        ),
      ).toEqual(['30011', '30012']);

      const southKorea = await search({ manufacturer_country: 'South Korea' }, ...dataset);
      expect(
        (southKorea.structuredContent as { recalls: Array<{ recall_number: string }> }).recalls.map(
          (r) => r.recall_number,
        ),
      ).toEqual(['30011']);
    });

    it('handles blank, punctuation-only, and zero-match manufacturer_country cases', async () => {
      const blank = await runToolContract(cpscSearchRecalls, {
        manufacturer_country: '   ',
      } as never);
      expect(blank.structuredContent).toMatchObject({
        error: { data: { reason: 'missing_criteria' } },
      });
      const blankText = (blank.content ?? [])
        .map((block) => ('text' in block ? block.text : ''))
        .join('\n');
      expect(blankText).toContain('manufacturer_country');
      expect(fetchCpsc).not.toHaveBeenCalled();

      const punct = await runToolContract(cpscSearchRecalls, {
        manufacturer_country: '...',
      } as never);
      expect(punct.structuredContent).toMatchObject({
        error: { code: -32602, data: { reason: 'invalid_arguments' } },
      });
      expect(fetchCpsc).not.toHaveBeenCalled();

      const zero = await search(
        { manufacturer_country: 'Norway', date_start: '2020-01-01' },
        recall('30020', { ManufacturerCountries: [{ Country: 'China' }] }),
      );
      expect(zero.structuredContent).toMatchObject({
        total_found: 0,
        notice: expect.stringContaining('before 2002'),
      });
      expect((zero.structuredContent as { notice: string }).notice).toContain(
        'Widen or drop the date bounds.',
      );
      expect(zero.html).toContain('before 2002');

      const combinedZero = await search(
        { manufacturer_country: 'Vietnam', hazard_search: 'asbestos' },
        recall('30021', { ManufacturerCountries: [{ Country: 'Vietnam' }] }),
      );
      expect(combinedZero.structuredContent).toMatchObject({
        total_found: 0,
        notice: expect.stringContaining('1 recall matched before hazard_search'),
      });
      expect((combinedZero.structuredContent as { notice: string }).notice).toContain(
        'before 2002',
      );
    });
  });

  describe('pre-paging counts (#53)', () => {
    const sample = [
      recall('20001', {
        RecallDate: '2026-05-01T00:00:00',
        RemedyOptions: [{ Option: 'Refund' }, { Option: 'Replace' }],
        ManufacturerCountries: [{ Country: 'China (batteries)' }, { Country: 'China' }],
      }),
      recall('20002', {
        RecallDate: '2025-02-01T00:00:00',
        RemedyOptions: [{ Option: 'Refund' }, { Option: 'R' }],
        ManufacturerCountries: [{ Country: 'U.S.' }, { Country: 'Vietnam (MMA008)' }],
      }),
      recall('20003', {
        RecallDate: '2025-08-01T00:00:00',
        RemedyOptions: [{ Option: 'R' }],
        ManufacturerCountries: [{ Country: 'United Stateso' }],
      }),
      recall('20004', {
        RecallDate: '2024-03-01T00:00:00',
        RemedyOptions: [{ Option: 'Consumers should stop using immediately.' }],
        ManufacturerCountries: [{ Country: 'Unknown' }],
      }),
      recall('20005', {
        RecallDate: '2024-09-01T00:00:00',
        RemedyOptions: [],
        ManufacturerCountries: [],
      }),
      recall('20006', {
        RecallDate: '2024-11-01T00:00:00',
        RemedyOptions: [{ Option: 'Repair' }],
        ManufacturerCountries: [{ Country: 'Korea' }, { Country: 'South Korea' }],
      }),
      recall('20007', {
        RecallDate: '2023-01-01T00:00:00',
        RemedyOptions: [{ Option: 'Repair' }],
        ManufacturerCountries: [{ Country: 'United States (crossbows), China (sensors)' }],
      }),
    ];

    const expectedCounts = {
      by_year: [
        { year: '2023', recalls: 1 },
        { year: '2024', recalls: 3 },
        { year: '2025', recalls: 2 },
        { year: '2026', recalls: 1 },
      ],
      by_remedy_option: [
        { option: 'unspecified', recalls: 3 },
        { option: 'Refund', recalls: 2 },
        { option: 'Repair', recalls: 2 },
        { option: 'Replace', recalls: 1 },
      ],
      by_country: [
        { country: 'United States', recalls: 2 },
        { country: 'China', recalls: 1 },
        { country: 'Korea', recalls: 1 },
        { country: 'South Korea', recalls: 1 },
        { country: 'United States, China', recalls: 1 },
        { country: 'Unknown', recalls: 1 },
        { country: 'unspecified', recalls: 1 },
        { country: 'Vietnam', recalls: 1 },
      ],
    };

    it('computes invariant pre-paging counts across limit and offset boundaries on both surfaces', async () => {
      for (const paging of [
        { limit: 1, offset: 0 },
        { limit: 2, offset: 2 },
        { limit: 5, offset: 99 },
      ]) {
        const result = await search(
          { date_start: '2020-01-01', include: ['counts', 'counts'], ...paging },
          ...sample,
        );
        expect(result.structuredContent).toMatchObject({
          total_found: 7,
          effectiveQuery: 'date_start=2020-01-01',
          counts: expectedCounts,
        });
        expect(result.text).toContain('## Counts (all matching recalls)');
        expect(result.text).toContain('**By year:** 2023: 1, 2024: 3, 2025: 2, 2026: 1');
        expect(result.text).toContain(
          '**By remedy option:** unspecified: 3, Refund: 2, Repair: 2, Replace: 1',
        );
        expect(result.text).toContain(
          'United States, China: 1; Unknown: 1; unspecified: 1; Vietnam: 1',
        );
        expect(result.text).toContain('can exceed total_found');
        expect(result.html).toContain('Counts (all matching recalls)');
      }
    });

    it('returns empty count arrays on zero matches and omits counts when not requested', async () => {
      const zero = await search({ date_start: '2099-01-01', include: ['counts'] });
      expect(zero.structuredContent).toMatchObject({
        total_found: 0,
        counts: { by_year: [], by_remedy_option: [], by_country: [] },
      });
      expect(zero.text).toContain('**By year:** None');

      const withoutCounts = await search({ date_start: '2020-01-01' }, ...sample);
      expect('counts' in (withoutCounts.structuredContent as Record<string, unknown>)).toBe(false);
      expect(withoutCounts.text).not.toContain('## Counts');
    });

    it('merges The Netherlands with Netherlands and strips trailing periods in counts.by_country', async () => {
      const result = await search(
        { date_start: '2020-01-01', include: ['counts'] },
        recall('41001', { ManufacturerCountries: [{ Country: 'Netherlands' }] }),
        recall('41002', { ManufacturerCountries: [{ Country: 'The Netherlands' }] }),
        recall('41003', { ManufacturerCountries: [{ Country: 'The United States and Taiwan.' }] }),
      );
      expect(result.structuredContent).toMatchObject({
        counts: {
          by_country: [
            { country: 'Netherlands', recalls: 2 },
            { country: 'United States and Taiwan', recalls: 1 },
          ],
        },
      });
    });

    it('aggregates all matching recalls before clamping a page at the 500-recall ceiling', async () => {
      const rows = Array.from({ length: 501 }, (_, i) =>
        recall(String(40000 + i), {
          RecallDate: i === 0 ? '2025-06-01T00:00:00' : '2026-06-01T00:00:00',
          RemedyOptions: [{ Option: 'Refund' }],
          ManufacturerCountries: [{ Country: 'China *Special*' }],
        }),
      );
      const result = await search(
        { date_start: '2025-01-01', limit: 501, include: ['counts'] },
        ...rows,
      );
      expect(result.structuredContent).toMatchObject({
        total_found: 501,
        has_more: true,
        notice: expect.stringContaining('offset 500'),
        counts: {
          by_year: [
            { year: '2025', recalls: 1 },
            { year: '2026', recalls: 500 },
          ],
          by_remedy_option: [{ option: 'Refund', recalls: 501 }],
          by_country: [{ country: 'China *Special*', recalls: 501 }],
        },
      });
      expect((result.structuredContent as { recalls: unknown[] }).recalls).toHaveLength(500);
      expect(result.text).toContain('**By country:** China \\*Special\\*: 501');
      expect(result.html).toContain('China *Special*: 501');
    });

    it('rejects include: ["counts"] alone with missing_criteria', async () => {
      const alone = await runToolContract(cpscSearchRecalls, { include: ['counts'] } as never);
      expect(alone.isError).toBe(true);
      expect(alone.structuredContent).toMatchObject({
        error: { data: { reason: 'missing_criteria' } },
      });
      expect(fetchCpsc).not.toHaveBeenCalled();
    });

    it('combines #48, #50, #51, #52, and #53 in a single search', async () => {
      const hit = recall('27138', {
        RecallDate: '2026-12-17T00:00:00',
        Title: 'Tylö Recalls Timers Due to Battery Ingestion',
        Description: 'Model *A-1* sold at Kohl’s®.',
        Hazards: [
          {
            Name: 'Button batteries pose an ingestion hazard.',
            HazardType: '',
            HazardTypeID: '',
          },
        ],
        Retailers: [{ Name: "Kohl's®", CompanyID: '' }],
        RemedyOptions: [{ Option: 'Refund' }],
        ManufacturerCountries: [{ Country: 'U.S.' }],
        Inconjunctions: [{ URL: 'https://recalls-rappels.canada.ca/en/alert-recall/27138' }],
      });
      const wrongCountry = recall('27139', {
        RecallDate: '2026-12-17T00:00:00',
        Title: 'Tylö Recalls Timers Due to Battery Ingestion',
        Retailers: [{ Name: 'Kohls', CompanyID: '' }],
        ManufacturerCountries: [{ Country: 'Austria' }],
      });

      const result = await search(
        {
          retailer: 'Kohls',
          title_search: 'Tylo',
          hazard_search: 'battery ingestion',
          manufacturer_country: 'US',
          upc: '',
          limit: '',
          offset: '',
          include: ['DESCRIPTION', ' counts '],
        },
        hit,
        wrongCountry,
      );

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        total_found: 1,
        offset: 0,
        effectiveQuery:
          'retailer="Kohls" AND title_search="Tylo" AND hazard_search="battery ingestion" AND manufacturer_country="US"',
        recalls: [
          {
            recall_number: '27138',
            description: 'Model *A-1* sold at Kohl’s®.',
            manufacturer_countries: ['U.S.'],
            coordinated_recalls: ['https://recalls-rappels.canada.ca/en/alert-recall/27138'],
          },
        ],
        counts: {
          by_year: [{ year: '2026', recalls: 1 }],
          by_remedy_option: [{ option: 'Refund', recalls: 1 }],
          by_country: [{ country: 'United States', recalls: 1 }],
        },
      });
      expect(result.html).toContain('Model *A-1* sold at Kohl’s®.');
      expect(result.html).toContain('United States: 1');
      expect(result.html).toContain(
        'href="https://recalls-rappels.canada.ca/en/alert-recall/27138"',
      );
    });
  });

  describe('warning and listing recall filter matrix (#46 / #49)', () => {
    const sampleWarning = (overrides?: Partial<SafetyWarning>): SafetyWarning => ({
      warningNumber: '27155',
      warningDate: '2026-08-10',
      title: 'CPSC Warns Consumers to Stop Using Tylö Youth ATVs Due to Tip-Over Risk',
      description: 'Sold at Kohl’s® online. Model *B-2*. UPC 810002862779.',
      hazards: ['Crash and ejection hazards.'],
      consumerAction: 'Stop using immediately and discard.',
      injuries: 'Two injuries reported.',
      products: [
        {
          Name: 'Tylö Youth ATV',
          Description: '',
          Model: '',
          Type: '',
          CategoryID: '',
          NumberOfUnits: 'About 500',
        },
      ],
      manufacturers: ['Acme Youth Motors (Custom Manufacturer)'],
      importers: [],
      retailers: ["Kohl's®", 'Marketplace Seller Co. (Custom Seller)'],
      distributors: [],
      manufacturerCountries: ['U.S.'],
      cpscUrlCorrected:
        'https://www.cpsc.gov/Warnings/2026/CPSC-Warns-Consumers-to-Stop-Using-Tylo-Youth-ATVs-Due-to-Tip-Over-Risk',
      ...overrides,
    });

    it('applies #48 4-field hazard_search, #50 normalization, #52 country/description, #53 counts, UPC, and Custom Field orgs on warnings', async () => {
      const hit = sampleWarning();
      const wrongCountry = sampleWarning({
        warningNumber: '27156',
        manufacturerCountries: ['Austria'],
      });
      const earlierYear = sampleWarning({
        warningNumber: '25001',
        warningDate: '2025-02-01',
        manufacturerCountries: ['China (frame)'],
      });
      mockGetWarnings.mockResolvedValueOnce({
        warnings: [hit, wrongCountry, earlierYear],
        listingDate: '2026-12-26',
        crossLinksUnavailable: false,
      });

      const result = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        retailer: 'Kohls Marketplace Seller',
        manufacturer: 'Acme Youth Motors',
        hazard_search: 'tip-over discard',
        manufacturer_country: 'US',
        upc: '02862779',
        date_start: '2026-01-01',
        include: ['description', 'counts'],
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        total_found: 1,
        listing_date: '2026-12-26',
        effectiveQuery:
          'notice_type="warning" AND manufacturer="Acme Youth Motors" AND retailer="Kohls Marketplace Seller" AND hazard_search="tip-over discard" AND manufacturer_country="US" AND upc="02862779" AND date_start=2026-01-01',
        recalls: [
          {
            notice_type: 'warning',
            warning_number: '27155',
            description: 'Sold at Kohl’s® online. Model *B-2*. UPC 810002862779.',
          },
        ],
        counts: {
          by_year: [{ year: '2026', recalls: 1 }],
          by_remedy_option: [{ option: 'unspecified', recalls: 1 }],
          by_country: [{ country: 'United States', recalls: 1 }],
        },
        notice: expect.stringContaining('Open the full stop-use warning to confirm the UPC'),
      });
      const text = (result.content ?? [])
        .map((block) => ('text' in block ? block.text : ''))
        .join('\n');
      expect(markdown.render(text)).toContain('Model *B-2*');
      expect(text).toContain('**By remedy option:** unspecified: 1');
      expect(text).toContain('stop-use warnings do not carry remedy_option classifications.');
      expect(text).not.toContain('Multi-remedy');
    });

    it('applies identical filters to warnings_found on recall searches and to listing-sourced recalls', async () => {
      const listingHit: ListingRecall = {
        recallNumber: '26439',
        recallDate: '2026-06-15',
        title: 'Lil Pick Up Youth ATVs Recalled Due to Tip-Over',
        description: 'Barcode 810002862779 on box.',
        hazards: ['Crash hazard.'],
        remedyOptions: ['Refund'],
        remedySummary: 'Stop using and contact seller for refund.',
        injuries: 'One death reported.',
        products: [
          {
            Name: 'Lil Pick Up Youth ATV',
            Description: '',
            Model: '',
            Type: '',
            CategoryID: '',
            NumberOfUnits: '4,900',
          },
        ],
        manufacturers: ['Lil Pick Up'],
        importers: [],
        retailers: ['Online Retailer'],
        distributors: [],
        manufacturerCountries: ['China'],
        cpscUrlCorrected:
          'https://www.cpsc.gov/Recalls/2026/Lil-Pick-Up-Youth-ATVs-Recalled-Due-to-Tip-Over',
        sourceNote: 'Sourced from CPSC recall listing CSV.',
      };
      mockGetMissingRecallsForList.mockResolvedValueOnce({ recalls: [listingHit] });
      mockGetWarningsForRecallCount.mockResolvedValueOnce({
        warnings: [
          sampleWarning({
            warningNumber: '27155',
            warningDate: '2026-08-10',
            title: 'Youth ATV Warning',
            manufacturerCountries: ['China'],
          }),
          sampleWarning({
            warningNumber: '27156',
            warningDate: '2025-08-10',
            title: 'Older Youth ATV Warning',
            manufacturerCountries: ['China'],
          }),
        ],
        unavailable: false,
      });

      const result = await search({
        title_search: 'Youth ATV',
        date_start: '2026-01-01',
        manufacturer_country: 'China',
        upc: '810002862779',
      });

      expect(result.structuredContent).toMatchObject({
        total_found: 1,
        warnings_found: 1,
        recalls: [{ recall_number: '26439', notice_type: 'recall' }],
        notice: expect.stringContaining('1 CPSC stop-use warning also matched'),
      });
    });
  });

  describe('hyphenated word matching and query wiring (#64 / #59)', () => {
    const spacedBedRail = recall('26501', {
      RecallDate: '2026-06-01T00:00:00',
      Title: 'ACME Recalls Adult Bed Rail Due to Entrapment Hazard',
      Products: [
        {
          Name: 'Portable Bed Rail',
          Description: '',
          Model: '',
          Type: '',
          CategoryID: '',
          NumberOfUnits: '5,000',
        },
      ],
      Retailers: [{ Name: 'Amazon.com', CompanyID: '' }],
      ManufacturerCountries: [{ Country: 'China' }],
      RemedyOptions: [{ Option: 'Refund' }],
    });
    const joinedBedRail = recall('26502', {
      RecallDate: '2026-05-01T00:00:00',
      Title: 'CozyCare Bedrail Recall',
      Products: [
        {
          Name: 'CozyCare Bedrail',
          Description: '',
          Model: '',
          Type: '',
          CategoryID: '',
          NumberOfUnits: '1,000',
        },
      ],
      Retailers: [{ Name: 'Target', CompanyID: '' }],
      ManufacturerCountries: [{ Country: 'Vietnam' }],
      RemedyOptions: [{ Option: 'Replace' }],
    });
    const separatedWords = recall('94088', {
      RecallDate: '2026-04-01T00:00:00',
      Title: 'Bunk Bed With Guard Rail Recall',
      Products: [],
      Retailers: [{ Name: 'Amazon.com', CompanyID: '' }],
    });
    const bedRailWarning: SafetyWarning = {
      warningNumber: '27180',
      warningDate: '2026-08-01',
      title: 'CPSC Warns Consumers to Stop Using Safety Bed Rail',
      description: 'Entrapment hazard.',
      hazards: ['Entrapment hazard.'],
      consumerAction: 'Stop using immediately.',
      injuries: '',
      products: [
        {
          Name: 'Adult Bed Rail',
          Description: '',
          Model: '',
          Type: '',
          CategoryID: '',
          NumberOfUnits: '',
        },
      ],
      manufacturers: [],
      importers: [],
      retailers: ['Amazon.com'],
      distributors: [],
      manufacturerCountries: ['China'],
      cpscUrlCorrected:
        'https://www.cpsc.gov/Warnings/2026/CPSC-Warns-Consumers-to-Stop-Using-Safety-Bed-Rail',
    };

    it.each(['bed-rail', 'bed–rail'])(
      'matches spaced and joined forms with %s across recalls, warnings_found, and warning search while excluding separated words',
      async (term) => {
        mockGetWarningsForRecallCount.mockResolvedValueOnce({
          warnings: [bedRailWarning],
          unavailable: false,
        });
        const recallResult = await search(
          { title_search: term, date_start: '2026-01-01', date_end: '2026-12-31' },
          spacedBedRail,
          joinedBedRail,
          separatedWords,
        );
        expect(recallResult.structuredContent).toMatchObject({
          total_found: 2,
          warnings_found: 1,
          recalls: [{ recall_number: '26501' }, { recall_number: '26502' }],
        });

        mockGetWarnings.mockResolvedValueOnce({
          warnings: [bedRailWarning],
          listingDate: '2026-12-21',
          crossLinksUnavailable: false,
        });
        const warningResult = await runToolContract(cpscSearchRecalls, {
          notice_type: 'warning',
          title_search: term,
          date_start: '2026-01-01',
          date_end: '2026-12-31',
        });
        expect(warningResult.structuredContent).toMatchObject({
          total_found: 1,
          recalls: [{ warning_number: '27180' }],
        });
      },
    );

    it('combines query with hyphenated words and other filters (country, remedy_option, date bounds)', async () => {
      const result = await search(
        {
          query: 'Amazon bed-rail',
          manufacturer_country: 'China',
          remedy_option: 'Refund',
          date_start: '2026-01-01',
        },
        spacedBedRail,
        joinedBedRail,
        separatedWords,
      );
      expect(result.structuredContent).toMatchObject({
        total_found: 1,
        effectiveQuery:
          'query="Amazon bed-rail" AND manufacturer_country="China" AND remedy_option="Refund" AND date_start=2026-01-01',
        recalls: [{ recall_number: '26501' }],
      });
    });

    it('documents query recommendation, all six query fields, and hyphenated word matching without provider-mechanics wording', () => {
      const props = z.toJSONSchema(cpscSearchRecalls.input).properties as Record<
        string,
        { description?: string }
      >;
      const queryDesc = props.query?.description ?? '';
      for (const expected of [
        'title',
        'product names',
        'manufacturer',
        'importer',
        'retailer',
        'distributor',
        'every word',
        'case-insensitive substring',
        'no stemming',
      ]) {
        expect(queryDesc).toContain(expected);
      }
      expect(cpscSearchRecalls.description).toContain('Start with query');
      expect(cpscSearchRecalls.description).toContain('hyphenated words');
      expect(cpscSearchRecalls.description).toContain('spaced or joined');
    });
  });
});
