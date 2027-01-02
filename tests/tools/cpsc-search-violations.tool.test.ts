/**
 * @fileoverview Tests for the cpsc_search_violations tool — filtering, citation and
 * requested-action normalization, month bounds, pagination, clamping, error contracts,
 * CommonMark/GFM dual-surface rendering, and MCP definition hygiene.
 * @module tests/tools/cpsc-search-violations.tool.test
 */

import { readFileSync } from 'node:fs';
import { type HandlerContext, type ReasonOf, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { micromark } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cpscSearchPenalties } from '@/mcp-server/tools/definitions/cpsc-search-penalties.tool.js';
import {
  cpscSearchViolations,
  createCpscSearchViolations,
} from '@/mcp-server/tools/definitions/cpsc-search-violations.tool.js';
import type { ViolationRecord, ViolationsSnapshot } from '@/services/cpsc-violations/types.js';
import { parseViolationsXlsx } from '@/services/cpsc-violations/xlsx-parser.js';

vi.mock('@/services/cpsc-violations/cpsc-violations-service.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/services/cpsc-violations/cpsc-violations-service.js')>();
  return {
    ...actual,
    getCpscViolationsService: vi.fn(),
    initCpscViolationsService: vi.fn(),
    shutdownCpscViolationsService: vi.fn(),
  };
});

import { getCpscViolationsService } from '@/services/cpsc-violations/cpsc-violations-service.js';

const SAMPLE_XLSX = readFileSync(new URL('../fixtures/violations-sample.xlsx', import.meta.url));
const parsedSample = parseViolationsXlsx(SAMPLE_XLSX);
const SOURCE_URL =
  'https://www.cpsc.gov/s3fs-public/CPSC-NOV-DATA-2026-11-25-v2.xlsx?VersionId=eY5oQbDkq1hbNkNbq6zRVdvpUKRxFpDE';

const sampleSnapshot: ViolationsSnapshot = {
  violations: parsedSample.violations,
  dataThrough: parsedSample.dataThrough,
  sourceUpdated: '2026-12-01',
  sourceUrl: SOURCE_URL,
};

type SearchViolationsContext = HandlerContext<ReasonOf<typeof cpscSearchViolations.errors>>;

const textOf = (blocks: ReadonlyArray<{ type: string; text?: string }>): string =>
  blocks.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('');

const wireText = (result: { content?: ReadonlyArray<{ type: string; text?: string }> }): string =>
  textOf(result.content ?? []);

const formatText = (
  result: Parameters<NonNullable<typeof cpscSearchViolations.format>>[0],
): string => textOf(cpscSearchViolations.format!(result));

const commonmark = new MarkdownIt('commonmark');

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
  '#x27': "'",
};

