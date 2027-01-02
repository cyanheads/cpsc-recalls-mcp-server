/**
 * @fileoverview Tests for the cpsc_search_recalls tool.
 * @module tests/tools/cpsc-search-recalls.tool.test
 */

import { type HandlerContext, type ReasonOf, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cpscSearchRecalls,
  createCpscSearchRecalls,
} from '@/mcp-server/tools/definitions/cpsc-search-recalls.tool.js';

/** Minimal raw recall fixture matching the RawRecall shape the tool normalizes. */
const makeRaw = (overrides?: Record<string, unknown>) => ({
  RecallID: 1,
  RecallNumber: '25043',
  RecallDate: '2025-03-15T00:00:00',
  LastPublishDate: '2025-03-15T00:00:00',
  Title: 'ACME Widget Recall',
  Description: 'Fire hazard due to overheating.',
  URL: 'https://www.cpsc.gov/Recalls/2025/acme-widget',
  ConsumerContact: 'Call 1-800-555-1234',
  SoldAtLabel: null,
  Products: [
    {
      Name: 'ACME Widget',
      Description: '',
      Model: '',
      Type: '',
      CategoryID: '',
      NumberOfUnits: 'About 5,000',
    },
  ],
  Inconjunctions: [],
  Images: [{ URL: 'https://example.com/img.jpg', Caption: 'Product photo' }],
  Injuries: [{ Name: 'None reported' }],
  Manufacturers: [{ Name: 'ACME Corp', CompanyID: '' }],
  Retailers: [{ Name: 'Target', CompanyID: '' }],
  Importers: [],
  Distributors: [],
  ManufacturerCountries: [{ Country: 'China' }],
  ProductUPCs: [],
  Hazards: [{ Name: 'Fire hazard', HazardType: '', HazardTypeID: '' }],
  Remedies: [{ Name: 'Contact ACME for a refund.' }],
  RemedyOptions: [{ Option: 'Refund' }],
  ...overrides,
});

/** A single-recall result matching the output schema, for exercising format() directly. */
const makeFormatResult = (
  recallOverrides?: Record<string, unknown>,
  resultOverrides?: Record<string, unknown>,
) => ({
  recalls: [
    {
      notice_type: 'recall' as const,
      recall_number: '25043',
      recall_date: '2025-03-15',
      last_updated: '2025-04-02',
      title: 'ACME Widget Recall',
      hazards: ['Fire hazard'],
      remedy_options: ['Refund'],
      remedy_summary: 'Contact ACME for a refund.',
      injuries: 'None reported',
      products: [{ name: 'ACME Widget', units_recalled: 'About 5,000' }],
      upcs: ['012345678901'],
      manufacturers: ['ACME Corp'],
      importers: [],
      retailers: ['Target'],
      distributors: [],
      manufacturer_countries: [],
      cpsc_url: 'https://www.cpsc.gov/Recalls/2025/acme-widget',
      images: [{ url: 'https://example.com/img.jpg', caption: 'Product photo' }],
      coordinated_recalls: [],
      data_quality_notes: [],
      ...recallOverrides,
    },
  ],
  total_found: 1,
  truncated: false,
  offset: 0,
  has_more: false,
  cpsc_jurisdiction: 'CPSC covers consumer products.',
  source_note:
    'Recall fields are CPSC record text, with HTML markup and character codes converted to plain text; this server does not otherwise edit or verify them. Check cpsc_url before acting on a recall for a consumer-facing decision.',
  ...resultOverrides,
});

vi.mock('@/services/cpsc-recall/cpsc-recall-service.js', () => ({
  getCpscRecallService: vi.fn(),
  initCpscRecallService: vi.fn(),
}));

vi.mock('@/services/cpsc-recall/cpsc-listing-service.js', async () => {
  const actual = await vi.importActual<
    typeof import('@/services/cpsc-recall/cpsc-listing-service.js')
  >('@/services/cpsc-recall/cpsc-listing-service.js');
  return {
    ...actual,
    getCpscListingService: vi.fn(),
  };
});

import {
  getCpscListingService,
  type ListingRecall,
  type NoRemedyOverride,
  normalizeNoticeTitleForDedup,
  type SafetyWarning,
} from '@/services/cpsc-recall/cpsc-listing-service.js';
import { getCpscRecallService } from '@/services/cpsc-recall/cpsc-recall-service.js';

/** The tool's declared error contract types the `ctx` its handler receives. */
type SearchRecallsContext = HandlerContext<ReasonOf<typeof cpscSearchRecalls.errors>>;

/** Content blocks are a union; narrow to the text channel before asserting on it. */
const textOf = (blocks: ReadonlyArray<{ type: string; text?: string }>): string =>
  blocks.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('');

/** The text channel `format()` alone produces. */
const formatText = (result: Parameters<NonNullable<typeof cpscSearchRecalls.format>>[0]): string =>
  textOf(cpscSearchRecalls.format!(result));

/** The text channel of a full wire result. */
const wireText = (result: { content?: ReadonlyArray<{ type: string; text?: string }> }): string =>
  textOf(result.content ?? []);

const commonmark = new MarkdownIt('commonmark');

/**
 * The query the enrichment trailer echoes, read back through a CommonMark parse: the code
 * span of the paragraph that opens with `Query: `. Undefined when no such line renders.
 */
const echoedQuery = (text: string): string | undefined => {
  for (const block of commonmark.parse(text, {})) {
    const [label, code] = block.children ?? [];
    if (label?.type === 'text' && label.content === 'Query: ' && code?.type === 'code_inline') {
      return code.content;
    }
  }
  return;
};

