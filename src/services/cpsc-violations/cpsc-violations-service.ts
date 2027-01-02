/**
 * @fileoverview Lazy conditional loader for CPSC Notices of Violation (`.xlsx`) linked
 * from `https://www.cpsc.gov/Recalls/violations`, with two-stage HTTP 304 revalidation,
 * strict HTTPS host validation, bounded memory caching, and service-owned single-flight
 * refresh teardown.
 * @module services/cpsc-violations/cpsc-violations-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { config } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import {
  BoundedCache,
  fetchWithTimeout,
  logger,
  requestContextService,
  runtimeCaps,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import type { ViolationsSnapshot } from './types.js';
import { MAX_XLSX_BYTES, parseViolationsXlsx } from './xlsx-parser.js';

/** Official CPSC Notices of Violation landing page hosting the current `.xlsx` link. */
export const VIOLATIONS_PAGE_URL = 'https://www.cpsc.gov/Recalls/violations';

/** Allowed hostnames for downloaded CPSC `.xlsx` workbooks (HTTPS only). */
export const ALLOWED_WORKBOOK_HOSTS: ReadonlySet<string> = new Set(['cpsc.gov', 'www.cpsc.gov']);

/** Freshness window before a cached violations snapshot revalidates conditionally (24 h). */
export const FRESHNESS_TTL_MS = 24 * 60 * 60 * 1000;

/** Eviction ceiling for `BoundedCache` — retains stale snapshots for conditional 304 headers (7 d). */
const EVICTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MAX_BYTES = 48 * 1024 * 1024;
const CACHE_KEY = 'violations';

const PER_ATTEMPT_TIMEOUT_MS = 30_000;
/** Shared retry budget leaving headroom under the MCP SDK's 60 s request timeout. */
const FETCH_DEADLINE_MS = 50_000;
const RETRY_BASE_DELAY_MS = 500;
const MAX_REDIRECT_HOPS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const EXPECTED_CONDITIONAL_STATUSES = [301, 302, 303, 304, 307, 308];
const CAPTURED_ERROR_HEADERS = ['etag', 'last-modified', 'location'];

const UPDATED_DATE_PATTERN = /updated ([A-Za-z]+) (\d{1,2}), ?(\d{4})/i;

/** Prototype-safe English month map for deterministic `"Updated Month D, YYYY"` parsing. */
const MONTHS_BY_NAME = new Map<string, number>([
  ['january', 1],
  ['february', 2],
  ['march', 3],
  ['april', 4],
  ['may', 5],
  ['june', 6],
  ['july', 7],
  ['august', 8],
  ['september', 9],
  ['october', 10],
  ['november', 11],
  ['december', 12],
]);

const HTML_NAMED_ENTITIES = new Map<string, string>([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
]);

/** Optional configuration overrides for {@link CpscViolationsService}. */
export interface CpscViolationsServiceOptions {
  /** Override freshness TTL before conditional revalidation (defaults to 24 h). */
  freshnessTtlMs?: number;
  /** Override the violations landing page URL (defaults to {@link VIOLATIONS_PAGE_URL}). */
  pageUrl?: string;
}

/** Parsed workbook link and optional posted update date from the CPSC violations HTML page. */
export interface ViolationsPageLink {
  readonly sourceUpdated?: string;
  readonly workbookUrl: string;
}

interface CachedViolationsEntry {
  readonly pageEtag?: string;
  readonly pageLastModified?: string;
  readonly refreshedAt: number;
  readonly snapshot: ViolationsSnapshot;
  readonly workbookEtag?: string;
  readonly workbookLastModified?: string;
}

interface InFlightLoad {
  readonly controller: AbortController;
  readonly promise: Promise<ViolationsSnapshot>;
}

type ConditionalFetchOutcome =
  | {
      readonly etag?: string;
      readonly lastModified?: string;
      readonly status: 304;
    }
  | {
      readonly etag?: string;
      readonly lastModified?: string;
      readonly response: Response;
      readonly status: 200;
    };

