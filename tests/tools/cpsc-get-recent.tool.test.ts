/**
 * @fileoverview Tests for the cpsc_get_recent tool.
 * @module tests/tools/cpsc-get-recent.tool.test
 */

import { type HandlerContext, type ReasonOf, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cpscGetRecent,
  createCpscGetRecent,
} from '@/mcp-server/tools/definitions/cpsc-get-recent.tool.js';

const makeRaw = (overrides?: Record<string, unknown>) => ({
  RecallID: 1,
  RecallNumber: '25043',
  RecallDate: '2025-03-15T00:00:00',
  LastPublishDate: '2025-03-15T00:00:00',
  Title: 'ACME Widget Recall',
  Description: 'Fire hazard.',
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
  Images: [],
  Injuries: [{ Name: 'None reported' }],
  Manufacturers: [],
  Retailers: [],
  Importers: [],
  Distributors: [],
  ManufacturerCountries: [],
  ProductUPCs: [],
  Hazards: [{ Name: 'Fire hazard', HazardType: '', HazardTypeID: '' }],
  Remedies: [{ Name: 'Refund available.' }],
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
      title: 'ACME Widget Recall',
      hazards: ['Fire hazard'],
      remedy_options: ['Refund'],
      products: ['ACME Widget'],
      cpsc_url: 'https://www.cpsc.gov/Recalls/2025/acme-widget',
      data_quality_notes: [],
      ...recallOverrides,
    },
  ],
  period: { start: '2025-03-02', end: '2025-03-31', days: 30 },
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

vi.mock('@/services/cpsc-recall/cpsc-listing-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/cpsc-recall/cpsc-listing-service.js')>()),
  getCpscListingService: vi.fn(),
}));

import {
  getCpscListingService,
  type ListingRecall,
  type NoRemedyOverride,
  normalizeNoticeTitleForDedup,
  type SafetyWarning,
} from '@/services/cpsc-recall/cpsc-listing-service.js';
import { getCpscRecallService } from '@/services/cpsc-recall/cpsc-recall-service.js';

const makeListingRecall = (overrides?: Partial<ListingRecall>): ListingRecall => ({
  recallNumber: '26282',
  recallDate: '2026-03-18',
  title: 'Weber Recalls Over 3.2 Million Metal Wire Bristle Grill Brushes Due to Ingestion Hazard',
  description: 'Metal wire bristle grill brushes.',
  hazards: ['Ingestion hazard'],
  remedyOptions: ['Refund', 'Replace'],
  remedySummary: 'Stop using immediately.',
  injuries: 'Four ingestion injuries.',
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
  manufacturers: [],
  importers: ['Weber-Stephen Products LLC'],
  retailers: ['Home Depot'],
  distributors: [],
  manufacturerCountries: ['China'],
  cpscUrlCorrected:
    'https://www.cpsc.gov/Recalls/2026/Weber-Recalls-Over-3-2-Million-Metal-Wire-Bristle-Grill-Brushes-Due-to-Ingestion-Hazard',
  sourceNote:
    'Sourced from CPSC recall listing (updated 2026-03-20); absent from the primary CPSC recall feed. Use cpsc_url_corrected or look up the recall number on cpsc.gov to verify.',
  ...overrides,
});

const makeWarning = (overrides?: Partial<SafetyWarning>): SafetyWarning => ({
  warningNumber: '27155',
  warningDate: '2026-03-16',
  title: 'CPSC Warns Consumers to Immediately Stop Using OurFunToys Youth ATVs Due to Crash Hazard',
  description: 'Youth ATVs fail mandatory ATV safety standards.',
  hazards: ['Crash hazard'],
  consumerAction: 'Stop using immediately.',
  injuries: 'None reported',
  products: [
    {
      Name: 'OurFunToys Youth ATVs',
      Description: '',
      Model: '',
      Type: '',
      CategoryID: '',
      NumberOfUnits: 'About 200',
    },
  ],
  manufacturers: ['OurFunToys'],
  importers: [],
  retailers: ['Amazon.com'],
  distributors: [],
  manufacturerCountries: ['China'],
  cpscUrlCorrected:
    'https://www.cpsc.gov/Warnings/2026/CPSC-Warns-Consumers-to-Immediately-Stop-Using-OurFunToys-Youth-ATVs-Due-to-Crash-Hazard',
  ...overrides,
});

/** The tool's declared error contract types the `ctx` its handler receives. */
type GetRecentContext = HandlerContext<ReasonOf<typeof cpscGetRecent.errors>>;

/** Content blocks are a union; narrow to the text channel before asserting on it. */
const textOf = (blocks: ReadonlyArray<{ type: string; text?: string }>): string =>
  blocks.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('');

/** The text channel `format()` alone produces. */
const formatText = (result: Parameters<NonNullable<typeof cpscGetRecent.format>>[0]): string =>
  textOf(cpscGetRecent.format!(result));

/** The text channel of a full wire result. */
const wireText = (result: { content?: ReadonlyArray<{ type: string; text?: string }> }): string =>
  textOf(result.content ?? []);