function decodeHtml(html: string): string {
  return html.replace(/&(amp|lt|gt|quot|#39|#x27);/g, (_ref, name: string) => HTML_ENTITIES[name]!);
}

function visible(html: string): string {
  return decodeHtml(html.replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

function hrefs(html: string): string[] {
  return [...html.matchAll(/<a href="([^"]*)"/g)].map((match) => decodeHtml(match[1]!));
}

const makeViolation = (overrides?: Partial<ViolationRecord>): ViolationRecord => ({
  nov_date: '2026-07',
  product: 'ATV',
  model: 'CT125-8',
  violation: 'General Conformity Certificate Violation',
  citation: '16 C.F.R. § 1110.11',
  requested_action: 'Seize',
  requested_action_normalized: 'seize',
  firm: 'RICKY POWER SPORTS LLC',
  country: 'CHINA',
  data_quality_notes: [],
  ...overrides,
});

describe('cpsc_search_violations', () => {
  let ctx: SearchViolationsContext;
  const mockGetSnapshot = vi.fn();

  beforeEach(() => {
    ctx = createMockContext({ errors: cpscSearchViolations.errors });
    vi.mocked(getCpscViolationsService).mockReturnValue({
      getSnapshot: mockGetSnapshot,
    } as never);
    mockGetSnapshot.mockReset();
    mockGetSnapshot.mockResolvedValue(sampleSnapshot);
  });

  describe('unfiltered browsing and filtering against captured real workbook fixture', () => {
    it('browses newest violation rows with no filters, preserves repeated identical rows, and keeps source_updated distinct from data_through', async () => {
      const result = await runToolContract(cpscSearchViolations, { limit: 50 });

      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as {
        violations: ViolationRecord[];
        total_found: number;
        source_updated?: string;
        data_through: string;
        source_url: string;
        truncated: boolean;
        offset: number;
        has_more: boolean;
        cpsc_jurisdiction: string;
        source_note: string;
        effectiveQuery: string;
        notice?: string;
      };
      expect(() => cpscSearchViolations.output.parse(sc)).not.toThrow();
      expect(sc.total_found).toBe(44);
      expect(sc.violations).toHaveLength(44);
      expect(sc.source_updated).toBe('2026-12-01');
      expect(sc.data_through).toBe('2026-08');
      expect(sc.source_url).toBe(SOURCE_URL);
      expect(sc.offset).toBe(0);
      expect(sc.has_more).toBe(false);
      expect(sc.truncated).toBe(false);
      expect(sc.effectiveQuery).toBe('all violations');
      expect(sc.notice).toBeUndefined();

      // Newest-first order preserved, including repeated identical 808 SHOWCASE rows.
      expect(sc.violations[0]?.product).toBe('KIDS PLAY TUNNEL');
      expect(sc.violations[1]).toEqual(sc.violations[2]);
      expect(sc.violations[1]?.firm).toBe('808 SHOWCASE');
      expect(sc.violations.at(-1)?.nov_date).toBe('2009-01-06');

      const text = wireText(result);
      expect(text).toContain('Showing 44 of 44 violation rows, starting at offset 0.');
      expect(text).toContain('**Source updated:** 2026-12-01');
      expect(text).toContain('**Data through:** 2026-08');
      expect(text).toContain(`[CPSC Notices of Violation workbook](<${SOURCE_URL}>)`);
      expect(text).toContain(sc.source_note);
      expect(text).toContain('not a completed recall, seizure, or civil or criminal penalty');
      expect(text).toContain('cpsc_search_recalls');
      expect(text).toContain('cpsc_search_penalties');
      expect(text).toContain(`CPSC jurisdiction: ${sc.cpsc_jurisdiction}`);
    });

    it('filters by firm, product, and model including hyphenated #64 matching, apostrophes, and &/and folding', async () => {
      // Firm: spaced query matches both RICKY POWER SPORTS LLC and RICKY POWERSPORTS, LLC.
      const ricky = await runToolContract(cpscSearchViolations, { firm: 'Ricky Power Sports' });
      expect(ricky.structuredContent).toMatchObject({
        total_found: 2,
        effectiveQuery: 'firm="Ricky Power Sports"',
      });

      // Hyphenated firm query (#64) matches both spaced ("POWER SPORTS") and joined ("POWERSPORTS").
      const hyphenFirm = await runToolContract(cpscSearchViolations, { firm: 'power-sports' });
      expect(
        (hyphenFirm.structuredContent as { violations: ViolationRecord[] }).violations.map(
          (v) => v.firm,
        ),
      ).toEqual(['RICKY POWER SPORTS LLC', 'RICKY POWERSPORTS, LLC']);

      // Hyphenated product query (#64) matches space-separated product names.
      const plushBear = await runToolContract(cpscSearchViolations, { product: 'plush-bear' });
      expect(plushBear.structuredContent).toMatchObject({
        total_found: 1,
        violations: [
          { nov_date: '2024-03', product: 'PLUSH BEAR', firm: 'EVERBRIGHT TRADING INC' },
        ],
      });

      const allTerrain = await runToolContract(cpscSearchViolations, { product: 'all-terrain' });
      expect(allTerrain.structuredContent).toMatchObject({
        total_found: 1,
        violations: [
          { nov_date: '2026-07', product: 'ALL TERRAIN VEHICLE', model: 'CT125-8 STORM125' },
        ],
      });

      // Apostrophe folding ("CHILDREN'S ATV") and standalone &/and folding ("MAT & BALL PIT").
      const childrensAtv = await runToolContract(cpscSearchViolations, {
        product: 'childrens atv',
      });
      expect(childrensAtv.structuredContent).toMatchObject({
        total_found: 1,
        violations: [{ nov_date: '2026-06', product: "CHILDREN'S ATV", model: 'MARGAY CT125-8' }],
      });

      const playMat = await runToolContract(cpscSearchViolations, {
        product: 'tummy time and ball pit',
      });
      expect(playMat.structuredContent).toMatchObject({
        total_found: 1,
        violations: [{ firm: 'JYUSMILE' }],
      });

      // Model filter matches literal codes including numeric floats and brackets.
      const ct125 = await runToolContract(cpscSearchViolations, { model: 'CT125-8' });
      expect(ct125.structuredContent).toMatchObject({ total_found: 4 });

      const asin = await runToolContract(cpscSearchViolations, { model: 'B00JZ1W3O6' });
      expect(asin.structuredContent).toMatchObject({
        total_found: 1,
        violations: [{ model: 'MAGIC STONES [ASIN: B00JZ1W3O6]' }],
      });
    });

    it('matches citations bidirectionally across C.F.R./CFR, U.S.C./USC, and §/§§ spellings', async () => {
      const cfrPlain = await runToolContract(cpscSearchViolations, {
        citation: '16 CFR 1110.11',
      });
      const cfrDotted = await runToolContract(cpscSearchViolations, {
        citation: '16 C.F.R. § 1110.11',
      });
      expect(cfrPlain.structuredContent).toMatchObject({ total_found: 4 });
      expect(cfrDotted.structuredContent).toMatchObject({ total_found: 4 });
      expect(
        (cfrPlain.structuredContent as { violations: ViolationRecord[] }).violations.map(
          (v) => v.firm,
        ),
      ).toEqual([
        'DONZHEN (SHANGHAI) TRADE COMPANY',
        'LAWRENCE GROUP INC',
        'RICKY POWER SPORTS LLC',
        'RICKY POWERSPORTS, LLC',
      ]);

      // Dotted/section-symbol query matches plain "16 CFR 1250.2" in workbook.
      const reverseCfr = await runToolContract(cpscSearchViolations, {
        citation: '16 C.F.R. § 1250.2',
      });
      expect(reverseCfr.structuredContent).toMatchObject({
        total_found: 1,
        violations: [{ citation: '16 CFR 1250.2', firm: 'GUANGZHOU SHIAN TRADING CO., LTD.' }],
      });

      // U.S.C. / USC folding matches both single-space with § and double-space without §.
      const uscPlain = await runToolContract(cpscSearchViolations, {
        citation: '15 USC 2063(a)(2)(B)',
      });
      expect(uscPlain.structuredContent).toMatchObject({ total_found: 4 });
      expect(
        (uscPlain.structuredContent as { violations: ViolationRecord[] }).violations.map(
          (v) => v.firm,
        ),
      ).toEqual([
        'ELIHA INTERNATIONAL INC',
        'CHEH INTERNATIONAL TRADE, INC.',
        'ZT SERVICES INC',
        'QUARTZBEAM, LLC C/O DISTRIBUTION SOLUTIO',
      ]);

      const uscA1 = await runToolContract(cpscSearchViolations, {
        citation: '15 U.S.C. § 2063(a)(1)',
      });
      expect(uscA1.structuredContent).toMatchObject({ total_found: 3 });
    });

    it('filters requested_action with "recall" umbrella, exact canonical values, case repair, and excludes shifted rows when set', async () => {
      // Umbrella "recall" includes recall (2), consumer_level_recall (2), and distribution_level_recall (1).
      const recallAll = await runToolContract(cpscSearchViolations, { requested_action: 'recall' });
      const recallRows = (recallAll.structuredContent as { violations: ViolationRecord[] })
        .violations;
      expect(recallRows).toHaveLength(5);
      expect(new Set(recallRows.map((v) => v.requested_action_normalized))).toEqual(
        new Set(['recall', 'consumer_level_recall', 'distribution_level_recall']),
      );

      // Specific recall sub-types match exact canonical bucket only.
      const consumerRecall = await runToolContract(cpscSearchViolations, {
        requested_action: 'consumer_level_recall',
      });
      expect(consumerRecall.structuredContent).toMatchObject({ total_found: 2 });

      const distRecall = await runToolContract(cpscSearchViolations, {
        requested_action: 'distribution_level_recall',
      });
      expect(distRecall.structuredContent).toMatchObject({
        total_found: 1,
        violations: [{ firm: 'BALANCEFROM, LLC' }],
      });

      // Case-folded / padded enum repaired on read-only tool.
      const seizeUpper = await runToolContract(cpscSearchViolations, {
        requested_action: ' SEIZE ' as never,
      });
      expect(seizeUpper.structuredContent).toMatchObject({ total_found: 8 });

      // Blank string treated as unset.
      const blankAction = await runToolContract(cpscSearchViolations, {
        requested_action: '' as never,
        limit: 50,
      });
      expect(blankAction.structuredContent).toMatchObject({
        total_found: 44,
        effectiveQuery: 'all violations',
      });

      // Unknown enum rejected before calling service.
      mockGetSnapshot.mockClear();
      const badAction = await runToolContract(cpscSearchViolations, {
        requested_action: 'fine' as never,
      });
      expect(badAction.isError).toBe(true);
      expect(badAction.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(mockGetSnapshot).not.toHaveBeenCalled();
    });

    it('filters month_start and month_end inclusively across YYYY-MM and YYYY-MM-DD rows and excludes unparseable dates', async () => {
      // June 2024 contains both "2024-06-18" (serial) and "2024-06" (month string).
      const june2024 = await runToolContract(cpscSearchViolations, {
        month_start: '2024-06',
        month_end: '2024-06',
      });
      expect(june2024.structuredContent).toMatchObject({
        total_found: 2,
        effectiveQuery: 'month_start=2024-06 AND month_end=2024-06',
      });
      expect(
        (june2024.structuredContent as { violations: ViolationRecord[] }).violations.map(
          (v) => v.nov_date,
        ),
      ).toEqual(['2024-06-18', '2024-06']);

      // May 2024 contains "2024-05-29", "2024-05-22", and "2024-05".
      const may2024 = await runToolContract(cpscSearchViolations, {
        month_start: '2024-05',
        month_end: '2024-05',
      });
      expect(may2024.structuredContent).toMatchObject({ total_found: 3 });

      // Earliest rows through 2009-03.
      const early2009 = await runToolContract(cpscSearchViolations, { month_end: '2009-03' });
      expect(early2009.structuredContent).toMatchObject({ total_found: 3 });

      // Blank strings across all optional filters act as unset.
      const allBlank = await runToolContract(cpscSearchViolations, {
        firm: '   ',
        product: '',
        model: '  ',
        citation: '',
        month_start: '',
        month_end: '',
        limit: 50,
      });
      expect(allBlank.structuredContent).toMatchObject({
        total_found: 44,
        effectiveQuery: 'all violations',
      });
      expect(allBlank.structuredContent).not.toHaveProperty('notice');

      // Row with unrecognized nov_date is excluded when a month bound is active, included otherwise.
      mockGetSnapshot.mockResolvedValueOnce({
        ...sampleSnapshot,
        violations: [
          makeViolation({ nov_date: '2026-07' }),
          makeViolation({
            nov_date: 'Unknown',
            data_quality_notes: ['Unrecognized or missing NOV date in CPSC workbook.'],
          }),
        ],
      });
      const bounded = await runToolContract(cpscSearchViolations, { month_start: '2026-01' });
      expect(bounded.structuredContent).toMatchObject({
        total_found: 1,
        violations: [{ nov_date: '2026-07' }],
      });
    });

    it('matches the combined ATV + 2026-01 + seize + CT125-8 query and all seven filters together', async () => {
      const atvSeizeCt125 = await runToolContract(cpscSearchViolations, {
        product: 'ATV',
        month_start: '2026-01',
        requested_action: 'seize',
        model: 'CT125-8',
      });

      expect(atvSeizeCt125.isError).toBeFalsy();
      expect(atvSeizeCt125.structuredContent).toMatchObject({
        total_found: 2,
        effectiveQuery:
          'product="ATV" AND model="CT125-8" AND requested_action="seize" AND month_start=2026-01',
        violations: [
          {
            nov_date: '2026-07',
            product: 'ATV',
            model: 'CT125-8',
            firm: 'RICKY POWER SPORTS LLC',
            citation: '16 C.F.R. § 1110.11',
            requested_action: 'Seize',
            requested_action_normalized: 'seize',
          },
          {
            nov_date: '2026-06',
            product: "CHILDREN'S ATV",
            model: 'MARGAY CT125-8',
            firm: 'ELIHA INTERNATIONAL INC',
            citation: '15 U.S.C. § 2063(a)(2)(B)',
            requested_action: 'Seize',
            requested_action_normalized: 'seize',
          },
        ],
      });

      const allSeven = await runToolContract(cpscSearchViolations, {
        firm: 'Ricky',
        product: 'ATV',
        model: 'CT125-8',
        citation: '16 CFR 1110.11',
        requested_action: 'seize',
        month_start: '2026-01',
        month_end: '2026-08',
      });
      expect(allSeven.structuredContent).toMatchObject({
        total_found: 1,
        effectiveQuery:
          'firm="Ricky" AND product="ATV" AND model="CT125-8" AND citation="16 CFR 1110.11" AND requested_action="seize" AND month_start=2026-01 AND month_end=2026-08',
        violations: [{ nov_date: '2026-07', firm: 'RICKY POWER SPORTS LLC' }],
      });
    });

    it('preserves shifted rows, missing product/firm rows, and absent source_updated on both surfaces', async () => {
      // Shifted row (missing requested_action_normalized + data_quality_notes).
      const shifted = await runToolContract(cpscSearchViolations, {
        firm: 'JIAXING WISEFINE',
      });
      const shiftedSc = shifted.structuredContent as { violations: ViolationRecord[] };
      expect(shiftedSc.violations).toHaveLength(1);
      expect(shiftedSc.violations[0]).not.toHaveProperty('requested_action_normalized');
      expect(shiftedSc.violations[0]?.data_quality_notes).toEqual([
        'Unrecognized or column-shifted requested action in CPSC workbook; normalized action omitted.',
      ]);
      const shiftedText = wireText(shifted);
      expect(shiftedText).toContain('**Requested action:** 16 C.F.R. §§ 1615.1(o)(10)(i)\n');
      expect(shiftedText).toContain(
        '**Data quality notes:** Unrecognized or column-shifted requested action in CPSC workbook; normalized action omitted.',
      );

      // Missing product row (LOLOI RUGS).
      const missingProduct = await runToolContract(cpscSearchViolations, { firm: 'LOLOI RUGS' });
      expect(
        (missingProduct.structuredContent as { violations: ViolationRecord[] }).violations[0],
      ).not.toHaveProperty('product');
      expect(wireText(missingProduct)).toContain('## 2026-08 — Unspecified product');
      expect(wireText(missingProduct)).toContain('Missing product name in CPSC workbook.');

      // Missing firm row (CHEER KID BABY BATH SEAT) + absent source_updated.
      mockGetSnapshot.mockResolvedValueOnce({
        violations: sampleSnapshot.violations,
        dataThrough: sampleSnapshot.dataThrough,
        sourceUrl: SOURCE_URL,
      });
      const missingFirm = await runToolContract(cpscSearchViolations, {
        product: 'CHEER KID BABY BATH SEAT',
      });
      expect(missingFirm.structuredContent).not.toHaveProperty('source_updated');
      expect(
        (missingFirm.structuredContent as { violations: ViolationRecord[] }).violations[0],
      ).not.toHaveProperty('firm');
      const missingFirmText = wireText(missingFirm);
      expect(missingFirmText).not.toContain('**Source updated:**');
      expect(missingFirmText).not.toContain('**Firm:**');
      expect(missingFirmText).toContain('**Data through:** 2026-08');
      expect(missingFirmText).toContain('Missing firm name in CPSC workbook.');
    });
  });

  describe('pagination, limit clamping, and empty-result notices', () => {
    it('pages consecutively through all matches and explains an offset past total_found', async () => {
      const seen: number[] = [];
      for (const [offset, expectedCount, hasMore] of [
        [0, 20, true],
        [20, 20, true],
        [40, 4, false],
      ] as const) {
        const page = await runToolContract(cpscSearchViolations, { limit: 20, offset });
        const sc = page.structuredContent as {
          violations: ViolationRecord[];
          total_found: number;
          offset: number;
          has_more: boolean;
          truncated: boolean;
        };
        expect(sc.violations).toHaveLength(expectedCount);
        expect(sc.total_found).toBe(44);
        expect(sc.offset).toBe(offset);
        expect(sc.has_more).toBe(hasMore);
        expect(sc.truncated).toBe(hasMore);
        seen.push(sc.violations.length);

        if (hasMore) {
          expect(wireText(page)).toContain(
            `More available — repeat with offset ${offset + expectedCount}.`,
          );
        } else {
          expect(wireText(page)).not.toContain('More available');
        }
      }
      expect(seen).toEqual([20, 20, 4]);

      const pastEnd = await runToolContract(cpscSearchViolations, { offset: 100 });
      expect(pastEnd.structuredContent).toMatchObject({
        violations: [],
        total_found: 44,
        offset: 100,
        has_more: false,
        truncated: false,
        notice: expect.stringContaining(
          'Offset 100 is past the last of the 44 matching violation rows',
        ),
      });
      expect(wireText(pastEnd)).toContain(
        'Showing 0 of 44 violation rows, starting at offset 100.',
      );
      expect(wireText(pastEnd)).toContain('Offset 100');
    });

    it('clamps oversized limits at 500 in clamp mode and rejects limit > 500 when clamping is disabled', async () => {
      const many: ViolationRecord[] = Array.from({ length: 530 }, (_, i) =>
        makeViolation({ firm: `Firm ${String(i).padStart(4, '0')}` }),
      );
      mockGetSnapshot.mockResolvedValue({ ...sampleSnapshot, violations: many });

      // Clamp mode (default) advertises no maximum.
      const clampedSchema = z.toJSONSchema(cpscSearchViolations.input.shape.limit);
      expect(clampedSchema).toMatchObject({ type: 'integer', minimum: 1, default: 20 });
      expect(clampedSchema).not.toHaveProperty('maximum');

      const page1 = await runToolContract(cpscSearchViolations, { limit: 750, offset: 0 });
      const expectedNotice =
        'Returned 500 of the 750 requested violation rows: a page holds at most 500 violation rows. Continue with offset 500 for the rest.';
      expect(page1.structuredContent).toMatchObject({
        total_found: 530,
        offset: 0,
        has_more: true,
        truncated: true,
        notice: expectedNotice,
      });
      expect(
        (page1.structuredContent as { violations: ViolationRecord[] }).violations,
      ).toHaveLength(500);
      expect(wireText(page1)).toContain(expectedNotice);

      const page2 = await runToolContract(cpscSearchViolations, { limit: 750, offset: 500 });
      expect(page2.structuredContent).toMatchObject({
        total_found: 530,
        offset: 500,
        has_more: false,
        truncated: false,
      });
      expect(page2.structuredContent).not.toHaveProperty('notice');
      expect(
        (page2.structuredContent as { violations: ViolationRecord[] }).violations,
      ).toHaveLength(30);

      // Strict mode advertises maximum: 500 and rejects 501 before fetching.
      const strictTool = createCpscSearchViolations(false);
      expect(z.toJSONSchema(strictTool.input.shape.limit)).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: 500,
        default: 20,
      });
      mockGetSnapshot.mockClear();
      const rejected = await runToolContract(strictTool, { limit: 501 });
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(mockGetSnapshot).not.toHaveBeenCalled();
    });

    it('emits tailored relaxation guidance on zero matches on both surfaces', async () => {
      const miss = await runToolContract(cpscSearchViolations, {
        firm: 'Nonexistent Brand',
        model: 'ZZ-999',
        citation: '16 CFR 9999.99',
        requested_action: 'seize',
        month_start: '2026-09',
      });
      const sc = miss.structuredContent as { total_found: number; notice?: string };
      expect(sc.total_found).toBe(0);
      expect(sc.notice).toContain('No CPSC Notices of Violation matched every search criterion.');
      expect(sc.notice).toContain('shorter firm name');
      expect(sc.notice).toContain('omit the model column');
      expect(sc.notice).toContain('shorter section number');
      expect(sc.notice).toContain('omitting requested_action');
      expect(sc.notice).toContain('2026-08');
      expect(sc.notice).toContain('cpsc_search_recalls');
      expect(sc.notice).toContain('cpsc_search_penalties');
      expect(wireText(miss)).toContain(
        'No CPSC Notices of Violation matched the search criteria (0 violation rows).',
      );
      expect(wireText(miss)).toContain('2026-08');
    });
  });

  describe('input validation, error contracts, and cancellation', () => {
    it('rejects section-mark-only citations, punctuation-only text filters, and invalid months before fetching', async () => {
      for (const badArgs of [
        { citation: '§' },
        { citation: '§§' },
        { citation: '  §  ' },
        { citation: '&' },
        { citation: '""' },
        { citation: '§ & ""' },
        { firm: '"""' },
        { firm: '&' },
        { product: '®™©' },
        { model: "'" },
        { month_start: '2026-13' },
        { month_start: '2026-00' },
        { month_start: '2026-1' },
        { month_start: '2026-01-01' },
        { month_end: 'not-a-month' },
      ]) {
        mockGetSnapshot.mockClear();
        const result = await runToolContract(cpscSearchViolations, badArgs as never);
        expect(result.isError, `args=${JSON.stringify(badArgs)}`).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
        });
        expect(mockGetSnapshot).not.toHaveBeenCalled();
      }
    });

    it('fails invalid_date_range when month_start > month_end without calling service', async () => {
      mockGetSnapshot.mockClear();
      const result = await runToolContract(cpscSearchViolations, {
        month_start: '2026-08',
        month_end: '2026-01',
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message: 'month_start "2026-08" is later than month_end "2026-01".',
          data: {
            reason: 'invalid_date_range',
            recovery: { hint: expect.stringContaining('Swap month_start and month_end') },
          },
        },
      });
      expect(wireText(result)).toContain('Swap month_start and month_end');
      expect(mockGetSnapshot).not.toHaveBeenCalled();
    });

    it('maps upstream_blocked (403), retryable upstream_error, and non-retryable upstream_error with distinct hints', async () => {
      // 1. HTTP 403 -> upstream_blocked (retryable: false)
      mockGetSnapshot.mockRejectedValueOnce(
        serviceUnavailable('CPSC blocked the violations page request (HTTP 403).', {
          reason: 'upstream_blocked',
          retryable: false,
          status: 403,
        }),
      );
      const blocked = await runToolContract(cpscSearchViolations, {});
      expect(blocked.isError).toBe(true);
      expect(blocked.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'upstream_blocked',
            retryable: false,
            recovery: {
              hint: expect.stringContaining('Do not retry the same request immediately'),
            },
          },
        },
      });
      expect(wireText(blocked)).toContain('Do not retry the same request immediately');

      // 2. Transient failure -> upstream_error (retryable: true)
      mockGetSnapshot.mockRejectedValueOnce(
        serviceUnavailable('CPSC violations page timed out.', {
          reason: 'upstream_error',
          retryable: true,
        }),
      );
      const transient = await runToolContract(cpscSearchViolations, {});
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

      // 3. Deterministic drift (schema/header/host/zip-cap) -> upstream_error with retryable: false AND non-retryable hint!
      mockGetSnapshot.mockRejectedValueOnce(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'CPSC violations worksheet is missing required header column(s): ACTION REQUESTED.',
          { reason: 'upstream_error', retryable: false },
        ),
      );
      const nonRetryable = await runToolContract(cpscSearchViolations, {});
      expect(nonRetryable.isError).toBe(true);
      const nonRetryableErr = (
        nonRetryable.structuredContent as {
          error: {
            code: number;
            message: string;
            data: { reason: string; retryable: boolean; recovery: { hint: string } };
          };
        }
      ).error;
      expect(nonRetryableErr).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message:
          'CPSC violations worksheet is missing required header column(s): ACTION REQUESTED.',
        data: {
          reason: 'upstream_error',
          retryable: false,
          recovery: { hint: expect.stringContaining('Do not retry this request unchanged') },
        },
      });
      expect(nonRetryableErr.data.recovery.hint).not.toContain('Retry in a few seconds');
      expect(wireText(nonRetryable)).toContain('Do not retry this request unchanged');
      expect(wireText(nonRetryable)).not.toContain('Retry in a few seconds');
    });

    it('rethrows caller cancellation untouched and settles as RequestCancelled on the wire', async () => {
      const controller = new AbortController();
      const abortReason = new DOMException('Client cancelled', 'AbortError');
      mockGetSnapshot.mockImplementationOnce(() => {
        controller.abort(abortReason);
        return Promise.reject(abortReason);
      });

      const directCtx = createMockContext({
        errors: cpscSearchViolations.errors,
        signal: controller.signal,
      });
      await expect(
        cpscSearchViolations.handler(cpscSearchViolations.input.parse({}), directCtx),
      ).rejects.toBe(abortReason);

      const wireController = new AbortController();
      const wireAbort = new DOMException('Cancelled on wire', 'AbortError');
      mockGetSnapshot.mockImplementationOnce(() => {
        wireController.abort(wireAbort);
        return Promise.reject(wireAbort);
      });
      const wireResult = await runToolContract(
        cpscSearchViolations,
        {},
        { context: { signal: wireController.signal } },
      );
      expect(wireResult.isError).toBe(true);
      expect(wireResult.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
    });

    it('populates enrichment store via handler directly', async () => {
      const input = cpscSearchViolations.input.parse({ product: 'ATV', month_start: '2026-01' });
      const result = await cpscSearchViolations.handler(input, ctx);
      expect(result.total_found).toBe(2);
      expect(getEnrichment(ctx).effectiveQuery).toBe('product="ATV" AND month_start=2026-01');
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });
  });

  describe('CommonMark/GFM rendering safety and definition lint', () => {
    it.each([
      ['markdown-it CommonMark', (text: string) => commonmark.render(text), false],
      ['micromark CommonMark', (text: string) => micromark(text), false],
      [
        'micromark GFM',
        (text: string) => micromark(text, { extensions: [gfm()], htmlExtensions: [gfmHtml()] }),
        true,
      ],
    ] as const)(
      '%s round-trips firm URLs, bracketed models, and Markdown metacharacters safely',
      (_name, render, autolinks) => {
        const trickyRow = makeViolation({
          nov_date: '2026-07',
          product: 'Widget *Deluxe* [Pro] `v2`',
          model: 'MAGIC STONES [ASIN: B00JZ1W3O6]',
          firm: 'WWW.AMAZON.COM/SELLER: AMZOMN',
          country: 'China_Test',
          citation: '16 C.F.R. § 1110.11 & _note_',
          violation:
            '- Heading #1 [Injected](https://evil.example) [Click](javascript:alert(1)) see www.example.com/a*b*',
          requested_action: 'Stop Sale *Now*',
          requested_action_normalized: 'stop_sale',
          data_quality_notes: ['Note with [evil](https://evil.example) and *stars*'],
        });
        const text = formatText({
          violations: [trickyRow],
          total_found: 1,
          source_updated: '2026-12-01',
          data_through: '2026-08',
          source_url: SOURCE_URL,
          truncated: false,
          offset: 0,
          has_more: false,
          cpsc_jurisdiction: 'CPSC covers consumer products.',
          source_note: 'An NOV is not a recall.',
        });

        const html = render(text);
        const vis = visible(html);
        const links = hrefs(html);

        expect(vis).toContain('Widget *Deluxe* [Pro] `v2`');
        expect(vis).toContain('MAGIC STONES [ASIN: B00JZ1W3O6]');
        expect(vis).toContain('WWW.AMAZON.COM/SELLER: AMZOMN');
        expect(vis).toContain('16 C.F.R. § 1110.11 & _note_');
        expect(vis).toContain(
          '- Heading #1 [Injected](https://evil.example) [Click](javascript:alert(1)) see www.example.com/a*b*',
        );
        expect(vis).toContain('Note with [evil](https://evil.example) and *stars*');
        expect(links).toContain(SOURCE_URL);
        expect(links).toContain('http://www.example.com/a*b');
        expect(links).not.toContain('javascript:alert(1)');
        // Markdown link syntax from upstream text must never render with spoofed anchor labels.
        expect(html).not.toContain('>Injected</a>');
        expect(html).not.toContain('>evil</a>');
        if (!autolinks) {
          expect(links).not.toContain('https://evil.example');
        }
      },
    );

    it('passes validateDefinitions with zero errors or warnings in both clamp and strict modes', () => {
      for (const def of [cpscSearchViolations, createCpscSearchViolations(false)]) {
        const report = validateDefinitions({ tools: [def] });
        expect(report.errors).toEqual([]);
        expect(report.warnings).toEqual([]);
        expect(report.passed).toBe(true);
      }
    });

    it('satisfies advertised-text hygiene, page-cap phrasing, single-line literals, and cross-link from penalties', () => {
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

      const output = cpscSearchViolations.enrichment
        ? cpscSearchViolations.output.extend(cpscSearchViolations.enrichment)
        : cpscSearchViolations.output;
      const strings = [
        cpscSearchViolations.description,
        ...schemaDescriptions(z.toJSONSchema(cpscSearchViolations.input)),
        ...schemaDescriptions(z.toJSONSchema(output)),
        ...(cpscSearchViolations.errors ?? []).flatMap((e) => [e.when, e.recovery]),
      ];

      for (const text of strings) {
        for (const pattern of mechanics) expect(text).not.toMatch(pattern);
        expect(text).not.toMatch(exclusion);
      }

      // Page-cap and offset step phrasing match advertised-text.test.ts invariants.
      const props = z.toJSONSchema(cpscSearchViolations.input).properties as Record<
        string,
        { description?: string }
      >;
      expect(props.limit?.description).toContain('A page holds at most 500 violation rows');
      expect(props.limit?.description).toContain('with a notice when more violation rows remain');
      expect(props.offset?.description).toContain(
        'number of violation rows the previous page returned',
      );
      expect(cpscSearchViolations.description).toContain(
        'CPSC jurisdiction: consumer products, including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks; food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.',
      );

      // Cross-link from penalties description stays present and clean.
      expect(cpscSearchPenalties.description).toContain('cpsc_search_violations');
      for (const pattern of mechanics) {
        expect(cpscSearchPenalties.description).not.toMatch(pattern);
      }

      // Single-line literals with no + joins in tool definition source.
      const toolSource = readFileSync(
        new URL(
          '../../src/mcp-server/tools/definitions/cpsc-search-violations.tool.ts',
          import.meta.url,
        ),
        'utf8',
      );
      const joined = toolSource
        .split('\n')
        .filter((line) => /['"`]\s*\+\s*$/.test(line) || /^\s*\+\s*['"`]/.test(line));
      expect(joined).toEqual([]);

      // Server instructions stays <= 3 sentences and mentions cpsc_search_violations.
      const indexSource = readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
      const instrMatch = /instructions:\s*'((?:[^'\\\n]|\\.)*)',/.exec(indexSource);
      expect(instrMatch?.[1]).toBeTruthy();
      const instructions = instrMatch![1]!;
      const sentences = instructions.split(/(?<=\.)\s+(?=[A-Z])/);
      expect(sentences.length).toBeGreaterThanOrEqual(2);
      expect(sentences.length).toBeLessThanOrEqual(3);
      expect(instructions).toContain('cpsc_search_violations');
      expect(instructions).toContain('at least one filter');
      expect(instructions).toContain('cpsc_get_recent');
      expect(instructions).toContain('cpsc_get_recall');
      expect(instructions).toContain('cpsc_search_penalties');
      expect(instructions).toContain('cpsc_search_reports');
      expect(instructions).toContain('CPSC jurisdiction: consumer products, including');
      for (const pattern of mechanics) expect(instructions).not.toMatch(pattern);
    });
  });
});