/**
 * Explicit non-default `User-Agent` required by `www.cpsc.gov`: Akamai Edge WAF answers
 * Node's default client with HTTP 403. Sourced lazily from package metadata so it never
 * triggers startup I/O or falls behind version bumps.
 */
function buildUserAgent(): string {
  const version = config.mcpServerVersion || '0.0.0';
  return `cpsc-recalls-mcp-server/${version} (+https://github.com/cyanheads/cpsc-recalls-mcp-server)`;
}

/** True when `code` is ASCII whitespace. */
function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a;
}

/** Decodes basic HTML/XML entities linearly without backtracking. */
function decodeHtmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;

  const len = raw.length;
  let out = '';
  let last = 0;
  let pos = 0;

  while (pos < len) {
    const amp = raw.indexOf('&', pos);
    if (amp === -1) break;

    const limit = Math.min(len, amp + 12);
    let semi = -1;
    for (let j = amp + 1; j < limit; j++) {
      const code = raw.charCodeAt(j);
      if (code === 0x3b /* ; */) {
        semi = j;
        break;
      }
      if (code === 0x26 /* & */ || code === 0x3c /* < */) break;
    }
    if (semi === -1) {
      pos = amp + 1;
      continue;
    }

    const body = raw.slice(amp + 1, semi);
    let decoded: string | undefined;
    if (body.charCodeAt(0) === 0x23 /* # */) {
      const isHex = body.charCodeAt(1) === 0x78 || body.charCodeAt(1) === 0x58;
      const digits = isHex ? body.slice(2) : body.slice(1);
      if (digits.length > 0 && (isHex ? /^[0-9a-fA-F]+$/ : /^\d+$/).test(digits)) {
        const cp = Number.parseInt(digits, isHex ? 16 : 10);
        if (cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
          decoded = String.fromCodePoint(cp);
        }
      }
    } else {
      decoded = HTML_NAMED_ENTITIES.get(body.toLowerCase());
    }

    if (decoded !== undefined) {
      out += raw.slice(last, amp) + decoded;
      last = semi + 1;
      pos = semi + 1;
    } else {
      pos = amp + 1;
    }
  }

  return last === 0 ? raw : out + raw.slice(last);
}

/** Strips HTML tags from a short fragment in one linear scan and decodes entities. */
function stripHtmlTags(raw: string): string {
  let out = '';
  let pos = 0;
  const len = raw.length;
  while (pos < len) {
    const lt = raw.indexOf('<', pos);
    if (lt === -1) {
      out += raw.slice(pos);
      break;
    }
    if (lt > pos) out += raw.slice(pos, lt);
    const gt = raw.indexOf('>', lt + 1);
    if (gt === -1) break;
    pos = gt + 1;
  }
  return decodeHtmlEntities(out).replace(/\s+/g, ' ').trim();
}

/** Reads the `href` attribute from an `<a ...>` opening tag slice linearly (case-insensitive). */
function readHrefAttribute(tagAttrs: string): string | undefined {
  const len = tagAttrs.length;
  let i = 0;

  while (i < len) {
    while (
      i < len &&
      (isAsciiWhitespace(tagAttrs.charCodeAt(i)) || tagAttrs.charCodeAt(i) === 0x2f)
    ) {
      i++;
    }
    if (i >= len) break;

    const nameStart = i;
    while (i < len) {
      const code = tagAttrs.charCodeAt(i);
      if (code === 0x3d /* = */ || isAsciiWhitespace(code) || code === 0x2f) break;
      i++;
    }
    const name = tagAttrs.slice(nameStart, i).toLowerCase();

    while (i < len && isAsciiWhitespace(tagAttrs.charCodeAt(i))) i++;
    if (i >= len || tagAttrs.charCodeAt(i) !== 0x3d /* = */) continue;
    i++;
    while (i < len && isAsciiWhitespace(tagAttrs.charCodeAt(i))) i++;
    if (i >= len) break;

    const quote = tagAttrs.charCodeAt(i);
    let valStart: number;
    let valEnd: number;
    if (quote === 0x22 /* " */ || quote === 0x27 /* ' */) {
      valStart = i + 1;
      const close = tagAttrs.indexOf(quote === 0x22 ? '"' : "'", valStart);
      if (close === -1) break;
      valEnd = close;
      i = close + 1;
    } else {
      valStart = i;
      while (i < len && !isAsciiWhitespace(tagAttrs.charCodeAt(i))) i++;
      valEnd = i;
    }

    if (name === 'href') {
      return decodeHtmlEntities(tagAttrs.slice(valStart, valEnd)).trim();
    }
  }

  return undefined;
}