describe('cpsc_get_recent', () => {
  let ctx: GetRecentContext;
  const mockGetRecent = vi.fn();
  const mockGetMissingRecallsForList = vi.fn();
  const mockGetWarningsForRecallCount = vi.fn();
  const mockGetWarnings = vi.fn();

  beforeEach(() => {
    ctx = createMockContext({ errors: cpscGetRecent.errors });
    vi.mocked(getCpscRecallService).mockReturnValue({ getRecent: mockGetRecent } as never);
    vi.mocked(getCpscListingService).mockReturnValue({
      getMissingRecallsForList: mockGetMissingRecallsForList,
      getWarningsForRecallCount: mockGetWarningsForRecallCount,
      getWarnings: mockGetWarnings,
    } as never);
    mockGetRecent.mockReset();
    mockGetMissingRecallsForList.mockReset().mockResolvedValue({ recalls: [] });
    mockGetWarningsForRecallCount.mockReset().mockResolvedValue({
      warnings: [],
      unavailable: false,
    });
    mockGetWarnings.mockReset().mockResolvedValue({
      warnings: [],
      crossLinksUnavailable: false,
    });
  });

  describe('UTC calendar window', () => {
    it('exercises both Pacific time offsets across the November clock change', () => {
      expect(new Date('2026-10-28T00:15:00Z').getTimezoneOffset()).toBe(420);
      expect(new Date('2026-11-03T00:15:00Z').getTimezoneOffset()).toBe(480);
    });

    it.each([
      { input: {}, days: 30, now: '2026-11-28T00:15:00Z', start: '2026-10-30' },
      { input: { days: 1 }, days: 1, now: '2026-01-01T00:01:00Z', start: '2026-01-01' },
      { input: { days: 7 }, days: 7, now: '2026-03-10T23:45:00Z', start: '2026-03-04' },
      { input: { days: 7 }, days: 7, now: '2026-11-03T00:15:00Z', start: '2026-10-28' },
      { input: { days: 365 }, days: 365, now: '2025-01-01T00:15:00Z', start: '2024-01-03' },
    ])('uses a $days-day inclusive window at $now', async ({ input, days, now, start }) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date(now));
        const end = now.slice(0, 10);
        mockGetRecent.mockResolvedValueOnce([]);
        const result = await runToolContract(cpscGetRecent, input);
        const notice = `No CPSC recalls were issued between ${start} and ${end}.`;
        expect(mockGetRecent).toHaveBeenCalledWith(start, end, expect.anything());
        expect(result.structuredContent).toMatchObject({
          period: { start, end, days },
          notice: expect.stringContaining(notice),
        });
        expect(wireText(result)).toContain(
          `${start} to ${end} (${days} ${days === 1 ? 'day' : 'days'})`,
        );
        expect(wireText(result)).toContain(notice);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([0, -1, 1.5, 366])('rejects %s days before fetching', async (days) => {
      const result = await runToolContract(cpscGetRecent, { days });
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(wireText(result)).toContain('invalid_arguments');
      expect(mockGetRecent).not.toHaveBeenCalled();
    });
  });

  it('returns recent recalls with period metadata', async () => {
    mockGetRecent.mockResolvedValueOnce([makeRaw()]);
    const input = cpscGetRecent.input.parse({ days: 7 });
    const result = await cpscGetRecent.handler(input, ctx);

    expect(result.total_found).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.recalls).toHaveLength(1);
    expect(result.recalls[0]!.recall_number).toBe('25043');
    expect(result.recalls[0]!.recall_date).toBe('2025-03-15');
    expect(result.recalls[0]!.hazards).toEqual(['Fire hazard']);
    expect(result.recalls[0]!.remedy_options).toEqual(['Refund']);
    expect(result.recalls[0]!.products).toEqual(['ACME Widget']);
    expect(result.period.days).toBe(7);
  });

  it('applies client-side limit and sets truncated', async () => {
    const raws = Array.from({ length: 10 }, (_, i) => makeRaw({ RecallNumber: `2500${i}` }));
    mockGetRecent.mockResolvedValueOnce(raws);
    const input = cpscGetRecent.input.parse({ days: 30, limit: 5 });
    const result = await cpscGetRecent.handler(input, ctx);

    expect(result.total_found).toBe(10);
    expect(result.truncated).toBe(true);
    expect(result.recalls).toHaveLength(5);
  });

  it('returns empty recalls (not an error) when no recalls in window', async () => {
    mockGetRecent.mockResolvedValueOnce([]);
    const input = cpscGetRecent.input.parse({ days: 1 });
    const result = await cpscGetRecent.handler(input, ctx);
    expect(result.recalls).toEqual([]);
    expect(result.total_found).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it('throws upstream_error on service failure', async () => {
    mockGetRecent.mockRejectedValueOnce(new Error('timeout'));
    const input = cpscGetRecent.input.parse({});
    await expect(cpscGetRecent.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'upstream_error' },
    });
  });

  it('includes cpsc_jurisdiction in result', async () => {
    mockGetRecent.mockResolvedValueOnce([makeRaw()]);
    const input = cpscGetRecent.input.parse({});
    const result = await cpscGetRecent.handler(input, ctx);
    expect(result.cpsc_jurisdiction).toContain('CPSC covers');
    expect(result.cpsc_jurisdiction).toContain('FDA');
  });

  it('format renders period header and recall rows', () => {
    const text = formatText(makeFormatResult());
    expect(text).toContain('2025-03-02');
    expect(text).toContain('2025-03-31');
    expect(text).toContain('25043');
    expect(text).toContain('Fire hazard');
    expect(text).toContain('Refund');
    expect(text).toContain('ACME Widget');
    expect(text).toContain('CPSC covers');
  });

  it('format renders the header, each record block, then the source footer, in order', () => {
    const result = makeFormatResult();
    expect(formatText(result)).toBe(
      [
        '# Recent CPSC Recalls — 2025-03-02 to 2025-03-31 (30 days)',
        '',
        'Found 1 recall.',
        '',
        '---',
        '**2025-03-15** — [25043] ACME Widget Recall',
        'Notice type: recall',
        'CPSC source fields:',
        'Hazard: Fire hazard  |  Remedy: Refund',
        'Products: ACME Widget',
        '[CPSC page](<https://www.cpsc.gov/Recalls/2025/acme-widget>)',
        '---',
        `Source: ${result.source_note}`,
        'CPSC jurisdiction: CPSC covers consumer products.',
      ].join('\n'),
    );
  });

  describe('data quality notes and source caveat', () => {
    it('populates notes for a record with no hazards and no products', async () => {
      mockGetRecent.mockResolvedValueOnce([makeRaw({ Hazards: [], Products: [] })]);
      const input = cpscGetRecent.input.parse({});
      const result = await cpscGetRecent.handler(input, ctx);

      expect(result.recalls[0]!.data_quality_notes).toEqual([
        'CPSC listed no hazard description for this recall.',
        'CPSC listed no product entries for this recall.',
      ]);
      expect(cpscGetRecent.output.parse(result)).toBeDefined();
    });

    it('leaves notes empty for a complete record', async () => {
      mockGetRecent.mockResolvedValueOnce([makeRaw()]);
      const input = cpscGetRecent.input.parse({});
      const result = await cpscGetRecent.handler(input, ctx);

      expect(result.recalls[0]!.data_quality_notes).toEqual([]);
    });

    it('carries the source caveat on the handler result', async () => {
      mockGetRecent.mockResolvedValueOnce([makeRaw()]);
      const input = cpscGetRecent.input.parse({});
      const result = await cpscGetRecent.handler(input, ctx);

      expect(result.source_note).toContain(
        'Recall fields are CPSC record text, with HTML markup and character codes converted to plain text',
      );
      expect(result.source_note).not.toMatch(/verbatim|unedited/);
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

    it('labels the relayed block as CPSC source fields', () => {
      const text = formatText(makeFormatResult());

      expect(text).toContain('CPSC source fields:\nHazard: Fire hazard');
    });
  });

  describe('Markdown escaping in content[]', () => {
    it('escapes interpolated text and preserves spaces in the link, leaving structuredContent unchanged', async () => {
      const url = 'https://www.cpsc.gov/Recalls/2024/Best-Buy-Recalls-Insignia-Air Fryers';
      mockGetRecent.mockResolvedValueOnce([
        makeRaw({
          Title: 'ECP8*A [Air] Fryer Recall',
          URL: url,
          Hazards: [{ Name: '- Burn_ hazard', HazardType: '', HazardTypeID: '' }],
          Products: [
            {
              Name: 'Fryer `Pro`',
              Description: '',
              Model: '',
              Type: '',
              CategoryID: '',
              NumberOfUnits: '',
            },
          ],
        }),
      ]);
      const result = await runToolContract(cpscGetRecent, { days: 7 });
      const text = wireText(result);

      expect(result.structuredContent).toMatchObject({
        recalls: [
          { title: 'ECP8*A [Air] Fryer Recall', hazards: ['- Burn_ hazard'], cpsc_url: url },
        ],
      });
      expect(text).toContain('**2025-03-15** — [25043] ECP8\\*A \\[Air\\] Fryer Recall');
      expect(text).toContain('Hazard: \\- Burn\\_ hazard  |  Remedy: Refund');
      expect(text).toContain('Products: Fryer \\`Pro\\`');
      expect(text).toContain(
        '[CPSC page](<https://www.cpsc.gov/Recalls/2024/Best-Buy-Recalls-Insignia-Air Fryers>)',
      );
    });
  });

  describe('offset paging', () => {
    /** Ten distinguishable recalls, numbered 30000..30009. */
    const tenRaws = () =>
      Array.from({ length: 10 }, (_, i) => makeRaw({ RecallNumber: `3000${i}` }));

    it('returns the second page for offset + limit', async () => {
      mockGetRecent.mockResolvedValueOnce(tenRaws());
      const input = cpscGetRecent.input.parse({ limit: 3, offset: 3 });
      const result = await cpscGetRecent.handler(input, ctx);

      expect(result.recalls.map((r) => r.recall_number)).toEqual(['30003', '30004', '30005']);
      expect(result.total_found).toBe(10);
      expect(result.offset).toBe(3);
      expect(result.has_more).toBe(true);
    });

    it('returns an empty page (not an error) for an offset past total_found', async () => {
      mockGetRecent.mockResolvedValueOnce(tenRaws());
      const input = cpscGetRecent.input.parse({ limit: 5, offset: 50 });
      const result = await cpscGetRecent.handler(input, ctx);

      expect(result.recalls).toEqual([]);
      expect(result.total_found).toBe(10);
      expect(result.offset).toBe(50);
      expect(result.has_more).toBe(false);
    });

    it('sets has_more false on the final page and true on every earlier page', async () => {
      mockGetRecent.mockResolvedValueOnce(tenRaws());
      const first = await cpscGetRecent.handler(
        cpscGetRecent.input.parse({ limit: 5, offset: 0 }),
        ctx,
      );
      expect(first.has_more).toBe(true);

      mockGetRecent.mockResolvedValueOnce(tenRaws());
      const last = await cpscGetRecent.handler(
        cpscGetRecent.input.parse({ limit: 5, offset: 5 }),
        ctx,
      );
      expect(last.recalls).toHaveLength(5);
      expect(last.has_more).toBe(false);
    });

    it('reports truncated exactly when has_more, on every page shape', async () => {
      const cases = [
        { limit: 5, offset: 0, has_more: true },
        { limit: 5, offset: 5, has_more: false },
        { limit: 5, offset: 8, has_more: false },
        { limit: 20, offset: 0, has_more: false },
        { limit: 5, offset: 10, has_more: false },
        { limit: 2, offset: 999, has_more: false },
      ];
      for (const { limit, offset, has_more } of cases) {
        mockGetRecent.mockResolvedValueOnce(tenRaws());
        const result = await cpscGetRecent.handler(
          cpscGetRecent.input.parse({ limit, offset }),
          createMockContext({ errors: cpscGetRecent.errors }),
        );
        expect({ limit, offset, has_more: result.has_more }).toEqual({ limit, offset, has_more });
        expect(result.truncated).toBe(result.has_more);
      }
    });

    it('explains an exhausted page on both surfaces with a notice naming total_found', async () => {
      mockGetRecent.mockResolvedValueOnce(tenRaws());
      const result = await runToolContract(cpscGetRecent, { limit: 2, offset: 999 });

      expect(result.structuredContent).toMatchObject({
        recalls: [],
        total_found: 10,
        truncated: false,
        has_more: false,
        notice: expect.stringContaining('10 recalls in this window'),
      });
      expect(wireText(result)).toContain('> Offset 999');
    });

    it('adds no notice to a non-empty page that fits', async () => {
      for (const offset of [0, 5]) {
        mockGetRecent.mockResolvedValueOnce(tenRaws());
        const pageCtx = createMockContext({ errors: cpscGetRecent.errors });
        await cpscGetRecent.handler(cpscGetRecent.input.parse({ limit: 5, offset }), pageCtx);
        expect(getEnrichment(pageCtx).notice).toBeUndefined();
      }
    });

    it('defaults offset to 0 and rejects a negative offset', async () => {
      mockGetRecent.mockResolvedValueOnce([makeRaw()]);
      const result = await cpscGetRecent.handler(cpscGetRecent.input.parse({}), ctx);
      expect(result.offset).toBe(0);
      expect(() => cpscGetRecent.input.parse({ offset: -1 })).toThrow();
    });

    it('format surfaces the window and the next-page call', () => {
      const paged = formatText(
        makeFormatResult(undefined, {
          total_found: 40,
          truncated: true,
          offset: 20,
          has_more: true,
        }),
      );
      expect(paged).toContain('Found 40 recalls, showing 1 from offset 20 (truncated).');
      expect(paged).toContain('More available — repeat with offset 21.');

      const last = formatText(
        makeFormatResult(undefined, {
          total_found: 40,
          truncated: false,
          offset: 39,
          has_more: false,
        }),
      );
      expect(last).toContain('Found 40 recalls, showing 1 from offset 39.');
      expect(last).not.toContain('truncated');
      expect(last).not.toContain('More available');

      const single = formatText(makeFormatResult());
      expect(single).toContain('Found 1 recall.');
      expect(single).not.toContain('More available');
    });

    it('format names a one-day window in the singular', () => {
      const oneDay = formatText(
        makeFormatResult(undefined, {
          period: { start: '2026-09-24', end: '2026-09-24', days: 1 },
        }),
      );
      expect(oneDay).toContain('# Recent CPSC Recalls — 2026-09-24 to 2026-09-24 (1 day)');

      expect(formatText(makeFormatResult())).toContain('(30 days)');
    });
  });

  describe('upstream error classification', () => {
    it('routes a non-retryable service error to upstream_rejected', async () => {
      mockGetRecent.mockRejectedValueOnce(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'CPSC rejected the request: Invalid date format.',
          { retryable: false },
        ),
      );
      await expect(cpscGetRecent.handler(cpscGetRecent.input.parse({}), ctx)).rejects.toMatchObject(
        {
          message: 'CPSC rejected the request: Invalid date format.',
          data: { reason: 'upstream_rejected', retryable: false },
        },
      );
    });

    it('keeps a transient service error on upstream_error and carries the upstream message', async () => {
      mockGetRecent.mockRejectedValueOnce(new Error('timeout'));
      await expect(cpscGetRecent.handler(cpscGetRecent.input.parse({}), ctx)).rejects.toMatchObject(
        {
          message: 'CPSC API request failed: timeout',
          data: { reason: 'upstream_error', retryable: true },
        },
      );
    });
  });
  it('returns the entire matching set when it fits in the page cap', async () => {
    const matches = Array.from({ length: 575 }, (_, i) =>
      makeRaw({
        RecallNumber: String(i),
        Hazards: [{ Name: 'x'.repeat(2_000), HazardType: '', HazardTypeID: '' }],
      }),
    );
    mockGetRecent.mockResolvedValueOnce(matches);
    const result = await runToolContract(cpscGetRecent, { days: 365, limit: 10_000 });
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
    expect(wireText(result)).toContain('[574]');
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
    const criteria = { days: 365 };

    it.each([0, -1, 1.5])('rejects invalid limit %s before fetching', async (limit) => {
      const result = await runToolContract(cpscGetRecent, { ...criteria, limit });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(wireText(result)).toContain('invalid_arguments');
      expect(mockGetRecent).not.toHaveBeenCalled();
    });

    it('advertises a positive integer with default 20 and no maximum in clamp mode', () => {
      const limit = z.toJSONSchema(cpscGetRecent.input.shape.limit);
      expect(limit).toMatchObject({ type: 'integer', minimum: 1, default: 20 });
      expect(limit).not.toHaveProperty('maximum');
    });

    it('advertises and enforces the cap when clamp mode is disabled', async () => {
      const bounded = createCpscGetRecent(false);
      expect(z.toJSONSchema(bounded.input.shape.limit)).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: 1000,
        default: 20,
      });
      expect(bounded.input.parse({ ...criteria, limit: 1000 }).limit).toBe(1000);
      const result = await runToolContract(bounded, { ...criteria, limit: 1001 });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(wireText(result)).toContain('invalid_arguments');
      expect(mockGetRecent).not.toHaveBeenCalled();
    });

    it.each([10_000, 10_001, 1e20])(
      'pages consecutively under oversized limit %s',
      async (limit) => {
        const all = Array.from({ length: 2003 }, (_, i) => makeRaw({ RecallNumber: String(i) }));
        mockGetRecent.mockResolvedValue(all);
        const seen: string[] = [];
        let offset = 0;
        for (const [count, hasMore] of [
          [1000, true],
          [1000, true],
          [3, false],
        ] as const) {
          const result = await runToolContract(cpscGetRecent, { ...criteria, limit, offset });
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
            const notice = `Returned 1000 of the ${limit} requested recalls: a page holds at most 1000 recalls. Continue with offset ${offset} for the rest.`;
            expect(page.notice).toBe(notice);
            expect(text).toContain(notice);
          } else {
            expect(page.notice).toBeUndefined();
            expect(text).not.toContain('a page holds at most');
          }
        }

        expect(seen).toEqual(all.map((row) => row.RecallNumber));
        const exhausted = await runToolContract(cpscGetRecent, { ...criteria, limit, offset });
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
   * The wire envelope both client families read: `structuredContent` and the
   * `content[]` text channel must carry the same facts on success, and the same
   * reason plus recovery hint on failure.
   */
  describe('wire contract', () => {
    it('keeps a non-CPSC source visible without a verification link', async () => {
      const URL = 'https://www.cpsc.gov.example.org/a';
      mockGetRecent.mockResolvedValueOnce([makeRaw({ URL })]);
      const result = await runToolContract(cpscGetRecent, {});
      expect(result.structuredContent).toMatchObject({
        recalls: [
          { cpsc_url: URL, data_quality_notes: [expect.stringContaining('Invalid cpsc_url')] },
        ],
      });
      expect(result.structuredContent).not.toHaveProperty('recalls.0.cpsc_url_corrected');
      const text = wireText(result);
      expect(text).toContain(URL);
      expect(text).toContain('Invalid cpsc_url');
      expect(text).not.toContain('[CPSC page]');
    });

    it('distinguishes unnamed products from missing entries while flagging a malformed URL', async () => {
      mockGetRecent.mockResolvedValueOnce([
        makeRaw({
          Products: [{ Name: '', Type: 'Toy Figures', CategoryID: '2192' }],
          URL: 'https:/www.cpsc.gov/a',
        }),
      ]);
      const result = await runToolContract(cpscGetRecent, {});
      expect(result.structuredContent).toMatchObject({
        recalls: [
          {
            products: [],
            cpsc_url: 'https:/www.cpsc.gov/a',
            cpsc_url_corrected: 'https://www.cpsc.gov/a',
            data_quality_notes: [
              expect.stringContaining('product names'),
              expect.stringContaining('cpsc_url'),
            ],
          },
        ],
      });
      const text = wireText(result);
      expect(text).toContain('product names');
      expect(text).not.toContain('no product entries');
      expect(text).not.toContain('Toy Figures');
      expect(text).toContain('https:/www.cpsc.gov/a');
      expect(text).toContain('[CPSC page](<https://www.cpsc.gov/a>)');
      expect(text).toContain('server-derived');
    });

    /** Search rows gained last_updated and distributors; the recent feed's rows did not. */
    it('keeps the recent row fields unchanged', async () => {
      mockGetRecent.mockResolvedValueOnce([
        makeRaw({
          LastPublishDate: '2026-01-02T00:00:00',
          Distributors: [{ Name: 'Northwind Supply', CompanyID: '' }],
        }),
      ]);
      const result = await runToolContract(cpscGetRecent, { days: 7 });
      const [row] = (result.structuredContent as { recalls: Array<Record<string, unknown>> })
        .recalls;

      expect(Object.keys(row ?? {})).toEqual([
        'notice_type',
        'recall_number',
        'recall_date',
        'title',
        'hazards',
        'remedy_options',
        'products',
        'cpsc_url',
        'data_quality_notes',
      ]);
      expect(wireText(result)).not.toContain('Northwind');
      expect(wireText(result)).not.toContain('2026-01-02');
    });

    it('carries the feed on structuredContent and in the text channel', async () => {
      mockGetRecent.mockResolvedValueOnce([makeRaw()]);
      const result = await runToolContract(cpscGetRecent, { days: 7, limit: 5 });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        total_found: 1,
        truncated: false,
        offset: 0,
        has_more: false,
        recalls: [{ recall_number: '25043' }],
      });
      expect(() => cpscGetRecent.output.parse(result.structuredContent)).not.toThrow();

      const text = wireText(result);
      expect(text).toContain('25043');
      expect(text).toContain('ACME Widget Recall');
      expect(text).toContain('Fire hazard');
    });

    it('renders an empty window on both surfaces rather than failing', async () => {
      mockGetRecent.mockResolvedValueOnce([]);
      const result = await runToolContract(cpscGetRecent, { days: 7 });

      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as {
        period: { start: string; end: string };
        notice?: string;
      };
      expect(sc).toMatchObject({
        total_found: 0,
        truncated: false,
        has_more: false,
        recalls: [],
      });
      expect(sc.notice).toContain(`between ${sc.period.start} and ${sc.period.end}`);
      expect(sc.notice).toContain('days');
      const text = wireText(result);
      expect(text).toContain('Found 0 recalls');
      expect(text).toContain(`> ${sc.notice}`);
    });

    it('points an empty 365-day window at cpsc_search_recalls instead of a larger days', async () => {
      mockGetRecent.mockResolvedValueOnce([]);
      const result = await runToolContract(cpscGetRecent, { days: 365 });

      const notice = (result.structuredContent as { notice?: string }).notice;
      expect(notice).toContain('cpsc_search_recalls');
    });

    it('carries no notice on a non-empty window', async () => {
      mockGetRecent.mockResolvedValueOnce([makeRaw()]);
      const result = await runToolContract(cpscGetRecent, { days: 7 });

      expect(result.structuredContent).not.toHaveProperty('notice');
    });

    it('reports upstream_rejected with its recovery hint on both surfaces', async () => {
      mockGetRecent.mockRejectedValueOnce(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'CPSC rejected the request: Invalid date format.',
          { retryable: false },
        ),
      );
      const result = await runToolContract(cpscGetRecent, { days: 7 });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'upstream_rejected',
            recovery: { hint: expect.stringContaining('Do not retry') },
          },
        },
      });
      expect(wireText(result)).toContain('Do not retry');
    });

    it('rejects an argument key the input schema does not declare', async () => {
      const result = await runToolContract(cpscGetRecent, { days: 7, page: 2 } as never);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining('page'),
        },
      });
      expect(mockGetRecent).not.toHaveBeenCalled();
    });

    it('applies defaults for blank days, limit, and offset from form-based clients (#51)', async () => {
      const rows = Array.from({ length: 25 }, (_, i) =>
        makeRaw({ RecallNumber: String(25100 + i) }),
      );
      mockGetRecent.mockResolvedValueOnce(rows);
      const result = await runToolContract(cpscGetRecent, {
        days: '',
        limit: '',
        offset: '',
      } as never);

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        period: { days: 30 },
        total_found: 25,
        offset: 0,
        has_more: true,
        truncated: true,
      });
      expect((result.structuredContent as { recalls: unknown[] }).recalls).toHaveLength(20);
      expect(wireText(result)).toContain('(30 days)');
      expect(wireText(result)).toContain('repeat with offset 20');
    });
  });

  describe('missing-recalls merging & warnings_found (#49, #46)', () => {
    it('merges in-window missing recalls, deduplicates against API rows, excludes out-of-window rows, and sorts newest-first', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-03-20T12:00:00Z'));
        mockGetRecent.mockResolvedValueOnce([
          makeRaw({
            RecallNumber: '26300',
            RecallDate: '2026-03-19T00:00:00',
            Title: 'Newest API Recall',
          }),
          makeRaw({
            RecallNumber: '26100',
            RecallDate: '2026-03-15T00:00:00',
            Title: 'Older API Recall',
          }),
        ]);
        const missingInWindow = makeListingRecall({
          recallNumber: '26282',
          recallDate: '2026-03-18',
          title: 'Weber Grill Brushes',
        });
        const dupByNumber = makeListingRecall({
          recallNumber: '26300',
          recallDate: '2026-03-19',
          title: 'Different Title Same Number',
        });
        const dupByTitle = makeListingRecall({
          recallNumber: '26999',
          recallDate: '2026-03-16',
          title: 'older api recall!',
        });
        const outOfWindow = makeListingRecall({
          recallNumber: '25163',
          recallDate: '2025-12-01',
          title: 'Old Missing Recall',
        });
        mockGetMissingRecallsForList.mockResolvedValueOnce({
          recalls: [missingInWindow, dupByNumber, dupByTitle, outOfWindow],
        });

        const result = await runToolContract(cpscGetRecent, { days: 10 });
        const sc = result.structuredContent as {
          recalls: Array<Record<string, unknown>>;
          total_found: number;
          warnings_found: number;
        };

        expect(result.isError).toBeFalsy();
        expect(sc.total_found).toBe(3);
        expect(sc.warnings_found).toBe(0);
        expect(sc.recalls.map((r) => [r.recall_number, r.recall_date])).toEqual([
          ['26300', '2026-03-19'],
          ['26282', '2026-03-18'],
          ['26100', '2026-03-15'],
        ]);

        const mergedListingRow = sc.recalls[1]!;
        expect(mergedListingRow).toMatchObject({
          notice_type: 'recall',
          recall_number: '26282',
          cpsc_url_corrected: missingInWindow.cpscUrlCorrected,
          remedy_options: ['Refund', 'Replace'],
          data_quality_notes: [missingInWindow.sourceNote],
        });
        expect(mergedListingRow).not.toHaveProperty('cpsc_url');

        const text = wireText(result);
        expect(text).toContain('[26282] Weber Grill Brushes');
        expect(text).toContain('cpsc_url_corrected (server-derived):');
        expect(text).toContain(missingInWindow.sourceNote);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports warnings_found for in-window warnings only and adds a notice when non-zero', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-03-20T12:00:00Z'));
        mockGetRecent.mockResolvedValueOnce([
          makeRaw({ RecallNumber: '26300', RecallDate: '2026-03-19T00:00:00' }),
        ]);
        mockGetWarningsForRecallCount.mockResolvedValueOnce({
          warnings: [
            makeWarning({ warningNumber: '27155', warningDate: '2026-03-16' }),
            makeWarning({ warningNumber: '27154', warningDate: '2026-03-11' }),
            makeWarning({ warningNumber: '26001', warningDate: '2026-01-01' }),
          ],
          unavailable: false,
        });

        const result = await runToolContract(cpscGetRecent, { days: 10 });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          total_found: 1,
          warnings_found: 2,
          notice: expect.stringContaining('notice_type "warning"'),
        });
        const text = wireText(result);
        expect(text).toContain('Stop-use warnings in this window: 2');
        expect(text).toContain('2 CPSC stop-use product safety warnings');
      } finally {
        vi.useRealTimers();
      }
    });

    it('omits warnings_found (never 0) and discloses when the warning listing is unavailable', async () => {
      mockGetRecent.mockResolvedValueOnce([makeRaw()]);
      mockGetWarningsForRecallCount.mockResolvedValueOnce({
        warnings: [],
        unavailable: true,
        unavailableDetail: 'timeout',
      });

      const result = await runToolContract(cpscGetRecent, { days: 7 });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).not.toHaveProperty('warnings_found');
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining('stop-use product safety warning count was unavailable'),
      });
      expect(wireText(result)).toContain('stop-use product safety warning count was unavailable');
    });

    it.each(['loading', 'unavailable'] as const)(
      'discloses degraded missing recalls when supplemental listing is %s',
      async (degradedReason) => {
        mockGetRecent.mockResolvedValueOnce([makeRaw()]);
        mockGetMissingRecallsForList.mockResolvedValueOnce({
          recalls: [],
          degradedReason,
          degradedDetail: 'detail',
        });

        const result = await runToolContract(cpscGetRecent, { days: 7 });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          total_found: 1,
          notice: expect.stringContaining('primary CPSC recall feed only'),
        });
        expect(wireText(result)).toContain('primary CPSC recall feed only');
      },
    );

    it('aborts auxiliary listing calls immediately when the primary recent fetch fails', async () => {
      let missingSignal: AbortSignal | undefined;
      let warningsSignal: AbortSignal | undefined;
      mockGetMissingRecallsForList.mockImplementationOnce((auxCtx: { signal?: AbortSignal }) => {
        missingSignal = auxCtx.signal;
        return new Promise((_resolve, reject) => {
          auxCtx.signal?.addEventListener('abort', () => reject(auxCtx.signal?.reason), {
            once: true,
          });
        });
      });
      mockGetWarningsForRecallCount.mockImplementationOnce((auxCtx: { signal?: AbortSignal }) => {
        warningsSignal = auxCtx.signal;
        return new Promise((_resolve, reject) => {
          auxCtx.signal?.addEventListener('abort', () => reject(auxCtx.signal?.reason), {
            once: true,
          });
        });
      });
      mockGetRecent.mockRejectedValueOnce(new Error('primary outage'));

      const result = await runToolContract(cpscGetRecent, { days: 7 });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'upstream_error' } },
      });
      expect(missingSignal?.aborted).toBe(true);
      expect(warningsSignal?.aborted).toBe(true);
    });

    it('rethrows caller cancellation as cancelled', async () => {
      const controller = new AbortController();
      mockGetRecent.mockImplementationOnce(async () => {
        const abortErr = new DOMException('Aborted', 'AbortError');
        controller.abort(abortErr);
        throw abortErr;
      });

      const result = await runToolContract(
        cpscGetRecent,
        { days: 7 },
        { context: { signal: controller.signal } },
      );

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: { code: -32011 } });
    });
  });

  describe('stop-use product safety warnings mode (#46)', () => {
    it('lists in-window stop-use warnings with listing_date, superseded_by_recall, and unnumbered warning notes', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-03-20T12:00:00Z'));
        const numbered = makeWarning({
          warningNumber: '25327',
          warningDate: '2026-03-19',
          supersededByRecall: '26792',
          title: 'Superseded Safety Warning',
        });
        const { warningNumber: _omitted, ...unnumberedBase } = makeWarning({
          warningDate: '2026-03-15',
          title: 'Mueller Austria Unnumbered Warning',
          hazards: [],
          products: [],
        });
        const unnumbered: SafetyWarning = unnumberedBase;
        const outsideWindow = makeWarning({
          warningNumber: '24001',
          warningDate: '2025-01-01',
          title: 'Old Warning',
        });
        mockGetWarnings.mockResolvedValueOnce({
          warnings: [numbered, unnumbered, outsideWindow],
          listingDate: '2026-03-20',
          crossLinksUnavailable: false,
        });

        const result = await runToolContract(cpscGetRecent, {
          days: 10,
          notice_type: 'warning',
        });

        expect(result.isError).toBeFalsy();
        expect(mockGetRecent).not.toHaveBeenCalled();
        expect(mockGetWarnings).toHaveBeenCalledExactlyOnceWith(expect.any(Object), {
          includeCrossLinks: true,
        });

        const sc = result.structuredContent as {
          recalls: Array<Record<string, unknown>>;
          total_found: number;
          listing_date: string;
        };
        expect(sc.total_found).toBe(2);
        expect(sc.listing_date).toBe('2026-03-20');
        expect(sc).not.toHaveProperty('warnings_found');
        expect(sc).not.toHaveProperty('notice');

        expect(sc.recalls[0]).toMatchObject({
          notice_type: 'warning',
          warning_number: '25327',
          superseded_by_recall: '26792',
          recall_date: '2026-03-19',
          cpsc_url_corrected: numbered.cpscUrlCorrected,
        });
        expect(sc.recalls[0]).not.toHaveProperty('recall_number');
        expect(sc.recalls[0]).not.toHaveProperty('remedy_options');
        expect(sc.recalls[0]).not.toHaveProperty('cpsc_url');

        expect(sc.recalls[1]).toMatchObject({
          notice_type: 'warning',
          recall_date: '2026-03-15',
          title: 'Mueller Austria Unnumbered Warning',
          data_quality_notes: [
            'CPSC listed no hazard description for this stop-use warning.',
            'CPSC listed no product entries for this stop-use warning.',
            'CPSC published this stop-use warning without a warning number.',
          ],
        });
        expect(sc.recalls[1]).not.toHaveProperty('warning_number');

        const text = wireText(result);
        expect(text).toContain('# Recent CPSC Stop-Use Warnings');
        expect(text).toContain('Warning listing updated: 2026-03-20');
        expect(text).toContain('[Warning 25327] Superseded Safety Warning');
        expect(text).toContain('Warning number: 25327');
        expect(text).toContain('**Superseded by recall:** 26792');
        expect(text).toContain('[Unnumbered warning] Mueller Austria Unnumbered Warning');
        expect(text).toContain('Notice type: warning');
        expect(text).not.toContain('Remedy:');
      } finally {
        vi.useRealTimers();
      }
    });

    it('discloses crossLinksUnavailable alongside empty-window and offset-past-end notices in warning mode', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-03-20T12:00:00Z'));
        mockGetWarnings.mockResolvedValueOnce({
          warnings: [],
          listingDate: '2026-03-20',
          crossLinksUnavailable: true,
        });

        const empty365 = await runToolContract(cpscGetRecent, {
          days: 365,
          notice_type: 'warning',
        });
        expect(empty365.isError).toBeFalsy();
        expect(empty365.structuredContent).toMatchObject({
          total_found: 0,
          notice: expect.stringContaining('cpsc_search_recalls with notice_type "warning"'),
        });
        expect((empty365.structuredContent as { notice: string }).notice).toContain(
          'Superseded-by-recall cross-links could not be checked',
        );

        mockGetWarnings.mockResolvedValueOnce({
          warnings: [makeWarning({ warningDate: '2026-03-19' })],
          listingDate: '2026-03-20',
          crossLinksUnavailable: false,
        });
        const pastEnd = await runToolContract(cpscGetRecent, {
          days: 10,
          offset: 5,
          notice_type: 'warning',
        });
        expect(pastEnd.structuredContent).toMatchObject({
          recalls: [],
          total_found: 1,
          has_more: false,
          notice: expect.stringContaining('1 stop-use warning in this window'),
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('paginates warnings with offset and limit', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-03-20T12:00:00Z'));
        const warnings = Array.from({ length: 5 }, (_, i) =>
          makeWarning({
            warningNumber: `2715${5 - i}`,
            warningDate: `2026-03-1${9 - i}`,
            title: `Warning ${i}`,
          }),
        );
        mockGetWarnings.mockResolvedValueOnce({
          warnings,
          listingDate: '2026-03-20',
          crossLinksUnavailable: false,
        });

        const page = await runToolContract(cpscGetRecent, {
          days: 30,
          limit: 2,
          offset: 2,
          notice_type: 'warning',
        });

        expect(page.structuredContent).toMatchObject({
          total_found: 5,
          offset: 2,
          has_more: true,
          truncated: true,
        });
        expect(
          (page.structuredContent as { recalls: Array<{ warning_number: string }> }).recalls.map(
            (r) => r.warning_number,
          ),
        ).toEqual(['27153', '27152']);

        const manyWarnings = Array.from({ length: 1_001 }, (_, i) =>
          makeWarning({
            warningNumber: String(30000 + i),
            warningDate: '2026-03-19',
            title: `Warning ${i}`,
          }),
        );
        mockGetWarnings.mockResolvedValueOnce({
          warnings: manyWarnings,
          listingDate: '2026-03-20',
          crossLinksUnavailable: false,
        });
        const capped = await runToolContract(cpscGetRecent, {
          days: 30,
          limit: 1_001,
          notice_type: 'warning',
        });
        expect(capped.structuredContent).toMatchObject({
          total_found: 1_001,
          has_more: true,
          notice:
            'Returned 1000 of the 1001 requested stop-use warnings: a page holds at most 1000 stop-use warnings. Continue with offset 1000 for the rest.',
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('maps warning listing failures to upstream_error / upstream_rejected and rethrows caller abort', async () => {
      mockGetWarnings.mockRejectedValueOnce(new Error('warning feed down'));
      const transient = await runToolContract(cpscGetRecent, {
        days: 7,
        notice_type: 'warning',
      });
      expect(transient.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_error', retryable: true },
        },
      });

      mockGetWarnings.mockRejectedValueOnce(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Missing required column.', {
          retryable: false,
        }),
      );
      const rejected = await runToolContract(cpscGetRecent, {
        days: 7,
        notice_type: 'warning',
      });
      expect(rejected.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_rejected', retryable: false },
        },
      });

      const controller = new AbortController();
      mockGetWarnings.mockImplementationOnce(async () => {
        const abortErr = new DOMException('Aborted', 'AbortError');
        controller.abort(abortErr);
        throw abortErr;
      });
      const cancelled = await runToolContract(
        cpscGetRecent,
        { days: 7, notice_type: 'warning' },
        { context: { signal: controller.signal } },
      );
      expect(cancelled.structuredContent).toMatchObject({ error: { code: -32011 } });
    });

    it('rejects invalid notice_type before calling any service', async () => {
      const result = await runToolContract(cpscGetRecent, {
        days: 7,
        notice_type: 'alert',
      } as never);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(mockGetRecent).not.toHaveBeenCalled();
      expect(mockGetWarnings).not.toHaveBeenCalled();
    });

    it('renders every optional field independently in format() when all are populated at once', () => {
      const text = formatText(
        makeFormatResult(
          {
            notice_type: 'warning',
            recall_number: 'MCPPARITY1Z',
            warning_number: 'MCPPARITY2Z',
            superseded_by_recall: 'MCPPARITY3Z',
            remedy_options: ['MCPPARITY4Z'],
            cpsc_url: 'https://www.cpsc.gov/Recalls/2026/MCPPARITY5Z',
            cpsc_url_corrected: 'https://www.cpsc.gov/Warnings/2026/MCPPARITY6Z',
          },
          {
            warnings_found: 900000001,
            listing_date: 'MCPPARITY7Z',
            warnings_listing_date: 'MCPPARITY8Z',
          },
        ),
      );

      for (const sentinel of [
        'warning',
        'MCPPARITY1Z',
        'MCPPARITY2Z',
        'MCPPARITY3Z',
        'MCPPARITY4Z',
        'MCPPARITY5Z',
        'MCPPARITY6Z',
        '900000001',
        'MCPPARITY7Z',
        'MCPPARITY8Z',
      ]) {
        expect(text).toContain(sentinel);
      }
    });
  });

  describe('warning listing lag and warnings_listing_date (#56)', () => {
    it('discloses lag for wholly-after empty warning windows instead of claiming none were issued', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2027-01-01T12:00:00Z'));
        mockGetWarnings.mockResolvedValueOnce({
          warnings: [makeWarning({ warningDate: '2026-12-17' })],
          listingDate: '2026-12-21',
          crossLinksUnavailable: false,
        });

        const result = await runToolContract(cpscGetRecent, {
          days: 7,
          notice_type: 'warning',
        });

        expect(result.isError).toBeFalsy();
        const sc = result.structuredContent as {
          total_found: number;
          listing_date: string;
          notice: string;
        };
        expect(sc.total_found).toBe(0);
        expect(sc.listing_date).toBe('2026-12-21');
        expect(sc.notice).not.toContain('were issued between');
        expect(sc.notice).toContain('2026-12-21');
        expect(sc.notice).toContain('not in the listing yet');
        expect(wireText(result)).toContain('2026-12-21');
        expect(wireText(result)).not.toContain('were issued between');
      } finally {
        vi.useRealTimers();
      }
    });

    it('discloses lag for straddling empty warning windows and non-empty warning windows past listingDate', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2027-01-01T12:00:00Z'));
        mockGetWarnings.mockResolvedValueOnce({
          warnings: [makeWarning({ warningDate: '2026-12-10' })],
          listingDate: '2026-12-21',
          crossLinksUnavailable: false,
        });

        const straddlingEmpty = await runToolContract(cpscGetRecent, {
          days: 15,
          notice_type: 'warning',
        });
        const straddleNotice = (straddlingEmpty.structuredContent as { notice: string }).notice;
        expect(straddleNotice).not.toContain('were issued between');
        expect(straddleNotice).toContain('2026-12-18');
        expect(straddleNotice).toContain('2026-12-21');
        expect(straddleNotice).toContain('not in the listing yet');

        mockGetWarnings.mockResolvedValueOnce({
          warnings: [makeWarning({ warningDate: '2026-12-17' })],
          listingDate: '2026-12-21',
          crossLinksUnavailable: false,
        });

        const nonEmpty = await runToolContract(cpscGetRecent, {
          days: 30,
          notice_type: 'warning',
        });
        expect(nonEmpty.structuredContent).toMatchObject({
          total_found: 1,
          listing_date: '2026-12-21',
          notice: expect.stringContaining('after 2026-12-21'),
        });
        expect(wireText(nonEmpty)).toContain('after 2026-12-21');
      } finally {
        vi.useRealTimers();
      }
    });

    it('emits warnings_listing_date and lag disclosure on recall mode when warnings_found is 0 or positive, and omits lag when current or undated', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2027-01-01T12:00:00Z'));
        mockGetRecent.mockResolvedValueOnce([
          makeRaw({ RecallNumber: '27100', RecallDate: '2026-12-30T00:00:00' }),
        ]);
        mockGetWarningsForRecallCount.mockResolvedValueOnce({
          warnings: [makeWarning({ warningDate: '2026-12-17' })],
          listingDate: '2026-12-21',
          unavailable: false,
        });

        const zeroWarningsLag = await runToolContract(cpscGetRecent, { days: 7 });
        expect(zeroWarningsLag.isError).toBeFalsy();
        expect(zeroWarningsLag.structuredContent).toMatchObject({
          total_found: 1,
          warnings_found: 0,
          warnings_listing_date: '2026-12-21',
          notice: expect.stringContaining('2026-12-21'),
        });
        expect(zeroWarningsLag.structuredContent).not.toHaveProperty('listing_date');
        const zeroText = wireText(zeroWarningsLag);
        expect(zeroText).toContain('# Recent CPSC Recalls');
        expect(zeroText).toContain('Stop-use warnings in this window: 0');
        expect(zeroText).toContain('Warning listing updated: 2026-12-21');
        expect(zeroText).toContain('after 2026-12-21');

        mockGetRecent.mockResolvedValueOnce([
          makeRaw({ RecallNumber: '27100', RecallDate: '2026-12-30T00:00:00' }),
        ]);
        mockGetWarningsForRecallCount.mockResolvedValueOnce({
          warnings: [makeWarning({ warningDate: '2026-12-17' })],
          listingDate: '2026-12-21',
          unavailable: false,
        });

        const positiveWarningsLag = await runToolContract(cpscGetRecent, { days: 30 });
        expect(positiveWarningsLag.structuredContent).toMatchObject({
          warnings_found: 1,
          warnings_listing_date: '2026-12-21',
          notice: expect.stringContaining('after 2026-12-21'),
        });
        expect((positiveWarningsLag.structuredContent as { notice: string }).notice).toContain(
          '1 CPSC stop-use product safety warning',
        );

        vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
        mockGetRecent.mockResolvedValueOnce([
          makeRaw({ RecallNumber: '27100', RecallDate: '2026-12-20T00:00:00' }),
        ]);
        mockGetWarningsForRecallCount.mockResolvedValueOnce({
          warnings: [],
          listingDate: '2026-12-21',
          unavailable: false,
        });

        const currentListing = await runToolContract(cpscGetRecent, { days: 7 });
        expect(currentListing.structuredContent).toMatchObject({
          warnings_found: 0,
          warnings_listing_date: '2026-12-21',
        });
        expect(currentListing.structuredContent).not.toHaveProperty('notice');
        expect(wireText(currentListing)).toContain('Warning listing updated: 2026-12-21');

        mockGetRecent.mockResolvedValueOnce([makeRaw()]);
        mockGetWarningsForRecallCount.mockResolvedValueOnce({
          warnings: [],
          unavailable: true,
          unavailableDetail: 'timeout',
        });

        const unavailableWarnings = await runToolContract(cpscGetRecent, { days: 7 });
        expect(unavailableWarnings.structuredContent).not.toHaveProperty('warnings_listing_date');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('withdrawn remedies No Remedy Available (#60)', () => {
    it('applies noRemedyOverrides to primary recent recalls and escapes data_quality_notes in content[]', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-03-20T12:00:00Z'));
        const blendJet = makeRaw({
          RecallNumber: '24069',
          RecallDate: '2026-03-19T00:00:00',
          Title: 'BlendJet Recalls Portable Blenders',
          Remedies: [{ Name: 'Contact BlendJet for a free replacement base.' }],
          RemedyOptions: [{ Option: 'Replace' }],
        });
        const normal = makeRaw({
          RecallNumber: '26301',
          RecallDate: '2026-03-18T00:00:00',
          Title: 'Normal Recall',
          RemedyOptions: [{ Option: 'Refund' }],
        });
        const overrides = new Map<string, NoRemedyOverride>([
          [
            '24069',
            {
              recallNumber: '24069',
              normalizedTitle: normalizeNoticeTitleForDedup(blendJet.Title),
              remedyOptions: ['Dispose', 'No Remedy Available'],
              remedyText: 'Firm *closed* [discard] now.',
              listingDate: '2026-03-20',
            },
          ],
        ]);
        mockGetRecent.mockResolvedValueOnce([blendJet, normal]);
        mockGetMissingRecallsForList.mockResolvedValueOnce({
          recalls: [],
          noRemedyOverrides: overrides,
        });

        const result = await runToolContract(cpscGetRecent, { days: 10 });

        expect(result.isError).toBeFalsy();
        const sc = result.structuredContent as {
          recalls: Array<{
            recall_number: string;
            remedy_options: string[];
            data_quality_notes: string[];
          }>;
        };
        expect(sc.recalls[0]).toMatchObject({
          recall_number: '24069',
          remedy_options: ['Dispose', 'No Remedy Available'],
          data_quality_notes: [expect.stringContaining('Firm *closed* [discard] now.')],
        });
        expect(sc.recalls[1]).toMatchObject({
          recall_number: '26301',
          remedy_options: ['Refund'],
          data_quality_notes: [],
        });
        const text = wireText(result);
        expect(text).toContain('Remedy: Dispose, No Remedy Available');
        expect(text).toContain('Firm \\*closed\\* \\[discard\\] now.');
      } finally {
        vi.useRealTimers();
      }
    });

    it('discloses unchecked withdrawn-remedy status when degraded without cached overrides, and applies cached overrides when present', async () => {
      mockGetRecent.mockResolvedValueOnce([makeRaw()]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [],
        degradedReason: 'unavailable',
        degradedDetail: 'timeout',
      });

      const noOverrides = await runToolContract(cpscGetRecent, { days: 7 });
      expect((noOverrides.structuredContent as { notice: string }).notice).toContain(
        'withdrawn-remedy status could not be checked',
      );

      const raw25157 = makeRaw({
        RecallNumber: '25157',
        Title: 'Triangle Tube Boilers',
        RemedyOptions: [{ Option: 'Repair' }],
      });
      const cachedOverrides = new Map<string, NoRemedyOverride>([
        [
          '25157',
          {
            recallNumber: '25157',
            normalizedTitle: normalizeNoticeTitleForDedup(raw25157.Title),
            remedyOptions: ['No Remedy Available'],
            remedyText: 'Triangle Tube is no longer in business.',
            listingDate: '2026-12-21',
          },
        ],
      ]);
      mockGetRecent.mockResolvedValueOnce([raw25157]);
      mockGetMissingRecallsForList.mockResolvedValueOnce({
        recalls: [],
        degradedReason: 'loading',
        degradedDetail: 'loading',
        noRemedyOverrides: cachedOverrides,
      });

      const withCached = await runToolContract(cpscGetRecent, { days: 7 });
      const sc = withCached.structuredContent as {
        recalls: Array<{ remedy_options: string[] }>;
        notice: string;
      };
      expect(sc.recalls[0]!.remedy_options).toEqual(['No Remedy Available']);
      expect(sc.notice).not.toContain('withdrawn-remedy status could not be checked');
    });
  });
});
