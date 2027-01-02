/**
 * @fileoverview Unit and integration tests for CpscViolationsService — lazy loading,
 * two-stage conditional 304 revalidation, explicit User-Agent, allowed-host & redirect
 * enforcement, 16 MiB body cap, HTTP 403 upstream_blocked, transient 503 retries,
 * single-flight coalescing with independent caller abort, and shutdown teardown.
 * @module tests/services/cpsc-violations/cpsc-violations-service.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CpscViolationsService,
  getCpscViolationsService,
  initCpscViolationsService,
  parseViolationsPage,
  shutdownCpscViolationsService,
  VIOLATIONS_PAGE_URL,
} from '@/services/cpsc-violations/cpsc-violations-service.js';
import { MAX_XLSX_BYTES } from '@/services/cpsc-violations/xlsx-parser.js';

const SAMPLE_XLSX = readFileSync(new URL('../../fixtures/violations-sample.xlsx', import.meta.url));

const WORKBOOK_URL =
  'https://www.cpsc.gov/s3fs-public/CPSC-NOV-DATA-2026-11-25-v2.xlsx?VersionId=test123';
const WORKBOOK_URL_V2 =
  'https://www.cpsc.gov/s3fs-public/CPSC-NOV-DATA-2027-01-01-v1.xlsx?VersionId=next456';

const PAGE_ETAG = '"1798822818"';
const PAGE_LAST_MODIFIED = 'Fri, 01 Jan 2027 17:00:18 GMT';
const WORKBOOK_ETAG = '"a4272aca5d1385b6b9eae9d9dae94c11"';
const WORKBOOK_LAST_MODIFIED = 'Wed, 16 Dec 2026 13:36:34 GMT';

function makePageHtml(href = WORKBOOK_URL, updatedText = 'Updated December 1, 2026'): string {
  return `<!DOCTYPE html><html><body><article><p><a href="${href}">Download this information as an Excel spreadsheet - ${updatedText}</a></p></article></body></html>`;
}

function htmlResponse(body: string, headers: Record<string, string> = {}, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  });
}

function xlsxResponse(
  body: Uint8Array,
  headers: Record<string, string> = {},
  status = 200,
): Response {
  return new Response(Buffer.from(body), {
    status,
    headers: {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ...headers,
    },
  });
}

function notModifiedResponse(headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 304, headers });
}

function readHeader(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

describe('parseViolationsPage', () => {
  it('resolves relative and absolute HTTPS cpsc.gov .xlsx hrefs and extracts posted update dates', () => {
    const abs = parseViolationsPage(makePageHtml(WORKBOOK_URL, 'Updated December 1, 2026'));
    expect(abs).toEqual({
      workbookUrl: WORKBOOK_URL,
      sourceUpdated: '2026-12-01',
    });

    const rel = parseViolationsPage(
      makePageHtml('/s3fs-public/nov-2026.xlsx?VersionId=a&amp;b=1', 'Updated January 5, 2027'),
    );
    expect(rel).toEqual({
      workbookUrl: 'https://www.cpsc.gov/s3fs-public/nov-2026.xlsx?VersionId=a&b=1',
      sourceUpdated: '2027-01-05',
    });

    const bareHost = parseViolationsPage(
      '<a href="https://cpsc.gov/files/nov.xlsx">Download spreadsheet</a>',
    );
    expect(bareHost).toEqual({ workbookUrl: 'https://cpsc.gov/files/nov.xlsx' });
    expect(bareHost).not.toHaveProperty('sourceUpdated');

    // Characters whose `.toLowerCase()` expands UTF-16 length (U+0130) must not shift link offsets.
    const expandingPrefix = `${'İ'.repeat(25)}<A href="/s3fs-public/nov.xlsx">Download - Updated December 1, 2026</A>`;
    expect(parseViolationsPage(expandingPrefix)).toEqual({
      workbookUrl: 'https://www.cpsc.gov/s3fs-public/nov.xlsx',
      sourceUpdated: '2026-12-01',
    });
  });

  it('rejects missing .xlsx links and disallowed hosts, schemes, ports, or userinfo non-retryably', () => {
    const badHtmls = [
      '<html><body><a href="https://www.cpsc.gov/Recalls">No workbook</a></body></html>',
      '<a href="https://evil.example/CPSC-NOV.xlsx">Evil host</a>',
      '<a href="https://www.cpsc.gov.evil.example/nov.xlsx">Suffix spoof</a>',
      '<a href="http://www.cpsc.gov/s3fs-public/nov.xlsx">Non-HTTPS</a>',
      '<a href="https://www.cpsc.gov:8443/s3fs-public/nov.xlsx">Custom port</a>',
      '<a href="https://user:pass@www.cpsc.gov/s3fs-public/nov.xlsx">Credentials</a>',
    ];

    for (const html of badHtmls) {
      let thrown: unknown;
      try {
        parseViolationsPage(html);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, `html=${html}`).toBeInstanceOf(McpError);
      const err = thrown as McpError;
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data?.reason).toBe('upstream_error');
      expect(err.data?.retryable).toBe(false);
    }
  });
});

describe('CpscViolationsService', () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(async () => {
    await shutdownCpscViolationsService();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('loads lazily with zero startup I/O, sends explicit User-Agent, and caches warm hits at 0 requests', async () => {
    const service = new CpscViolationsService();
    expect(mockFetch).not.toHaveBeenCalled();

    mockFetch.mockImplementation((url: string) => {
      if (url === VIOLATIONS_PAGE_URL) {
        return Promise.resolve(
          htmlResponse(makePageHtml(), {
            etag: PAGE_ETAG,
            'last-modified': PAGE_LAST_MODIFIED,
          }),
        );
      }
      if (url === WORKBOOK_URL) {
        return Promise.resolve(
          xlsxResponse(SAMPLE_XLSX, {
            etag: WORKBOOK_ETAG,
            'last-modified': WORKBOOK_LAST_MODIFIED,
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const ctx = createMockContext();
    const first = await service.getSnapshot(ctx);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(first.violations).toHaveLength(44);
    expect(first.dataThrough).toBe('2026-08');
    expect(first.sourceUpdated).toBe('2026-12-01');
    expect(first.sourceUrl).toBe(WORKBOOK_URL);

    // Verify explicit non-default, non-browser User-Agent on both requests.
    for (const [, init] of mockFetch.mock.calls as Array<[string, RequestInit | undefined]>) {
      const ua = readHeader(init, 'user-agent');
      expect(ua).toMatch(
        /^cpsc-recalls-mcp-server\/\S+ \(\+https:\/\/github\.com\/cyanheads\/cpsc-recalls-mcp-server\)$/,
      );
      expect(ua).not.toMatch(/mozilla|chrome|safari|@/i);
    }

    // Warm hit makes 0 additional upstream requests.
    const second = await service.getSnapshot(ctx);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(second).toBe(first);
  });

  it('revalidates stale cache via Stage 1 HTTP 304 in 1 upstream request and refreshes TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));

    const service = new CpscViolationsService({ freshnessTtlMs: 1_000 });
    let stage1Calls = 0;

    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === VIOLATIONS_PAGE_URL) {
        stage1Calls++;
        if (stage1Calls === 1) {
          return Promise.resolve(
            htmlResponse(makePageHtml(), {
              etag: PAGE_ETAG,
              'last-modified': PAGE_LAST_MODIFIED,
            }),
          );
        }
        expect(readHeader(init, 'if-none-match')).toBe(PAGE_ETAG);
        expect(readHeader(init, 'if-modified-since')).toBe(PAGE_LAST_MODIFIED);
        return Promise.resolve(notModifiedResponse({ etag: PAGE_ETAG }));
      }
      if (url === WORKBOOK_URL) {
        return Promise.resolve(
          xlsxResponse(SAMPLE_XLSX, {
            etag: WORKBOOK_ETAG,
            'last-modified': WORKBOOK_LAST_MODIFIED,
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const ctx = createMockContext();
    const initial = await service.getSnapshot(ctx);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Advance past freshness TTL -> Stage 1 returns 304 (1 request, workbook untouched).
    vi.advanceTimersByTime(2_000);
    const revalidated = await service.getSnapshot(ctx);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(revalidated.violations).toBe(initial.violations);
    expect(revalidated.sourceUpdated).toBe('2026-12-01');

    // Immediately warm again -> 0 additional requests.
    await service.getSnapshot(ctx);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('reuses parsed rows on Stage 1 HTTP 200 (same URL) + Stage 2 HTTP 304 and updates sourceUpdated', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));

    const service = new CpscViolationsService({ freshnessTtlMs: 1_000 });
    let pageCalls = 0;
    let workbookCalls = 0;

    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === VIOLATIONS_PAGE_URL) {
        pageCalls++;
        if (pageCalls === 1) {
          return Promise.resolve(
            htmlResponse(makePageHtml(WORKBOOK_URL, 'Updated December 1, 2026'), {
              etag: PAGE_ETAG,
              'last-modified': PAGE_LAST_MODIFIED,
            }),
          );
        }
        return Promise.resolve(
          htmlResponse(makePageHtml(WORKBOOK_URL, 'Updated December 15, 2026'), {
            etag: '"page-etag-2"',
          }),
        );
      }
      if (url === WORKBOOK_URL) {
        workbookCalls++;
        if (workbookCalls === 1) {
          return Promise.resolve(
            xlsxResponse(SAMPLE_XLSX, {
              etag: WORKBOOK_ETAG,
              'last-modified': WORKBOOK_LAST_MODIFIED,
            }),
          );
        }
        expect(readHeader(init, 'if-none-match')).toBe(WORKBOOK_ETAG);
        expect(readHeader(init, 'if-modified-since')).toBe(WORKBOOK_LAST_MODIFIED);
        return Promise.resolve(notModifiedResponse({ etag: WORKBOOK_ETAG }));
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const ctx = createMockContext();
    const initial = await service.getSnapshot(ctx);
    expect(initial.sourceUpdated).toBe('2026-12-01');

    vi.advanceTimersByTime(2_000);
    const updated = await service.getSnapshot(ctx);
    expect(pageCalls).toBe(2);
    expect(workbookCalls).toBe(2);
    expect(updated.violations).toBe(initial.violations);
    expect(updated.sourceUpdated).toBe('2026-12-15');
    expect(updated.dataThrough).toBe('2026-08');
  });

  it('downloads unconditionally when the violations page rotates to a new .xlsx URL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));

    const service = new CpscViolationsService({ freshnessTtlMs: 1_000 });
    let pageCalls = 0;

    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === VIOLATIONS_PAGE_URL) {
        pageCalls++;
        const href = pageCalls === 1 ? WORKBOOK_URL : WORKBOOK_URL_V2;
        const date = pageCalls === 1 ? 'Updated December 1, 2026' : 'Updated January 2, 2027';
        return Promise.resolve(htmlResponse(makePageHtml(href, date), { etag: `"p${pageCalls}"` }));
      }
      if (url === WORKBOOK_URL) {
        return Promise.resolve(xlsxResponse(SAMPLE_XLSX, { etag: WORKBOOK_ETAG }));
      }
      if (url === WORKBOOK_URL_V2) {
        // Must NOT send the old URL's validators to the new URL.
        expect(readHeader(init, 'if-none-match')).toBeNull();
        expect(readHeader(init, 'if-modified-since')).toBeNull();
        return Promise.resolve(xlsxResponse(SAMPLE_XLSX, { etag: '"new-etag"' }));
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const ctx = createMockContext();
    const first = await service.getSnapshot(ctx);
    expect(first.sourceUrl).toBe(WORKBOOK_URL);

    vi.advanceTimersByTime(2_000);
    const second = await service.getSnapshot(ctx);
    expect(second.sourceUrl).toBe(WORKBOOK_URL_V2);
    expect(second.sourceUpdated).toBe('2027-01-02');
  });

  it('classifies HTTP 403 as non-retryable upstream_blocked without retrying', async () => {
    const service = new CpscViolationsService();
    mockFetch.mockResolvedValue(new Response('Access Denied', { status: 403 }));

    let thrown: unknown;
    try {
      await service.getSnapshot(createMockContext());
    } catch (err) {
      thrown = err;
    }

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(thrown).toBeInstanceOf(McpError);
    const err = thrown as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data?.reason).toBe('upstream_blocked');
    expect(err.data?.retryable).toBe(false);
  });

  it('retries transient HTTP 503 responses and succeeds once upstream recovers', async () => {
    vi.useFakeTimers();
    const service = new CpscViolationsService();
    let attempts = 0;

    mockFetch.mockImplementation((url: string) => {
      if (url === VIOLATIONS_PAGE_URL) {
        attempts++;
        if (attempts <= 2) {
          return Promise.resolve(new Response('Service Unavailable', { status: 503 }));
        }
        return Promise.resolve(htmlResponse(makePageHtml()));
      }
      if (url === WORKBOOK_URL) {
        return Promise.resolve(xlsxResponse(SAMPLE_XLSX));
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const pending = service.getSnapshot(createMockContext());
    await vi.runAllTimersAsync();
    const snapshot = await pending;

    expect(attempts).toBe(3);
    expect(snapshot.violations).toHaveLength(44);
  });

  it('rejects disallowed hosts, disallowed redirects, and oversized workbook bodies without retrying', async () => {
    // 1. Disallowed host in HTML
    const badHostService = new CpscViolationsService();
    mockFetch.mockResolvedValueOnce(
      htmlResponse(makePageHtml('https://evil.example/CPSC-NOV.xlsx')),
    );
    await expect(badHostService.getSnapshot(createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: expect.objectContaining({ reason: 'upstream_error', retryable: false }),
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // 2. Redirect to disallowed host
    mockFetch.mockReset();
    const badRedirectService = new CpscViolationsService();
    mockFetch.mockResolvedValueOnce(htmlResponse(makePageHtml())).mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/redirected.xlsx' },
      }),
    );
    await expect(badRedirectService.getSnapshot(createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: expect.objectContaining({ reason: 'upstream_error', retryable: false }),
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // 3. Allowed same-domain HTTPS redirect succeeds
    mockFetch.mockReset();
    const goodRedirectService = new CpscViolationsService();
    const redirectedUrl = 'https://www.cpsc.gov/s3fs-public/redirected-nov.xlsx';
    mockFetch
      .mockResolvedValueOnce(htmlResponse(makePageHtml()))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: '/s3fs-public/redirected-nov.xlsx' },
        }),
      )
      .mockResolvedValueOnce(xlsxResponse(SAMPLE_XLSX));
    const redirectedSnap = await goodRedirectService.getSnapshot(createMockContext());
    expect(redirectedSnap.violations).toHaveLength(44);
    expect(mockFetch).toHaveBeenNthCalledWith(3, redirectedUrl, expect.anything());

    // 4. Oversized download via Content-Length header (> 16 MiB)
    mockFetch.mockReset();
    const bigHeaderService = new CpscViolationsService();
    mockFetch.mockResolvedValueOnce(htmlResponse(makePageHtml())).mockResolvedValueOnce(
      new Response(new Uint8Array(16), {
        status: 200,
        headers: { 'content-length': String(MAX_XLSX_BYTES + 1) },
      }),
    );
    await expect(bigHeaderService.getSnapshot(createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: expect.objectContaining({ reason: 'upstream_error', retryable: false }),
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // 5. Oversized download via streaming chunks (> 16 MiB) without Content-Length
    mockFetch.mockReset();
    const bigStreamService = new CpscViolationsService();
    let chunksSent = 0;
    let streamCancelled = false;
    const bigStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksSent < 50) {
          chunksSent++;
          controller.enqueue(new Uint8Array(1024 * 1024));
        } else {
          controller.close();
        }
      },
      cancel() {
        streamCancelled = true;
      },
    });
    mockFetch
      .mockResolvedValueOnce(htmlResponse(makePageHtml()))
      .mockResolvedValueOnce(new Response(bigStream, { status: 200 }));
    await expect(bigStreamService.getSnapshot(createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: expect.objectContaining({ reason: 'upstream_error', retryable: false }),
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(streamCancelled).toBe(true);
    expect(chunksSent).toBeLessThan(25);
  });

  it('coalesces concurrent callers onto one single-flight load and isolates individual caller aborts', async () => {
    const service = new CpscViolationsService();
    let releaseWorkbook!: () => void;
    const workbookGate = new Promise<void>((resolve) => {
      releaseWorkbook = resolve;
    });

    mockFetch.mockImplementation(async (url: string) => {
      if (url === VIOLATIONS_PAGE_URL) {
        return htmlResponse(makePageHtml());
      }
      if (url === WORKBOOK_URL) {
        await workbookGate;
        return xlsxResponse(SAMPLE_XLSX);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const ctxA = createMockContext({ signal: controllerA.signal });
    const ctxB = createMockContext({ signal: controllerB.signal });

    const promiseA = service.getSnapshot(ctxA);
    const promiseB = service.getSnapshot(ctxB);

    // Abort caller A mid-flight; caller A rejects immediately while the shared load keeps running.
    const abortReason = new DOMException('Caller A cancelled', 'AbortError');
    controllerA.abort(abortReason);
    await expect(promiseA).rejects.toBe(abortReason);

    // Release workbook -> caller B completes cleanly with only 2 total upstream calls.
    releaseWorkbook();
    const snapshotB = await promiseB;
    expect(snapshotB.violations).toHaveLength(44);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Already-aborted caller fails immediately without calling fetch.
    const preAborted = new AbortController();
    preAborted.abort(new DOMException('Already aborted', 'AbortError'));
    await expect(
      service.getSnapshot(createMockContext({ signal: preAborted.signal })),
    ).rejects.toThrow('Already aborted');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('aborts active in-flight refresh cleanly on shutdown() and supports singleton lifecycle', async () => {
    initCpscViolationsService();
    const service = getCpscViolationsService();

    let capturedSignal: AbortSignal | undefined;
    mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        capturedSignal?.addEventListener(
          'abort',
          () => reject(capturedSignal?.reason ?? new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
    });

    const pending = service.getSnapshot(createMockContext());
    // Yield a microtask so fetch() is invoked and capturedSignal is set.
    await Promise.resolve();
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    await shutdownCpscViolationsService();
    expect(capturedSignal?.aborted).toBe(true);
    await expect(pending).rejects.toThrow();

    // After shutdown, a subsequent call starts a fresh load cleanly.
    mockFetch.mockReset();
    mockFetch
      .mockResolvedValueOnce(htmlResponse(makePageHtml()))
      .mockResolvedValueOnce(xlsxResponse(SAMPLE_XLSX));
    const fresh = await service.getSnapshot(createMockContext());
    expect(fresh.violations).toHaveLength(44);
  });
});