/** Parses `"Updated Month D, YYYY"` into strict UTC ISO `"YYYY-MM-DD"`, or `undefined`. */
function parsePostedUpdateDate(text: string): string | undefined {
  const match = UPDATED_DATE_PATTERN.exec(text);
  if (!match?.[1] || !match[2] || !match[3]) return undefined;
  const month = MONTHS_BY_NAME.get(match[1].toLowerCase());
  if (month === undefined) return undefined;
  const day = Number(match[2]);
  const year = Number(match[3]);
  if (year < 1900 || year > 9999 || day < 1 || day > 31) return undefined;
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return undefined;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Resolves `rawUrl` against `baseUrl` and asserts it uses `https:` on an allowed CPSC
 * host (`cpsc.gov` or `www.cpsc.gov`) with no credentials or custom port.
 */
function assertAllowedCpscUrl(rawUrl: string, baseUrl: string, label: string): string {
  const parsed = URL.parse(rawUrl, baseUrl);
  if (!parsed) {
    throw serviceUnavailable(`CPSC violations ${label} URL could not be parsed.`, {
      reason: 'upstream_error',
      retryable: false,
    });
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    !ALLOWED_WORKBOOK_HOSTS.has(host) ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== ''
  ) {
    throw serviceUnavailable(
      `CPSC violations ${label} URL points to a disallowed origin (${parsed.protocol}//${host || 'unknown'}).`,
      { reason: 'upstream_error', retryable: false },
    );
  }
  return parsed.href;
}

/** Finds the next ASCII case-insensitive `</a>` closing tag starting at `from`, or `-1`. */
function findAnchorClose(html: string, from: number): number {
  const len = html.length;
  let pos = from;
  while (pos < len) {
    const lt = html.indexOf('</', pos);
    if (lt === -1 || lt + 3 >= len) return -1;
    const ch = html.charCodeAt(lt + 2);
    if (ch === 0x61 || ch === 0x41) {
      let i = lt + 3;
      while (i < len && isAsciiWhitespace(html.charCodeAt(i))) i++;
      if (i < len && html.charCodeAt(i) === 0x3e) return lt;
    }
    pos = lt + 2;
  }
  return -1;
}

/**
 * Extracts and validates the `.xlsx` download link and optional posted update date
 * (`"Updated Month D, YYYY"` → `"YYYY-MM-DD"`) from the CPSC violations landing page HTML.
 *
 * Resolves relative hrefs against `baseUrl` and fails non-retryably when no `.xlsx` link
 * is found or the resolved link targets a disallowed scheme or host.
 */
export function parseViolationsPage(
  html: string,
  baseUrl = VIOLATIONS_PAGE_URL,
): ViolationsPageLink {
  const len = html.length;
  let pos = 0;

  while (pos < len) {
    const lt = html.indexOf('<', pos);
    if (lt === -1 || lt + 2 >= len) break;

    const tagChar = html.charCodeAt(lt + 1);
    const afterA = lt + 2;
    if ((tagChar !== 0x61 && tagChar !== 0x41) || !isAsciiWhitespace(html.charCodeAt(afterA))) {
      pos = lt + 1;
      continue;
    }

    const tagEnd = html.indexOf('>', afterA);
    if (tagEnd === -1) break;
    pos = tagEnd + 1;

    const href = readHrefAttribute(html.slice(afterA, tagEnd));
    if (!href) continue;

    const resolved = URL.parse(href, baseUrl);
    if (!resolved?.pathname.toLowerCase().endsWith('.xlsx')) continue;

    const workbookUrl = assertAllowedCpscUrl(href, baseUrl, 'workbook');
    const closeA = findAnchorClose(html, tagEnd + 1);
    const closeEnd = closeA === -1 ? len : html.indexOf('>', closeA) + 1;
    const anchorText = stripHtmlTags(html.slice(tagEnd + 1, closeA === -1 ? len : closeA));
    const trailingText =
      closeA === -1 ? '' : stripHtmlTags(html.slice(closeEnd, Math.min(len, closeEnd + 200)));
    const sourceUpdated = parsePostedUpdateDate(anchorText) ?? parsePostedUpdateDate(trailingText);

    return {
      workbookUrl,
      ...(sourceUpdated !== undefined ? { sourceUpdated } : {}),
    };
  }

  throw serviceUnavailable('CPSC violations page did not contain an .xlsx workbook link.', {
    reason: 'upstream_error',
    retryable: false,
  });
}

/** Reads a `Response` body into a `Uint8Array` while enforcing `maxBytes` before unbounded buffering. */
async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLengthHeader = response.headers.get('content-length')?.trim();
  if (contentLengthHeader && /^\d+$/.test(contentLengthHeader)) {
    const declaredBytes = Number(contentLengthHeader);
    if (declaredBytes > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw serviceUnavailable(
        `CPSC violations workbook exceeds the ${maxBytes}-byte download limit (${declaredBytes} bytes).`,
        { reason: 'upstream_error', retryable: false },
      );
    }
  }

  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw serviceUnavailable(
        `CPSC violations workbook exceeds the ${maxBytes}-byte download limit (${ab.byteLength} bytes).`,
        { reason: 'upstream_error', retryable: false },
      );
    }
    return new Uint8Array(ab);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw serviceUnavailable(
          `CPSC violations workbook exceeds the ${maxBytes}-byte download limit.`,
          { reason: 'upstream_error', retryable: false },
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 1 && chunks[0]) return chunks[0];
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