describe('cpsc_search_recalls', () => {
  let ctx: SearchRecallsContext;
  const mockSearch = vi.fn();
  const mockGetMissingRecallsForList = vi.fn();
  const mockGetNoRemedyOverrides = vi.fn();
  const mockGetWarningsForRecallCount = vi.fn();
  const mockGetWarnings = vi.fn();

  beforeEach(() => {
    ctx = createMockContext({ errors: cpscSearchRecalls.errors });
    vi.mocked(getCpscRecallService).mockReturnValue({ search: mockSearch } as never);
    mockSearch.mockReset();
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

  it('returns normalized recalls for a match', async () => {
    mockSearch.mockResolvedValueOnce([makeRaw()]);
    const input = cpscSearchRecalls.input.parse({ product_name: 'widget' });
    const result = await cpscSearchRecalls.handler(input, ctx);

    expect(result.total_found).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.recalls).toHaveLength(1);
    const r = result.recalls[0]!;
    expect(r.recall_number).toBe('25043');
    expect(r.recall_date).toBe('2025-03-15');
    expect(r.title).toBe('ACME Widget Recall');
    expect(r.hazards).toEqual(['Fire hazard']);
    expect(r.remedy_options).toEqual(['Refund']);
    expect(r.remedy_summary).toBe('Contact ACME for a refund.');
    expect(r.manufacturers).toEqual(['ACME Corp']);
    expect(r.retailers).toEqual(['Target']);
  });

  it('truncates when results exceed limit', async () => {
    const raws = Array.from({ length: 5 }, (_, i) => makeRaw({ RecallNumber: `2500${i}` }));
    mockSearch.mockResolvedValueOnce(raws);
    const input = cpscSearchRecalls.input.parse({ title_search: 'widget', limit: 3 });
    const result = await cpscSearchRecalls.handler(input, ctx);

    expect(result.total_found).toBe(5);
    expect(result.truncated).toBe(true);
    expect(result.recalls).toHaveLength(3);
  });

  it('returns an empty success with a zero-match notice when nothing matches', async () => {
    mockSearch.mockResolvedValueOnce([]);
    const input = cpscSearchRecalls.input.parse({ product_name: 'xyzzy' });
    const result = await cpscSearchRecalls.handler(input, ctx);

    expect(result).toMatchObject({
      recalls: [],
      total_found: 0,
      truncated: false,
      has_more: false,
    });
    const enrichment = getEnrichment(ctx);
    expect(enrichment.effectiveQuery).toBe('product_name="xyzzy"');
    expect(enrichment.notice).toContain('No recalls matched');
    expect(enrichment.notice).toContain('CPSC covers consumer products');
  });

  it('throws upstream_error on service failure', async () => {
    mockSearch.mockRejectedValueOnce(new Error('network error'));
    const input = cpscSearchRecalls.input.parse({ product_name: 'widget' });
    await expect(cpscSearchRecalls.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'upstream_error' },
    });
  });

  it('includes cpsc_jurisdiction in every result', async () => {
    mockSearch.mockResolvedValueOnce([makeRaw()]);
    const input = cpscSearchRecalls.input.parse({ title_search: 'widget' });
    const result = await cpscSearchRecalls.handler(input, ctx);
    expect(result.cpsc_jurisdiction).toContain('CPSC covers');
    expect(result.cpsc_jurisdiction).toContain('FDA');
  });

  it('handles multi-product recalls with recall-level UPCs', async () => {
    const raw = makeRaw({
      Products: [
        {
          Name: 'Widget A',
          Description: '',
          Model: '',
          Type: '',
          CategoryID: '',
          NumberOfUnits: 'About 1,000',
        },
        {
          Name: 'Widget B',
          Description: '',
          Model: '',
          Type: '',
          CategoryID: '',
          NumberOfUnits: 'About 500',
        },
      ],
      ProductUPCs: [{ UPC: '012345678901' }, { UPC: '012345678902' }],
    });
    mockSearch.mockResolvedValueOnce([raw]);
    const input = cpscSearchRecalls.input.parse({ title_search: 'widget' });
    const result = await cpscSearchRecalls.handler(input, ctx);

    expect(result.recalls[0]!.products).toHaveLength(2);
    // UPCs are recall-level — top-level field on the recall, not per-product
    expect(result.recalls[0]!.upcs).toEqual(['012345678901', '012345678902']);
    // Products themselves have no upcs field
    expect(result.recalls[0]!.products[0]).not.toHaveProperty('upcs');
  });

  it('format renders hazard, remedy, and products', () => {
    const text = formatText(makeFormatResult());
    expect(text).toContain('Fire hazard');
    expect(text).toContain('Refund');
    expect(text).toContain('ACME Widget');
    expect(text).toContain('012345678901');
    expect(text).toContain('ACME Corp');
    expect(text).toContain('CPSC covers');
  });

  it('sparse payload — handles empty Hazards, Remedies, RemedyOptions', async () => {
    const raw = makeRaw({ Hazards: [], Remedies: [], RemedyOptions: [], Manufacturers: [] });
    mockSearch.mockResolvedValueOnce([raw]);
    const input = cpscSearchRecalls.input.parse({ title_search: 'widget' });
    const result = await cpscSearchRecalls.handler(input, ctx);
    expect(result.recalls[0]!.hazards).toEqual([]);
    expect(result.recalls[0]!.remedy_options).toEqual([]);
    expect(result.recalls[0]!.remedy_summary).toBe('');
    expect(result.recalls[0]!.manufacturers).toEqual([]);
  });

  it('format renders each record block, then the paging footer, in order', () => {
    const sourceNote = makeFormatResult().source_note;
    const text = formatText(
      makeFormatResult(undefined, {
        recalls: [
          makeFormatResult().recalls[0],
          {
            notice_type: 'recall' as const,
            recall_number: '25044',
            recall_date: '2024-01-02',
            last_updated: '2024-01-02',
            title: 'Sparse Recall',
            hazards: [],
            remedy_options: [],
            remedy_summary: '',
            injuries: '',
            products: [],
            upcs: [],
            manufacturers: [],
            importers: [],
            retailers: [],
            distributors: ['Northwind Supply, Inc.', 'Acme *Wholesale*'],
            manufacturer_countries: [],
            cpsc_url: 'https://www.cpsc.gov/Recalls/2024/sparse',
            images: [],
            coordinated_recalls: [],
            data_quality_notes: ['CPSC listed no hazard description for this recall.'],
          },
        ],
        total_found: 2,
      }),
    );

    expect(text).toBe(
      [
        '## [25043] — ACME Widget Recall (2025-03-15)',
        'CPSC source fields:',
        '**Notice type:** recall',
        '**Last updated:** 2025-04-02',
        '**Hazard:** Fire hazard',
        '**Remedy:** Refund — Contact ACME for a refund.',
        '**Incidents / injuries:** None reported',
        '**Products:** ACME Widget (About 5,000)',
        '**UPCs:** 012345678901',
        '**Sold by:** Target',
        '**Manufacturer:** ACME Corp',
        '**Images (1):** ![Product photo](<https://example.com/img.jpg>)',
        '[View recall](<https://www.cpsc.gov/Recalls/2025/acme-widget>)',
        '---',
        '## [25044] — Sparse Recall (2024-01-02)',
        'CPSC source fields:',
        '**Notice type:** recall',
        '**Last updated:** 2024-01-02',
        '**Hazard:** Not specified',
        '**Remedy:** Not specified — See CPSC recall page.',
        '**Incidents / injuries:** Not specified',
        '**Products:** Not specified',
        '**Sold by:** Not specified',
        '**Manufacturer/Importer:** Not specified',
        '**Distributor:** Northwind Supply, Inc.; Acme \\*Wholesale\\*',
        '**Images:** None',
        '[View recall](<https://www.cpsc.gov/Recalls/2024/sparse>)',
        '**Data quality (server-assessed):** CPSC listed no hazard description for this recall.',
        '---',
        'Showing 2 of 2 recalls, starting at offset 0.',
        `Source: ${sourceNote}`,
        'CPSC jurisdiction: CPSC covers consumer products.',
      ].join('\n'),
    );
  });

  describe('date filter validation', () => {
    it('rejects impossible calendar dates that match the digit shape', () => {
      expect(() => cpscSearchRecalls.input.parse({ date_start: '2026-99-99' })).toThrow();
      expect(() => cpscSearchRecalls.input.parse({ date_end: '2026-99-99' })).toThrow();
      // 2026 is not a leap year and February never has 31 days.
      expect(() => cpscSearchRecalls.input.parse({ date_start: '2026-02-31' })).toThrow();
      expect(() => cpscSearchRecalls.input.parse({ date_end: '2026-02-31' })).toThrow();
      expect(() => cpscSearchRecalls.input.parse({ date_start: '2026-02-29' })).toThrow();
    });

    it('accepts real calendar dates and the empty-string form-client value', () => {
      expect(() => cpscSearchRecalls.input.parse({ date_start: '2026-02-28' })).not.toThrow();
      expect(() => cpscSearchRecalls.input.parse({ date_start: '2024-02-29' })).not.toThrow();
      expect(() => cpscSearchRecalls.input.parse({ date_start: '', date_end: '' })).not.toThrow();
    });

    it('throws invalid_date_range when date_start is after date_end', async () => {
      const input = cpscSearchRecalls.input.parse({
        date_start: '2026-06-01',
        date_end: '2026-01-01',
      });
      await expect(cpscSearchRecalls.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_date_range' },
      });
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('accepts a range where start equals end', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      const input = cpscSearchRecalls.input.parse({
        date_start: '2026-01-01',
        date_end: '2026-01-01',
      });
      await expect(cpscSearchRecalls.handler(input, ctx)).resolves.toBeDefined();
    });
  });

  describe('manufacturer / importer role attribution', () => {
    /** A real CPSC org name — commas inside the name are what made ', ' unparseable. */
    const importerWithCommas = 'Baituo Innovation Technology Co. Ltd., dba Romorgniz, of China';

    it('labels manufacturer and importer separately when both are populated', () => {
      const text = formatText(
        makeFormatResult({ manufacturers: ['ACME Corp'], importers: [importerWithCommas] }),
      );

      expect(text).toContain('**Manufacturer:** ACME Corp');
      expect(text).toContain(`**Importer:** ${importerWithCommas}`);
      expect(text).not.toContain('**Manufacturer/Importer:**');
    });

    it('renders only the manufacturer line when there is no importer', () => {
      const text = formatText(makeFormatResult({ manufacturers: ['ACME Corp'], importers: [] }));

      expect(text).toContain('**Manufacturer:** ACME Corp');
      expect(text).not.toContain('**Importer:**');
    });

    it('renders only the importer line when there is no manufacturer', () => {
      const text = formatText(
        makeFormatResult({ manufacturers: [], importers: [importerWithCommas] }),
      );

      expect(text).toContain(`**Importer:** ${importerWithCommas}`);
      expect(text).not.toContain('**Manufacturer:**');
    });

    it('separates multiple orgs in one role with "; " so comma-bearing names stay parseable', () => {
      const text = formatText(
        makeFormatResult({ manufacturers: [importerWithCommas, 'ACME Corp'], importers: [] }),
      );

      expect(text).toContain(`**Manufacturer:** ${importerWithCommas}; ACME Corp`);
    });

    it('falls back to a combined "Not specified" line when neither role is populated', () => {
      const text = formatText(makeFormatResult({ manufacturers: [], importers: [] }));

      expect(text).toContain('**Manufacturer/Importer:** Not specified');
    });
  });

  describe('data quality notes and source caveat', () => {
    it('populates notes for a record with no hazards and no products', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw({ Hazards: [], Products: [] })]);
      const input = cpscSearchRecalls.input.parse({ title_search: 'widget' });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.recalls[0]!.data_quality_notes).toEqual([
        'CPSC listed no hazard description for this recall.',
        'CPSC listed no product entries for this recall.',
      ]);
      expect(cpscSearchRecalls.output.parse(result)).toBeDefined();
    });

    it('leaves notes empty for a complete record', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      const input = cpscSearchRecalls.input.parse({ title_search: 'widget' });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.recalls[0]!.data_quality_notes).toEqual([]);
    });

    it('renders notes only when present, and always renders the source caveat', () => {
      const withNotes = formatText(
        makeFormatResult({ data_quality_notes: ['CPSC listed no hazard description.'] }),
      );
      const withoutNotes = formatText(makeFormatResult());

      expect(withNotes).toContain('**Data quality (server-assessed):**');
      expect(withNotes).toContain('CPSC listed no hazard description.');
      expect(withoutNotes).not.toContain('Data quality');
      expect(withoutNotes).toContain('converted to plain text');
      expect(withoutNotes).toContain('cpsc_url');
    });

    it('carries the source caveat on the handler result, without claiming the text is verbatim', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      const input = cpscSearchRecalls.input.parse({ title_search: 'widget' });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.source_note).toContain(
        'Recall fields are CPSC record text, with HTML markup and character codes converted to plain text',
      );
      expect(result.source_note).not.toMatch(/verbatim|unedited/);
    });
  });

  /**
   * CPSC text reaches content[] Markdown-escaped, so a renderer shows every character;
   * structuredContent carries it unescaped.
   */
  describe('Markdown escaping in content[]', () => {
    const marked = {
      title: 'Talon [1000] Recall',
      hazards: ['Serial 1HFVE05**K4000003 1HFVE05**K4003902'],
      retailers: ['Sold at: Ross\n- Simply 6'],
      images: [
        { url: 'https://www.cpsc.gov/s3fs-public/a_b*.png', caption: 'EMABF*WS* & LMABF*WS*' },
      ],
      remedy_summary: 'Lids labeled \\"CABINET.\\" — call now',
      cpsc_url: 'https://www.cpsc.gov/Recalls/2024/Amer Sports Winter & Outdoor',
    };

    it('escapes interpolated text, renders image addresses inline, and preserves spaces in the link', () => {
      const text = formatText(makeFormatResult(marked));

      expect(text).toContain('## [25043] — Talon \\[1000\\] Recall (2025-03-15)');
      expect(text).toContain('**Hazard:** Serial 1HFVE05\\*\\*K4000003 1HFVE05\\*\\*K4003902');
      expect(text).toContain('**Sold by:** Sold at: Ross\n\\- Simply 6');
      expect(text).toContain(
        '**Images (1):** ![EMABF\\*WS\\* & LMABF\\*WS\\*](<https://www.cpsc.gov/s3fs-public/a_b*.png>)',
      );
      expect(text).toContain('**Remedy:** Refund — Lids labeled \\\\"CABINET.\\\\" — call now');
      expect(text).toContain(
        '[View recall](<https://www.cpsc.gov/Recalls/2024/Amer Sports Winter & Outdoor>)',
      );
    });

    it('carries the text and address unescaped on structuredContent', async () => {
      mockSearch.mockResolvedValueOnce([
        makeRaw({
          Title: marked.title,
          URL: marked.cpsc_url,
          Hazards: [{ Name: marked.hazards[0], HazardType: '', HazardTypeID: '' }],
        }),
      ]);
      const result = await runToolContract(cpscSearchRecalls, { title_search: 'talon' });

      expect(result.structuredContent).toMatchObject({
        recalls: [{ title: marked.title, hazards: marked.hazards, cpsc_url: marked.cpsc_url }],
      });
      expect(wireText(result)).toContain('1HFVE05\\*\\*K4000003');
    });

    it('renders an image address without spaces as an image', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      const result = await runToolContract(cpscSearchRecalls, { title_search: 'widget' });

      expect(wireText(result)).toContain(
        '**Images (1):** ![Product photo](<https://example.com/img.jpg>)\n',
      );
    });

    /** Record 24136's image addresses hold spaces; a GFM autolink would end at the first one. */
    it('preserves spaces in an image address and leaves structuredContent unchanged', async () => {
      const url = 'https://www.cpsc.gov/s3fs-public/Recalled Cannondale 26” Dave bicycle.png';
      mockSearch.mockResolvedValueOnce([
        makeRaw({ Images: [{ URL: url, Caption: 'Recalled Cannondale 26" Dave bicycle' }] }),
      ]);
      const result = await runToolContract(cpscSearchRecalls, { title_search: 'widget' });

      expect(result.structuredContent).toMatchObject({ recalls: [{ images: [{ url }] }] });
      expect(wireText(result)).toContain(
        '**Images (1):** ![Recalled Cannondale 26" Dave bicycle](<https://www.cpsc.gov/s3fs-public/Recalled Cannondale 26” Dave bicycle.png>)\n',
      );
    });
  });

  describe('upstream parameter mapping', () => {
    /** Run the handler with `overrides` and return the params object the service received. */
    const paramsFor = async (overrides: Record<string, unknown>) => {
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      const input = cpscSearchRecalls.input.parse(overrides);
      await cpscSearchRecalls.handler(input, ctx);
      return mockSearch.mock.calls[0]![0] as Record<string, string>;
    };

    it('maps title_search to the upstream RecallTitle parameter', async () => {
      expect(await paramsFor({ title_search: 'chandelier' })).toEqual({
        RecallTitle: '[cç]h[aàáâãäå][nñ][dđ][eèéêë][lł][iìíîïıİ]',
      });
    });

    it('maps distributor to the upstream Distributor parameter', async () => {
      expect(await paramsFor({ distributor: 'Walmart' })).toEqual({
        Distributor: 'w[aàáâãäå][lł]m[aàáâãäå]rt',
      });
    });

    it('maps remedy to the upstream Remedy parameter', async () => {
      expect(await paramsFor({ remedy: 'repair' })).toEqual({
        Remedy: 'r[eèéêë]p[aàáâãäå][iìíîïıİ]r',
      });
    });

    it('maps updated_start and updated_end to the LastPublishDate range with end-of-day timestamp', async () => {
      expect(await paramsFor({ updated_start: '2026-07-01', updated_end: '2026-07-10' })).toEqual({
        LastPublishDateStart: '2026-07-01',
        LastPublishDateEnd: '2026-07-10T23:59:59.997',
      });
    });

    it('maps updated_end alone to T23:59:59.997 without LastPublishDateStart while echoing bare date in effectiveQuery (#61)', async () => {
      mockSearch.mockResolvedValueOnce([
        makeRaw({
          RecallNumber: '16268',
          RecallDate: '2016-09-21T00:00:00',
          LastPublishDate: '2016-09-21T14:31:27.433',
          Title: 'Non-Midnight Updated Recall',
        }),
      ]);
      const result = await runToolContract(cpscSearchRecalls, { updated_end: '2016-09-21' });
      expect(result.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenCalledWith(
        { LastPublishDateEnd: '2016-09-21T23:59:59.997' },
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject({
        total_found: 1,
        effectiveQuery: 'updated_end=2016-09-21',
        recalls: [{ recall_number: '16268', last_updated: '2016-09-21' }],
      });
    });

    it('returns both non-midnight and midnight LastPublishDate recalls on single-day updated bounds (#61)', async () => {
      mockSearch.mockResolvedValueOnce([
        makeRaw({
          RecallNumber: '16268',
          RecallDate: '2016-09-21T00:00:00',
          LastPublishDate: '2016-09-21T14:31:27.433',
        }),
      ]);
      const nonMidnight = await runToolContract(cpscSearchRecalls, {
        updated_start: '2016-09-21',
        updated_end: '2016-09-21',
      });
      expect(mockSearch).toHaveBeenLastCalledWith(
        {
          LastPublishDateStart: '2016-09-21',
          LastPublishDateEnd: '2016-09-21T23:59:59.997',
        },
        expect.anything(),
      );
      expect(nonMidnight.structuredContent).toMatchObject({
        total_found: 1,
        effectiveQuery: 'updated_start=2016-09-21 AND updated_end=2016-09-21',
        recalls: [{ recall_number: '16268', last_updated: '2016-09-21' }],
      });

      mockSearch.mockResolvedValueOnce([
        makeRaw({
          RecallNumber: '27137',
          RecallDate: '2026-12-17T00:00:00',
          LastPublishDate: '2026-12-17T00:00:00',
        }),
      ]);
      const midnight = await runToolContract(cpscSearchRecalls, {
        updated_start: '2026-12-17',
        updated_end: '2026-12-17',
      });
      expect(midnight.structuredContent).toMatchObject({
        total_found: 1,
        recalls: [{ recall_number: '27137', last_updated: '2026-12-17' }],
      });
    });

    it('combines new filters with existing ones as a single AND query', async () => {
      expect(
        await paramsFor({
          title_search: 'chandelier',
          product_name: 'light',
          manufacturer: 'Currey',
          distributor: 'Walmart',
          remedy: 'refund',
          description_search: 'ceiling',
          date_start: '2020-01-01',
          updated_start: '2025-01-01',
        }),
      ).toEqual({
        RecallTitle: '[cç]h[aàáâãäå][nñ][dđ][eèéêë][lł][iìíîïıİ]',
        ProductName: '[lł][iìíîïıİ]ght',
        Manufacturer: '[cç][uùúûü]rr[eèéêë][yýÿ]',
        Distributor: 'w[aàáâãäå][lł]m[aàáâãäå]rt',
        Remedy: 'r[eèéêë]f[uùúûü][nñ][dđ]',
        RecallDescription: '[cç][eèéêë][iìíîïıİ][lł][iìíîïıİ][nñ]g',
        RecallDateStart: '2020-01-01',
        LastPublishDateStart: '2025-01-01',
      });
    });

    it('omits empty-string date bounds from the upstream query', async () => {
      expect(await paramsFor({ updated_start: '', updated_end: '', title_search: 'crib' })).toEqual(
        {
          RecallTitle: '[cç]r[iìíîïıİ]b',
        },
      );
    });

    it('rejects impossible calendar dates on the updated range', () => {
      expect(() => cpscSearchRecalls.input.parse({ updated_start: '2026-02-31' })).toThrow();
      expect(() => cpscSearchRecalls.input.parse({ updated_end: '2026-99-99' })).toThrow();
      expect(() => cpscSearchRecalls.input.parse({ updated_start: '2026-02-28' })).not.toThrow();
    });

    it('throws invalid_date_range when updated_start is after updated_end', async () => {
      const input = cpscSearchRecalls.input.parse({
        updated_start: '2026-06-01',
        updated_end: '2026-01-01',
      });
      await expect(cpscSearchRecalls.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_date_range' },
      });
      expect(mockSearch).not.toHaveBeenCalled();
    });
  });

  describe('hazard_search (client-side filter)', () => {
    /** Term appears only in Hazards[].Name — not in Title, Description, products, or remedy. */
    const hazardOnly = makeRaw({
      RecallNumber: '30001',
      Title: 'ACME Widget Recall',
      Description: 'Sold nationwide from January to June.',
      Hazards: [{ Name: 'Laceration hazard', HazardType: '', HazardTypeID: '' }],
      Remedies: [{ Name: 'Contact ACME.' }],
    });
    /** Term appears only in a product name. */
    const productOnly = makeRaw({
      RecallNumber: '30002',
      Title: 'ACME Recall',
      Hazards: [{ Name: 'Fire hazard', HazardType: '', HazardTypeID: '' }],
      Products: [
        {
          Name: 'Bunk Bed Ladder',
          Description: '',
          Model: '',
          Type: '',
          CategoryID: '',
          NumberOfUnits: 'About 10',
        },
      ],
      Remedies: [{ Name: 'Contact ACME.' }],
    });
    /** Term appears only in the remedy narrative. */
    const remedyOnly = makeRaw({
      RecallNumber: '30003',
      Title: 'ACME Recall',
      Hazards: [{ Name: 'Fire hazard', HazardType: '', HazardTypeID: '' }],
      Remedies: [{ Name: 'Contact ACME for a free firmware update.' }],
    });

    it('matches on Hazards[].Name when Title and Description do not contain the term', async () => {
      mockSearch.mockResolvedValueOnce([hazardOnly, makeRaw({ RecallNumber: '30099' })]);
      const input = cpscSearchRecalls.input.parse({ hazard_search: 'laceration' });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.recalls.map((r) => r.recall_number)).toEqual(['30001']);
      expect(result.total_found).toBe(1);
    });

    it('matches on a product name', async () => {
      mockSearch.mockResolvedValueOnce([productOnly, hazardOnly]);
      const input = cpscSearchRecalls.input.parse({ hazard_search: 'bunk bed' });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.recalls.map((r) => r.recall_number)).toEqual(['30002']);
    });

    it('matches on remedy text', async () => {
      mockSearch.mockResolvedValueOnce([remedyOnly, hazardOnly]);
      const input = cpscSearchRecalls.input.parse({ hazard_search: 'firmware' });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.recalls.map((r) => r.recall_number)).toEqual(['30003']);
    });

    it('ignores surrounding whitespace in the hazard term', async () => {
      mockSearch.mockResolvedValueOnce([hazardOnly, makeRaw({ RecallNumber: '30099' })]);
      const input = cpscSearchRecalls.input.parse({ hazard_search: '  laceration ' });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.recalls.map((r) => r.recall_number)).toEqual(['30001']);
    });

    it('matches case-insensitively', async () => {
      mockSearch.mockResolvedValueOnce([hazardOnly]);
      const input = cpscSearchRecalls.input.parse({ hazard_search: 'LACERATION' });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.recalls).toHaveLength(1);
    });

    it('is never forwarded to the upstream query', async () => {
      mockSearch.mockResolvedValueOnce([hazardOnly]);
      const input = cpscSearchRecalls.input.parse({
        hazard_search: 'laceration',
        product_name: 'widget',
      });
      await cpscSearchRecalls.handler(input, ctx);

      expect(mockSearch.mock.calls[0]![0]).toEqual({ ProductName: 'w[iìíîïıİ][dđ]g[eèéêë]t' });
    });

    it('computes total_found after the filter, not from the raw upstream count', async () => {
      const raws = [hazardOnly, ...Array.from({ length: 9 }, () => makeRaw())];
      mockSearch.mockResolvedValueOnce(raws);
      const input = cpscSearchRecalls.input.parse({ hazard_search: 'laceration' });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.total_found).toBe(1);
      expect(result.truncated).toBe(false);
      expect(result.has_more).toBe(false);
    });

    it('names hazard_search and the count before it when it removes every match', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw(), makeRaw({ RecallNumber: '30098' })]);
      const input = cpscSearchRecalls.input.parse({
        title_search: 'widget',
        hazard_search: 'asbestos',
      });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.total_found).toBe(0);
      expect(result.recalls).toEqual([]);
      const { notice } = getEnrichment(ctx);
      expect(notice).toContain('hazard_search');
      expect(notice).toContain('2 recalls matched before hazard_search');
    });

    it('matches on recall title alone and across title plus hazard/product/remedy (#48)', async () => {
      const battery27138 = makeRaw({
        RecallNumber: '27138',
        Title:
          'Arbor Scientific Recalls Digital Timers and Calipers Due to Risk of Serious Injury or Death from Battery Ingestion',
        Hazards: [
          {
            Name: 'The button batteries can be swallowed, posing an ingestion hazard.',
            HazardType: '',
            HazardTypeID: '',
          },
        ],
        Products: [
          {
            Name: 'Arbor Scientific Digital Stopwatch Timers and Digital Calipers',
            Description: '',
            Model: '',
            Type: '',
            CategoryID: '',
            NumberOfUnits: 'About 720',
          },
        ],
        Remedies: [{ Name: 'Remove the button cell batteries immediately.' }],
        Description: 'Digital timers sold online.',
      });
      const crossField = makeRaw({
        RecallNumber: '27139',
        Title: 'ACME Recalls Lithium Scooters',
        Hazards: [{ Name: 'Thermal runaway fire hazard', HazardType: '', HazardTypeID: '' }],
        Products: [
          {
            Name: 'Electric Scooter',
            Description: '',
            Model: '',
            Type: '',
            CategoryID: '',
            NumberOfUnits: '100',
          },
        ],
        Remedies: [{ Name: 'Stop use.' }],
      });
      const descriptionDecoy = makeRaw({
        RecallNumber: '27140',
        Title: 'ACME Widget Recall',
        Hazards: [{ Name: 'Fall hazard', HazardType: '', HazardTypeID: '' }],
        Products: [
          {
            Name: 'ACME Widget',
            Description: '',
            Model: '',
            Type: '',
            CategoryID: '',
            NumberOfUnits: '10',
          },
        ],
        Remedies: [{ Name: 'Stop use.' }],
        Description: 'Contains a battery ingestion warning only in the description.',
      });

      mockSearch.mockResolvedValueOnce([battery27138, descriptionDecoy]);
      const titleHit = await cpscSearchRecalls.handler(
        cpscSearchRecalls.input.parse({ hazard_search: 'battery ingestion' }),
        ctx,
      );
      expect(titleHit.recalls.map((r) => r.recall_number)).toEqual(['27138']);
      expect(mockSearch.mock.calls[0]![0]).toEqual({ RecallDateStart: '1970-01-01' });

      mockSearch.mockResolvedValueOnce([crossField, descriptionDecoy]);
      const across = await cpscSearchRecalls.handler(
        cpscSearchRecalls.input.parse({ hazard_search: 'lithium thermal' }),
        createMockContext({ errors: cpscSearchRecalls.errors }),
      );
      expect(across.recalls.map((r) => r.recall_number)).toEqual(['27139']);
    });

    it('mentions all four fields including recall titles in the hazard-only zero-match notice (#48)', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      await cpscSearchRecalls.handler(
        cpscSearchRecalls.input.parse({ hazard_search: 'asbestos' }),
        ctx,
      );
      const notice = String(getEnrichment(ctx).notice);
      expect(notice).toContain('hazard descriptions');
      expect(notice).toContain('product names');
      expect(notice).toContain('remedy instructions');
      expect(notice).toContain('recall titles');
    });

    it('leaves the hazard_search count out when the other filters already matched nothing', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      const input = cpscSearchRecalls.input.parse({
        title_search: 'chandelier',
        hazard_search: 'fire',
      });
      await cpscSearchRecalls.handler(input, ctx);

      expect(getEnrichment(ctx).notice).not.toContain('before hazard_search');
    });
  });

  describe('offset paging', () => {
    /** Ten distinguishable recalls, numbered 30000..30009. */
    const tenRaws = () =>
      Array.from({ length: 10 }, (_, i) => makeRaw({ RecallNumber: `3000${i}` }));

    it('returns the second page for offset + limit', async () => {
      mockSearch.mockResolvedValueOnce(tenRaws());
      const input = cpscSearchRecalls.input.parse({ title_search: 'widget', limit: 3, offset: 3 });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.recalls.map((r) => r.recall_number)).toEqual(['30003', '30004', '30005']);
      expect(result.total_found).toBe(10);
      expect(result.offset).toBe(3);
      expect(result.has_more).toBe(true);
    });

    it('returns an empty page (not an error) for an offset past total_found', async () => {
      mockSearch.mockResolvedValueOnce(tenRaws());
      const input = cpscSearchRecalls.input.parse({ title_search: 'widget', limit: 5, offset: 50 });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.recalls).toEqual([]);
      expect(result.total_found).toBe(10);
      expect(result.offset).toBe(50);
      expect(result.has_more).toBe(false);
    });

    it('sets has_more false on the final page and true on every earlier page', async () => {
      mockSearch.mockResolvedValueOnce(tenRaws());
      const first = await cpscSearchRecalls.handler(
        cpscSearchRecalls.input.parse({ title_search: 'widget', limit: 5, offset: 0 }),
        ctx,
      );
      expect(first.has_more).toBe(true);

      mockSearch.mockResolvedValueOnce(tenRaws());
      const last = await cpscSearchRecalls.handler(
        cpscSearchRecalls.input.parse({ title_search: 'widget', limit: 5, offset: 5 }),
        ctx,
      );
      expect(last.recalls).toHaveLength(5);
      expect(last.has_more).toBe(false);
    });

    it('returns a short final page when offset + limit overruns the set', async () => {
      mockSearch.mockResolvedValueOnce(tenRaws());
      const input = cpscSearchRecalls.input.parse({ title_search: 'widget', limit: 5, offset: 8 });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.recalls.map((r) => r.recall_number)).toEqual(['30008', '30009']);
      expect(result.has_more).toBe(false);
    });

    it('reports truncated exactly when has_more, on every page shape', async () => {
      const cases = [
        { limit: 5, offset: 0, has_more: true },
        { limit: 5, offset: 3, has_more: true },
        { limit: 5, offset: 5, has_more: false },
        { limit: 5, offset: 8, has_more: false },
        { limit: 20, offset: 0, has_more: false },
        { limit: 5, offset: 10, has_more: false },
        { limit: 5, offset: 50, has_more: false },
      ];
      for (const { limit, offset, has_more } of cases) {
        mockSearch.mockResolvedValueOnce(tenRaws());
        const result = await cpscSearchRecalls.handler(
          cpscSearchRecalls.input.parse({ title_search: 'widget', limit, offset }),
          createMockContext({ errors: cpscSearchRecalls.errors }),
        );
        expect({ limit, offset, has_more: result.has_more }).toEqual({ limit, offset, has_more });
        expect(result.truncated).toBe(result.has_more);
      }
    });

    it('explains an exhausted page with a notice naming total_found', async () => {
      mockSearch.mockResolvedValueOnce(tenRaws());
      const result = await cpscSearchRecalls.handler(
        cpscSearchRecalls.input.parse({ title_search: 'widget', limit: 5, offset: 10 }),
        ctx,
      );

      expect(result).toMatchObject({ recalls: [], total_found: 10, truncated: false });
      expect(getEnrichment(ctx).notice).toContain('10 matching recalls');
    });

    it('adds no notice to a non-empty page that fits', async () => {
      for (const offset of [0, 5, 9]) {
        mockSearch.mockResolvedValueOnce(tenRaws());
        const pageCtx = createMockContext({ errors: cpscSearchRecalls.errors });
        await cpscSearchRecalls.handler(
          cpscSearchRecalls.input.parse({ title_search: 'widget', limit: 5, offset }),
          pageCtx,
        );
        expect(getEnrichment(pageCtx).notice).toBeUndefined();
      }
    });

    it('defaults offset to 0', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      const input = cpscSearchRecalls.input.parse({ title_search: 'widget' });
      const result = await cpscSearchRecalls.handler(input, ctx);

      expect(result.offset).toBe(0);
    });

    it('rejects a negative offset', () => {
      expect(() => cpscSearchRecalls.input.parse({ offset: -1 })).toThrow();
    });

    it('applies hazard_search before the offset/limit window', async () => {
      /** Six matching records interleaved with six non-matching ones. */
      const raws = Array.from({ length: 12 }, (_, i) =>
        makeRaw({
          RecallNumber: `310${String(i).padStart(2, '0')}`,
          Hazards: [
            {
              Name: i % 2 === 0 ? 'Laceration hazard' : 'Fire hazard',
              HazardType: '',
              HazardTypeID: '',
            },
          ],
        }),
      );
      mockSearch.mockResolvedValueOnce(raws);
      const input = cpscSearchRecalls.input.parse({
        hazard_search: 'laceration',
        limit: 2,
        offset: 2,
      });
      const result = await cpscSearchRecalls.handler(input, ctx);

      // Filter keeps the six even-indexed records; the window is a slice of those.
      expect(result.total_found).toBe(6);
      expect(result.recalls.map((r) => r.recall_number)).toEqual(['31004', '31006']);
      expect(result.truncated).toBe(true);
      expect(result.has_more).toBe(true);
    });

    it('format surfaces the offset and the next-page call', () => {
      const paged = formatText(
        makeFormatResult(undefined, {
          total_found: 40,
          truncated: true,
          offset: 20,
          has_more: true,
        }),
      );
      expect(paged).toContain(
        'Showing 1 of 40 recalls (truncated), starting at offset 20. More available — repeat with offset 21.',
      );

      const done = formatText(
        makeFormatResult(undefined, {
          total_found: 40,
          truncated: false,
          offset: 39,
          has_more: false,
        }),
      );
      expect(done).toContain('Showing 1 of 40 recalls, starting at offset 39.');
      expect(done).not.toContain('More available');
      expect(done).not.toContain('truncated');

      const single = formatText(makeFormatResult());
      expect(single).toContain('Showing 1 of 1 recalls, starting at offset 0.');
      expect(single).not.toContain('truncated');
    });

    it('format states zero matches plainly rather than as an empty window', () => {
      const text = formatText(makeFormatResult(undefined, { recalls: [], total_found: 0 }));

      expect(text).toContain('No recalls matched the search criteria.');
      expect(text).not.toContain('Showing 0 of 0');
    });
  });

  describe('upstream error classification', () => {
    it('routes a non-retryable service error to upstream_rejected', async () => {
      mockSearch.mockRejectedValueOnce(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'CPSC rejected the request: Invalid date format.',
          { retryable: false },
        ),
      );
      const input = cpscSearchRecalls.input.parse({ product_name: 'widget' });
      await expect(cpscSearchRecalls.handler(input, ctx)).rejects.toMatchObject({
        message: 'CPSC rejected the request: Invalid date format.',
        data: { reason: 'upstream_rejected', retryable: false },
      });
    });

    it('keeps a transient service error on upstream_error and carries the upstream message', async () => {
      mockSearch.mockRejectedValueOnce(new Error('network error'));
      const input = cpscSearchRecalls.input.parse({ product_name: 'widget' });
      await expect(cpscSearchRecalls.handler(input, ctx)).rejects.toMatchObject({
        message: 'CPSC API request failed: network error',
        data: { reason: 'upstream_error', retryable: true },
      });
    });

    it('treats an McpError without a retryable flag as transient', async () => {
      mockSearch.mockRejectedValueOnce(
        new McpError(JsonRpcErrorCode.Timeout, 'CPSC API request timed out.'),
      );
      const input = cpscSearchRecalls.input.parse({ title_search: 'widget' });
      await expect(cpscSearchRecalls.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'upstream_error', retryable: true },
      });
    });
  });

  /** Run the handler with `args` against `raws` and return the params object the service received. */
  const upstreamParamsFor = async (args: Record<string, unknown>, raws: unknown[] = []) => {
    mockSearch.mockResolvedValueOnce(raws);
    await cpscSearchRecalls.handler(cpscSearchRecalls.input.parse(args), ctx);
    return mockSearch.mock.calls[0]![0] as Record<string, string>;
  };

  /** Run the handler with `args` against `raws` and return the matched recall numbers. */
  const matchedNumbers = async (args: Record<string, unknown>, raws: unknown[]) => {
    mockSearch.mockResolvedValueOnce(raws);
    const result = await cpscSearchRecalls.handler(
      cpscSearchRecalls.input.parse({ limit: 200, ...args }),
      createMockContext({ errors: cpscSearchRecalls.errors }),
    );
    return result.recalls.map((r) => r.recall_number);
  };

  describe('search criteria', () => {
    const noCriterion = [
      {},
      { limit: 5, offset: 10 },
      { title_search: '' },
      { hazard_search: '   ' },
      { product_name: '  ' },
      { date_start: '', updated_end: '' },
    ];
    for (const args of noCriterion) {
      it(`rejects ${JSON.stringify(args)} with missing_criteria before any upstream call`, async () => {
        const input = cpscSearchRecalls.input.parse(args);
        await expect(cpscSearchRecalls.handler(input, ctx)).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'missing_criteria' },
        });
        expect(mockSearch).not.toHaveBeenCalled();
      });
    }

    it('reports missing_criteria on both surfaces with a hint that points browsing to cpsc_get_recent', async () => {
      const result = await runToolContract(cpscSearchRecalls, { hazard: '  ', limit: 5 } as never);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'missing_criteria',
            recovery: { hint: expect.stringContaining('cpsc_get_recent') },
          },
        },
      });
      expect(wireText(result)).toContain('cpsc_get_recent');
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('does not forward a blank filter given alongside a real one', async () => {
      expect(await upstreamParamsFor({ product_name: '  ', title_search: 'crib' })).toEqual({
        RecallTitle: '[cç]r[iìíîïıİ]b',
      });
    });

    it('accepts a date range alone, a single date bound, hazard_search alone, and the hazard alias', async () => {
      const accepted = [
        { date_start: '2015-01-01', date_end: '2015-12-31' },
        { date_end: '2015-12-31' },
        { updated_start: '2025-01-01' },
        { hazard_search: 'fire' },
      ];
      for (const args of accepted) {
        mockSearch.mockResolvedValueOnce([]);
        await expect(
          cpscSearchRecalls.handler(
            cpscSearchRecalls.input.parse(args),
            createMockContext({ errors: cpscSearchRecalls.errors }),
          ),
        ).resolves.toMatchObject({ total_found: 0 });
      }
      mockSearch.mockResolvedValueOnce([]);
      const viaAlias = await runToolContract(cpscSearchRecalls, { hazard: 'fire' } as never);
      expect(viaAlias.isError).toBeFalsy();
    });

    it('treats a padded value exactly like the trimmed one', async () => {
      const raws = [makeRaw({ Title: 'ACME Crib Recall' }), makeRaw({ RecallNumber: '25044' })];
      const padded = await upstreamParamsFor({ title_search: ' crib ' }, raws);
      mockSearch.mockClear();
      const plain = await upstreamParamsFor({ title_search: 'crib' }, raws);

      expect(padded).toEqual(plain);
      expect(await matchedNumbers({ title_search: ' crib ' }, raws)).toEqual(
        await matchedNumbers({ title_search: 'crib' }, raws),
      );
    });

    it('keeps every input field optional in the schema itself', () => {
      expect(() => cpscSearchRecalls.input.parse({})).not.toThrow();
      expect(cpscSearchRecalls.input.def.type).toBe('object');
      expect(cpscSearchRecalls.input.def.checks ?? []).toHaveLength(0);
    });
  });

  describe('text filter length', () => {
    const TEXT_FILTERS = [
      'query',
      'product_name',
      'manufacturer',
      'retailer',
      'importer',
      'distributor',
      'title_search',
      'description_search',
      'remedy',
      'injury_search',
      'hazard_search',
      'manufacturer_country',
    ];

    it('advertises maxLength 500 on every text filter', () => {
      const { properties } = z.toJSONSchema(cpscSearchRecalls.input) as {
        properties: Record<string, { maxLength?: number }>;
      };
      for (const filter of TEXT_FILTERS) {
        expect({ filter, maxLength: properties[filter]?.maxLength }).toEqual({
          filter,
          maxLength: 500,
        });
      }
    });

    for (const filter of [...TEXT_FILTERS, 'hazard']) {
      it(`accepts 500 characters on ${filter} and rejects 501 before any upstream request`, async () => {
        mockSearch.mockResolvedValueOnce([makeRaw()]);
        const accepted = await runToolContract(cpscSearchRecalls, {
          [filter]: 'a'.repeat(500),
        } as never);
        expect(accepted.isError).toBeFalsy();
        expect(mockSearch).toHaveBeenCalledTimes(1);

        mockSearch.mockClear();
        const rejected = await runToolContract(cpscSearchRecalls, {
          [filter]: 'a'.repeat(501),
        } as never);
        expect(rejected.isError).toBe(true);
        expect(rejected.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            data: { reason: 'invalid_arguments' },
          },
        });
        expect(wireText(rejected)).toContain(filter === 'hazard' ? 'hazard_search' : filter);
        expect(mockSearch).not.toHaveBeenCalled();
      });
    }
  });

  describe('multi-word text filters', () => {
    const graco = makeRaw({
      RecallNumber: '10212',
      Title: 'Graco Recalls Drop-Side Cribs Due to Entrapment',
    });
    const gracoStroller = makeRaw({ RecallNumber: '20001', Title: 'Graco Recalls Strollers' });
    const acmeCrib = makeRaw({ RecallNumber: '20002', Title: 'ACME Recalls Cribs' });
    const raws = [graco, gracoStroller, acmeCrib];

    it('matches records containing every word, in any order and any case', async () => {
      expect(await matchedNumbers({ title_search: 'Graco crib' }, raws)).toEqual(['10212']);
      expect(await matchedNumbers({ title_search: 'crib GRACO' }, raws)).toEqual(['10212']);
    });

    it('yields no match when any one word appears nowhere', async () => {
      expect(await matchedNumbers({ title_search: 'Graco zzzq' }, raws)).toEqual([]);
    });

    it('forwards only the longest word upstream, the first on a tie', async () => {
      expect(await upstreamParamsFor({ title_search: 'Graco crib' })).toEqual({
        RecallTitle: 'gr[aàáâãäå][cç][oòóôõöø]',
      });
      mockSearch.mockClear();
      expect(await upstreamParamsFor({ title_search: 'crib   Graco' })).toEqual({
        RecallTitle: 'gr[aàáâãäå][cç][oòóôõöø]',
      });
      mockSearch.mockClear();
      expect(await upstreamParamsFor({ product_name: 'baby crib' })).toEqual({
        ProductName: 'b[aàáâãäå]b[yýÿ]',
      });
    });

    it('forwards the longest punctuation-free fragment, so no apostrophe or dash reaches CPSC', async () => {
      expect(
        await upstreamParamsFor({ title_search: "Fisher-Price Rock 'n Play sleeper" }),
      ).toEqual({ RecallTitle: '[sšş][lł][eèéêë][eèéêë]p[eèéêë]r' });
      mockSearch.mockClear();
      expect(await upstreamParamsFor({ title_search: "Children's" })).toEqual({
        RecallTitle: '[cç]h[iìíîïıİ][lł][dđ]r[eèéêë][nñ]',
      });
      mockSearch.mockClear();
      expect(await upstreamParamsFor({ manufacturer: 'O’Neill’s toys' })).toEqual({
        Manufacturer: '[nñ][eèéêë][iìíîïıİ][lł][lł]',
      });
    });

    it('forwards nothing upstream for "and" alongside another filter, while still checking it locally', async () => {
      const ampersand = makeRaw({ RecallNumber: '20003', Title: 'Black & Decker Recall' });
      expect(
        await upstreamParamsFor({ title_search: 'and', product_name: 'widget' }, [ampersand]),
      ).toEqual({ ProductName: 'w[iìíîïıİ][dđ]g[eèéêë]t' });
      expect(await matchedNumbers({ title_search: 'and', product_name: 'widget' }, raws)).toEqual(
        [],
      );
      expect(
        await matchedNumbers({ title_search: 'and', product_name: 'widget' }, [ampersand, graco]),
      ).toEqual(['20003']);
    });

    it('matches straight and curly apostrophes interchangeably', async () => {
      const curly = makeRaw({
        RecallNumber: '20004',
        Title: 'The Children’s Place Recalls Pajamas',
      });
      const straight = makeRaw({ RecallNumber: '20005', Title: "Children's Robes Recalled" });
      const opening = makeRaw({ RecallNumber: '20006', Title: 'Rock ‘n Play Sleepers Recalled' });
      const all = [curly, straight, opening];

      expect(await matchedNumbers({ title_search: "Children's" }, all)).toEqual(['20004', '20005']);
      expect(await matchedNumbers({ title_search: 'children’s' }, all)).toEqual(['20004', '20005']);
      expect(await matchedNumbers({ title_search: "rock 'n play" }, all)).toEqual(['20006']);
    });

    it('matches CPSC wildcard characters literally', async () => {
      const underscore = makeRaw({ RecallNumber: '26600', Title: 'Model_X Heater Recall' });
      const percent = makeRaw({ RecallNumber: '26601', Title: '50% Off Chairs Recall' });
      const plain = makeRaw({ RecallNumber: '26602', Title: 'Heater Recall' });
      const all = [underscore, percent, plain];

      expect(await matchedNumbers({ title_search: '_' }, all)).toEqual(['26600']);
      expect(await matchedNumbers({ title_search: '50%' }, all)).toEqual(['26601']);
      expect(await matchedNumbers({ title_search: '[a-z]' }, all)).toEqual([]);
    });

    it('still forwards % and _ upstream, where they can only widen the fetch', async () => {
      expect(await upstreamParamsFor({ title_search: '50%' })).toEqual({ RecallTitle: '50%' });
      mockSearch.mockClear();
      expect(await upstreamParamsFor({ title_search: 'Model_X' })).toEqual({
        RecallTitle: 'm[oòóôõöø][dđ][eèéêë][lł]_x',
      });
    });

    /**
     * CPSC reads `[…]` as a character class, which can exclude the record that holds the
     * brackets literally: `RecallDescription=[mm][dd][yy]` omits the one description
     * containing "[mm][dd][yy]". The forwarded word therefore never carries literal caller brackets.
     */
    it('forwards no caller bracket upstream, and still matches a bracketed value literally', async () => {
      expect(await upstreamParamsFor({ description_search: '[mm][dd][yy]' })).toEqual({
        RecallDescription: 'mm',
      });
      mockSearch.mockClear();
      expect(await upstreamParamsFor({ title_search: 'Cr[i]b recall' })).toEqual({
        RecallTitle: 'r[eèéêë][cç][aàáâãäå][lł][lł]',
      });

      const literal = makeRaw({
        RecallNumber: '09242',
        Description: 'The date code is printed as [mm][dd][yy] on the base.',
      });
      const classMatch = makeRaw({ RecallNumber: '26036', Description: 'Sold in mdy packs.' });
      expect(
        await matchedNumbers({ description_search: '[mm][dd][yy]' }, [literal, classMatch]),
      ).toEqual(['09242']);
    });

    it('forwards at most 200 URL-encoded bytes of a long word, and checks the whole word locally', async () => {
      const longX = 'x'.repeat(300);
      expect(await upstreamParamsFor({ title_search: longX })).toEqual({
        RecallTitle: 'x'.repeat(200),
      });

      const prefixOnly = makeRaw({ RecallNumber: '20011', Title: `${'x'.repeat(200)} Recall` });
      const whole = makeRaw({ RecallNumber: '20012', Title: `${longX} Recall` });
      expect(await matchedNumbers({ title_search: longX }, [prefixOnly, whole])).toEqual(['20012']);
    });

    it('lets the words of an array-field filter match across entries', async () => {
      const split = makeRaw({
        RecallNumber: '20007',
        Products: [
          {
            Name: 'Baby Stroller',
            Description: '',
            Model: '',
            Type: '',
            CategoryID: '',
            NumberOfUnits: '',
          },
          {
            Name: 'Car Seat',
            Description: '',
            Model: '',
            Type: '',
            CategoryID: '',
            NumberOfUnits: '',
          },
        ],
      });
      const fisher = makeRaw({
        RecallNumber: '20008',
        Manufacturers: [{ Name: 'Fisher-Price, Inc.', CompanyID: '' }],
      });

      expect(await matchedNumbers({ product_name: 'seat stroller' }, [split, fisher])).toEqual([
        '20007',
      ]);
      expect(await matchedNumbers({ manufacturer: 'Fisher Price' }, [split, fisher])).toEqual([
        '20008',
      ]);
    });

    it('lets hazard_search words match across hazards, product names, and remedy text', async () => {
      const acrossFields = makeRaw({
        RecallNumber: '20009',
        Hazards: [{ Name: 'Tip-over hazard', HazardType: '', HazardTypeID: '' }],
        Products: [
          {
            Name: 'Six-Drawer Dresser',
            Description: '',
            Model: '',
            Type: '',
            CategoryID: '',
            NumberOfUnits: '',
          },
        ],
      });
      const hazardOnly = makeRaw({
        RecallNumber: '20010',
        Hazards: [{ Name: 'Tip-over hazard', HazardType: '', HazardTypeID: '' }],
      });

      expect(
        await matchedNumbers({ hazard_search: 'dresser tip-over' }, [acrossFields, hazardOnly]),
      ).toEqual(['20009']);
    });

    /**
     * Each filter's words must all land in the one field CPSC matches for it; a record
     * carrying the same words only in another field is a decoy that must not match.
     */
    const fieldCases: Array<{ filter: string; field: Record<string, unknown> }> = [
      {
        filter: 'product_name',
        field: {
          Products: [
            {
              Name: 'Beta Alpha Lamp',
              Description: '',
              Model: '',
              Type: '',
              CategoryID: '',
              NumberOfUnits: '',
            },
          ],
        },
      },
      {
        filter: 'manufacturer',
        field: { Manufacturers: [{ Name: 'Beta Alpha Co', CompanyID: '' }] },
      },
      { filter: 'retailer', field: { Retailers: [{ Name: 'Beta Alpha Stores', CompanyID: '' }] } },
      { filter: 'importer', field: { Importers: [{ Name: 'Beta Alpha Imports', CompanyID: '' }] } },
      {
        filter: 'distributor',
        field: { Distributors: [{ Name: 'Beta Alpha Supply', CompanyID: '' }] },
      },
      { filter: 'title_search', field: { Title: 'Beta Alpha Recalls Lamps' } },
      { filter: 'description_search', field: { Description: 'Sold in beta and alpha colors.' } },
      { filter: 'remedy', field: { Remedies: [{ Name: 'Contact Beta Alpha for a refund.' }] } },
      { filter: 'injury_search', field: { Injuries: [{ Name: 'Beta alpha injury reported.' }] } },
      {
        filter: 'hazard_search',
        field: { Hazards: [{ Name: 'Beta alpha hazard', HazardType: '', HazardTypeID: '' }] },
      },
    ];
    for (const { filter, field } of fieldCases) {
      it(`checks ${filter} words against its own field only`, async () => {
        const hit = makeRaw({ RecallNumber: '21001', ...field });
        const decoy = makeRaw({
          RecallNumber: '21002',
          ...(filter === 'title_search' || filter === 'hazard_search'
            ? { Description: 'Beta Alpha Recalls Lamps' }
            : { Title: 'Beta Alpha Recall' }),
        });

        expect(await matchedNumbers({ [filter]: 'alpha beta' }, [hit, decoy])).toEqual(['21001']);
      });
    }

    it('runs word checks before total_found, the zero-match check, and the offset window', async () => {
      const mixed = Array.from({ length: 12 }, (_, i) =>
        makeRaw({
          RecallNumber: `320${String(i).padStart(2, '0')}`,
          Title: i % 2 === 0 ? 'Graco Crib Recall' : 'Graco Stroller Recall',
        }),
      );
      mockSearch.mockResolvedValueOnce(mixed);
      const result = await cpscSearchRecalls.handler(
        cpscSearchRecalls.input.parse({ title_search: 'graco crib', limit: 2, offset: 2 }),
        ctx,
      );

      expect(result.total_found).toBe(6);
      expect(result.recalls.map((r) => r.recall_number)).toEqual(['32004', '32006']);
      expect(result.has_more).toBe(true);
    });

    it('keeps a single-word value on the same upstream call and result set', async () => {
      const chandeliers = [
        makeRaw({ RecallNumber: '22001', Title: 'Currey Recalls Chandeliers' }),
        makeRaw({ RecallNumber: '22002', Title: 'CHANDELIER recall' }),
      ];
      expect(await upstreamParamsFor({ title_search: 'chandelier' }, chandeliers)).toEqual({
        RecallTitle: '[cç]h[aàáâãäå][nñ][dđ][eèéêë][lł][iìíîïıİ]',
      });
      expect(await matchedNumbers({ title_search: 'chandelier' }, chandeliers)).toEqual([
        '22001',
        '22002',
      ]);
    });

    it('suggests fewer words when a multi-word filter matches nothing', async () => {
      mockSearch.mockResolvedValueOnce(raws);
      await cpscSearchRecalls.handler(
        cpscSearchRecalls.input.parse({ title_search: 'Graco zzzq' }),
        ctx,
      );
      expect(getEnrichment(ctx).notice).toContain('fewer words');
    });
  });

  describe('normalized text matching (#50)', () => {
    it('matches across apostrophes, marks, accents, special Latin letters, dashes, quotes, and standalone &', async () => {
      const records = [
        makeRaw({
          RecallNumber: '40001',
          Retailers: [{ Name: "Kohl's® Department Stores", CompanyID: '' }],
        }),
        makeRaw({
          RecallNumber: '40002',
          Retailers: [{ Name: 'Kohls™ Online', CompanyID: '' }],
        }),
        makeRaw({
          RecallNumber: '40003',
          Title: "Children's Pajamas Recalled",
        }),
        makeRaw({
          RecallNumber: '40004',
          Title: 'Black & Decker® Space Heater Recall',
        }),
        makeRaw({
          RecallNumber: '40005',
          Title: 'Black and Decker© Toaster Recall',
        }),
        makeRaw({
          RecallNumber: '40006',
          Title: 'Tylö Sauna Heaters Recall',
        }),
        makeRaw({
          RecallNumber: '40007',
          Title: 'KÜHL & Konges Sløjd — VÄRDEFULL LÍLLÉbaby Arçelik',
        }),
        makeRaw({
          RecallNumber: '40008',
          Manufacturers: [{ Name: 'STARKİM A.Ş.', CompanyID: '' }],
        }),
        makeRaw({
          RecallNumber: '40009',
          Manufacturers: [{ Name: 'ROGAŠKA Łódź Đakovo', CompanyID: '' }],
        }),
        makeRaw({
          RecallNumber: '40010',
          Title: 'Tempered‑Glass 10” Fan and 27" Monitor',
        }),
        makeRaw({
          RecallNumber: '40011',
          Title: 'Plain 10 Fan and 8-« inches ^ `',
        }),
        makeRaw({
          RecallNumber: '40012',
          Retailers: [{ Name: 'H&M Stores', CompanyID: '' }],
        }),
      ];

      expect(await matchedNumbers({ retailer: 'Kohls' }, records)).toEqual(['40001', '40002']);
      expect(await matchedNumbers({ retailer: "Kohl's" }, records)).toEqual(['40001', '40002']);
      expect(await matchedNumbers({ title_search: 'childrens pajamas' }, records)).toEqual([
        '40003',
      ]);
      expect(await matchedNumbers({ title_search: 'Black and Decker' }, records)).toEqual([
        '40004',
        '40005',
      ]);
      expect(await matchedNumbers({ title_search: 'Black & Decker' }, records)).toEqual([
        '40004',
        '40005',
      ]);
      expect(await matchedNumbers({ title_search: 'Tylo sauna' }, records)).toEqual(['40006']);
      expect(await matchedNumbers({ title_search: '"space heater"' }, records)).toEqual(['40004']);
      expect(await matchedNumbers({ title_search: '“space heater”' }, records)).toEqual(['40004']);
      expect(
        await matchedNumbers(
          { title_search: 'Kuhl Konges Slojd Vardefull Lillebaby Arcelik' },
          records,
        ),
      ).toEqual(['40007']);
      expect(await matchedNumbers({ manufacturer: 'Starkim A.S.' }, records)).toEqual(['40008']);
      expect(await matchedNumbers({ manufacturer: 'Rogaska Lodz Dakovo' }, records)).toEqual([
        '40009',
      ]);
      expect(await matchedNumbers({ title_search: 'tempered-glass 10" 27”' }, records)).toEqual([
        '40010',
      ]);
      // 10" must not match plain "10" without an inch mark, and « stays untouched (not folded to ").
      expect(await matchedNumbers({ title_search: '10"' }, [records[10]!])).toEqual([]);
      expect(await matchedNumbers({ title_search: '8-« inches' }, records)).toEqual(['40011']);
      expect(
        await matchedNumbers({ title_search: '10"' }, [
          makeRaw({ RecallNumber: '40099', Title: '10« inches' }),
        ]),
      ).toEqual([]);
      expect(
        await matchedNumbers({ title_search: '10«' }, [
          makeRaw({ RecallNumber: '40098', Title: '10" inches' }),
        ]),
      ).toEqual([]);
      // ASCII ^ and ` survive NFD + \p{Mn}.
      expect(await matchedNumbers({ title_search: '^ `' }, records)).toEqual(['40011']);
      expect(await matchedNumbers({ title_search: '^' }, [records[0]!])).toEqual([]);
      // Attached & stays attached and does not match "H and M".
      expect(await matchedNumbers({ retailer: 'H&M' }, records)).toEqual(['40012']);
      expect(await matchedNumbers({ retailer: 'H and M' }, records)).toEqual([]);

      // Quoted digit-ending terms strip surrounding quotes; inch marks stay intact (V1-F1).
      const digitRecords = [
        makeRaw({
          RecallNumber: '40101',
          Title: '2024 Model Recall',
          Description: 'Uses CR2032 battery.',
        }),
        makeRaw({ RecallNumber: '40102', Title: '10” Circular Saw Blades Recall' }),
        makeRaw({ RecallNumber: '40103', Title: 'Plain 10 Pack Recall' }),
      ];
      expect(await matchedNumbers({ title_search: '"2024"' }, digitRecords)).toEqual(['40101']);
      expect(await matchedNumbers({ description_search: '"CR2032"' }, digitRecords)).toEqual([
        '40101',
      ]);
      expect(await matchedNumbers({ title_search: '"10"' }, digitRecords)).toEqual([
        '40102',
        '40103',
      ]);
      expect(await matchedNumbers({ title_search: '10"' }, digitRecords)).toEqual(['40102']);
      expect(await matchedNumbers({ title_search: '"10" saw"' }, digitRecords)).toEqual(['40102']);
    });

    it.each(['"', '""', '“”', '"""', "'", '’', '®', '™', '©', ' " ', '&', '& &', '"&"', ' & — '])(
      'rejects nonblank punctuation-only or standalone-& filter %j with -32602 before any upstream call',
      async (bad) => {
        for (const key of ['title_search', 'retailer', 'hazard_search', 'hazard']) {
          const result = await runToolContract(cpscSearchRecalls, { [key]: bad } as never);
          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.InvalidParams,
              data: { reason: 'invalid_arguments' },
            },
          });
        }
        expect(mockSearch).not.toHaveBeenCalled();
      },
    );

    it.each(['-', '–', '—', 'and'])(
      'keeps %j valid and sends the 1970-01-01 date floor when no upstream word remains',
      async (value) => {
        expect(await upstreamParamsFor({ title_search: value })).toEqual({
          RecallDateStart: '1970-01-01',
        });
      },
    );

    it('expands upstream fragments into CPSC character classes within byte caps without cutting a class', async () => {
      expect(await upstreamParamsFor({ title_search: 'Tylo' })).toEqual({
        RecallTitle: 't[yýÿ][lł][oòóôõöø]',
      });
      mockSearch.mockClear();
      expect(await upstreamParamsFor({ manufacturer: 'Starkim' })).toEqual({
        Manufacturer: '[sšş]t[aàáâãäå]rk[iìíîïıİ]m',
      });
      mockSearch.mockClear();
      expect(await upstreamParamsFor({ manufacturer: 'Rogaska' })).toEqual({
        Manufacturer: 'r[oòóôõöø]g[aàáâãäå][sšş]k[aàáâãäå]',
      });
      mockSearch.mockClear();
      expect(await upstreamParamsFor({ retailer: 'Kohls' })).toEqual({
        Retailer: 'k[oòóôõöø]h[lł]',
      });
      mockSearch.mockClear();
      expect(await upstreamParamsFor({ retailer: "Kohl's" })).toEqual({
        Retailer: 'k[oòóôõöø]h[lł]',
      });
      mockSearch.mockClear();
      expect(await upstreamParamsFor({ title_search: 's' })).toEqual({
        RecallTitle: '[sšş]',
      });
      mockSearch.mockClear();
      expect(await upstreamParamsFor({ retailer: 'H&M' })).toEqual({
        Retailer: 'h&m',
      });
      mockSearch.mockClear();
      const longA = await upstreamParamsFor({ title_search: 'a'.repeat(300) });
      const encodedTitle = new URLSearchParams({ w: longA.RecallTitle! }).toString().length - 2;
      expect(encodedTitle).toBeLessThanOrEqual(200);
      expect(longA.RecallTitle!.match(/\[/g)?.length).toBe(longA.RecallTitle!.match(/\]/g)?.length);

      mockSearch.mockClear();
      const longInjury = await upstreamParamsFor({ injury_search: 'a'.repeat(300) });
      const encodedInjury = new URLSearchParams({ w: longInjury.Injury! }).toString().length - 2;
      expect(encodedInjury).toBeLessThanOrEqual(160);
      expect(longInjury.Injury!.match(/\[/g)?.length).toBe(longInjury.Injury!.match(/\]/g)?.length);
    });
  });

  describe('zero-match notice', () => {
    const noticeFor = async (args: Record<string, unknown>) => {
      mockSearch.mockResolvedValueOnce([]);
      await cpscSearchRecalls.handler(cpscSearchRecalls.input.parse(args), ctx);
      return String(getEnrichment(ctx).notice);
    };

    it('suggests importer, retailer, or distributor when manufacturer was set', async () => {
      const notice = await noticeFor({ manufacturer: 'Samsung' });
      expect(notice).toContain('importer');
      expect(notice).toContain('retailer');
      expect(notice).toContain('distributor');
    });

    it('suggests widening the dates when a date bound was set', async () => {
      expect(await noticeFor({ product_name: 'crib', date_start: '2026-01-01' })).toContain(
        'date bounds',
      );
    });

    it('omits suggestions that do not apply', async () => {
      const notice = await noticeFor({ product_name: 'crib' });
      expect(notice).not.toContain('importer');
      expect(notice).not.toContain('date bounds');
      expect(notice).not.toContain('fewer words');
    });

    it('offers dropping the date bounds only when another criterion remains', async () => {
      expect(await noticeFor({ product_name: 'crib', date_start: '2026-01-01' })).toContain(
        'Widen or drop the date bounds.',
      );
      const datesOnly = await noticeFor({ date_start: '2099-01-01' });
      expect(datesOnly).toContain('Widen the date bounds.');
      expect(datesOnly).not.toContain('drop');
    });

    /**
     * Dropping hazard_search when it is the only criterion leaves a search with none, which
     * fails missing_criteria; and "matched before hazard_search" would count every recall.
     */
    it('suggests another hazard term, not dropping it, when hazard_search is the only criterion', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw(), makeRaw({ RecallNumber: '30098' })]);
      await cpscSearchRecalls.handler(
        cpscSearchRecalls.input.parse({ hazard_search: 'asbestos' }),
        ctx,
      );
      const notice = String(getEnrichment(ctx).notice);

      expect(notice).toContain('try another hazard term');
      expect(notice).not.toContain('drop hazard_search');
      expect(notice).not.toContain('matched before hazard_search');
    });

    it('always states the CPSC jurisdiction boundary', async () => {
      expect(await noticeFor({ product_name: 'insulin' })).toContain('FDA');
    });

    it('echoes each applied filter, trimmed, with blank date bounds dropped', async () => {
      mockSearch.mockResolvedValueOnce([]);
      await cpscSearchRecalls.handler(
        cpscSearchRecalls.input.parse({
          title_search: '  Graco   crib ',
          hazard_search: 'fire',
          date_start: '2020-01-01',
          date_end: '',
        }),
        ctx,
      );
      expect(getEnrichment(ctx).effectiveQuery).toBe(
        'title_search="Graco crib" AND hazard_search="fire" AND date_start=2020-01-01',
      );
    });
  });

  describe('date floor for searches with no upstream parameter', () => {
    it('sends RecallDateStart=1970-01-01 when hazard_search is the only filter', async () => {
      expect(await upstreamParamsFor({ hazard_search: 'fire' })).toEqual({
        RecallDateStart: '1970-01-01',
      });
    });

    it('sends the floor when every text filter forwards nothing upstream', async () => {
      expect(await upstreamParamsFor({ title_search: 'and', hazard_search: 'fire' })).toEqual({
        RecallDateStart: '1970-01-01',
      });
    });

    it('sends exactly the existing params when any filter or date bound maps upstream', async () => {
      const cases: Array<[Record<string, unknown>, Record<string, string>]> = [
        [{ title_search: 'crib', hazard_search: 'fire' }, { RecallTitle: '[cç]r[iìíîïıİ]b' }],
        [{ date_end: '2020-01-01' }, { RecallDateEnd: '2020-01-01' }],
        [
          { updated_start: '2025-01-01', hazard_search: 'fire' },
          { LastPublishDateStart: '2025-01-01' },
        ],
        [{ date_start: '2024-01-01' }, { RecallDateStart: '2024-01-01' }],
      ];
      for (const [args, expected] of cases) {
        mockSearch.mockClear();
        expect(await upstreamParamsFor(args)).toEqual(expected);
      }
    });
  });

  it('returns the entire matching set when it fits in the page cap', async () => {
    const matches = Array.from({ length: 43 }, (_, i) =>
      makeRaw({
        RecallNumber: String(i),
        Hazards: [{ Name: 'x'.repeat(2_000), HazardType: '', HazardTypeID: '' }],
      }),
    );
    mockSearch.mockResolvedValueOnce(matches);
    const result = await runToolContract(cpscSearchRecalls, {
      date_start: '2026-10-01',
      date_end: '2026-10-31',
      limit: 10_000,
    });
    const page = result.structuredContent as {
      recalls: unknown[];
      total_found: number;
      has_more: boolean;
      notice?: string;
    };
    expect(page.total_found).toBe(matches.length);
    expect(page.recalls).toHaveLength(matches.length);
    expect(page.has_more).toBe(false);
    expect(page.notice).toBeUndefined();
    expect(wireText(result)).toContain('[42]');
  });

  describe('count-based paging', () => {
    type Page = {
      recalls: { recall_number: string }[];
      has_more: boolean;
      truncated: boolean;
      notice?: string;
      offset: number;
      total_found: number;
    };
    const criteria = { date_start: '1970-01-01' };

    it.each([0, -1, 1.5])('rejects invalid limit %s before fetching', async (limit) => {
      const result = await runToolContract(cpscSearchRecalls, { ...criteria, limit });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(wireText(result)).toContain('invalid_arguments');
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('advertises a positive integer with default 20 and no maximum in clamp mode', () => {
      const limit = z.toJSONSchema(cpscSearchRecalls.input.shape.limit);
      expect(limit).toMatchObject({ type: 'integer', minimum: 1, default: 20 });
      expect(limit).not.toHaveProperty('maximum');
    });

    it('advertises and enforces the cap when clamp mode is disabled', async () => {
      const bounded = createCpscSearchRecalls(false);
      expect(z.toJSONSchema(bounded.input.shape.limit)).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: 500,
        default: 20,
      });
      expect(bounded.input.parse({ ...criteria, limit: 500 }).limit).toBe(500);
      const result = await runToolContract(bounded, { ...criteria, limit: 501 });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(wireText(result)).toContain('invalid_arguments');
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it.each([10_000, 10_001, 1e20])(
      'pages consecutively under oversized limit %s',
      async (limit) => {
        const all = Array.from({ length: 1003 }, (_, i) => makeRaw({ RecallNumber: String(i) }));
        mockSearch.mockResolvedValue(all);
        const seen: string[] = [];
        let offset = 0;
        for (const [count, hasMore] of [
          [500, true],
          [500, true],
          [3, false],
        ] as const) {
          const result = await runToolContract(cpscSearchRecalls, { ...criteria, limit, offset });
          const page = result.structuredContent as Page;
          const text = wireText(result);
          expect(page.recalls).toHaveLength(count);
          expect(page).toMatchObject({
            offset,
            total_found: all.length,
            has_more: hasMore,
            truncated: hasMore,
          });
          expect(text).toContain(`[${offset}]`);
          expect(text).toContain(`[${offset + count - 1}]`);
          seen.push(...page.recalls.map((row) => row.recall_number));
          offset += count;

          if (hasMore) {
            const notice = `Returned 500 of the ${limit} requested recalls: a page holds at most 500 recalls. Continue with offset ${offset} for the rest.`;
            expect(page.notice).toBe(notice);
            expect(text).toContain(notice);
          } else {
            expect(page.notice).toBeUndefined();
            expect(text).not.toContain('a page holds at most');
          }
        }

        expect(seen).toEqual(all.map((row) => row.RecallNumber));
        const exhausted = await runToolContract(cpscSearchRecalls, { ...criteria, limit, offset });
        expect(exhausted.structuredContent).toMatchObject({
          recalls: [],
          offset,
          has_more: false,
          truncated: false,
        });
        const notice = (exhausted.structuredContent as Page).notice;
        expect(notice).toContain('so this page is empty');
        expect(wireText(exhausted)).toContain(notice!);
      },
    );
  });

  /**
   * Search rows carry the date CPSC last published the record and its distributors, as
   * cpsc_get_recall does, from the records the one search request already fetched.
   */
  describe('last_updated and distributors', () => {
    const rei = 'Recreational Equipment, Inc. (REI), of Sumner, Washington';
    type Row = { recall_number: string; last_updated: string; distributors: string[] };
    const rowsOf = (result: { structuredContent?: unknown }) =>
      (result.structuredContent as { recalls: Row[] }).recalls;

    it('maps LastPublishDate to last_updated on every row, on both surfaces', async () => {
      mockSearch.mockResolvedValueOnce(
        ['04507', '04508', '04506', '04505'].map((n) =>
          makeRaw({
            RecallNumber: n,
            RecallDate: '2003-10-01T00:00:00',
            LastPublishDate: '2025-03-24T00:00:00',
          }),
        ),
      );
      const result = await runToolContract(cpscSearchRecalls, {
        updated_start: '2025-03-24',
        updated_end: '2025-03-24',
        date_end: '2004-01-01',
      });

      expect(rowsOf(result).map((r) => [r.recall_number, r.last_updated])).toEqual([
        ['04507', '2025-03-24'],
        ['04508', '2025-03-24'],
        ['04506', '2025-03-24'],
        ['04505', '2025-03-24'],
      ]);
      expect(wireText(result).split('**Last updated:** 2025-03-24\n')).toHaveLength(5);
      expect(wireText(result)).toContain('## [04505] — ACME Widget Recall (2003-10-01)');
      expect(mockSearch).toHaveBeenCalledTimes(1);
    });

    it('lists distributor names with blanks dropped, on both surfaces', async () => {
      mockSearch.mockResolvedValueOnce([
        makeRaw({
          RecallNumber: '27017',
          Distributors: [
            { Name: rei, CompanyID: '' },
            { Name: '', CompanyID: '' },
          ],
        }),
      ]);
      const result = await runToolContract(cpscSearchRecalls, {
        distributor: 'REI',
        date_start: '2026-10-01',
      });

      expect(rowsOf(result)).toMatchObject([{ recall_number: '27017', distributors: [rei] }]);
      expect(wireText(result)).toContain(`**Distributor:** ${rei}\n`);
      expect(mockSearch).toHaveBeenCalledTimes(1);
    });

    it('carries an empty distributors list and no distributor line when CPSC names none', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw({ Distributors: [] })]);
      const result = await runToolContract(cpscSearchRecalls, { title_search: 'widget' });

      expect(rowsOf(result)[0]?.distributors).toEqual([]);
      expect(wireText(result)).not.toContain('**Distributor');
      expect(() => cpscSearchRecalls.output.parse(result.structuredContent)).not.toThrow();
    });

    it('separates several distributors with "; " and escapes Markdown in content[] only', async () => {
      const names = ['Shop *Star* [1]', 'Acme, Inc.'];
      mockSearch.mockResolvedValueOnce([
        makeRaw({ Distributors: names.map((Name) => ({ Name, CompanyID: '' })) }),
      ]);
      const result = await runToolContract(cpscSearchRecalls, { title_search: 'widget' });

      expect(rowsOf(result)[0]?.distributors).toEqual(names);
      expect(wireText(result)).toContain('**Distributor:** Shop \\*Star\\* \\[1\\]; Acme, Inc.\n');
    });
  });

  /**
   * The wire envelope both client families read: `structuredContent` and the
   * `content[]` text channel must carry the same facts on success, and the same
   * reason plus recovery hint on failure.
   */
  describe('wire contract', () => {
    it('keeps a non-CPSC source visible without a verification link', async () => {
      const URL = 'https://www.cpsc.gov.example.org/a';
      mockSearch.mockResolvedValueOnce([makeRaw({ URL })]);
      const result = await runToolContract(cpscSearchRecalls, { title_search: 'ACME' });
      expect(result.structuredContent).toMatchObject({
        recalls: [
          { cpsc_url: URL, data_quality_notes: [expect.stringContaining('Invalid cpsc_url')] },
        ],
      });
      expect(result.structuredContent).not.toHaveProperty('recalls.0.cpsc_url_corrected');
      const text = wireText(result);
      expect(text).toContain(URL);
      expect(text).toContain('Invalid cpsc_url');
      expect(text).not.toContain('[View recall]');
    });

    it('keeps category-only products and separates the source URL from a corrected link', async () => {
      mockSearch.mockResolvedValueOnce([
        makeRaw({
          Products: [
            { Name: '', NumberOfUnits: '', Type: 'Shoes, Sandals & Boots', CategoryID: '2122' },
            { Name: 'A', NumberOfUnits: '12', Type: 'Toy Figures', CategoryID: '2192' },
          ],
          URL: 'hhttps://www.cpsc.gov/a',
        }),
      ]);
      const result = await runToolContract(cpscSearchRecalls, { title_search: 'ACME' });
      expect(result.structuredContent).toMatchObject({
        recalls: [
          {
            products: [
              { name: '', units_recalled: '', type: 'Shoes, Sandals & Boots', category_id: '2122' },
              { name: 'A', units_recalled: '12', type: 'Toy Figures', category_id: '2192' },
            ],
            cpsc_url: 'hhttps://www.cpsc.gov/a',
            cpsc_url_corrected: 'https://www.cpsc.gov/a',
            data_quality_notes: [expect.stringContaining('cpsc_url')],
          },
        ],
      });
      const text = wireText(result);
      expect(text).toContain('Type: Shoes, Sandals & Boots · Category ID: 2122');
      expect(text).toContain('A (12) · Type: Toy Figures · Category ID: 2192');
      expect(text).toContain('hhttps://www.cpsc.gov/a');
      expect(text).toContain('[View recall](<https://www.cpsc.gov/a>)');
      expect(text).toContain('server-derived');
    });

    it('carries the window and its paging state on both surfaces', async () => {
      mockSearch.mockResolvedValueOnce(
        Array.from({ length: 5 }, (_, i) => makeRaw({ RecallNumber: `2504${i}` })),
      );
      const result = await runToolContract(cpscSearchRecalls, { product_name: 'widget', limit: 2 });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        total_found: 5,
        truncated: true,
        offset: 0,
        has_more: true,
      });
      expect(() => cpscSearchRecalls.output.parse(result.structuredContent)).not.toThrow();

      const text = wireText(result);
      expect(text).toContain('Showing 2 of 5 recalls');
      expect(text).toContain('repeat with offset 2');
      expect(text).toContain('Fire hazard');
    });

    it('returns an empty page on both surfaces for an offset past total_found', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      const result = await runToolContract(cpscSearchRecalls, {
        product_name: 'widget',
        offset: 50,
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        recalls: [],
        total_found: 1,
        offset: 50,
        truncated: false,
        has_more: false,
        effectiveQuery: 'product_name="widget"',
        notice: expect.stringContaining('the 1 matching recall,'),
      });
      const text = wireText(result);
      expect(text).toContain('Showing 0 of 1 recalls');
      expect(text).toContain('> Offset 50');
      expect(echoedQuery(text)).toBe('product_name="widget"');
    });

    it('returns zero matches as a success on both surfaces, with the query and notice', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      const result = await runToolContract(cpscSearchRecalls, { title_search: 'xyzzyqqzz' });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        recalls: [],
        total_found: 0,
        truncated: false,
        has_more: false,
        effectiveQuery: 'title_search="xyzzyqqzz"',
        notice: expect.stringContaining('No recalls matched'),
      });
      expect(() =>
        cpscSearchRecalls.output
          .extend(cpscSearchRecalls.enrichment!)
          .parse(result.structuredContent),
      ).not.toThrow();
      const text = wireText(result);
      expect(echoedQuery(text)).toBe('title_search="xyzzyqqzz"');
      expect(text).toContain('> No recalls matched');
    });

    it('gives zero matches at a nonzero offset the zero-match notice, not an exhausted-page one', async () => {
      mockSearch.mockResolvedValueOnce([]);
      const result = await runToolContract(cpscSearchRecalls, {
        product_name: 'nothing',
        offset: 40,
      });

      const notice = (result.structuredContent as { notice?: string }).notice;
      expect(notice).toContain('No recalls matched');
      expect(notice).not.toContain('Offset 40');
    });

    it('carries the query echo and no notice on a non-empty page', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      const result = await runToolContract(cpscSearchRecalls, { hazard: '  fire ' } as never);

      expect(result.structuredContent).toMatchObject({ effectiveQuery: 'hazard_search="fire"' });
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(echoedQuery(wireText(result))).toBe('hazard_search="fire"');
    });

    it('declares no no_results error', () => {
      expect(cpscSearchRecalls.errors!.map((e) => e.reason)).not.toContain('no_results');
    });

    it('reports invalid_date_range with its recovery hint on both surfaces', async () => {
      const result = await runToolContract(cpscSearchRecalls, {
        date_start: '2026-06-01',
        date_end: '2026-01-01',
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_date_range' },
        },
      });
      expect(wireText(result)).toContain('Swap the two dates');
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('rejects an argument key the input schema does not declare', async () => {
      const result = await runToolContract(cpscSearchRecalls, {
        product_name: 'widget',
        sort_by: 'date',
      } as never);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining('sort_by'),
        },
      });
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it("accepts the upstream 'hazard' spelling as an alias for hazard_search", async () => {
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      const result = await runToolContract(cpscSearchRecalls, { hazard: 'fire' } as never);

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ total_found: 1 });
      expect(mockSearch).toHaveBeenCalledTimes(1);
    });
  });

  describe('missing recall listing supplement (#49)', () => {
    const makeListingRecall = (overrides?: Partial<ListingRecall>): ListingRecall => ({
      recallNumber: '26282',
      recallDate: '2026-04-16',
      title:
        'Weber Recalls Over 3.2 Million Metal Wire Bristle Grill Brushes Due to Ingestion Hazard',
      description: 'Metal wire bristle grill brushes sold nationwide. UPC 077924012345.',
      hazards: ['Small metal wire bristles can detach and pose an ingestion hazard.'],
      remedyOptions: ['Refund'],
      remedySummary:
        'Consumers should stop using the grill brushes and contact Weber for a refund.',
      injuries: 'Weber has received 38 reports of bristles detaching.',
      products: [
        {
          Name: 'Weber Metal Wire Bristle Grill Brushes',
          Description: '',
          Model: '',
          Type: '',
          CategoryID: '',
          NumberOfUnits: 'About 3.2 million',
        },
      ],
      manufacturers: ['Weber-Stephen Products LLC'],
      importers: [],
      retailers: ['Home Depot and Amazon nationwide'],
      distributors: [],
      manufacturerCountries: ['China'],
      cpscUrlCorrected:
        'https://www.cpsc.gov/Recalls/2026/Weber-Recalls-Over-3-2-Million-Metal-Wire-Bristle-Grill-Brushes-Due-to-Ingestion-Hazard',
      sourceNote:
        'Sourced from the CPSC recall listing CSV (Last-Modified 2026-04-20) because this recall is absent from the primary CPSC recall feed.',
      ...overrides,
    });

    it('merges listing recalls newest-first with API recalls, includes counts and descriptions, and omits last_updated/cpsc_url', async () => {
      const olderApi = makeRaw({
        RecallNumber: '25043',
        RecallDate: '2025-03-15T00:00:00',
        Title: 'Weber Older Grill Brush Recall',
        ManufacturerCountries: [{ Country: 'United States' }],
        RemedyOptions: [{ Option: 'Replace' }],
      });
      const newerApi = makeRaw({
        RecallNumber: '26900',
        RecallDate: '2026-05-01T00:00:00',
        Title: 'Weber Newer Grill Brush Recall',
        ManufacturerCountries: [{ Country: 'China' }],
        RemedyOptions: [{ Option: 'Repair' }],
      });
      mockSearch.mockResolvedValueOnce([newerApi, olderApi]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [makeListingRecall()],
        listingDate: '2026-04-20',
      });

      const result = await runToolContract(cpscSearchRecalls, {
        title_search: 'Weber grill brush',
        include: ['description', 'counts'],
      });

      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as {
        recalls: Array<Record<string, unknown>>;
        total_found: number;
        warnings_found?: number;
        counts: {
          by_year: Array<{ year: string; recalls: number }>;
          by_remedy_option: Array<{ option: string; recalls: number }>;
          by_country: Array<{ country: string; recalls: number }>;
        };
      };
      expect(sc.total_found).toBe(3);
      expect(sc.warnings_found).toBe(0);
      expect(sc.recalls.map((r) => r.recall_number)).toEqual(['26900', '26282', '25043']);
      expect(sc.recalls.every((r) => r.notice_type === 'recall')).toBe(true);

      const listingRow = sc.recalls[1]!;
      expect(listingRow).toMatchObject({
        notice_type: 'recall',
        recall_number: '26282',
        recall_date: '2026-04-16',
        description: expect.stringContaining('Metal wire bristle grill brushes'),
        remedy_options: ['Refund'],
        cpsc_url_corrected:
          'https://www.cpsc.gov/Recalls/2026/Weber-Recalls-Over-3-2-Million-Metal-Wire-Bristle-Grill-Brushes-Due-to-Ingestion-Hazard',
        data_quality_notes: [expect.stringContaining('Last-Modified 2026-04-20')],
      });
      expect('last_updated' in listingRow).toBe(false);
      expect('cpsc_url' in listingRow).toBe(false);

      expect(sc.counts.by_year).toEqual([
        { year: '2025', recalls: 1 },
        { year: '2026', recalls: 2 },
      ]);
      expect(sc.counts.by_remedy_option).toEqual([
        { option: 'Refund', recalls: 1 },
        { option: 'Repair', recalls: 1 },
        { option: 'Replace', recalls: 1 },
      ]);
      expect(sc.counts.by_country).toEqual([
        { country: 'China', recalls: 2 },
        { country: 'United States', recalls: 1 },
      ]);

      const text = wireText(result);
      expect(text).toContain('## [26282]');
      expect(text).toContain('**Notice type:** recall');
      expect(text).toContain('cpsc_url_corrected (server-derived): [View recall]');
      expect(text).toContain('Last-Modified 2026-04-20');
      expect(text).toContain('Stop-use warnings also matching: 0.');
    });

    it('deduplicates listing recalls against API recalls by recall number and ±30-day exact title', async () => {
      const sameNumberApi = makeRaw({
        RecallNumber: '26282',
        RecallDate: '2026-04-16T00:00:00',
        LastPublishDate: '2026-04-17T00:00:00',
        Title: 'Weber Recalls Grill Brushes',
      });
      const nearbyTitleApi = makeRaw({
        RecallNumber: '25010',
        RecallDate: '2025-01-10T00:00:00',
        Title: 'Anker Power Banks Recalled Due to Fire Hazard',
      });
      mockSearch.mockResolvedValueOnce([sameNumberApi, nearbyTitleApi]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [
          makeListingRecall({ recallNumber: '26282', title: 'Weber Recalls Grill Brushes' }),
          makeListingRecall({
            recallNumber: '25016',
            recallDate: '2025-01-20',
            title: 'Anker Power Banks Recalled Due to Fire Hazard',
          }),
          makeListingRecall({
            recallNumber: '25466',
            recallDate: '2025-06-12',
            title: 'Anker Power Banks Recalled Due to Fire Hazard',
          }),
        ],
      });

      const result = await runToolContract(cpscSearchRecalls, { date_start: '2025-01-01' });
      const sc = result.structuredContent as {
        recalls: Array<{ recall_number?: string; last_updated?: string }>;
        total_found: number;
      };
      expect(sc.total_found).toBe(3);
      expect(sc.recalls.map((r) => r.recall_number)).toEqual(['26282', '25466', '25010']);
      expect(sc.recalls[0]?.last_updated).toBe('2026-04-17');
      expect(sc.recalls[1]?.last_updated).toBeUndefined();
    });

    it('filters listing recalls by date_start/date_end and counts them in matchedBeforeHazard', async () => {
      mockSearch.mockResolvedValueOnce([
        makeRaw({
          RecallNumber: '25001',
          RecallDate: '2025-05-01T00:00:00',
          Title: 'Weber Grill Brush API',
          Hazards: [{ Name: 'Cut hazard', HazardType: '', HazardTypeID: '' }],
          Products: [
            {
              Name: 'Brush',
              NumberOfUnits: '10',
              Description: '',
              Model: '',
              Type: '',
              CategoryID: '',
            },
          ],
          Remedies: [{ Name: 'Refund' }],
        }),
      ]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [
          makeListingRecall({ recallNumber: '26282', recallDate: '2026-04-16' }),
          makeListingRecall({ recallNumber: '24001', recallDate: '2024-01-01' }),
        ],
      });

      const bounded = await runToolContract(cpscSearchRecalls, {
        title_search: 'Weber',
        date_start: '2025-01-01',
        date_end: '2026-04-16',
        hazard_search: 'electrocution',
      });
      expect(bounded.structuredContent).toMatchObject({
        total_found: 0,
        notice: expect.stringContaining('2 recalls matched before hazard_search'),
      });
    });

    it('excludes listing recalls and omits warnings_found with disclosure when updated_start or updated_end is set', async () => {
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({ recalls: [makeListingRecall()] });

      const result = await runToolContract(cpscSearchRecalls, {
        updated_start: '2025-01-01',
      });
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.total_found).toBe(1);
      expect('warnings_found' in sc).toBe(false);
      expect(sc.notice).toEqual(expect.stringContaining('last-updated'));
      expect(sc.notice).toEqual(expect.stringContaining('warnings_found'));
      expect(mockGetMissingRecallsForList).not.toHaveBeenCalled();
      expect(mockGetWarningsForRecallCount).not.toHaveBeenCalled();
    });

    it('keeps matching listing recalls when remedy_option is set while omitting warnings_found with disclosure', async () => {
      mockSearch.mockResolvedValueOnce([]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [
          makeListingRecall({ recallNumber: '26282', remedyOptions: ['Refund'] }),
          makeListingRecall({ recallNumber: '26283', remedyOptions: ['Repair'] }),
        ],
      });

      const result = await runToolContract(cpscSearchRecalls, { remedy_option: 'Refund' });
      const sc = result.structuredContent as {
        recalls: Array<{ recall_number?: string }>;
        total_found: number;
        notice?: string;
      };
      expect(sc.total_found).toBe(1);
      expect(sc.recalls.map((r) => r.recall_number)).toEqual(['26282']);
      expect('warnings_found' in sc).toBe(false);
      expect(sc.notice).toContain('warnings_found');
      expect(sc.notice).toContain('remedy_option');
      expect(mockGetMissingRecallsForList).toHaveBeenCalledTimes(1);
      expect(mockGetWarningsForRecallCount).not.toHaveBeenCalled();
    });

    it.each(['loading', 'unavailable'] as const)(
      'degrades cleanly to API-only results with a disclosure notice when missing listing is %s',
      async (degradedReason) => {
        mockSearch.mockResolvedValueOnce([makeRaw()]);
        mockGetMissingRecallsForList.mockResolvedValueOnce({
          recalls: [],
          degradedReason,
        });
        mockGetWarningsForRecallCount.mockResolvedValueOnce({
          warnings: [],
          unavailable: true,
        });

        const result = await runToolContract(cpscSearchRecalls, { title_search: 'ACME' });
        const sc = result.structuredContent as Record<string, unknown>;
        expect(sc.total_found).toBe(1);
        expect('warnings_found' in sc).toBe(false);
        expect(String(sc.notice)).toContain('supplemental CPSC recall listing');
        expect(String(sc.notice)).toContain('warnings_found is omitted');
      },
    );

    it('aborts supplemental listing waits immediately when primary search fails fast', async () => {
      let missingSignal: AbortSignal | undefined;
      let warningsSignal: AbortSignal | undefined;
      mockGetMissingRecallsForList.mockImplementationOnce(
        async (callCtx: { signal?: AbortSignal }) => {
          missingSignal = callCtx.signal;
          return await new Promise((_resolve, reject) => {
            callCtx.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
          });
        },
      );
      mockGetWarningsForRecallCount.mockImplementationOnce(
        async (callCtx: { signal?: AbortSignal }) => {
          warningsSignal = callCtx.signal;
          return await new Promise((_resolve, reject) => {
            callCtx.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
          });
        },
      );
      mockSearch.mockRejectedValueOnce(new Error('primary down'));

      await expect(
        cpscSearchRecalls.handler(cpscSearchRecalls.input.parse({ title_search: 'Weber' }), ctx),
      ).rejects.toMatchObject({ data: { reason: 'upstream_error' } });

      expect(missingSignal?.aborted).toBe(true);
      expect(warningsSignal?.aborted).toBe(true);
    });

    it('rethrows caller ctx.signal abort untouched instead of degrading or wrapping in upstream_error', async () => {
      const controller = new AbortController();
      const abortCtx = createMockContext({
        errors: cpscSearchRecalls.errors,
        signal: controller.signal,
      }) as SearchRecallsContext;
      const abortErr = new DOMException('Caller cancelled', 'AbortError');
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      mockGetMissingRecallsForList.mockImplementationOnce(async () => {
        controller.abort(abortErr);
        throw abortErr;
      });

      await expect(
        cpscSearchRecalls.handler(
          cpscSearchRecalls.input.parse({ title_search: 'ACME' }),
          abortCtx,
        ),
      ).rejects.toBe(abortErr);
    });
  });

  describe('stop-use product safety warnings (#46)', () => {
    const makeWarning = (overrides?: Partial<SafetyWarning>): SafetyWarning => ({
      warningNumber: '27119',
      warningDate: '2026-11-12',
      title: 'CPSC Warns Consumers to Immediately Stop Using RestNest Infant Loungers',
      description: 'Soft-sided infant lounger with suffocation hazard. UPC 810002862779.',
      hazards: ['Infant suffocation and fall hazards.'],
      consumerAction: 'Immediately stop using and dispose of the RestNest infant loungers.',
      injuries: 'None reported.',
      products: [
        {
          Name: 'RestNest Infant Loungers',
          Description: '',
          Model: '',
          Type: '',
          CategoryID: '',
          NumberOfUnits: '',
        },
      ],
      manufacturers: ['RestNest Co.'],
      importers: [],
      retailers: ['Online Marketplace Seller XYZ'],
      distributors: [],
      manufacturerCountries: ['China'],
      cpscUrlCorrected:
        'https://www.cpsc.gov/Warnings/2027/CPSC-Warns-Consumers-to-Immediately-Stop-Using-RestNest-Infant-Loungers',
      ...overrides,
    });

    it('reports warnings_found on recall searches and directs callers to notice_type "warning" when > 0', async () => {
      mockSearch.mockResolvedValueOnce([]);
      mockGetWarningsForRecallCount.mockResolvedValueOnce({
        warnings: [
          makeWarning(),
          makeWarning({ warningNumber: '27120', title: 'Unrelated Toy Warning' }),
        ],
        listingDate: '2026-12-20',
        unavailable: false,
      });

      const result = await runToolContract(cpscSearchRecalls, { title_search: 'RestNest' });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        recalls: [],
        total_found: 0,
        warnings_found: 1,
        effectiveQuery: 'title_search="RestNest"',
        notice: expect.stringContaining('notice_type: "warning"'),
      });
      // Actionable cross-type warning hint must appear BEFORE the long jurisdiction note on zero matches.
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice.indexOf('1 CPSC stop-use warning also matched')).toBeGreaterThan(-1);
      expect(notice.indexOf('1 CPSC stop-use warning also matched')).toBeLessThan(
        notice.indexOf('CPSC covers consumer products'),
      );
      const text = wireText(result);
      expect(text).toContain('Stop-use warnings also matching: 1');
      expect(text).toContain('notice_type: "warning"');
    });

    it('returns numbered, superseded, and unnumbered warnings on notice_type "warning" with listing_date', async () => {
      const restNest = makeWarning();
      const superseded = makeWarning({
        warningNumber: '25327',
        warningDate: '2025-07-01',
        title: 'CPSC Warns Consumers to Stop Using NEWDERY Battery Cases',
        supersededByRecall: '26792',
      });
      const { warningNumber: _dropped, ...unnumberedBase } = makeWarning({
        warningDate: '2020-05-28',
        title: 'CPSC Warns Consumers to Stop Using Mueller Austria Hand Blenders',
        hazards: [],
        products: [],
      });
      const unnumbered: SafetyWarning = unnumberedBase;
      mockGetWarnings.mockResolvedValueOnce({
        warnings: [restNest, superseded, unnumbered],
        listingDate: '2026-12-26',
        crossLinksUnavailable: false,
      });

      const result = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        date_start: '2020-01-01',
        include: ['description'],
      });
      expect(result.isError).toBeFalsy();
      expect(mockSearch).not.toHaveBeenCalled();

      const sc = result.structuredContent as {
        recalls: Array<Record<string, unknown>>;
        total_found: number;
        listing_date?: string;
        effectiveQuery: string;
      };
      expect(sc.total_found).toBe(3);
      expect(sc.listing_date).toBe('2026-12-26');
      expect('warnings_found' in sc).toBe(false);
      expect(sc.effectiveQuery).toBe('notice_type="warning" AND date_start=2020-01-01');

      expect(sc.recalls[0]).toMatchObject({
        notice_type: 'warning',
        warning_number: '27119',
        recall_date: '2026-11-12',
        remedy_summary: restNest.consumerAction,
        cpsc_url_corrected: restNest.cpscUrlCorrected,
      });
      for (const row of sc.recalls) {
        expect('recall_number' in row).toBe(false);
        expect('remedy_options' in row).toBe(false);
        expect('last_updated' in row).toBe(false);
        expect('cpsc_url' in row).toBe(false);
      }

      expect(sc.recalls[1]).toMatchObject({
        warning_number: '25327',
        superseded_by_recall: '26792',
      });
      expect('warning_number' in sc.recalls[2]!).toBe(false);
      expect(sc.recalls[2]?.data_quality_notes).toEqual(
        expect.arrayContaining(['CPSC published this stop-use warning without a warning number.']),
      );

      const text = wireText(result);
      expect(text).toContain('## [Warning 27119]');
      expect(text).toContain('**Notice type:** warning');
      expect(text).toContain('**Superseded by recall:** 26792');
      expect(text).toContain('## [Unnumbered warning]');
      expect(text).toContain('**Consumer action:**');
      expect(text).toContain('Warning listing updated: 2026-12-26');
      expect(text).toContain('View warning');
    });

    it('discloses when warning-to-recall cross-links were unavailable', async () => {
      mockGetWarnings.mockResolvedValueOnce({
        warnings: [makeWarning()],
        listingDate: '2026-12-26',
        crossLinksUnavailable: true,
      });

      const result = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        title_search: 'RestNest',
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        total_found: 1,
        notice: expect.stringContaining('cross-links'),
      });
    });

    it.each([
      { notice_type: 'warning', updated_start: '2026-01-01' },
      { notice_type: 'warning', updated_end: '2026-12-31' },
      { notice_type: 'warning', remedy_option: 'Refund' },
      {
        notice_type: 'warning',
        title_search: 'RestNest',
        updated_start: '2026-01-01',
        remedy_option: 'Repair',
      },
    ])(
      'rejects unsupported warning filter %j with unsupported_warning_filter before missing_criteria',
      async (args) => {
        const result = await runToolContract(cpscSearchRecalls, args as never);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: { reason: 'unsupported_warning_filter' },
          },
        });
        expect(wireText(result)).toContain('notice_type');
        expect(mockGetWarnings).not.toHaveBeenCalled();
        expect(mockSearch).not.toHaveBeenCalled();
      },
    );

    it('treats blank updated_start/updated_end/remedy_option as unset on notice_type "warning"', async () => {
      mockGetWarnings.mockResolvedValueOnce({
        warnings: [makeWarning()],
        listingDate: '2026-12-26',
        crossLinksUnavailable: false,
      });

      const withValidFilter = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        title_search: 'RestNest',
        updated_start: '',
        updated_end: '',
        remedy_option: ' ',
      });
      expect(withValidFilter.isError).toBeFalsy();
      expect(withValidFilter.structuredContent).toMatchObject({ total_found: 1 });

      const blankOnly = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        updated_start: '',
        remedy_option: ' ',
      });
      expect(blankOnly.isError).toBe(true);
      expect(blankOnly.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'missing_criteria' },
        },
      });
    });

    it('rejects { notice_type: "warning" } alone with missing_criteria mentioning cpsc_get_recent', async () => {
      const result = await runToolContract(cpscSearchRecalls, { notice_type: 'warning' });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'missing_criteria',
            recovery: { hint: expect.stringContaining('cpsc_get_recent') },
          },
        },
      });
      expect(mockGetWarnings).not.toHaveBeenCalled();
    });

    it('handles zero matches, offset past the end, and 500-row page cap on notice_type "warning"', async () => {
      mockGetWarnings.mockResolvedValueOnce({
        warnings: [makeWarning()],
        listingDate: '2026-12-26',
        crossLinksUnavailable: false,
      });
      const zero = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        title_search: 'RestNest',
        hazard_search: 'electrocution',
      });
      expect(zero.structuredContent).toMatchObject({
        total_found: 0,
        notice: expect.stringContaining('1 stop-use warning matched before hazard_search'),
      });

      mockGetWarnings.mockResolvedValueOnce({
        warnings: [makeWarning()],
        listingDate: '2026-12-26',
        crossLinksUnavailable: false,
      });
      const pastEnd = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        title_search: 'RestNest',
        offset: 5,
      });
      expect(pastEnd.structuredContent).toMatchObject({
        recalls: [],
        total_found: 1,
        has_more: false,
        notice: expect.stringContaining('Offset 5 is past'),
      });

      const many = Array.from({ length: 501 }, (_, i) =>
        makeWarning({
          warningNumber: String(20000 + i),
          title: `Bed Rail Warning ${i}`,
        }),
      );
      mockGetWarnings.mockResolvedValueOnce({
        warnings: many,
        listingDate: '2026-12-26',
        crossLinksUnavailable: false,
      });
      const capped = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        title_search: 'Bed Rail',
        limit: 501,
      });
      expect(capped.structuredContent).toMatchObject({
        total_found: 501,
        has_more: true,
        truncated: true,
        notice: expect.stringContaining('stop-use warnings'),
      });
      expect((capped.structuredContent as { notice: string }).notice).toContain('offset 500');
      expect((capped.structuredContent as { recalls: unknown[] }).recalls).toHaveLength(500);
    });

    it('uses warning-specific prose in zero-match notices, UPC confirmation, and counts caveats', async () => {
      mockGetWarnings.mockResolvedValueOnce({
        warnings: [makeWarning()],
        listingDate: '2026-12-26',
        crossLinksUnavailable: false,
      });
      const zero = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        manufacturer: 'xyzzynotareal',
        injury_search: 'xyzzy',
        upc: '012345678905',
        manufacturer_country: 'Vietnam',
        include: ['counts'],
      });
      const zeroNotice = (zero.structuredContent as { notice: string }).notice;
      expect(zeroNotice).toContain('Many stop-use warnings name the seller, importer, or retailer');
      expect(zeroNotice).toContain('Some stop-use warnings have no incident narrative.');
      expect(zeroNotice).toContain(
        'CPSC stop-use warnings rarely include UPCs. A UPC miss does not rule out a warning.',
      );
      expect(zeroNotice).toContain('Many CPSC stop-use warnings omit country of manufacture');
      expect(zeroNotice).not.toContain('before 2002');
      expect(zeroNotice).not.toContain('Many recalls name');
      expect(zeroNotice).not.toContain('Some recalls have no incident narrative');
      expect(zeroNotice).not.toContain('rule out a recall');
      const zeroText = wireText(zero);
      expect(zeroText).toContain('## Counts (all matching stop-use warnings)');
      expect(zeroText).toContain('stop-use warnings do not carry remedy_option classifications.');
      expect(zeroText).not.toContain('Multi-remedy');

      mockGetWarnings.mockResolvedValueOnce({
        warnings: [makeWarning()],
        listingDate: '2026-12-26',
        crossLinksUnavailable: false,
      });
      const upcHit = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        upc: '810002862779',
        include: ['counts'],
      });
      const hitNotice = (upcHit.structuredContent as { notice: string }).notice;
      expect(hitNotice).toContain('Open the full stop-use warning to confirm the UPC and product.');
      expect(hitNotice).not.toContain('Open the full recall');
      const hitText = wireText(upcHit);
      expect(hitText).toContain('## Counts (all matching stop-use warnings)');
      expect(hitText).toContain('stop-use warnings do not carry remedy_option classifications.');
      expect(hitText).not.toContain('Multi-remedy');
    });

    it('classifies warning service errors and rethrows caller abort', async () => {
      mockGetWarnings.mockRejectedValueOnce(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Missing required column', {
          retryable: false,
        }),
      );
      await expect(
        cpscSearchRecalls.handler(
          cpscSearchRecalls.input.parse({ notice_type: 'warning', title_search: 'RestNest' }),
          ctx,
        ),
      ).rejects.toMatchObject({ data: { reason: 'upstream_rejected', retryable: false } });

      mockGetWarnings.mockRejectedValueOnce(new Error('network down'));
      await expect(
        cpscSearchRecalls.handler(
          cpscSearchRecalls.input.parse({ notice_type: 'warning', title_search: 'RestNest' }),
          ctx,
        ),
      ).rejects.toMatchObject({ data: { reason: 'upstream_error', retryable: true } });

      const controller = new AbortController();
      const abortErr = new DOMException('Cancelled', 'AbortError');
      const abortCtx = createMockContext({
        errors: cpscSearchRecalls.errors,
        signal: controller.signal,
      }) as SearchRecallsContext;
      mockGetWarnings.mockImplementationOnce(async () => {
        controller.abort(abortErr);
        throw abortErr;
      });
      await expect(
        cpscSearchRecalls.handler(
          cpscSearchRecalls.input.parse({ notice_type: 'warning', title_search: 'RestNest' }),
          abortCtx,
        ),
      ).rejects.toBe(abortErr);
    });
  });

  describe('format() independent optional fields parity (#46 / #49)', () => {
    it('renders every optional field simultaneously without masking any sentinel', () => {
      const synthetic = {
        recalls: [
          {
            notice_type: 'recall' as const,
            recall_number: 'SENTINEL_RECALL_NUM',
            warning_number: 'SENTINEL_WARN_NUM',
            superseded_by_recall: 'SENTINEL_SUPERSEDED',
            recall_date: '2026-04-16',
            last_updated: '2026-04-17',
            title: 'SENTINEL_TITLE',
            description: 'SENTINEL_DESC',
            hazards: ['SENTINEL_HAZARD'],
            remedy_options: ['SENTINEL_OPT'],
            remedy_summary: 'SENTINEL_SUMMARY',
            injuries: 'SENTINEL_INJURY',
            products: [{ name: 'SENTINEL_PROD', units_recalled: '100' }],
            upcs: ['012345678901'],
            manufacturers: ['SENTINEL_MFR'],
            importers: ['SENTINEL_IMP'],
            retailers: ['SENTINEL_RET'],
            distributors: ['SENTINEL_DIST'],
            manufacturer_countries: ['SENTINEL_COUNTRY'],
            cpsc_url: 'https://www.cpsc.gov/Recalls/2026/sentinel-orig',
            cpsc_url_corrected: 'https://www.cpsc.gov/Recalls/2026/sentinel-corrected',
            images: [{ url: 'https://example.com/a.jpg', caption: 'SENTINEL_IMG' }],
            coordinated_recalls: ['https://recalls.canada.ca/sentinel'],
            data_quality_notes: ['SENTINEL_NOTE'],
          },
        ],
        counts: {
          by_year: [{ year: '2026', recalls: 1 }],
          by_remedy_option: [{ option: 'Refund', recalls: 1 }],
          by_country: [{ country: 'China', recalls: 1 }],
        },
        total_found: 1,
        warnings_found: 7,
        listing_date: '2026-12-26',
        warnings_listing_date: '2026-12-21',
        truncated: false,
        offset: 0,
        has_more: false,
        cpsc_jurisdiction: 'CPSC covers consumer products.',
        source_note: 'CPSC records.',
      };

      const text = formatText(synthetic as never);
      for (const expected of [
        'SENTINEL_RECALL_NUM',
        'SENTINEL_WARN_NUM',
        'SENTINEL_SUPERSEDED',
        '2026-04-17',
        'SENTINEL_TITLE',
        'SENTINEL_DESC',
        'SENTINEL_HAZARD',
        'SENTINEL_OPT',
        'SENTINEL_SUMMARY',
        'https://www.cpsc.gov/Recalls/2026/sentinel-orig',
        'https://www.cpsc.gov/Recalls/2026/sentinel-corrected',
        'SENTINEL_NOTE',
        'Stop-use warnings also matching: 7',
        'Warning listing updated: 2026-12-26',
        'Warning listing updated: 2026-12-21',
        '**Notice type:** recall',
      ]) {
        expect(text).toContain(expected);
      }
    });
  });

  describe('query multi-field input (#59)', () => {
    const walmartHeater = makeRaw({
      RecallNumber: '15071',
      Title: 'Sunbeam Products Recalls Electric Heaters Due to Fire Hazard',
      Description: 'Portable electric heater sold in white and black.',
      Products: [
        {
          Name: 'Bionaire Space Heater',
          Description: '',
          Model: '',
          Type: '',
          CategoryID: '',
          NumberOfUnits: 'About 10,000',
        },
      ],
      Manufacturers: [{ Name: 'Sunbeam Products', CompanyID: '' }],
      Retailers: [{ Name: 'Walmart stores nationwide', CompanyID: '' }],
      Importers: [],
      Distributors: [],
    });

    const importerRecall = makeRaw({
      RecallNumber: '25101',
      Title: 'Folding Step Stool Recall',
      Description: 'Sold online.',
      Products: [
        {
          Name: 'Compact Ladder',
          Description: '',
          Model: '',
          Type: '',
          CategoryID: '',
          NumberOfUnits: '1,000',
        },
      ],
      Manufacturers: [],
      Retailers: [],
      Importers: [{ Name: 'Home Depot Import Co.', CompanyID: '' }],
      Distributors: [],
    });

    const distributorRecall = makeRaw({
      RecallNumber: '25102',
      Title: 'High Chair Recall Due to Fall Hazard',
      Description: 'Plastic dining seat.',
      Products: [],
      Manufacturers: [],
      Retailers: [],
      Importers: [],
      Distributors: [{ Name: 'Target Distribution Corp.', CompanyID: '' }],
    });

    const descriptionOnlyRecall = makeRaw({
      RecallNumber: '25103',
      Title: 'Generic Appliance Recall',
      Description: 'Sold at Walmart as a portable space heater.',
      Products: [
        {
          Name: 'Kitchen Fan',
          Description: '',
          Model: '',
          Type: '',
          CategoryID: '',
          NumberOfUnits: '500',
        },
      ],
      Manufacturers: [{ Name: 'Other Corp', CompanyID: '' }],
      Retailers: [{ Name: 'Local Hardware', CompanyID: '' }],
    });

    it('matches words across title, product names, and all four company roles while excluding description-only matches', async () => {
      mockSearch.mockResolvedValueOnce([
        walmartHeater,
        importerRecall,
        distributorRecall,
        descriptionOnlyRecall,
      ]);

      const result = await runToolContract(cpscSearchRecalls, { query: 'Walmart space heater' });
      expect(result.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenCalledWith({ RecallDateStart: '1970-01-01' }, expect.anything());
      expect(result.structuredContent).toMatchObject({
        total_found: 1,
        effectiveQuery: 'query="Walmart space heater"',
        recalls: [{ recall_number: '15071' }],
      });

      mockSearch.mockResolvedValueOnce([walmartHeater, importerRecall, distributorRecall]);
      const byImporter = await runToolContract(cpscSearchRecalls, { query: 'Home Depot ladder' });
      expect(byImporter.structuredContent).toMatchObject({
        total_found: 1,
        recalls: [{ recall_number: '25101' }],
      });

      mockSearch.mockResolvedValueOnce([walmartHeater, importerRecall, distributorRecall]);
      const byDistributor = await runToolContract(cpscSearchRecalls, {
        query: 'Target high chair',
      });
      expect(byDistributor.structuredContent).toMatchObject({
        total_found: 1,
        recalls: [{ recall_number: '25102' }],
      });
    });

    it('omits RecallDateStart floor when paired with an upstream-mapped filter and echoes query first in effectiveQuery', async () => {
      mockSearch.mockResolvedValueOnce([walmartHeater]);
      const result = await runToolContract(cpscSearchRecalls, {
        query: '  Walmart   space heater ',
        title_search: 'Electric',
        date_start: '2015-01-01',
        include: ['counts', 'description'],
      });
      expect(result.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenCalledWith(
        {
          RecallDateStart: '2015-01-01',
          RecallTitle: '[eèéêë][lł][eèéêë][cç]tr[iìíîïıİ][cç]',
        },
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject({
        total_found: 1,
        effectiveQuery:
          'query="Walmart space heater" AND title_search="Electric" AND date_start=2015-01-01',
        counts: { by_year: [{ year: '2025', recalls: 1 }] },
        recalls: [
          {
            recall_number: '15071',
            description: 'Portable electric heater sold in white and black.',
          },
        ],
      });
    });

    it('works across listing recalls, warnings, warnings_found, and pre-hazard zeroMatchNotice counts', async () => {
      const listingHit: ListingRecall = {
        recallNumber: '26400',
        recallDate: '2026-05-01',
        title: 'Portable Bed Rail Recall',
        description: 'Description text.',
        hazards: ['Entrapment hazard.'],
        remedyOptions: ['Refund'],
        remedySummary: 'Stop using.',
        injuries: '',
        products: [
          {
            Name: 'Toddler Bed Rail',
            Description: '',
            Model: '',
            Type: '',
            CategoryID: '',
            NumberOfUnits: '1,200',
          },
        ],
        manufacturers: [],
        importers: [],
        retailers: ['Amazon.com'],
        distributors: [],
        manufacturerCountries: ['China'],
        cpscUrlCorrected: 'https://www.cpsc.gov/Recalls/2026/Portable-Bed-Rail-Recall',
        sourceNote: 'Sourced from CPSC recall listing.',
      };
      const warningHit: SafetyWarning = {
        warningNumber: '27199',
        warningDate: '2026-11-01',
        title: 'CPSC Warns Consumers About Safety Guardrails',
        description: 'Not matched in description.',
        hazards: ['Entrapment hazard.'],
        consumerAction: 'Stop using immediately.',
        injuries: '',
        products: [
          {
            Name: 'Infant Bed Rail',
            Description: '',
            Model: '',
            Type: '',
            CategoryID: '',
            NumberOfUnits: '',
          },
        ],
        manufacturers: [],
        importers: [],
        retailers: ['Amazon Marketplace'],
        distributors: [],
        manufacturerCountries: ['China'],
        cpscUrlCorrected:
          'https://www.cpsc.gov/Warnings/2027/CPSC-Warns-Consumers-About-Safety-Guardrails',
      };

      mockSearch.mockResolvedValueOnce([]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({ recalls: [listingHit] });
      mockGetWarningsForRecallCount.mockResolvedValueOnce({
        warnings: [warningHit],
        unavailable: false,
      });

      const recallRes = await runToolContract(cpscSearchRecalls, {
        query: 'Amazon bed rail',
        hazard_search: 'electrocution',
      });
      expect(recallRes.structuredContent).toMatchObject({
        total_found: 0,
        warnings_found: 0,
        notice: expect.stringContaining('1 recall matched before hazard_search'),
      });

      mockSearch.mockResolvedValueOnce([]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({ recalls: [listingHit] });
      mockGetWarningsForRecallCount.mockResolvedValueOnce({
        warnings: [warningHit],
        unavailable: false,
      });
      const recallMatch = await runToolContract(cpscSearchRecalls, { query: 'Amazon bed rail' });
      expect(recallMatch.structuredContent).toMatchObject({
        total_found: 1,
        warnings_found: 1,
        recalls: [{ recall_number: '26400' }],
      });

      mockGetWarnings.mockResolvedValueOnce({
        warnings: [warningHit],
        listingDate: '2026-12-21',
        crossLinksUnavailable: false,
      });
      const warningRes = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        query: 'Amazon bed rail',
      });
      expect(warningRes.structuredContent).toMatchObject({
        total_found: 1,
        effectiveQuery: 'notice_type="warning" AND query="Amazon bed rail"',
        recalls: [{ warning_number: '27199', notice_type: 'warning' }],
      });
    });

    it('validates blank, oversized, and punctuation-only query inputs and names query in missing_criteria', async () => {
      const blankAlone = await runToolContract(cpscSearchRecalls, { query: '   ' });
      expect(blankAlone.isError).toBe(true);
      expect(blankAlone.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'missing_criteria',
            recovery: { hint: expect.stringContaining('query') },
          },
        },
      });
      expect(mockSearch).not.toHaveBeenCalled();

      mockSearch.mockResolvedValueOnce([walmartHeater]);
      const blankWithFilter = await runToolContract(cpscSearchRecalls, {
        query: '  ',
        title_search: 'Sunbeam',
      });
      expect(blankWithFilter.isError).toBeFalsy();
      expect(blankWithFilter.structuredContent).toMatchObject({
        effectiveQuery: 'title_search="Sunbeam"',
      });

      for (const bad of ['""', '&', '®', 'a'.repeat(501)]) {
        const invalid = await runToolContract(cpscSearchRecalls, { query: bad });
        expect(invalid.isError).toBe(true);
        expect(invalid.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams },
        });
      }
      expect(mockSearch).toHaveBeenCalledTimes(1);
    });
  });

  describe('withdrawn remedies override (#60)', () => {
    const blendJetRaw = makeRaw({
      RecallNumber: '24069',
      RecallDate: '2023-12-28T00:00:00',
      LastPublishDate: '2023-12-28T00:00:00',
      Title:
        'BlendJet Recalls 4.8 Million BlendJet 2 Portable Blenders Due to Fire and Laceration Hazards',
      Remedies: [{ Name: 'Contact BlendJet for a free replacement base unit.' }],
      RemedyOptions: [{ Option: 'Replace' }],
    });
    const blendJetOverride: NoRemedyOverride = {
      recallNumber: '24069',
      normalizedTitle: normalizeNoticeTitleForDedup(blendJetRaw.Title),
      remedyOptions: ['Dispose', 'No Remedy Available'],
      remedyText:
        'The firm is *no longer* in business [details](https://example.com). Discard this product.',
      listingDate: '2026-12-21',
    };
    const triangleRaw = makeRaw({
      RecallNumber: '25157',
      RecallDate: '2025-02-27T00:00:00',
      LastPublishDate: '2025-02-27T00:00:00',
      Title: 'Triangle Tube Recalls Prestige and Aerco Esteem Boilers',
      Remedies: [{ Name: 'Contact Triangle Tube for a free boiler inspection and repair.' }],
      RemedyOptions: [{ Option: 'Repair' }],
    });
    const triangleOverride: NoRemedyOverride = {
      recallNumber: '25157',
      normalizedTitle: normalizeNoticeTitleForDedup(triangleRaw.Title),
      remedyOptions: ['No Remedy Available'],
      remedyText: 'Triangle Tube is no longer in business.',
      listingDate: '2026-12-21',
    };
    const overridesMap = new Map<string, NoRemedyOverride>([
      ['24069', blendJetOverride],
      ['25157', triangleOverride],
    ]);

    it('applies No Remedy Available overrides before counts, preserves primary fields, and Markdown-escapes notes in content[]', async () => {
      mockSearch.mockResolvedValueOnce([blendJetRaw]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [],
        noRemedyOverrides: overridesMap,
        overriddenNoRemedyRecalls: [blendJetRaw, triangleRaw],
      });

      const result = await runToolContract(cpscSearchRecalls, {
        title_search: 'BlendJet',
        include: ['counts'],
      });
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as {
        recalls: Array<Record<string, unknown>>;
        counts: { by_remedy_option: Array<{ option: string; recalls: number }> };
      };
      expect(sc.recalls[0]).toMatchObject({
        recall_number: '24069',
        remedy_options: ['Dispose', 'No Remedy Available'],
        remedy_summary: 'Contact BlendJet for a free replacement base unit.',
        last_updated: '2023-12-28',
        data_quality_notes: [
          expect.stringContaining(
            'The firm is *no longer* in business [details](https://example.com).',
          ),
        ],
      });
      expect(sc.counts.by_remedy_option).toEqual([
        { option: 'Dispose', recalls: 1 },
        { option: 'No Remedy Available', recalls: 1 },
      ]);

      const text = wireText(result);
      expect(text).toContain('Dispose, No Remedy Available');
      expect(text).toContain('\\*no longer\\*');
      expect(text).toContain('\\[details\\]');
      expect(text).not.toContain('[details](https://example.com)');
    });

    it('merges overriddenNoRemedyRecalls for No Remedy Available and co-listed Dispose, excludes superseded Replace, and sorts newest-first', async () => {
      const olderPrimaryNra = makeRaw({
        RecallNumber: '16210',
        RecallDate: '2016-07-01T00:00:00',
        LastPublishDate: '2016-07-01T00:00:00',
        Title: 'Older Primary No Remedy Recall',
        RemedyOptions: [{ Option: 'No Remedy Available' }],
      });

      // remedy_option: "No Remedy Available" merges BlendJet + Triangle Tube and orders newest-first.
      mockSearch.mockResolvedValueOnce([olderPrimaryNra]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [],
        noRemedyOverrides: overridesMap,
        overriddenNoRemedyRecalls: [blendJetRaw, triangleRaw],
      });
      const nraResult = await runToolContract(cpscSearchRecalls, {
        remedy_option: 'No Remedy Available',
      });
      expect(nraResult.structuredContent).toMatchObject({
        total_found: 3,
        recalls: [
          { recall_number: '25157', remedy_options: ['No Remedy Available'] },
          { recall_number: '24069', remedy_options: ['Dispose', 'No Remedy Available'] },
          { recall_number: '16210', remedy_options: ['No Remedy Available'] },
        ],
      });

      // Co-listed remedy_option: "Dispose" finds BlendJet even though primary API had "Replace".
      mockSearch.mockResolvedValueOnce([]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [],
        noRemedyOverrides: overridesMap,
        overriddenNoRemedyRecalls: [blendJetRaw, triangleRaw],
      });
      const disposeResult = await runToolContract(cpscSearchRecalls, {
        title_search: 'BlendJet',
        remedy_option: 'Dispose',
      });
      expect(disposeResult.structuredContent).toMatchObject({
        total_found: 1,
        recalls: [{ recall_number: '24069', remedy_options: ['Dispose', 'No Remedy Available'] }],
      });

      // Superseded remedy_option: "Replace" drops BlendJet after applying override.
      mockSearch.mockResolvedValueOnce([blendJetRaw]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [],
        noRemedyOverrides: overridesMap,
        overriddenNoRemedyRecalls: [blendJetRaw],
      });
      const replaceResult = await runToolContract(cpscSearchRecalls, {
        title_search: 'BlendJet',
        remedy_option: 'Replace',
      });
      expect(replaceResult.structuredContent).toMatchObject({
        total_found: 0,
        recalls: [],
      });

      // Issue date bounds still filter merged overriddenNoRemedyRecalls.
      mockSearch.mockResolvedValueOnce([]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [],
        noRemedyOverrides: overridesMap,
        overriddenNoRemedyRecalls: [blendJetRaw, triangleRaw],
      });
      const dated = await runToolContract(cpscSearchRecalls, {
        remedy_option: 'No Remedy Available',
        date_start: '2024-01-01',
      });
      expect(dated.structuredContent).toMatchObject({
        total_found: 1,
        recalls: [{ recall_number: '25157' }],
      });
    });

    it('uses CSV-only getNoRemedyOverrides on updated_start/updated_end without remedy_option and discloses unavailability', async () => {
      mockSearch.mockResolvedValueOnce([blendJetRaw]);
      mockGetNoRemedyOverrides.mockResolvedValueOnce({
        listingDate: '2026-12-21',
        overrides: overridesMap,
        unavailable: false,
      });

      const applied = await runToolContract(cpscSearchRecalls, {
        updated_start: '2023-01-01',
        updated_end: '2024-01-01',
      });
      expect(mockGetNoRemedyOverrides).toHaveBeenCalledTimes(1);
      expect(mockGetMissingRecallsForList).not.toHaveBeenCalled();
      expect(mockGetWarningsForRecallCount).not.toHaveBeenCalled();
      expect(applied.structuredContent).toMatchObject({
        total_found: 1,
        recalls: [
          {
            recall_number: '24069',
            remedy_options: ['Dispose', 'No Remedy Available'],
            last_updated: '2023-12-28',
          },
        ],
      });

      mockSearch.mockResolvedValueOnce([blendJetRaw]);
      mockGetNoRemedyOverrides.mockResolvedValueOnce({
        unavailable: true,
        unavailableDetail: 'CSV fetch timed out',
      });
      const degraded = await runToolContract(cpscSearchRecalls, {
        updated_start: '2023-01-01',
      });
      expect(degraded.structuredContent).toMatchObject({
        total_found: 1,
        recalls: [{ recall_number: '24069', remedy_options: ['Replace'] }],
        notice: expect.stringContaining('withdrawn remedies'),
      });
    });

    it('applies LastPublishDate bounds to overriddenNoRemedyRecalls on updated_start + remedy_option while excluding listing-only recalls', async () => {
      const listingOnly: ListingRecall = {
        recallNumber: '26999',
        recallDate: '2025-02-27',
        title: 'Listing Only Recall',
        description: null,
        hazards: ['Fire'],
        remedyOptions: ['No Remedy Available'],
        remedySummary: 'Discard.',
        injuries: '',
        products: [],
        manufacturers: [],
        importers: [],
        retailers: [],
        distributors: [],
        manufacturerCountries: [],
        sourceNote: 'Listing only.',
      };
      mockSearch.mockResolvedValueOnce([]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [listingOnly],
        noRemedyOverrides: overridesMap,
        overriddenNoRemedyRecalls: [blendJetRaw, triangleRaw],
      });

      const inRange = await runToolContract(cpscSearchRecalls, {
        updated_start: '2023-12-01',
        updated_end: '2023-12-31',
        remedy_option: 'No Remedy Available',
      });
      expect(mockGetMissingRecallsForList).toHaveBeenCalledTimes(1);
      expect(mockGetNoRemedyOverrides).not.toHaveBeenCalled();
      expect(mockGetWarningsForRecallCount).not.toHaveBeenCalled();
      const sc = inRange.structuredContent as Record<string, unknown>;
      expect('warnings_found' in sc).toBe(false);
      expect(sc).toMatchObject({
        total_found: 1,
        recalls: [{ recall_number: '24069', remedy_options: ['Dispose', 'No Remedy Available'] }],
        notice: expect.stringContaining('last-updated'),
      });
    });

    it('discloses withdrawn-remedy impact when supplemental listing degrades on recall searches', async () => {
      mockSearch.mockResolvedValueOnce([blendJetRaw]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [],
        degradedReason: 'loading',
      });
      const noOverrides = await runToolContract(cpscSearchRecalls, { title_search: 'BlendJet' });
      expect(String((noOverrides.structuredContent as { notice?: string }).notice)).toContain(
        'withdrawn-remedy',
      );

      mockSearch.mockResolvedValueOnce([]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [],
        degradedReason: 'unavailable',
        noRemedyOverrides: overridesMap,
      });
      const partialForRemedy = await runToolContract(cpscSearchRecalls, {
        remedy_option: 'No Remedy Available',
      });
      expect(String((partialForRemedy.structuredContent as { notice?: string }).notice)).toContain(
        'withdrawn-remedy',
      );
    });

    it('aborts getNoRemedyOverrides on primary failure and rethrows caller abort untouched', async () => {
      let overrideSignal: AbortSignal | undefined;
      mockGetNoRemedyOverrides.mockImplementationOnce(async (callCtx: { signal?: AbortSignal }) => {
        overrideSignal = callCtx.signal;
        return await new Promise((_resolve, reject) => {
          callCtx.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        });
      });
      mockSearch.mockRejectedValueOnce(new Error('primary down'));

      await expect(
        cpscSearchRecalls.handler(
          cpscSearchRecalls.input.parse({ updated_start: '2023-01-01' }),
          ctx,
        ),
      ).rejects.toMatchObject({ data: { reason: 'upstream_error' } });
      expect(overrideSignal?.aborted).toBe(true);

      const controller = new AbortController();
      const abortErr = new DOMException('Cancelled', 'AbortError');
      const abortCtx = createMockContext({
        errors: cpscSearchRecalls.errors,
        signal: controller.signal,
      }) as SearchRecallsContext;
      mockSearch.mockResolvedValueOnce([blendJetRaw]);
      mockGetNoRemedyOverrides.mockImplementationOnce(async () => {
        controller.abort(abortErr);
        throw abortErr;
      });

      await expect(
        cpscSearchRecalls.handler(
          cpscSearchRecalls.input.parse({ updated_start: '2023-01-01' }),
          abortCtx,
        ),
      ).rejects.toBe(abortErr);
    });
  });

  describe('warning listing lag and warnings_listing_date (#56)', () => {
    const sampleWarning = (overrides?: Partial<SafetyWarning>): SafetyWarning => ({
      warningNumber: '27155',
      warningDate: '2026-12-17',
      title: 'CPSC Warns Consumers About Immersion Water Heaters',
      description: 'Electrocution hazard.',
      hazards: ['Electrocution hazard.'],
      consumerAction: 'Stop using immediately.',
      injuries: '',
      products: [
        {
          Name: 'Immersion Water Heater',
          Description: '',
          Model: '',
          Type: '',
          CategoryID: '',
          NumberOfUnits: '',
        },
      ],
      manufacturers: [],
      importers: [],
      retailers: [],
      distributors: [],
      manufacturerCountries: ['China'],
      cpscUrlCorrected:
        'https://www.cpsc.gov/Warnings/2027/CPSC-Warns-Consumers-About-Immersion-Water-Heaters',
      ...overrides,
    });

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2027-01-01T12:00:00Z'));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('discloses lag on empty warning search when date_start is after listing_date without claiming none were issued', async () => {
      mockGetWarnings.mockResolvedValueOnce({
        warnings: [sampleWarning()],
        listingDate: '2026-12-21',
        crossLinksUnavailable: false,
      });

      const result = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        date_start: '2026-12-22',
      });
      const sc = result.structuredContent as {
        total_found: number;
        listing_date?: string;
        notice?: string;
      };
      expect(sc.total_found).toBe(0);
      expect(sc.listing_date).toBe('2026-12-21');
      expect(sc.notice).toContain('2026-12-21');
      expect(sc.notice).toContain('after 2026-12-21');
      expect(sc.notice).not.toMatch(/no stop-use warnings were issued/i);
    });

    it('discloses lag on straddling-empty and non-empty warning searches ending past listing_date, and omits lag when date_end <= listing_date', async () => {
      mockGetWarnings.mockResolvedValueOnce({
        warnings: [sampleWarning()],
        listingDate: '2026-12-21',
        crossLinksUnavailable: false,
      });
      const straddlingEmpty = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        title_search: 'xyzzynomatch',
        date_start: '2026-12-01',
      });
      expect((straddlingEmpty.structuredContent as { notice?: string }).notice).toContain(
        'after 2026-12-21',
      );

      mockGetWarnings.mockResolvedValueOnce({
        warnings: [sampleWarning()],
        listingDate: '2026-12-21',
        crossLinksUnavailable: false,
      });
      const nonEmptyOpenEnd = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        title_search: 'immersion water heater',
      });
      expect((nonEmptyOpenEnd.structuredContent as { notice?: string }).notice).toContain(
        '2026-12-21',
      );
      expect((nonEmptyOpenEnd.structuredContent as { notice?: string }).notice).toContain(
        'after 2026-12-21',
      );

      mockGetWarnings.mockResolvedValueOnce({
        warnings: [sampleWarning()],
        listingDate: '2026-12-21',
        crossLinksUnavailable: false,
      });
      const boundedOnListingDate = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        title_search: 'immersion water heater',
        date_end: '2026-12-21',
      });
      expect(
        (boundedOnListingDate.structuredContent as { notice?: string }).notice,
      ).toBeUndefined();

      mockGetWarnings.mockResolvedValueOnce({
        warnings: [sampleWarning()],
        listingDate: '2026-12-21',
        crossLinksUnavailable: false,
      });
      const boundedEmpty = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        title_search: 'xyzzynomatch',
        date_end: '2026-12-20',
      });
      expect((boundedEmpty.structuredContent as { notice?: string }).notice).not.toContain(
        'after 2026-12-21',
      );
    });

    it('uses max(today, date_start) when date_end is omitted and omits lag when listingDate is absent', async () => {
      vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
      mockGetWarnings.mockResolvedValueOnce({
        warnings: [sampleWarning()],
        listingDate: '2026-12-21',
        crossLinksUnavailable: false,
      });
      const futureStart = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        date_start: '2026-12-25',
      });
      expect((futureStart.structuredContent as { notice?: string }).notice).toContain(
        'after 2026-12-21',
      );

      mockGetWarnings.mockResolvedValueOnce({
        warnings: [sampleWarning()],
        crossLinksUnavailable: false,
      });
      const noListingDate = await runToolContract(cpscSearchRecalls, {
        notice_type: 'warning',
        title_search: 'immersion water heater',
      });
      const sc = noListingDate.structuredContent as Record<string, unknown>;
      expect('listing_date' in sc).toBe(false);
      expect(sc.notice).toBeUndefined();
    });

    it('returns warnings_listing_date on recall searches whenever warnings_found and listingDate exist, renders it in content[], and appends lag only past listingDate', async () => {
      // Zero recalls, zero warnings, effectiveEnd (2027-01-01) > listingDate (2026-12-21): must NOT flip to warning mode!
      mockSearch.mockResolvedValueOnce([]);
      mockGetWarningsForRecallCount.mockResolvedValueOnce({
        warnings: [],
        listingDate: '2026-12-21',
        unavailable: false,
      });
      const zeroRecall = await runToolContract(cpscSearchRecalls, { title_search: 'BlendJet' });
      const zeroSc = zeroRecall.structuredContent as Record<string, unknown>;
      expect(zeroSc).toMatchObject({
        total_found: 0,
        warnings_found: 0,
        warnings_listing_date: '2026-12-21',
        notice: expect.stringContaining('after 2026-12-21'),
      });
      expect('listing_date' in zeroSc).toBe(false);
      const zeroText = wireText(zeroRecall);
      expect(zeroText).toContain('No recalls matched the search criteria.');
      expect(zeroText).toContain('Warning listing updated: 2026-12-21');

      // date_end <= listingDate keeps warnings_listing_date but omits lag notice.
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      mockGetWarningsForRecallCount.mockResolvedValueOnce({
        warnings: [],
        listingDate: '2026-12-21',
        unavailable: false,
      });
      const boundedRecall = await runToolContract(cpscSearchRecalls, {
        title_search: 'ACME',
        date_end: '2026-12-21',
      });
      const boundedSc = boundedRecall.structuredContent as Record<string, unknown>;
      expect(boundedSc).toMatchObject({
        total_found: 1,
        warnings_found: 0,
        warnings_listing_date: '2026-12-21',
      });
      expect(boundedSc.notice).toBeUndefined();
      expect(wireText(boundedRecall)).toContain('Warning listing updated: 2026-12-21');

      // Missing listingDate or omitted warnings_found (remedy_option / updated_start) omits warnings_listing_date.
      mockSearch.mockResolvedValueOnce([makeRaw()]);
      mockGetWarningsForRecallCount.mockResolvedValueOnce({
        warnings: [],
        unavailable: false,
      });
      const absentDate = await runToolContract(cpscSearchRecalls, { title_search: 'ACME' });
      expect(
        'warnings_listing_date' in (absentDate.structuredContent as Record<string, unknown>),
      ).toBe(false);

      mockSearch.mockResolvedValueOnce([makeRaw()]);
      const withRemedy = await runToolContract(cpscSearchRecalls, {
        title_search: 'ACME',
        remedy_option: 'Refund',
      });
      expect(
        'warnings_listing_date' in (withRemedy.structuredContent as Record<string, unknown>),
      ).toBe(false);
    });
  });
});
