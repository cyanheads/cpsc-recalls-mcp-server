/**
 * @fileoverview Tests for `cpsc_search_reports` — filtering, pre-paging aggregates,
 * pagination and clamping, error contracts on both wire surfaces, Markdown rendering
 * parity, and advertised-text hygiene.
 * @module tests/tools/cpsc-search-reports.tool.test
 */

import { readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { micromark } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cpscSearchReports,
  createCpscSearchReports,
} from '@/mcp-server/tools/definitions/cpsc-search-reports.tool.js';
import {
  initCpscReportsService,
  parseReportsCsv,
} from '@/services/cpsc-reports/cpsc-reports-service.js';
import type { IncidentReport } from '@/services/cpsc-reports/types.js';

const SAMPLE_CSV = readFileSync(new URL('../fixtures/reports-sample.csv', import.meta.url), 'utf8');
const RECALL_FIRST_CSV = readFileSync(
  new URL('../fixtures/reports-recall-first.csv', import.meta.url),
  'utf8',
);

const VERBATIM_DISCLAIMER =
  'CPSC does not guarantee the accuracy, completeness, or adequacy of the contents of the Publicly Available Consumer Product Safety Information Database on SaferProducts.gov, particularly with respect to information submitted by people outside of CPSC.';
const NON_RATE_CAVEAT =
  'Report counts are not an injury rate, recall, or proof of a product defect.';
const EXPECTED_JURISDICTION =
  'CPSC covers consumer products — toys, electronics, furniture, appliances, tools, clothing — including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks. Food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.';

function contentText(result: { content?: Array<{ type: string; text?: string }> }): string {
  return (result.content ?? [])
    .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
    .join('');
}

function mockThreeStepFetch(csvBody: string, htmlBody = '<html><body>Results</body></html>') {
  return vi.fn((url: string) => {
    if (url.includes('/PublicSearch?Term=')) {
      const headers = new Headers({ location: '/PublicSearch/Result' });
      headers.append('set-cookie', '.AspNetCore.Session=TestToken123; path=/; httponly');
      return Promise.resolve(new Response(null, { status: 302, headers }));
    }
    if (url.endsWith('/PublicSearch/Result')) {
      return Promise.resolve(new Response(htmlBody, { status: 200 }));
    }
    return Promise.resolve(new Response(csvBody, { status: 200 }));
  });
}

function makeReport(index: number, overrides: Partial<IncidentReport> = {}): IncidentReport {
  return {
    report_number: `20250101-TEST-${String(index).padStart(4, '0')}`,
    report_date: '2025-01-01',
    publication_date: '2025-01-15',
    submitter_category: 'Consumer',
    product_description: `Product ${index}`,
    product_category: 'Home',
    product_type: 'Appliances (100)',
    incident_description: `Incident details for report ${index}.`,
    severity: 'Incident, No Injury',
    ...overrides,
  };
}