/** Creates an abort error matching `signal.reason` when aborted. */
function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

/** Throws immediately when `signal` is already aborted. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReasonOf(signal);
}

/**
 * Awaits `promise` while racing caller cancellation (`signal`) independently of any
 * other callers awaiting the same in-flight load.
 */
function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  throwIfAborted(signal);
  if (!signal) return promise;

  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(abortReasonOf(signal));
    };

    signal.addEventListener('abort', onAbort, { once: true });

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Lazy conditional loader for CPSC Notices of Violation (`.xlsx`).
 *
 * Performs zero I/O at initialization. On the first call (or after the 24 h freshness
 * window), performs two-stage conditional revalidation (`If-None-Match` /
 * `If-Modified-Since`) across the CPSC violations landing page and its resolved `.xlsx`
 * link inside one 50 s retry budget and a service-owned single-flight `AbortController`.
 */
export class CpscViolationsService {
  private readonly cache = new BoundedCache<CachedViolationsEntry>({
    name: 'cpsc-violations',
    ttlMs: EVICTION_TTL_MS,
    maxBytes: CACHE_MAX_BYTES,
  });

  private inFlight: InFlightLoad | undefined;
  private readonly freshnessTtlMs: number;
  private readonly pageUrl: string;

  constructor(options: CpscViolationsServiceOptions = {}) {
    this.freshnessTtlMs = options.freshnessTtlMs ?? FRESHNESS_TTL_MS;
    this.pageUrl = options.pageUrl ?? VIOLATIONS_PAGE_URL;
  }

  /**
   * Returns the latest parsed {@link ViolationsSnapshot}.
   *
   * Fresh snapshots return immediately with 0 upstream requests; stale snapshots
   * revalidate conditionally (HTTP 304 reuses cached rows without re-downloading the
   * workbook); concurrent callers share one single-flight refresh while keeping
   * independent caller cancellation.
   */
  async getSnapshot(ctx: Context): Promise<ViolationsSnapshot> {
    throwIfAborted(ctx.signal);

    const cached = this.cache.get(CACHE_KEY);
    if (cached && Date.now() - cached.refreshedAt < this.freshnessTtlMs) {
      return cached.snapshot;
    }

    const load = this.getOrStartInFlight(cached, ctx);
    try {
      return await awaitWithSignal(load.promise, ctx.signal);
    } catch (err) {
      if (ctx.signal?.aborted && runtimeCaps.isWorkerLike) {
        load.controller.abort(abortReasonOf(ctx.signal));
      }
      throw err;
    }
  }

