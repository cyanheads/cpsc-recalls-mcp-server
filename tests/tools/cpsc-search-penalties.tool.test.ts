/**
 * @fileoverview Tests for the cpsc_search_penalties tool — filtering, paging, clamping,
 * error contracts, CommonMark dual-surface rendering, and MCP definition hygiene.
 * @module tests/tools/cpsc-search-penalties.tool.test
 */

import { readFileSync } from 'node:fs';
import { type HandlerContext, type ReasonOf, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cpscSearchPenalties,
  createCpscSearchPenalties,
} from '@/mcp-server/tools/definitions/cpsc-search-penalties.tool.js';
import { normalizePenalties } from '@/services/cpsc-penalty/cpsc-penalty-service.js';
import type { PenaltyRecord, RawPenalty } from '@/services/cpsc-penalty/types.js';

vi.mock('@/services/cpsc-penalty/cpsc-penalty-service.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/services/cpsc-penalty/cpsc-penalty-service.js')>();
  return {
    ...actual,
    getCpscPenaltyService: vi.fn(),
    initCpscPenaltyService: vi.fn(),
  };
});

import { getCpscPenaltyService } from '@/services/cpsc-penalty/cpsc-penalty-service.js';

const sampleFixture: RawPenalty[] = JSON.parse(
  readFileSync(new URL('../fixtures/penalties-sample.json', import.meta.url), 'utf8'),
);
const samplePenalties: readonly PenaltyRecord[] = normalizePenalties(sampleFixture);

type SearchPenaltiesContext = HandlerContext<ReasonOf<typeof cpscSearchPenalties.errors>>;

const textOf = (blocks: ReadonlyArray<{ type: string; text?: string }>): string =>
  blocks.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('');

const formatText = (
  result: Parameters<NonNullable<typeof cpscSearchPenalties.format>>[0],
): string => textOf(cpscSearchPenalties.format!(result));

const wireText = (result: { content?: ReadonlyArray<{ type: string; text?: string }> }): string =>
  textOf(result.content ?? []);

const commonmark = new MarkdownIt('commonmark');

const makePenalty = (overrides?: Partial<PenaltyRecord>): PenaltyRecord => ({
  company: 'Peloton Interactive, Inc.',
  penalty_type: 'civil',
  penalty_date: '2023-01-15',
  fiscal_year: '2023',
  statute: 'CPSA',
  fine_usd: 19_000_000,
  product_categories: [{ type: 'Exercise Equipment', category_id: '3277' }],
  release_title: 'Peloton Agrees to Pay $19 Million Civil Penalty',
  release_url: 'https://www.cpsc.gov/Newsroom/News-Releases/2023/Peloton-Civil-Penalty',
  ...overrides,
});

