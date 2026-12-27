/**
 * @fileoverview Tests for CpscPenaltyService — normalization, deduplication, sorting,
 * BoundedCache concurrency/abort isolation, upstream error classification, and 50 s deadline.
 * @module tests/services/cpsc-penalty/cpsc-penalty-service.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CpscPenaltyService,
  normalizePenalties,
} from '@/services/cpsc-penalty/cpsc-penalty-service.js';
import type { RawPenalty } from '@/services/cpsc-penalty/types.js';

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return { ...actual, fetchWithTimeout: vi.fn(actual.fetchWithTimeout) };
});

const PENALTY_ENDPOINT = 'https://www.saferproducts.gov/RestWebServices/Penalty?format=json';

const sampleFixture: RawPenalty[] = JSON.parse(
  readFileSync(new URL('../../fixtures/penalties-sample.json', import.meta.url), 'utf8'),
);

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const textResponse = (body: string, contentType = 'text/html') =>
  new Response(body, { status: 200, headers: { 'content-type': contentType } });

const makeRow = (overrides?: Partial<RawPenalty>): RawPenalty => ({
  PenaltyID: 1,
  RecallNo: '25001',
  Firm: 'ACME Corp.',
  PenaltyType: 'Civil',
  PenaltyDate: '2025-05-01T00:00:00',
  Act: 'CPSA',
  Fine: '$100,000.00',
  FiscalYear: '2025',
  ReleaseTitle: 'ACME Agrees to Pay $100,000 Civil Penalty',
  ReleaseURL: 'https://www.cpsc.gov/Newsroom/News-Releases/2025/ACME-Civil-Penalty',
  CompanyID: null,
  ProductTypes: [{ Type: 'Exercise Equipment', CategoryID: '755' }],
  ...overrides,
});

describe('CpscPenaltyService', () => {
  let ctx: ReturnType<typeof createMockContext>;
  let service: CpscPenaltyService;
  const mockFetch = vi.fn();

  beforeEach(() => {
    ctx = createMockContext();
    service = new CpscPenaltyService();
    mockFetch.mockReset();
    mockFetch.mockRejectedValue(new Error('unmocked fetch'));
    vi.stubGlobal('fetch', mockFetch);
    vi.mocked(fetchWithTimeout).mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('fixture normalization, deduplication, and sorting', () => {
    it('fetches the penalty endpoint and normalizes the 19-row fixture into 13 sorted penalties', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(sampleFixture));

      const penalties = await service.listPenalties(ctx);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(String(mockFetch.mock.calls[0]?.[0])).toBe(PENALTY_ENDPOINT);
      expect(penalties).toHaveLength(13);

      // Newest-first: dated penalties descending, then undated by fiscal_year descending.
      expect(
        penalties.map((p) => [p.company, p.penalty_date ?? `FY:${p.fiscal_year}`, p.penalty_type]),
      ).toEqual([
        ['Johnson Health Tech of North America', '2026-08-04', 'civil'],
        ['Daikin Comfort Technologies Manufacturing, Inc. of Waller, Texas', '2026-06-16', 'civil'],
        ['Peloton Interactive, Inc.', '2023-01-15', 'civil'],
        ['Segway Powersports Inc.', '2022-08-24', 'civil'],
        ['General Electric', '2015-02-19', 'civil'],
        ['LM Import-Export', '2012-04-30', 'civil'],
        ['STK International', '2002-11-11', 'civil'],
        ['STK International', '2002-11-11', 'criminal'],
        ['Midwest Fireworks and Display', '2001-09-06', 'criminal'],
        ['ABC DISTRIBUTING, INC.', '1986-07-31', 'civil'],
        ['Kawasaki Motors Corp., U.S.A.', '1981-01-06', 'civil'],
        ['Amerex', 'FY:1991', 'civil'],
        ['Aluminum Products', 'FY:1980', 'civil'],
      ]);
    });

    it('collapses all 7 Daikin rows into 1 penalty carrying Air Conditioners (381)', () => {
      const penalties = normalizePenalties(sampleFixture);
      const daikin = penalties.filter((p) => p.company.startsWith('Daikin'));

      expect(daikin).toHaveLength(1);
      expect(daikin[0]).toEqual({
        company: 'Daikin Comfort Technologies Manufacturing, Inc. of Waller, Texas',
        penalty_type: 'civil',
        penalty_date: '2026-06-16',
        fiscal_year: '2026',
        statute: 'CPSA',
        fine_usd: 8_500_000,
        product_categories: [{ type: 'Air Conditioners', category_id: '381' }],
        release_title:
          'Daikin Agrees to Pay $8.5 Million Civil Penalty for Failure to Immediately Report PTACs that Posed a Fire Hazard',
        release_url:
          'https://www.cpsc.gov/Newsroom/News-Releases/2026/Daikin-Agrees-to-Pay-8-5-Million-Civil-Penalty-for-Failure-to-Immediately-Report-PTACs-that-Posed-a-Fire-Hazard',
      });
    });

    it('keeps STK International civil and criminal rows separate despite sharing date and URL', () => {
      const penalties = normalizePenalties(sampleFixture);
      const stk = penalties.filter((p) => p.company === 'STK International');

      expect(stk).toHaveLength(2);
      expect(stk[0]).toMatchObject({
        penalty_type: 'civil',
        penalty_date: '2002-11-11',
        fiscal_year: '2002',
        fine_usd: 150_000,
      });
      expect(stk[1]).toMatchObject({
        penalty_type: 'criminal',
        penalty_date: '2002-11-11',
        fiscal_year: '2003',
        fine_usd: 120_000,
      });
    });

    it('omits penalty_date, release_title, and release_url on 1973-01-01/NA/cpsc.govNA placeholders while keeping fiscal_year', () => {
      const penalties = normalizePenalties(sampleFixture);
      const aluminum = penalties.find((p) => p.company === 'Aluminum Products');
      const amerex = penalties.find((p) => p.company === 'Amerex');

      expect(aluminum).toEqual({
        company: 'Aluminum Products',
        penalty_type: 'civil',
        fiscal_year: '1980',
        statute: 'CPSA BAN',
        fine_usd: 2_000,
        product_categories: [{ type: 'Garbage Cans', category_id: '1966' }],
      });
      expect(aluminum).not.toHaveProperty('penalty_date');
      expect(aluminum).not.toHaveProperty('release_title');
      expect(aluminum).not.toHaveProperty('release_url');

      expect(amerex).toEqual({
        company: 'Amerex',
        penalty_type: 'civil',
        fiscal_year: '1991',
        statute: 'CPSA',
        fine_usd: 30_000,
        product_categories: [],
      });
      expect(amerex).not.toHaveProperty('penalty_date');
      expect(amerex).not.toHaveProperty('release_title');
      expect(amerex).not.toHaveProperty('release_url');
    });

    it('omits statute for Act "NULL", preserves "CPSA BANm", folds lowercase "civil", and preserves null fines', () => {
      const penalties = normalizePenalties(sampleFixture);
      const midwest = penalties.find((p) => p.company === 'Midwest Fireworks and Display');
      const abc = penalties.find((p) => p.company === 'ABC DISTRIBUTING, INC.');
      const lm = penalties.find((p) => p.company === 'LM Import-Export');
      const kawasaki = penalties.find((p) => p.company === 'Kawasaki Motors Corp., U.S.A.');
      const segway = penalties.find((p) => p.company === 'Segway Powersports Inc.');

      expect(midwest).toMatchObject({ penalty_type: 'criminal', fine_usd: null });
      expect(midwest).not.toHaveProperty('statute');

      expect(abc).toMatchObject({ statute: 'CPSA BANm', fine_usd: 2_000 });
      expect(lm).toMatchObject({
        penalty_type: 'civil',
        fine_usd: null,
        release_url:
          'https://www.cpsc.gov/Global/Business-and-Manufacturing/Civil%20Penalties/LMconsent_decree_penalty_payment_04_30_2012.pdf',
      });
      expect(kawasaki?.penalty_type).toBe('civil');
      expect(segway?.penalty_type).toBe('civil');
    });

    it('handles multi-company settlements, independent placeholders, product unioning, fractional fines, HTML normalization, and sparse rows', () => {
      const rows: RawPenalty[] = [
        // Multi-company release sharing identical date/URL/fine stays distinct.
        makeRow({ Firm: 'Beta Co.', ReleaseURL: 'https://www.cpsc.gov/Newsroom/joint' }),
        makeRow({ Firm: 'Alpha Co.', ReleaseURL: 'https://www.cpsc.gov/Newsroom/joint' }),
        // Duplicate rows unioning ProductTypes in order without duplicating identical entries.
        makeRow({
          Firm: 'Union Corp &amp; Sons',
          Act: 'CPSA &lt;15b&gt;',
          Fine: '$1,234.56',
          ReleaseTitle: 'Union &amp; <b>Sons</b> Penalty',
          ReleaseURL: 'https://www.cpsc.gov/Newsroom/union?a=1&b=2',
          ProductTypes: [
            { Type: 'Toys &amp; Games', CategoryID: '10' },
            { Type: 'Cribs', CategoryID: '20' },
          ],
        }),
        makeRow({
          Firm: 'Union Corp & Sons',
          Act: 'NULL',
          Fine: '$1,234.56',
          ReleaseTitle: 'NA',
          ReleaseURL: 'https://www.cpsc.gov/Newsroom/union?a=1&b=2',
          ProductTypes: [
            { Type: 'Cribs', CategoryID: '20' },
            { Type: 'Strollers', CategoryID: '30' },
          ],
        }),
        // Independent placeholder checks + invalid URLs + unparseable fine.
        makeRow({
          Firm: 'DateOnlyPlaceholder',
          PenaltyDate: '1973-01-01T00:00:00',
          FiscalYear: '1989',
          Fine: 'TBD',
          ReleaseTitle: 'Real Title',
          ReleaseURL: 'https://www.cpsc.gov/Newsroom/real',
        }),
        makeRow({
          Firm: 'BadUrlRow',
          PenaltyDate: '2020-01-01T00:00:00',
          FiscalYear: '2020',
          ReleaseTitle: 'NA',
          ReleaseURL: 'javascript:alert(1)',
        }),
        // Two undated placeholder rows for the same firm in different fiscal years must not collide.
        makeRow({
          Firm: 'RepeatUndated',
          PenaltyDate: '1973-01-01T00:00:00',
          FiscalYear: '1985',
          ReleaseTitle: 'NA',
          ReleaseURL: 'https://www.cpsc.govNA',
        }),
        makeRow({
          Firm: 'RepeatUndated',
          PenaltyDate: '1973-01-01T00:00:00',
          FiscalYear: '1982',
          ReleaseTitle: 'NA',
          ReleaseURL: 'https://www.cpsc.govNA',
        }),
        // Sparse payload with every optional field omitted.
        { Firm: 'Sparse Entity', PenaltyType: 'Administrative', FiscalYear: '2024' },
      ];

      const penalties = normalizePenalties(rows);

      const jointCompanies = penalties
        .filter((p) => p.release_url === 'https://www.cpsc.gov/Newsroom/joint')
        .map((p) => p.company);
      expect(jointCompanies).toEqual(['Alpha Co.', 'Beta Co.']);

      const union = penalties.find((p) => p.company === 'Union Corp & Sons');
      expect(union).toEqual({
        company: 'Union Corp & Sons',
        penalty_type: 'civil',
        penalty_date: '2025-05-01',
        fiscal_year: '2025',
        statute: 'CPSA <15b>',
        fine_usd: 1234.56,
        product_categories: [
          { type: 'Toys & Games', category_id: '10' },
          { type: 'Cribs', category_id: '20' },
          { type: 'Strollers', category_id: '30' },
        ],
        release_title: 'Union & Sons Penalty',
        release_url: 'https://www.cpsc.gov/Newsroom/union?a=1&b=2',
      });

      const datePlaceholder = penalties.find((p) => p.company === 'DateOnlyPlaceholder');
      expect(datePlaceholder).not.toHaveProperty('penalty_date');
      expect(datePlaceholder).toMatchObject({
        fiscal_year: '1989',
        fine_usd: null,
        release_title: 'Real Title',
        release_url: 'https://www.cpsc.gov/Newsroom/real',
      });

      const badUrl = penalties.find((p) => p.company === 'BadUrlRow');
      expect(badUrl).toMatchObject({ penalty_date: '2020-01-01' });
      expect(badUrl).not.toHaveProperty('release_title');
      expect(badUrl).not.toHaveProperty('release_url');

      expect(
        penalties.filter((p) => p.company === 'RepeatUndated').map((p) => p.fiscal_year),
      ).toEqual(['1985', '1982']);

      const sparse = penalties.find((p) => p.company === 'Sparse Entity');
      expect(sparse).toEqual({
        company: 'Sparse Entity',
        penalty_type: 'administrative',
        fiscal_year: '2024',
        fine_usd: null,
        product_categories: [],
      });
    });

    it('breaks ties deterministically by company asc, penalty_type asc, then fine_usd desc with null last', () => {
      const penalties = normalizePenalties([
        makeRow({ Firm: 'Same Firm', PenaltyType: 'Civil', Fine: null }),
        makeRow({ Firm: 'Same Firm', PenaltyType: 'Civil', Fine: '$50,000.00' }),
        makeRow({ Firm: 'Same Firm', PenaltyType: 'Civil', Fine: '$250,000.00' }),
        makeRow({ Firm: 'Same Firm', PenaltyType: 'Criminal', Fine: '$500,000.00' }),
      ]);

      expect(penalties.map((p) => [p.penalty_type, p.fine_usd])).toEqual([
        ['civil', 250_000],
        ['civil', 50_000],
        ['civil', null],
        ['criminal', 500_000],
      ]);
    });
  });

  describe('BoundedCache caching and concurrent cancellation isolation', () => {
    it('serves repeated calls from cache with a single upstream fetch and refreshes after 15 min TTL', async () => {
      vi.useFakeTimers();
      try {
        mockFetch.mockImplementation(() => Promise.resolve(jsonResponse(sampleFixture)));

        const first = await service.listPenalties(ctx);
        const second = await service.listPenalties(ctx);

        expect(first).toHaveLength(13);
        expect(second).toBe(first);
        expect(mockFetch).toHaveBeenCalledTimes(1);

        // Just before 15 minutes: still cached.
        await vi.advanceTimersByTimeAsync(15 * 60 * 1000 - 1);
        await service.listPenalties(ctx);
        expect(mockFetch).toHaveBeenCalledTimes(1);

        // At 15 minutes: expired, fetches again.
        await vi.advanceTimersByTimeAsync(1);
        const refreshed = await service.listPenalties(ctx);
        expect(refreshed).toHaveLength(13);
        expect(mockFetch).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps a shared in-flight load alive for Caller B when Caller A aborts, then caches the result', async () => {
      let resolveFetch!: (response: Response) => void;
      let loadFetchSignal: AbortSignal | undefined;
      mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
        loadFetchSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      });

      const controllerA = new AbortController();
      const controllerB = new AbortController();

      const promiseA = service.listPenalties(createMockContext({ signal: controllerA.signal }));
      const promiseB = service.listPenalties(createMockContext({ signal: controllerB.signal }));

      expect(mockFetch).toHaveBeenCalledTimes(1);

      const abortReason = new DOMException('Caller A cancelled', 'AbortError');
      controllerA.abort(abortReason);

      await expect(promiseA).rejects.toBe(abortReason);
      // Load signal must remain active because Caller B is still waiting.
      expect(loadFetchSignal?.aborted).toBe(false);

      resolveFetch(jsonResponse(sampleFixture));
      const resultB = await promiseB;
      expect(resultB).toHaveLength(13);

      // Caller C receives the cached result without another fetch.
      const resultC = await service.listPenalties(createMockContext());
      expect(resultC).toBe(resultB);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('aborts the upstream fetch when the only waiting caller cancels, and does not cache the failure', async () => {
      let loadFetchSignal: AbortSignal | undefined;
      mockFetch.mockImplementationOnce((_url: string, init?: RequestInit) => {
        loadFetchSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      });

      const controller = new AbortController();
      const pending = service.listPenalties(createMockContext({ signal: controller.signal }));
      controller.abort(new DOMException('Gone', 'AbortError'));

      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(loadFetchSignal?.aborted).toBe(true);

      // Next caller starts a fresh load and succeeds.
      mockFetch.mockResolvedValueOnce(jsonResponse(sampleFixture));
      const fresh = await service.listPenalties(createMockContext());
      expect(fresh).toHaveLength(13);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('does not cache failed fetches', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse([{ Firm: null, PenaltyType: null, FiscalYear: null, ReleaseTitle: 'Bad' }]),
        )
        .mockResolvedValueOnce(jsonResponse(sampleFixture));

      await expect(service.listPenalties(ctx)).rejects.toThrow(/CPSC rejected the request: Bad/);
      const recovered = await service.listPenalties(ctx);
      expect(recovered).toHaveLength(13);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('upstream error classification', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const transientCases = [
      {
        name: 'an HTML error page served as HTTP 200',
        body: () => textResponse('<!DOCTYPE html>\n<html><body>Service unavailable</body></html>'),
        expected: /HTML instead of JSON/,
      },
      {
        name: 'an unparseable non-JSON body',
        body: () => textResponse('not json', 'text/plain'),
        expected: /unparseable response/,
      },
      {
        name: 'valid JSON that is not an array',
        body: () => jsonResponse({ message: 'nope' }),
        expected: /not a JSON array/,
      },
      {
        name: 'a provider-failure error row',
        body: () =>
          jsonResponse([
            {
              Firm: null,
              PenaltyType: null,
              FiscalYear: null,
              ReleaseTitle: 'Error retrieving Penalties: The underlying provider failed on Open.',
            },
          ]),
        expected: /CPSC reported a temporary failure: .*underlying provider failed/,
      },
    ];

    for (const { name, body, expected } of transientCases) {
      it(`retries then rejects ${name}`, async () => {
        mockFetch.mockImplementation(() => Promise.resolve(body()));

        const pending = service.listPenalties(ctx).catch((e) => e);
        await vi.advanceTimersByTimeAsync(10_000);
        const err = await pending;

        expect(err).toBeInstanceOf(McpError);
        expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(err.message).toMatch(expected);
        expect(err.data?.retryable).not.toBe(false);
        expect(mockFetch).toHaveBeenCalledTimes(4);
      });
    }

    it('recovers when a provider-failure error row clears on retry', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse([
            {
              Firm: null,
              PenaltyType: null,
              FiscalYear: null,
              Title: 'Error retrieving Penalties: The underlying provider failed on Open.',
            },
          ]),
        )
        .mockResolvedValueOnce(jsonResponse(sampleFixture));

      const pending = service.listPenalties(ctx);
      await vi.advanceTimersByTimeAsync(2_000);
      const penalties = await pending;

      expect(penalties).toHaveLength(13);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('fails fast with retryable: false on a deterministic error row', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse([
          {
            Firm: null,
            PenaltyType: null,
            FiscalYear: null,
            ReleaseTitle: 'Error retrieving Penalties: Invalid format.',
          },
        ]),
      );

      const err = await service.listPenalties(ctx).catch((e) => e);
      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.message).toBe(
        'CPSC rejected the request: Error retrieving Penalties: Invalid format.',
      );
      expect(err.data).toMatchObject({ retryable: false });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('reports an unexplained deterministic error row when no message field is populated', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse([{ Firm: null, PenaltyType: null, FiscalYear: null }]),
      );

      const err = await service.listPenalties(ctx).catch((e) => e);
      expect(err.message).toBe('CPSC rejected the request without saying why.');
      expect(err.data).toMatchObject({ retryable: false });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('50 s total deadline', () => {
    const hang = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('rejects at 50 s with every fetch hanging, clamping the second attempt timeout to remaining budget', async () => {
      mockFetch.mockImplementation(hang);
      const state: { settled: boolean; error?: unknown } = { settled: false };
      service.listPenalties(ctx).then(
        () => {
          state.settled = true;
        },
        (error: unknown) => {
          state.settled = true;
          state.error = error;
        },
      );

      await vi.advanceTimersByTimeAsync(49_999);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(state.settled).toBe(true);
      expect(state.error).toBeInstanceOf(McpError);
      expect(state.error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'retry_deadline_exceeded', deadlineMs: 50_000 },
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
      const timeouts = vi.mocked(fetchWithTimeout).mock.calls.map(([, ms]) => ms);
      expect(timeouts[0]).toBe(30_000);
      expect(timeouts[1]).toBeGreaterThanOrEqual(19_375);
      expect(timeouts[1]).toBeLessThanOrEqual(19_625);
    });
  });

  describe('singleton init/accessor', () => {
    it('throws before initialization and returns the singleton after initCpscPenaltyService()', async () => {
      vi.resetModules();
      const mod = await import('@/services/cpsc-penalty/cpsc-penalty-service.js');

      expect(() => mod.getCpscPenaltyService()).toThrow(/CpscPenaltyService not initialized/);
      mod.initCpscPenaltyService();
      expect(mod.getCpscPenaltyService()).toBeInstanceOf(mod.CpscPenaltyService);
    });
  });
});