  /**
   * Aborts any active service-owned refresh controller and awaits settlement so server
   * teardown exits with zero floating promises or timers.
   */
  async shutdown(): Promise<void> {
    const active = this.inFlight;
    this.inFlight = undefined;
    if (!active) return;
    active.controller.abort(new DOMException('CpscViolationsService shut down.', 'AbortError'));
    await Promise.allSettled([active.promise]);
  }

  private getOrStartInFlight(
    cached: CachedViolationsEntry | undefined,
    ctx: Context,
  ): InFlightLoad {
    if (this.inFlight) return this.inFlight;

    const controller = new AbortController();
    const promise = this.refreshWithRetry(cached, controller.signal, ctx).finally(() => {
      if (this.inFlight?.controller === controller) {
        this.inFlight = undefined;
      }
    });

    // Prevent unhandledRejection if every caller aborts before the shared refresh fails.
    promise.catch((err: unknown) => {
      if (controller.signal.aborted) return;
      logger.warning(
        'CPSC violations refresh failed after caller detached',
        requestContextService.createRequestContext({
          operation: 'cpsc-violations-refresh',
          additionalContext: {
            error: err instanceof Error ? err.message : String(err),
          },
        }),
      );
    });

    const entry: InFlightLoad = { controller, promise };
    this.inFlight = entry;
    return entry;
  }