describe('cpsc_search_reports', () => {
  beforeEach(() => {
    initCpscReportsService();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('filtering, aggregates, and pagination', () => {
    it('returns sorted reports, pre-paging severity/year aggregates, disclaimers, and serves page 2 from cache', async () => {
      const mockFetch = mockThreeStepFetch(SAMPLE_CSV);
      vi.stubGlobal('fetch', mockFetch);

      const page1 = await runToolContract(cpscSearchReports, {
        query: '  Millie   Moon ',
        limit: 3,
        offset: 0,
      });

      expect(page1.isError).toBeFalsy();
      expect(mockFetch).toHaveBeenCalledTimes(3);

      const sc1 = page1.structuredContent as {
        reports: IncidentReport[];
        total_found: number;
        counts_by_severity: Array<{ severity: string; reports: number }>;
        counts_by_year: Array<{ year: string; reports: number }>;
        truncated: boolean;
        offset: number;
        has_more: boolean;
        disclaimer: string;
        cpsc_jurisdiction: string;
        source_note: string;
        effectiveQuery: string;
      };

      expect(sc1.total_found).toBe(12);
      expect(sc1.reports).toHaveLength(3);
      expect(sc1.offset).toBe(0);
      expect(sc1.has_more).toBe(true);
      expect(sc1.truncated).toBe(true);
      expect(sc1.effectiveQuery).toBe('query="Millie Moon"');

      // Pre-paging severity counts: desc by count, alphabetical tie-break.
      expect(sc1.counts_by_severity).toEqual([
        { severity: 'Incident, No Injury', reports: 3 },
        { severity: 'No Incident, No Injury', reports: 3 },
        { severity: 'Injury - Seen by Medical Professional', reports: 2 },
        { severity: 'Injury - Emergency Department Treatment Received', reports: 1 },
        { severity: 'Injury - First Aid Received by Non-Medical Professional', reports: 1 },
        { severity: 'Injury - Hospital Admission', reports: 1 },
        { severity: 'Injury - Level of care not known', reports: 1 },
      ]);

      // Pre-paging publication year counts: ascending by year.
      expect(sc1.counts_by_year).toEqual([
        { year: '2022', reports: 1 },
        { year: '2024', reports: 2 },
        { year: '2025', reports: 2 },
        { year: '2026', reports: 7 },
      ]);

      // Disclaimers & jurisdiction on both surfaces.
      expect(sc1.disclaimer).toContain(VERBATIM_DISCLAIMER);
      expect(sc1.disclaimer).toContain(NON_RATE_CAVEAT);
      expect(sc1.cpsc_jurisdiction).toBe(EXPECTED_JURISDICTION);

      const text1 = contentText(page1);
      expect(text1).toContain(VERBATIM_DISCLAIMER);
      expect(text1).toContain(NON_RATE_CAVEAT);
      expect(text1).toContain(`Source: ${sc1.source_note}`);
      expect(text1).toContain(`CPSC jurisdiction: ${EXPECTED_JURISDICTION}`);
      expect(text1).toContain(
        'Showing 3 of 12 incident reports (truncated), starting at offset 0.',
      );
      expect(text1).toContain('repeat with offset 3');

      // Page 2 with same normalized query uses BoundedCache -> 0 extra upstream requests.
      const page2 = await runToolContract(cpscSearchReports, {
        query: 'millie moon',
        limit: 3,
        offset: 3,
      });
      expect(page2.isError).toBeFalsy();
      expect(mockFetch).toHaveBeenCalledTimes(3);

      const sc2 = page2.structuredContent as typeof sc1;
      expect(sc2.reports).toHaveLength(3);
      expect(sc2.offset).toBe(3);
      expect(sc2.counts_by_severity).toEqual(sc1.counts_by_severity);
      expect(sc2.counts_by_year).toEqual(sc1.counts_by_year);
      expect(sc2.reports[0]?.report_number).not.toBe(sc1.reports[0]?.report_number);
    });

    it('normalizes standalone & for SaferProducts.gov search while preserving caller query echo and sharing cache', async () => {
      const mockFetch = mockThreeStepFetch(SAMPLE_CSV);
      vi.stubGlobal('fetch', mockFetch);

      const ampRes = await runToolContract(cpscSearchReports, { query: 'Black & Decker' });
      expect(ampRes.isError).toBeFalsy();
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(String(mockFetch.mock.calls[0]?.[0])).toContain('Term=Black%20and%20Decker');
      expect(ampRes.structuredContent).toMatchObject({
        total_found: 12,
        effectiveQuery: 'query="Black & Decker"',
      });

      const andRes = await runToolContract(cpscSearchReports, { query: 'Black and Decker' });
      expect(andRes.isError).toBeFalsy();
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(andRes.structuredContent).toMatchObject({
        total_found: 12,
        effectiveQuery: 'query="Black and Decker"',
      });
    });

    it('normalizes hyphenated and slashed queries for search/cache while echoing caller query in effectiveQuery and zero-match notices', async () => {
      const mockFetch = mockThreeStepFetch(SAMPLE_CSV);
      vi.stubGlobal('fetch', mockFetch);

      const hyphenRes = await runToolContract(cpscSearchReports, { query: '  Fisher-Price  ' });
      expect(hyphenRes.isError).toBeFalsy();
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(String(mockFetch.mock.calls[0]?.[0])).toContain('Term=Fisher%20Price');
      expect(hyphenRes.structuredContent).toMatchObject({
        total_found: 12,
        effectiveQuery: 'query="Fisher-Price"',
      });

      // Spaced and Unicode-dashed variants reuse the cached result (0 extra fetches).
      const spacedRes = await runToolContract(cpscSearchReports, { query: 'Fisher Price' });
      expect(spacedRes.isError).toBeFalsy();
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(spacedRes.structuredContent).toMatchObject({
        total_found: 12,
        effectiveQuery: 'query="Fisher Price"',
      });

      // Zero-match local filter notice echoes the caller's collapsed query verbatim.
      const filteredEmpty = await runToolContract(cpscSearchReports, {
        query: '  Fisher-Price  ',
        severity: 'Death',
      });
      expect(filteredEmpty.isError).toBeFalsy();
      expect(filteredEmpty.structuredContent).toMatchObject({
        total_found: 0,
        effectiveQuery: 'query="Fisher-Price" AND severity="Death"',
        notice: expect.stringContaining('12 reports matched "Fisher-Price"'),
      });

      // Upstream zero-match notice also echoes the caller's slashed query verbatim.
      vi.stubGlobal(
        'fetch',
        mockThreeStepFetch(
          SAMPLE_CSV,
          '<html><body><h2>Your search did not match any documents.</h2></body></html>',
        ),
      );
      initCpscReportsService();
      const upstreamEmpty = await runToolContract(cpscSearchReports, { query: 'RF28R7351SR/AA' });
      expect(upstreamEmpty.isError).toBeFalsy();
      expect(upstreamEmpty.structuredContent).toMatchObject({
        total_found: 0,
        effectiveQuery: 'query="RF28R7351SR/AA"',
        notice: expect.stringContaining('matched "RF28R7351SR/AA"'),
      });
    });

    it('returns submitted UPC values on both structuredContent and content[] for headered and recall-first exports', async () => {
      vi.stubGlobal('fetch', mockThreeStepFetch(SAMPLE_CSV));
      const headered = await runToolContract(cpscSearchReports, {
        query: 'Millie Moon',
        limit: 20,
      });
      expect(headered.isError).toBeFalsy();
      const headeredSc = headered.structuredContent as { reports: IncidentReport[] };
      const withUpc = headeredSc.reports.find(
        (r) => r.report_number === '20260610-428E8-2147317246',
      );
      const withoutUpc = headeredSc.reports.find(
        (r) => r.report_number === '20261112-9EB00-2147305300',
      );
      expect(withUpc?.upc).toBe('840191603723');
      expect(withoutUpc).not.toHaveProperty('upc');
      expect(contentText(headered)).toContain('**UPC (unverified):** 840191603723');

      initCpscReportsService();
      vi.stubGlobal('fetch', mockThreeStepFetch(RECALL_FIRST_CSV));
      const recallFirst = await runToolContract(cpscSearchReports, { query: 'Peloton', limit: 20 });
      expect(recallFirst.isError).toBeFalsy();
      const rfSc = recallFirst.structuredContent as { reports: IncidentReport[] };
      expect(rfSc.reports.find((r) => r.report_number === '20250428-F0FEC-2147331675')?.upc).toBe(
        'RAIDPS211125136',
      );
      expect(contentText(recallFirst)).toContain('**UPC (unverified):** RAIDPS211125136');
    });

    it('filters by Injury umbrella vs exact severity category and updates aggregates accordingly', async () => {
      vi.stubGlobal('fetch', mockThreeStepFetch(SAMPLE_CSV));

      const injuryAll = await runToolContract(cpscSearchReports, {
        query: 'sample',
        severity: 'Injury',
      });
      const scInjury = injuryAll.structuredContent as {
        reports: IncidentReport[];
        total_found: number;
        counts_by_severity: Array<{ severity: string; reports: number }>;
        counts_by_year: Array<{ year: string; reports: number }>;
        effectiveQuery: string;
      };

      expect(scInjury.total_found).toBe(6);
      expect(scInjury.reports.every((r) => r.severity.startsWith('Injury - '))).toBe(true);
      expect(scInjury.counts_by_severity).toEqual([
        { severity: 'Injury - Seen by Medical Professional', reports: 2 },
        { severity: 'Injury - Emergency Department Treatment Received', reports: 1 },
        { severity: 'Injury - First Aid Received by Non-Medical Professional', reports: 1 },
        { severity: 'Injury - Hospital Admission', reports: 1 },
        { severity: 'Injury - Level of care not known', reports: 1 },
      ]);
      expect(scInjury.counts_by_year).toEqual([{ year: '2026', reports: 6 }]);
      expect(scInjury.effectiveQuery).toBe('query="sample" AND severity="Injury"');

      const exact = await runToolContract(cpscSearchReports, {
        query: 'sample',
        severity: 'Injury - Hospital Admission',
      });
      const scExact = exact.structuredContent as typeof scInjury;
      expect(scExact.total_found).toBe(1);
      expect(scExact.reports[0]?.report_number).toBe('20261106-D52A7-2147305695');
    });

    it('filters inclusively by publication_date using date_start and date_end', async () => {
      vi.stubGlobal('fetch', mockThreeStepFetch(SAMPLE_CSV));

      const res = await runToolContract(cpscSearchReports, {
        query: 'sample',
        date_start: '2025-07-10',
        date_end: '2025-09-22',
      });
      const sc = res.structuredContent as {
        reports: IncidentReport[];
        total_found: number;
        counts_by_year: Array<{ year: string; reports: number }>;
        effectiveQuery: string;
      };

      expect(sc.total_found).toBe(2);
      expect(sc.reports.map((r) => r.publication_date)).toEqual(['2025-09-22', '2025-07-10']);
      expect(sc.counts_by_year).toEqual([{ year: '2025', reports: 2 }]);
      expect(sc.effectiveQuery).toBe(
        'query="sample" AND date_start=2025-07-10 AND date_end=2025-09-22',
      );
    });

    it('treats empty-string date bounds from form-based clients as omitted', async () => {
      vi.stubGlobal('fetch', mockThreeStepFetch(SAMPLE_CSV));

      const res = await runToolContract(cpscSearchReports, {
        query: 'sample',
        date_start: '',
        date_end: '',
      });
      expect(res.isError).toBeFalsy();
      expect((res.structuredContent as { total_found: number }).total_found).toBe(12);
    });

    it('handles zero matches cleanly from both upstream and local filters with empty aggregates and full disclaimers', async () => {
      vi.stubGlobal(
        'fetch',
        mockThreeStepFetch(
          SAMPLE_CSV,
          '<html><body><h2>Your search did not match any documents.</h2></body></html>',
        ),
      );

      const upstreamEmpty = await runToolContract(cpscSearchReports, {
        query: 'zzxq998877notaproduct',
      });
      expect(upstreamEmpty.isError).toBeFalsy();
      expect(upstreamEmpty.structuredContent).toMatchObject({
        reports: [],
        total_found: 0,
        counts_by_severity: [],
        counts_by_year: [],
        truncated: false,
        offset: 0,
        has_more: false,
        cpsc_jurisdiction: EXPECTED_JURISDICTION,
      });
      const text = contentText(upstreamEmpty);
      expect(text).toContain(VERBATIM_DISCLAIMER);
      expect(text).toContain(NON_RATE_CAVEAT);
      expect(text).toContain('No public incident reports matched');

      // Local filter eliminating all upstream matches.
      vi.stubGlobal('fetch', mockThreeStepFetch(SAMPLE_CSV));
      initCpscReportsService();
      const filteredEmpty = await runToolContract(cpscSearchReports, {
        query: 'sample',
        severity: 'Death',
      });
      expect(filteredEmpty.isError).toBeFalsy();
      expect(filteredEmpty.structuredContent).toMatchObject({
        reports: [],
        total_found: 0,
        counts_by_severity: [],
        counts_by_year: [],
        notice: expect.stringContaining(
          '12 reports matched "sample" before date or severity filters',
        ),
      });
    });

    it('keeps special query characters unescaped in structuredContent.notice on zero matches', async () => {
      vi.stubGlobal('fetch', mockThreeStepFetch(SAMPLE_CSV));

      const res = await runToolContract(cpscSearchReports, {
        query: 'Model_10*20',
        date_start: '2099-01-01',
      });
      expect(res.isError).toBeFalsy();
      expect((res.structuredContent as { notice?: string }).notice).toContain('"Model_10*20"');
      expect((res.structuredContent as { notice?: string }).notice).not.toContain(
        'Model\\_10\\*20',
      );
    });

    it('returns an empty page with an offset notice when offset is at or past total_found', async () => {
      vi.stubGlobal('fetch', mockThreeStepFetch(SAMPLE_CSV));

      const res = await runToolContract(cpscSearchReports, {
        query: 'sample',
        offset: 12,
      });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toMatchObject({
        reports: [],
        total_found: 12,
        offset: 12,
        has_more: false,
        truncated: false,
        notice: expect.stringContaining('Offset 12 is past the last of the 12 matching reports'),
      });
    });

    it('clamps limit > 200 with a notice when clampLimits is true and rejects > 200 when false', async () => {
      const manyReports = Array.from({ length: 205 }, (_, i) => makeReport(i + 1));
      const service = await import('@/services/cpsc-reports/cpsc-reports-service.js');
      vi.spyOn(service, 'getCpscReportsService').mockReturnValue({
        search: vi.fn().mockResolvedValue(manyReports),
      } as never);

      const clampedRes = await runToolContract(createCpscSearchReports(true), {
        query: 'widget',
        limit: 250,
      });
      expect(clampedRes.isError).toBeFalsy();
      expect(clampedRes.structuredContent).toMatchObject({
        total_found: 205,
        has_more: true,
        truncated: true,
        notice:
          'Returned 200 of the 250 requested reports: a page holds at most 200 reports. Continue with offset 200 for the rest.',
      });
      expect((clampedRes.structuredContent as { reports: IncidentReport[] }).reports).toHaveLength(
        200,
      );

      const strictRes = await runToolContract(createCpscSearchReports(false), {
        query: 'widget',
        limit: 201,
      });
      expect(strictRes.isError).toBe(true);
      expect(strictRes.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_arguments' },
        },
      });
    });
  });

  describe('validation and declared error contracts', () => {
    it('rejects blank or whitespace-only query with invalid_arguments', async () => {
      const res = await runToolContract(cpscSearchReports, { query: '   ' });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_arguments' },
        },
      });
      expect(contentText(res)).toContain('Enter a product, brand, or model term to search.');
    });

    it('rejects date_start > date_end with invalid_date_range on both surfaces without fetching', async () => {
      const mockFetch = vi.fn();
      vi.stubGlobal('fetch', mockFetch);

      const res = await runToolContract(cpscSearchReports, {
        query: 'RestNest',
        date_start: '2026-06-01',
        date_end: '2026-05-01',
      });
      expect(res.isError).toBe(true);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'invalid_date_range',
            recovery: { hint: expect.stringContaining('Swap date_start and date_end') },
          },
        },
      });
      expect(contentText(res)).toContain('Swap date_start and date_end');
    });

    it('surfaces HTTP 403 as non-retryable upstream_blocked on both surfaces', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response('Access Denied', { status: 403 })),
      );

      const res = await runToolContract(cpscSearchReports, { query: 'blocked' });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'upstream_blocked',
            retryable: false,
            recovery: { hint: expect.stringContaining('cpsc_search_recalls') },
          },
        },
      });
      const text = contentText(res);
      expect(text).toContain('Do not retry the same request immediately');
      expect(text).toContain('cpsc_search_recalls');
    });

    it('surfaces transient failures as retryable upstream_error on both surfaces', async () => {
      const service = await import('@/services/cpsc-reports/cpsc-reports-service.js');
      vi.spyOn(service, 'getCpscReportsService').mockReturnValue({
        search: vi.fn().mockRejectedValue(
          serviceUnavailable('SaferProducts.gov CSV export returned HTTP 503.', {
            reason: 'upstream_error',
            retryable: true,
          }),
        ),
      } as never);

      const res = await runToolContract(cpscSearchReports, { query: 'RestNest' });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'upstream_error',
            retryable: true,
            recovery: { hint: expect.stringContaining('Retry in a few seconds') },
          },
        },
      });
      expect(contentText(res)).toContain('Retry in a few seconds');
    });

    it('preserves retryable: false with a non-retryable recovery hint on deterministic HTTP 404 and drifted CSV headers', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response('Not Found', { status: 404 }));
      vi.stubGlobal('fetch', mockFetch);

      const res404 = await runToolContract(cpscSearchReports, { query: 'missing-route' });
      expect(res404.isError).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(res404.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'upstream_error',
            retryable: false,
            recovery: { hint: expect.stringContaining('Do not retry') },
          },
        },
      });
      const hint404 = (
        res404.structuredContent as { error: { data: { recovery: { hint: string } } } }
      ).error.data.recovery.hint;
      expect(hint404).not.toContain('Retry in a few seconds');
      expect(hint404).toContain('cpsc_search_recalls');
      const text404 = contentText(res404);
      expect(text404).toContain('Do not retry');
      expect(text404).toContain('not retryable');
      expect(text404).not.toContain('Retry in a few seconds');

      // Drifted column-14 UPC header also emits retryable: false with non-retryable recovery hint.
      initCpscReportsService();
      const header = SAMPLE_CSV.split('\n')[1]!;
      const driftedCsv = `Disclaimer: test\n${header.replace(',UPC,', ',Barcode,')}\n`;
      vi.stubGlobal('fetch', mockThreeStepFetch(driftedCsv));

      const resDrift = await runToolContract(cpscSearchReports, { query: 'header-drift' });
      expect(resDrift.isError).toBe(true);
      expect(resDrift.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'upstream_error',
            retryable: false,
            recovery: { hint: expect.stringContaining('Do not retry') },
          },
        },
      });
      const textDrift = contentText(resDrift);
      expect(textDrift).toContain('Do not retry');
      expect(textDrift).not.toContain('Retry in a few seconds');
    });

    it('returns RequestCancelled when the caller signal aborts mid-request', async () => {
      const controller = new AbortController();
      vi.stubGlobal(
        'fetch',
        vi.fn(
          (_url: string, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
                once: true,
              });
              queueMicrotask(() => controller.abort(new DOMException('Cancelled', 'AbortError')));
            }),
        ),
      );

      const res = await runToolContract(
        cpscSearchReports,
        { query: 'RestNest' },
        { context: { signal: controller.signal } },
      );
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
    });
  });

  describe('dual-surface rendering, Markdown safety, and sparse payloads', () => {
    it('renders every optional field on full payloads and omits absent optional fields cleanly on sparse payloads', () => {
      const full: IncidentReport = {
        report_number: '20250620-FULL-01',
        report_date: '2025-06-20',
        sent_to_manufacturer_date: '2025-06-25',
        publication_date: '2025-07-10',
        submitter_category: 'Consumer',
        product_description: 'Acme Widget Model X',
        product_category: 'Home',
        product_type: 'Widgets (100)',
        manufacturer: 'Acme Corp',
        brand: 'Acme',
        model: 'WX-900',
        upc: '075380778160',
        incident_description: 'Unit sparked during normal use.',
        severity: 'Injury - Seen by Medical Professional',
        victim_age: 'Under 1 year',
        company_comments: 'Acme Corp: We are investigating this report.',
        associated_report_numbers: '20250101-ASSOC-99',
      };
      const sparse: IncidentReport = {
        report_number: '20250620-SPARSE-02',
        report_date: '2025-06-20',
        publication_date: '2025-07-10',
        submitter_category: 'Consumer',
        product_description: 'Minimal product',
        product_category: 'Home',
        product_type: 'Widgets (100)',
        incident_description: 'Minimal narrative.',
        severity: 'Unspecified',
      };

      const parsed = cpscSearchReports.output.parse({
        reports: [full, sparse],
        total_found: 2,
        counts_by_severity: [
          { severity: 'Injury - Seen by Medical Professional', reports: 1 },
          { severity: 'Unspecified', reports: 1 },
        ],
        counts_by_year: [{ year: '2025', reports: 2 }],
        truncated: false,
        offset: 0,
        has_more: false,
        disclaimer: `${VERBATIM_DISCLAIMER} ${NON_RATE_CAVEAT}`,
        cpsc_jurisdiction: EXPECTED_JURISDICTION,
        source_note: 'Public incident reports.',
      });

      const rendered = cpscSearchReports.format!(parsed)
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('');

      for (const expected of [
        '20250620-FULL-01',
        '2025-06-25',
        'Acme Corp',
        'WX-900',
        '**UPC (unverified):** 075380778160',
        'Under 1 year',
        'We are investigating this report.',
        '20250101-ASSOC-99',
        '20250620-SPARSE-02',
        'Minimal narrative.',
      ]) {
        expect(rendered).toContain(expected);
      }
      expect(rendered.match(/\*\*UPC \(unverified\):\*\*/g)).toHaveLength(1);
      expect(rendered).not.toContain('undefined');
    });

    it('escapes Markdown-unsafe characters in upc identically under CommonMark and GFM', () => {
      const unsafeUpc = '*8-40191_603723* [check] `code`\n- item';
      const parsed = cpscSearchReports.output.parse({
        reports: [makeReport(1, { upc: unsafeUpc })],
        total_found: 1,
        counts_by_severity: [{ severity: 'Incident, No Injury', reports: 1 }],
        counts_by_year: [{ year: '2025', reports: 1 }],
        truncated: false,
        offset: 0,
        has_more: false,
        disclaimer: `${VERBATIM_DISCLAIMER} ${NON_RATE_CAVEAT}`,
        cpsc_jurisdiction: EXPECTED_JURISDICTION,
        source_note: 'Public incident reports.',
      });

      const markdownText = cpscSearchReports.format!(parsed)
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('');

      const commonMarkHtml = new MarkdownIt('commonmark').render(markdownText);
      const gfmRenderedHtml = micromark(markdownText, {
        extensions: [gfm()],
        htmlExtensions: [gfmHtml()],
      });

      for (const html of [commonMarkHtml, gfmRenderedHtml]) {
        expect(html).not.toContain('<em>');
        expect(html).not.toContain('<code>');
        expect(html).not.toContain('<ul>');
        expect(html).toContain('<strong>UPC (unverified):</strong>');
        expect(html).toContain('*8-40191_603723* [check] `code`');
        expect(html).toContain('- item');
      }
    });

    it('escapes [REDACTED], leading -, and URLs inside blockquotes without lazy continuation', () => {
      const sampleReports = parseReportsCsv(SAMPLE_CSV);
      const recallFirstReports = parseReportsCsv(RECALL_FIRST_CSV);
      const leadingDashReport = sampleReports.find(
        (r) => r.report_number === '20260610-428E8-2147317246',
      )!;
      const urlReport = sampleReports.find((r) => r.report_number === '20250620-BEBC4-2147330338')!;
      const commentsReport = recallFirstReports.find(
        (r) => r.report_number === '20210520-00D12-2147364019',
      )!;

      const parsed = cpscSearchReports.output.parse({
        reports: [leadingDashReport, urlReport, commentsReport],
        total_found: 3,
        counts_by_severity: [
          { severity: 'Injury - Hospital Admission', reports: 1 },
          { severity: 'Injury - Seen by Medical Professional', reports: 1 },
          { severity: 'No Incident, No Injury', reports: 1 },
        ],
        counts_by_year: [
          { year: '2021', reports: 1 },
          { year: '2025', reports: 1 },
          { year: '2026', reports: 1 },
        ],
        truncated: false,
        offset: 0,
        has_more: false,
        disclaimer: `${VERBATIM_DISCLAIMER} ${NON_RATE_CAVEAT}`,
        cpsc_jurisdiction: EXPECTED_JURISDICTION,
        source_note: 'Public incident reports.',
      });

      const markdownText = cpscSearchReports.format!(parsed)
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('');

      const commonMarkHtml = new MarkdownIt('commonmark').render(markdownText);
      const gfmRenderedHtml = micromark(markdownText, {
        extensions: [gfm()],
        htmlExtensions: [gfmHtml()],
      });

      for (const html of [commonMarkHtml, gfmRenderedHtml]) {
        // Leading "-extreme chemical burn..." stays literal paragraph text inside blockquote, not a list.
        expect(html).not.toContain('<ul>');
        expect(html).toContain('-extreme chemical burn like diaper rash');
        // [REDACTED] renders literally.
        expect(html).toContain('[REDACTED]');
        // Company comments render inside blockquote, and server labels remain outside blockquotes.
        const quotes = [...html.matchAll(/<blockquote>([\s\S]*?)<\/blockquote>/g)].map(
          (m) => m[1] ?? '',
        );
        expect(quotes.length).toBeGreaterThanOrEqual(7);
        for (const quote of quotes) {
          expect(quote).not.toContain('<strong>Incident description');
          expect(quote).not.toContain('<strong>Company comments');
          expect(quote).not.toContain('Showing 3 of 3');
        }
      }
    });
  });

  describe('definition lint and advertised-text hygiene', () => {
    it('passes mcp-ts-core definition linting (including format-parity) with zero errors or warnings', () => {
      for (const def of [cpscSearchReports, createCpscSearchReports(false)]) {
        const report = validateDefinitions({ tools: [def] });
        expect(report.errors).toEqual([]);
        expect(report.warnings).toEqual([]);
        expect(report.passed).toBe(true);
      }
    });

    it('follows advertised-text rules: no internal mechanics leaks, no + joins, exact jurisdiction sentence', () => {
      const schemaDescriptions = (node: unknown): string[] => {
        if (Array.isArray(node)) return node.flatMap(schemaDescriptions);
        if (node === null || typeof node !== 'object') return [];
        return Object.entries(node).flatMap(([key, value]) =>
          key === 'description' && typeof value === 'string' ? [value] : schemaDescriptions(value),
        );
      };

      const output = cpscSearchReports.enrichment
        ? cpscSearchReports.output.extend(cpscSearchReports.enrichment)
        : cpscSearchReports.output;
      const strings: Array<[string, string]> = [
        ['description', cpscSearchReports.description],
        ...schemaDescriptions(z.toJSONSchema(cpscSearchReports.input)).map(
          (t): [string, string] => ['input', t],
        ),
        ...schemaDescriptions(z.toJSONSchema(output)).map((t): [string, string] => ['output', t]),
        ...(cpscSearchReports.errors ?? []).flatMap(
          (e): Array<[string, string]> => [
            [`${e.reason} when`, e.when],
            [`${e.reason} recovery`, e.recovery],
          ],
        ),
      ];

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

      const leaks = strings.flatMap(([label, text]) =>
        [...mechanics, exclusion]
          .filter((pattern) => pattern.test(text))
          .map((pattern) => `${label}: ${pattern} in "${text}"`),
      );
      expect(leaks).toEqual([]);

      expect(cpscSearchReports.description).toContain(
        'CPSC jurisdiction: consumer products, including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks; food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.',
      );

      const inputProps = z.toJSONSchema(cpscSearchReports.input).properties as Record<
        string,
        { description?: string }
      >;
      expect(inputProps.query?.description).toContain('every word must match');

      const reportProps = (
        z.toJSONSchema(cpscSearchReports.output).properties as {
          reports: { items: { properties: Record<string, { description?: string }> } };
        }
      ).reports.items.properties;
      expect(reportProps.upc?.description).toContain('Unverified');
      expect(reportProps.upc?.description).toContain('cpsc_search_recalls.upc');
      expect(reportProps.upc?.description).toContain('6–14 digit');

      const source = readFileSync(
        new URL(
          '../../src/mcp-server/tools/definitions/cpsc-search-reports.tool.ts',
          import.meta.url,
        ),
        'utf8',
      );
      const joined = source
        .split('\n')
        .map((line, i) => [i + 1, line] as const)
        .filter(([, line]) => /['"`]\s*\+\s*$/.test(line) || /^\s*\+\s*['"`]/.test(line));
      expect(joined).toEqual([]);
    });
  });
});