describe('cpsc_search_penalties', () => {
  let ctx: SearchPenaltiesContext;
  const mockListPenalties = vi.fn();

  beforeEach(() => {
    ctx = createMockContext({ errors: cpscSearchPenalties.errors });
    vi.mocked(getCpscPenaltyService).mockReturnValue({ listPenalties: mockListPenalties } as never);
    mockListPenalties.mockReset();
    mockListPenalties.mockResolvedValue(samplePenalties);
  });

  describe('unfiltered listing and filtering against captured fixture', () => {
    it('lists all deduplicated penalties newest-first when called with no filters', async () => {
      const result = await runToolContract(cpscSearchPenalties, {});

      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as {
        penalties: PenaltyRecord[];
        total_found: number;
        truncated: boolean;
        offset: number;
        has_more: boolean;
        cpsc_jurisdiction: string;
        source_note: string;
        effectiveQuery: string;
        notice?: string;
      };
      expect(() => cpscSearchPenalties.output.parse(sc)).not.toThrow();
      expect(sc.total_found).toBe(13);
      expect(sc.penalties).toHaveLength(13);
      expect(sc.offset).toBe(0);
      expect(sc.has_more).toBe(false);
      expect(sc.truncated).toBe(false);
      expect(sc.effectiveQuery).toBe('all penalties');
      expect(sc.notice).toBeUndefined();
      expect(sc.penalties[0]?.company).toBe('Johnson Health Tech of North America');
      expect(sc.penalties[1]?.company).toBe(
        'Daikin Comfort Technologies Manufacturing, Inc. of Waller, Texas',
      );
      expect(sc.penalties.at(-2)?.company).toBe('Amerex');
      expect(sc.penalties.at(-1)?.company).toBe('Aluminum Products');

      const text = wireText(result);
      expect(text).toContain('Johnson Health Tech of North America');
      expect(text).toContain('$16,875,000');
      expect(text).toContain('Air Conditioners (381)');
      expect(text).toContain('Undated (FY 1991)');
      expect(text).toContain(`Source: ${sc.source_note}`);
      expect(text).toContain(`CPSC jurisdiction: ${sc.cpsc_jurisdiction}`);
      expect(text).toContain('all penalties');
    });

    it('matches company by normalized every-word substring regardless of order, dashes, or quotes', async () => {
      const peloton = await runToolContract(cpscSearchPenalties, { company: 'Peloton' });
      expect(peloton.structuredContent).toMatchObject({
        total_found: 1,
        effectiveQuery: 'company="Peloton"',
        penalties: [
          {
            company: 'Peloton Interactive, Inc.',
            penalty_date: '2023-01-15',
            fine_usd: 19_000_000,
          },
        ],
      });

      // Every word in any order + Unicode dash normalization.
      const lm = await runToolContract(cpscSearchPenalties, { company: '  Import—Export  LM  ' });
      expect(lm.structuredContent).toMatchObject({
        total_found: 1,
        effectiveQuery: 'company="Import—Export LM"',
        penalties: [{ company: 'LM Import-Export', fine_usd: null }],
      });

      // Standalone & / and equivalence.
      const midwest = await runToolContract(cpscSearchPenalties, {
        company: 'Midwest & Display',
      });
      expect(midwest.structuredContent).toMatchObject({
        total_found: 1,
        penalties: [{ company: 'Midwest Fireworks and Display', penalty_type: 'criminal' }],
      });

      // Daikin deduped to 1 row, and quoted digit-ending terms strip balanced quotes cleanly.
      const daikin = await runToolContract(cpscSearchPenalties, { company: '"Daikin" Waller' });
      expect(daikin.structuredContent).toMatchObject({
        total_found: 1,
        penalties: [
          {
            fine_usd: 8_500_000,
            product_categories: [{ type: 'Air Conditioners', category_id: '381' }],
          },
        ],
      });

      const quotedDigit = await runToolContract(cpscSearchPenalties, { product: '"$19"' });
      expect(quotedDigit.structuredContent).toMatchObject({
        total_found: 1,
        penalties: [{ company: 'Peloton Interactive, Inc.' }],
      });
    });

    it('matches product across product_categories[].type and release_title combined', async () => {
      // Matches across category + release_title simultaneously.
      const crossField = await runToolContract(cpscSearchPenalties, {
        product: 'Exercise Tread+',
      });
      expect(crossField.structuredContent).toMatchObject({
        total_found: 1,
        penalties: [{ company: 'Peloton Interactive, Inc.' }],
      });

      // Matches release_title only ("treadmill" is not in "Exercise Equipment").
      const treadmills = await runToolContract(cpscSearchPenalties, { product: 'treadmill' });
      expect(
        (treadmills.structuredContent as { penalties: PenaltyRecord[] }).penalties.map(
          (p) => p.company,
        ),
      ).toEqual(['Johnson Health Tech of North America', 'Peloton Interactive, Inc.']);

      // Apostrophe folding ("children's" vs "childrens") + standalone &/and folding.
      const toys = await runToolContract(cpscSearchPenalties, { product: 'childrens toys' });
      expect(toys.structuredContent).toMatchObject({ total_found: 2 });

      const fireworks = await runToolContract(cpscSearchPenalties, {
        product: 'Fireworks and Accessories',
      });
      expect(fireworks.structuredContent).toMatchObject({
        total_found: 1,
        penalties: [{ company: 'Midwest Fireworks and Display' }],
      });
    });

    it('wires hyphenated company and product queries to spaced records while keeping digit-dash and word boundaries intact', async () => {
      // Hyphenated product matches space-separated category ("Air Conditioners") on both surfaces.
      for (const product of ['air-conditioners', 'air–conditioners']) {
        const air = await runToolContract(cpscSearchPenalties, { product });
        expect(air.isError).toBeFalsy();
        expect(air.structuredContent).toMatchObject({
          total_found: 1,
          effectiveQuery: `product=${JSON.stringify(product)}`,
          penalties: [
            {
              company: 'Daikin Comfort Technologies Manufacturing, Inc. of Waller, Texas',
              product_categories: [{ type: 'Air Conditioners', category_id: '381' }],
            },
          ],
        });
        expect(wireText(air)).toContain('Air Conditioners (381)');
      }

      // Hyphenated company matches space-separated company ("General Electric") on both surfaces.
      for (const company of ['General-Electric', 'General—Electric']) {
        const ge = await runToolContract(cpscSearchPenalties, { company });
        expect(ge.isError).toBeFalsy();
        expect(ge.structuredContent).toMatchObject({
          total_found: 1,
          effectiveQuery: `company=${JSON.stringify(company)}`,
          penalties: [{ company: 'General Electric', fine_usd: 3_500_000 }],
        });
        expect(wireText(ge)).toContain('## General Electric — 2015-02-19 (FY 2015)');
      }

      // Spaced query still matches hyphenated company ("LM Import-Export").
      const lmSpaced = await runToolContract(cpscSearchPenalties, {
        company: 'LM Import Export',
      });
      expect(lmSpaced.structuredContent).toMatchObject({
        total_found: 1,
        penalties: [{ company: 'LM Import-Export' }],
      });

      // Digit-digit dashes stay literal and respelled words respect word boundaries.
      const literalModel = await runToolContract(cpscSearchPenalties, { product: 'T101-05' });
      expect(literalModel.structuredContent).toMatchObject({
        total_found: 1,
        penalties: [{ company: 'Johnson Health Tech of North America' }],
      });

      mockListPenalties.mockResolvedValueOnce([
        makePenalty({
          company: 'Sweatshirt Apparel Co.',
          product_categories: [{ type: 'Sweatshirts 10 20', category_id: '100' }],
          release_title: 'Sweatshirt 10 20 Recall Penalty',
        }),
      ]);
      const digitDashMiss = await runToolContract(cpscSearchPenalties, { product: '10-20' });
      expect(digitDashMiss.structuredContent).toMatchObject({ total_found: 0, penalties: [] });

      mockListPenalties.mockResolvedValueOnce([
        makePenalty({
          company: 'Sweatshirt Apparel Co.',
          product_categories: [{ type: 'Sweatshirts', category_id: '100' }],
          release_title: 'Sweatshirt Penalty',
        }),
      ]);
      const midWordMiss = await runToolContract(cpscSearchPenalties, { product: 't-shirt' });
      expect(midWordMiss.structuredContent).toMatchObject({
        total_found: 0,
        penalties: [],
        notice: expect.stringContaining('No CPSC penalties matched'),
      });
      expect(wireText(midWordMiss)).toContain('No penalties matched the search criteria.');
    });

    it('filters by penalty_type including folded lowercase upstream rows and case-folded/blank inputs', async () => {
      const criminal = await runToolContract(cpscSearchPenalties, { penalty_type: 'criminal' });
      expect(
        (criminal.structuredContent as { penalties: PenaltyRecord[] }).penalties.map(
          (p) => p.company,
        ),
      ).toEqual(['STK International', 'Midwest Fireworks and Display']);

      // Case-folded uppercase input handled by framework repair.
      const civilUpper = await runToolContract(cpscSearchPenalties, {
        penalty_type: ' CIVIL ' as never,
      });
      const civilCompanies = (
        civilUpper.structuredContent as { penalties: PenaltyRecord[] }
      ).penalties.map((p) => p.company);
      expect(civilCompanies).toHaveLength(11);
      expect(civilCompanies).toContain('Kawasaki Motors Corp., U.S.A.');
      expect(civilCompanies).toContain('Segway Powersports Inc.');
      expect(civilCompanies).not.toContain('Midwest Fireworks and Display');

      // Blank string treated as omitted on read-only tool.
      const blankType = await runToolContract(cpscSearchPenalties, {
        penalty_type: '' as never,
      });
      expect(blankType.isError).toBeFalsy();
      expect(blankType.structuredContent).toMatchObject({
        total_found: 13,
        effectiveQuery: 'all penalties',
      });

      // Unknown enum rejected before calling service.
      mockListPenalties.mockClear();
      const badType = await runToolContract(cpscSearchPenalties, {
        penalty_type: 'administrative' as never,
      });
      expect(badType.isError).toBe(true);
      expect(badType.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(mockListPenalties).not.toHaveBeenCalled();
    });

    it('enforces date bounds, excludes undated rows with a notice, and handles single-day and blank bounds', async () => {
      const since2022 = await runToolContract(cpscSearchPenalties, { date_start: '2022-01-01' });
      const sc = since2022.structuredContent as {
        penalties: PenaltyRecord[];
        total_found: number;
        effectiveQuery: string;
        notice?: string;
      };
      expect(sc.total_found).toBe(4);
      expect(sc.penalties.map((p) => p.company)).toEqual([
        'Johnson Health Tech of North America',
        'Daikin Comfort Technologies Manufacturing, Inc. of Waller, Texas',
        'Peloton Interactive, Inc.',
        'Segway Powersports Inc.',
      ]);
      expect(sc.effectiveQuery).toBe('date_start=2022-01-01');
      expect(sc.notice).toContain('Excluded 2 undated historical entries');
      expect(wireText(since2022)).toContain('Excluded 2 undated historical entries');

      // Date range covering FY 1980-1991 still excludes undated Amerex (FY 1991) and Aluminum Products (FY 1980).
      const eighties = await runToolContract(cpscSearchPenalties, {
        date_start: '1980-01-01',
        date_end: '1992-12-31',
      });
      expect(
        (eighties.structuredContent as { penalties: PenaltyRecord[] }).penalties.map(
          (p) => p.company,
        ),
      ).toEqual(['ABC DISTRIBUTING, INC.', 'Kawasaki Motors Corp., U.S.A.']);

      // Exact single-day range works.
      const singleDay = await runToolContract(cpscSearchPenalties, {
        date_start: '2023-01-15',
        date_end: '2023-01-15',
      });
      expect(singleDay.structuredContent).toMatchObject({
        total_found: 1,
        penalties: [{ company: 'Peloton Interactive, Inc.' }],
      });

      // Form-client blank date strings and blank text filters act as omitted.
      const blanks = await runToolContract(cpscSearchPenalties, {
        company: '   ',
        product: '',
        date_start: '',
        date_end: '',
      });
      expect(blanks.structuredContent).toMatchObject({
        total_found: 13,
        effectiveQuery: 'all penalties',
      });
      expect(blanks.structuredContent).not.toHaveProperty('notice');
    });

    it('rejects punctuation-only text filters, standalone &, and impossible calendar dates before fetching', async () => {
      for (const badArgs of [
        { company: '"""' },
        { company: '®™©' },
        { company: '&' },
        { company: '& &' },
        { company: '"&"' },
        { product: ' & — ' },
        { product: "'" },
        { date_start: '2026-02-31' },
        { date_end: 'not-a-date' },
      ]) {
        mockListPenalties.mockClear();
        const result = await runToolContract(cpscSearchPenalties, badArgs as never);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
        });
        expect(mockListPenalties).not.toHaveBeenCalled();
      }
    });

    it('combines company, product, penalty_type, and date bounds with AND and echoes all in effectiveQuery', async () => {
      const result = await runToolContract(cpscSearchPenalties, {
        company: 'STK',
        product: 'toys',
        penalty_type: 'criminal',
        date_start: '2002-01-01',
        date_end: '2002-12-31',
      });

      expect(result.structuredContent).toMatchObject({
        total_found: 1,
        effectiveQuery:
          'company="STK" AND product="toys" AND penalty_type="criminal" AND date_start=2002-01-01 AND date_end=2002-12-31',
        penalties: [
          {
            company: 'STK International',
            penalty_type: 'criminal',
            fine_usd: 120_000,
          },
        ],
      });
      // No undated STK records exist, so no undated exclusion notice is needed.
      expect(result.structuredContent).not.toHaveProperty('notice');
    });
  });

  describe('zero-match notices, pagination, and limit clamping', () => {
    it('surfaces zero-match guidance with parent/subsidiary note and undated exclusion count on both surfaces', async () => {
      const miss = await runToolContract(cpscSearchPenalties, { company: 'Nonexistent Brand' });
      const missSc = miss.structuredContent as { total_found: number; notice?: string };
      expect(missSc.total_found).toBe(0);
      expect(missSc.notice).toContain('parent, subsidiary');
      expect(wireText(miss)).toContain('No penalties matched the search criteria.');
      expect(wireText(miss)).toContain('parent, subsidiary');

      // Undated company filtered by date_start explains the excluded undated record.
      const undatedMiss = await runToolContract(cpscSearchPenalties, {
        company: 'Amerex',
        date_start: '1990-01-01',
      });
      const undatedNotice = (undatedMiss.structuredContent as { notice?: string }).notice ?? '';
      expect(undatedNotice).toContain('1 undated historical entry');
      expect(undatedNotice).toContain('parent, subsidiary');
      expect(wireText(undatedMiss)).toContain('1 undated historical entry');
    });

    it('pages consecutively through all matches and explains an offset past total_found', async () => {
      const seen: string[] = [];
      for (const [offset, expectedCount, hasMore] of [
        [0, 5, true],
        [5, 5, true],
        [10, 3, false],
      ] as const) {
        const page = await runToolContract(cpscSearchPenalties, { limit: 5, offset });
        const sc = page.structuredContent as {
          penalties: PenaltyRecord[];
          total_found: number;
          offset: number;
          has_more: boolean;
          truncated: boolean;
        };
        expect(sc.penalties).toHaveLength(expectedCount);
        expect(sc.total_found).toBe(13);
        expect(sc.offset).toBe(offset);
        expect(sc.has_more).toBe(hasMore);
        expect(sc.truncated).toBe(hasMore);
        seen.push(...sc.penalties.map((p) => `${p.company}:${p.penalty_type}`));

        if (hasMore) {
          expect(wireText(page)).toContain(
            `More available — repeat with offset ${offset + expectedCount}.`,
          );
        } else {
          expect(wireText(page)).not.toContain('More available');
        }
      }
      expect(seen).toHaveLength(13);

      const pastEnd = await runToolContract(cpscSearchPenalties, { offset: 50 });
      expect(pastEnd.structuredContent).toMatchObject({
        penalties: [],
        total_found: 13,
        offset: 50,
        has_more: false,
        truncated: false,
        notice: expect.stringContaining('Offset 50 is past the last of the 13 matching penalties'),
      });
      expect(wireText(pastEnd)).toContain('Offset 50');
    });

    it('clamps oversized limits at 500 in clamp mode and rejects limit > 500 when clamping is disabled', async () => {
      const many: PenaltyRecord[] = Array.from({ length: 605 }, (_, i) =>
        makePenalty({ company: `Firm ${String(i).padStart(4, '0')}` }),
      );
      mockListPenalties.mockResolvedValue(many);

      // Clamp mode (default) advertises no maximum.
      const clampedSchema = z.toJSONSchema(cpscSearchPenalties.input.shape.limit);
      expect(clampedSchema).toMatchObject({ type: 'integer', minimum: 1, default: 20 });
      expect(clampedSchema).not.toHaveProperty('maximum');

      const page1 = await runToolContract(cpscSearchPenalties, { limit: 1_000, offset: 0 });
      const expectedNotice =
        'Returned 500 of the 1000 requested penalties: a page holds at most 500 penalties. Continue with offset 500 for the rest.';
      expect(page1.structuredContent).toMatchObject({
        total_found: 605,
        offset: 0,
        has_more: true,
        truncated: true,
        notice: expectedNotice,
      });
      expect((page1.structuredContent as { penalties: PenaltyRecord[] }).penalties).toHaveLength(
        500,
      );
      expect(wireText(page1)).toContain(expectedNotice);

      const page2 = await runToolContract(cpscSearchPenalties, { limit: 1_000, offset: 500 });
      expect(page2.structuredContent).toMatchObject({
        total_found: 605,
        offset: 500,
        has_more: false,
        truncated: false,
      });
      expect(page2.structuredContent).not.toHaveProperty('notice');
      expect((page2.structuredContent as { penalties: PenaltyRecord[] }).penalties).toHaveLength(
        105,
      );

      // Strict mode advertises maximum: 500 and rejects 501 before fetching.
      const strictTool = createCpscSearchPenalties(false);
      expect(z.toJSONSchema(strictTool.input.shape.limit)).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: 500,
        default: 20,
      });
      mockListPenalties.mockClear();
      const rejected = await runToolContract(strictTool, { limit: 501 });
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(mockListPenalties).not.toHaveBeenCalled();
    });
  });

  describe('error contracts and cancellation', () => {
    it('fails invalid_date_range on both surfaces when date_start > date_end without calling service', async () => {
      mockListPenalties.mockClear();
      const result = await runToolContract(cpscSearchPenalties, {
        date_start: '2026-08-05',
        date_end: '2026-08-01',
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message: 'date_start "2026-08-05" is later than date_end "2026-08-01".',
          data: {
            reason: 'invalid_date_range',
            recovery: { hint: expect.stringContaining('Swap date_start and date_end') },
          },
        },
      });
      expect(wireText(result)).toContain('Swap date_start and date_end');
      expect(mockListPenalties).not.toHaveBeenCalled();
    });

    it('surfaces retryable upstream_error and non-retryable upstream_rejected on both surfaces', async () => {
      mockListPenalties.mockRejectedValueOnce(new Error('socket hang up'));
      const transient = await runToolContract(cpscSearchPenalties, {});
      expect(transient.isError).toBe(true);
      expect(transient.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'upstream_error',
            retryable: true,
            recovery: { hint: expect.stringContaining('Retry in a few seconds') },
          },
        },
      });
      expect(wireText(transient)).toContain('Retry in a few seconds');

      mockListPenalties.mockRejectedValueOnce(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'CPSC rejected the request: Bad query.', {
          retryable: false,
        }),
      );
      const deterministic = await runToolContract(cpscSearchPenalties, {});
      expect(deterministic.isError).toBe(true);
      expect(deterministic.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: 'CPSC rejected the request: Bad query.',
          data: {
            reason: 'upstream_rejected',
            retryable: false,
            recovery: { hint: expect.stringContaining('Do not retry') },
          },
        },
      });
      expect(wireText(deterministic)).toContain('Do not retry');
    });

    it('propagates caller cancellation as RequestCancelled rather than upstream_error', async () => {
      const controller = new AbortController();
      const abortReason = new DOMException('Client cancelled', 'AbortError');
      mockListPenalties.mockImplementationOnce(() => {
        controller.abort(abortReason);
        return Promise.reject(abortReason);
      });

      const directCtx = createMockContext({
        errors: cpscSearchPenalties.errors,
        signal: controller.signal,
      });
      await expect(
        cpscSearchPenalties.handler(cpscSearchPenalties.input.parse({}), directCtx),
      ).rejects.toBe(abortReason);

      // Through the wire contract, settles as RequestCancelled (-32011).
      const wireController = new AbortController();
      const wireAbort = new DOMException('Cancelled on wire', 'AbortError');
      mockListPenalties.mockImplementationOnce(() => {
        wireController.abort(wireAbort);
        return Promise.reject(wireAbort);
      });
      const wireResult = await runToolContract(
        cpscSearchPenalties,
        {},
        { context: { signal: wireController.signal } },
      );
      expect(wireResult.isError).toBe(true);
      expect(wireResult.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
    });

    it('populates enrichment store via handler directly', async () => {
      const input = cpscSearchPenalties.input.parse({ company: 'Peloton' });
      const result = await cpscSearchPenalties.handler(input, ctx);
      expect(result.total_found).toBe(1);
      expect(getEnrichment(ctx).effectiveQuery).toBe('company="Peloton"');
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });
  });

  describe('dual-surface rendering, CommonMark safety, and definition lint', () => {
    it('escapes Markdown metacharacters in content[] while keeping structuredContent raw', async () => {
      const tricky = makePenalty({
        company: 'Acme *Widgets* [US] `Pro`',
        statute: 'CPSA _15b_',
        product_categories: [{ type: 'Toys [Small] & *Games*', category_id: '10_A' }],
        release_title: '- Heading #1 [Injected](https://evil.example) _bold_',
        release_url: 'https://www.cpsc.gov/Newsroom/2025/Acme Penalty Release',
      });
      mockListPenalties.mockResolvedValueOnce([tricky]);

      const result = await runToolContract(cpscSearchPenalties, {});
      expect(result.structuredContent).toMatchObject({ penalties: [tricky] });

      const text = wireText(result);
      expect(text).toContain('Acme \\*Widgets\\* \\[US\\] \\`Pro\\`');
      expect(text).toContain('CPSA \\_15b\\_');
      expect(text).toContain('Toys \\[Small\\] & \\*Games\\* (10_A)');
      expect(text).toContain(
        '[CPSC release](<https://www.cpsc.gov/Newsroom/2025/Acme Penalty Release>)',
      );

      // CommonMark parse must not turn the untrusted title text into a link to evil.example.
      const html = commonmark.render(text);
      expect(html).not.toContain('href="https://evil.example"');
      expect(html).toContain('href="https://www.cpsc.gov/Newsroom/2025/Acme%20Penalty%20Release"');
    });

    it('renders sparse and undated records honestly without fabricating missing fields', () => {
      const text = formatText({
        penalties: [
          {
            company: 'Amerex',
            penalty_type: 'civil',
            fiscal_year: '1991',
            fine_usd: null,
            product_categories: [],
          },
        ],
        total_found: 1,
        truncated: false,
        offset: 0,
        has_more: false,
        cpsc_jurisdiction: 'CPSC covers consumer products.',
        source_note: 'CPSC enforcement records.',
      });

      expect(text).toContain('## Amerex — Undated (FY 1991)');
      expect(text).toContain('**Type:** civil  |  **Fine:** Not specified');
      expect(text).toContain('**Products:** Not specified');
      expect(text).not.toContain('**Statute:**');
      expect(text).not.toContain('**Release:**');
      expect(text).not.toContain('[CPSC release]');
      expect(text).toContain('Showing 1 of 1 penalty, starting at offset 0.');
    });

    it('passes validateDefinitions (format-parity, describe-on-fields, error contract, enrichment) with zero errors or warnings', () => {
      for (const def of [cpscSearchPenalties, createCpscSearchPenalties(false)]) {
        const report = validateDefinitions({ tools: [def] });
        expect(report.errors).toEqual([]);
        expect(report.warnings).toEqual([]);
        expect(report.passed).toBe(true);
      }
    });

    it('keeps advertised text free of provider mechanics, exclusions, and + string joins', () => {
      const mechanics = [
        /client[- ]side/i,
        /applied upstream/i,
        /upstream fetch/i,
        /\bupstream\b/i,
        /the API returns/i,
        /\bAPI\b/,
        /error row/i,
        /Hazard parameter/i,
        /\barray\b/i,
        /in the API/i,
        /9,8\d\d/,
      ];
      const exclusion = /does not cover|consumer products only|not in this database/i;

      const schemaDescriptions = (node: unknown): string[] => {
        if (Array.isArray(node)) return node.flatMap(schemaDescriptions);
        if (node === null || typeof node !== 'object') return [];
        return Object.entries(node).flatMap(([key, value]) =>
          key === 'description' && typeof value === 'string' ? [value] : schemaDescriptions(value),
        );
      };

      const output = cpscSearchPenalties.enrichment
        ? cpscSearchPenalties.output.extend(cpscSearchPenalties.enrichment)
        : cpscSearchPenalties.output;
      const strings = [
        cpscSearchPenalties.description,
        ...schemaDescriptions(z.toJSONSchema(cpscSearchPenalties.input)),
        ...schemaDescriptions(z.toJSONSchema(output)),
        ...(cpscSearchPenalties.errors ?? []).flatMap((e) => [e.when, e.recovery]),
      ];

      for (const text of strings) {
        for (const pattern of mechanics) expect(text).not.toMatch(pattern);
        expect(text).not.toMatch(exclusion);
      }

      expect(cpscSearchPenalties.description).toContain(
        'CPSC jurisdiction: consumer products, including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks; food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.',
      );
      expect(cpscSearchPenalties.description).toContain('hyphenated words');
      const inputProps = z.toJSONSchema(cpscSearchPenalties.input).properties as Record<
        string,
        { description?: string }
      >;
      expect(inputProps.company?.description).toContain('hyphenated words');
      expect(inputProps.product?.description).toContain('hyphenated words');

      const toolPath = new URL(
        '../../src/mcp-server/tools/definitions/cpsc-search-penalties.tool.ts',
        import.meta.url,
      );
      const source = readFileSync(toolPath, 'utf8');
      const joined = source
        .split('\n')
        .filter((line) => /['"`]\s*\+\s*$/.test(line) || /^\s*\+\s*['"`]/.test(line));
      expect(joined).toEqual([]);
    });
  });
});