  /** Runs the two-stage conditional refresh under one 50 s retry budget. */
  private async refreshWithRetry(
    cached: CachedViolationsEntry | undefined,
    loadSignal: AbortSignal,
    ctx: Context,
  ): Promise<ViolationsSnapshot> {
    try {
      return await withRetry(
        async ({ signal: attemptSignal, remainingMs }) => {
          const deadlineAt = Date.now() + Math.min(FETCH_DEADLINE_MS, remainingMs);
          const userAgent = buildUserAgent();

          // Stage 1: Fetch violations landing page conditionally when cached.
          const pageResult = await this.fetchConditional(
            this.pageUrl,
            {
              userAgent,
              ...(cached?.pageEtag !== undefined ? { etag: cached.pageEtag } : {}),
              ...(cached?.pageLastModified !== undefined
                ? { lastModified: cached.pageLastModified }
                : {}),
            },
            attemptSignal,
            deadlineAt,
            ctx,
            'violations page',
          );

          if (pageResult.status === 304) {
            if (!cached) {
              throw serviceUnavailable(
                'CPSC violations page returned unexpected HTTP 304 without cache.',
                { reason: 'upstream_error', retryable: true },
              );
            }
            const refreshed: CachedViolationsEntry = {
              ...cached,
              ...(pageResult.etag !== undefined ? { pageEtag: pageResult.etag } : {}),
              ...(pageResult.lastModified !== undefined
                ? { pageLastModified: pageResult.lastModified }
                : {}),
              refreshedAt: Date.now(),
            };
            this.cache.set(CACHE_KEY, refreshed);
            return refreshed.snapshot;
          }

          const html = await pageResult.response.text();
          const pageLink = parseViolationsPage(html, this.pageUrl);
          const sameWorkbookUrl =
            cached !== undefined && pageLink.workbookUrl === cached.snapshot.sourceUrl;

          // Stage 2: Fetch workbook (conditionally when URL is unchanged and cached).
          const workbookResult = await this.fetchConditional(
            pageLink.workbookUrl,
            {
              userAgent,
              ...(sameWorkbookUrl && cached.workbookEtag !== undefined
                ? { etag: cached.workbookEtag }
                : {}),
              ...(sameWorkbookUrl && cached.workbookLastModified !== undefined
                ? { lastModified: cached.workbookLastModified }
                : {}),
            },
            attemptSignal,
            deadlineAt,
            ctx,
            'violations workbook',
          );

          if (workbookResult.status === 304) {
            if (!sameWorkbookUrl) {
              throw serviceUnavailable(
                'CPSC violations workbook returned unexpected HTTP 304 without matching cache.',
                { reason: 'upstream_error', retryable: true },
              );
            }
            const updatedSnapshot: ViolationsSnapshot = {
              violations: cached.snapshot.violations,
              dataThrough: cached.snapshot.dataThrough,
              sourceUrl: cached.snapshot.sourceUrl,
              ...(pageLink.sourceUpdated !== undefined
                ? { sourceUpdated: pageLink.sourceUpdated }
                : {}),
            };
            const refreshed: CachedViolationsEntry = {
              snapshot: updatedSnapshot,
              refreshedAt: Date.now(),
              ...(pageResult.etag !== undefined ? { pageEtag: pageResult.etag } : {}),
              ...(pageResult.lastModified !== undefined
                ? { pageLastModified: pageResult.lastModified }
                : {}),
              ...(workbookResult.etag !== undefined ? { workbookEtag: workbookResult.etag } : {}),
              ...(workbookResult.lastModified !== undefined
                ? { workbookLastModified: workbookResult.lastModified }
                : {}),
            };
            this.cache.set(CACHE_KEY, refreshed);
            return refreshed.snapshot;
          }

          const xlsxBytes = await readBoundedBytes(workbookResult.response, MAX_XLSX_BYTES);
          const parsed = parseViolationsXlsx(xlsxBytes);

          // Detach parsed strings from the temporary sheet XML buffers before caching.
          const snapshot: ViolationsSnapshot = {
            violations: structuredClone(parsed.violations),
            dataThrough: parsed.dataThrough,
            sourceUrl: pageLink.workbookUrl,
            ...(pageLink.sourceUpdated !== undefined
              ? { sourceUpdated: pageLink.sourceUpdated }
              : {}),
          };

          const entry: CachedViolationsEntry = {
            snapshot,
            refreshedAt: Date.now(),
            ...(pageResult.etag !== undefined ? { pageEtag: pageResult.etag } : {}),
            ...(pageResult.lastModified !== undefined
              ? { pageLastModified: pageResult.lastModified }
              : {}),
            ...(workbookResult.etag !== undefined ? { workbookEtag: workbookResult.etag } : {}),
            ...(workbookResult.lastModified !== undefined
              ? { workbookLastModified: workbookResult.lastModified }
              : {}),
          };
          this.cache.set(CACHE_KEY, entry);
          return snapshot;
        },
        {
          operation: 'CPSC violations workbook read',
          context: ctx,
          baseDelayMs: RETRY_BASE_DELAY_MS,
          signal: loadSignal,
          deadlineMs: FETCH_DEADLINE_MS,
        },
      );
    } catch (err) {
      if (loadSignal.aborted) throw err;
      if (
        err instanceof McpError &&
        err.code === JsonRpcErrorCode.ServiceUnavailable &&
        (err.data?.reason === 'upstream_blocked' || err.data?.reason === 'upstream_error')
      ) {
        throw err;
      }
      const message = err instanceof Error ? err.message : 'CPSC violations request failed.';
      const retryable = !(err instanceof McpError && err.data?.retryable === false);
      throw serviceUnavailable(message, { reason: 'upstream_error', retryable }, { cause: err });
    }
  }

  /**
   * Executes one conditional GET with explicit `User-Agent`, allowed-host redirect checking,
   * 304 handling, and 403 `upstream_blocked` classification.
   */
  private async fetchConditional(
    initialUrl: string,
    opts: {
      readonly etag?: string;
      readonly lastModified?: string;
      readonly userAgent: string;
    },
    attemptSignal: AbortSignal,
    deadlineAt: number,
    ctx: Context,
    label: string,
  ): Promise<ConditionalFetchOutcome> {
    let currentUrl = initialUrl;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      throwIfAborted(attemptSignal);
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        throw serviceUnavailable(`CPSC ${label} timed out.`, {
          reason: 'upstream_error',
          retryable: true,
        });
      }

      const headers: Record<string, string> = { 'User-Agent': opts.userAgent };
      if (opts.etag) headers['If-None-Match'] = opts.etag;
      if (opts.lastModified) headers['If-Modified-Since'] = opts.lastModified;

      let response: Response;
      try {
        response = await fetchWithTimeout(
          currentUrl,
          Math.min(PER_ATTEMPT_TIMEOUT_MS, remainingMs),
          ctx,
          {
            headers,
            redirect: 'manual',
            expectedStatuses: EXPECTED_CONDITIONAL_STATUSES,
            errorHeaders: CAPTURED_ERROR_HEADERS,
            signal: attemptSignal,
          },
        );
      } catch (err) {
        if (attemptSignal.aborted) throw err;

        if (err instanceof McpError) {
          const status = typeof err.data?.status === 'number' ? err.data.status : undefined;
          const errHeaders = err.data?.headers as Record<string, string> | undefined;

          if (status === 304) {
            const etag = errHeaders?.etag?.trim() || opts.etag;
            const lastModified = errHeaders?.['last-modified']?.trim() || opts.lastModified;
            return {
              status: 304,
              ...(etag !== undefined ? { etag } : {}),
              ...(lastModified !== undefined ? { lastModified } : {}),
            };
          }

          if (status !== undefined && REDIRECT_STATUSES.has(status)) {
            const location = errHeaders?.location?.trim();
            if (!location) {
              throw serviceUnavailable(
                `CPSC ${label} returned redirect HTTP ${status} without a Location header.`,
                { reason: 'upstream_error', retryable: false, status },
                { cause: err },
              );
            }
            if (hop >= MAX_REDIRECT_HOPS) {
              throw serviceUnavailable(
                `CPSC ${label} exceeded the ${MAX_REDIRECT_HOPS}-hop redirect limit.`,
                { reason: 'upstream_error', retryable: false, status },
                { cause: err },
              );
            }
            currentUrl = assertAllowedCpscUrl(location, currentUrl, `${label} redirect`);
            continue;
          }

          if (status === 403) {
            throw serviceUnavailable(
              `CPSC blocked the ${label} request (HTTP 403).`,
              { reason: 'upstream_blocked', retryable: false, status: 403 },
              { cause: err },
            );
          }

          if (
            status !== undefined &&
            status >= 400 &&
            status < 500 &&
            status !== 408 &&
            status !== 429
          ) {
            throw serviceUnavailable(
              `CPSC ${label} returned HTTP ${status}.`,
              { reason: 'upstream_error', retryable: false, status },
              { cause: err },
            );
          }
        }
        throw err;
      }

      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        throw serviceUnavailable(`CPSC ${label} returned HTTP ${response.status} instead of 200.`, {
          reason: 'upstream_error',
          retryable: true,
          status: response.status,
        });
      }

      const etag = response.headers.get('etag')?.trim() || undefined;
      const lastModified = response.headers.get('last-modified')?.trim() || undefined;
      return {
        status: 200,
        response,
        ...(etag !== undefined ? { etag } : {}),
        ...(lastModified !== undefined ? { lastModified } : {}),
      };
    }

    throw serviceUnavailable(
      `CPSC ${label} exceeded the ${MAX_REDIRECT_HOPS}-hop redirect limit.`,
      {
        reason: 'upstream_error',
        retryable: false,
      },
    );
  }
}

// --- Init/accessor/shutdown pattern ---

let _service: CpscViolationsService | undefined;

/** Initializes the singleton {@link CpscViolationsService} during server `setup()` with zero startup I/O. */
export function initCpscViolationsService(options?: CpscViolationsServiceOptions): void {
  _service = new CpscViolationsService(options);
}

/** Returns the initialized {@link CpscViolationsService} singleton. */
export function getCpscViolationsService(): CpscViolationsService {
  if (!_service) {
    throw new Error(
      'CpscViolationsService not initialized — call initCpscViolationsService() in setup()',
    );
  }
  return _service;
}

/** Aborts and awaits any active refresh controller on the singleton during server `teardown()`. */
export async function shutdownCpscViolationsService(): Promise<void> {
  if (!_service) return;
  await _service.shutdown();
}
