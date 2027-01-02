/**
 * @fileoverview Service for fetching and normalizing public consumer incident reports
 * from SaferProducts.gov via its 3-step session-cookie CSV export route, with bounded
 * per-query caching, shared call deadlines, and mixed-width CSV parsing.
 * @module services/cpsc-reports/cpsc-reports-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { parseCsvRows } from '@/services/cpsc-recall/csv-parser.js';
import { normalizeText } from '@/services/cpsc-recall/normalize-text.js';
import type { IncidentReport } from './types.js';

const BASE_URL = 'https://www.saferproducts.gov';

/**
 * Explicit non-`node` User-Agent required across all three steps: Akamai Edge WAF
 * returns HTTP 403 for Node's default `User-Agent: node` header.
 */
const USER_AGENT =
  'Mozilla/5.0 (compatible; cpsc-recalls-mcp-server; +https://github.com/cyanheads/cpsc-recalls-mcp-server)';

/** Per-step timeout, clamped to whatever remains of {@link DEADLINE_MS}. */
const PER_STEP_TIMEOUT_MS = 30_000;

/**
 * Shared budget for the full 3-step session chain plus retries, leaving headroom under
 * the MCP SDK's default 60 s request timeout.
 */
const DEADLINE_MS = 50_000;

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_BYTES = 32 * 1024 * 1024;
const CACHE_MAX_ENTRY_BYTES = 16 * 1024 * 1024;

const REPORT_COLUMN_COUNT = 40;
const RECALL_COLUMN_COUNT = 5;
const NO_MATCH_MARKER = 'did not match any documents';
const HTML_PAGE_PATTERN = /^\s*<(!DOCTYPE\s+html|html[\s>])/i;

/**
 * Column indices and expected header labels read from the 40-column SaferProducts.gov
 * incident-report CSV. Checked whenever a header row is present to catch upstream schema
 * drift before silently misaligning fields.
 */
const EXPECTED_HEADER_COLUMNS: ReadonlyArray<readonly [number, string]> = [
  [0, 'Report No.'],
  [1, 'Report Date'],
  [2, 'Sent to Manufacturer / Importer / Private Labeler'],
  [3, 'Publication Date'],
  [4, 'Category of Submitter'],
  [5, 'Product Description'],
  [6, 'Product Category'],
  [8, 'Product Type'],
  [10, 'Manufacturer / Importer / Private Labeler Name'],
  [11, 'Brand'],
  [12, 'Model Name or Number'],
  [14, 'UPC'],
  [21, 'Incident Description'],
  [26, '(Primary) Victim Severity'],
  [29, "(Primary) Victim's Age (years)"],
  [38, 'Company Comments'],
  [39, 'Associated Report Numbers'],
];

/** Matches any Unicode letter or number (ASCII in `classifyCodePoint` takes a range fast path). */
const ALNUM = /[\p{L}\p{N}]/u;

/** Fast-path test for any ASCII hyphen, Unicode dash, minus sign, or forward slash. */
const INTERNAL_SEPARATOR_CHAR = /[\p{Pd}−/]/u;

/** Non-ASCII Unicode dash or minus sign (`>= 0x80`; ASCII `-` and `/` handled directly). */
const UNICODE_SEP = /[\p{Pd}−]/u;

/** Classifies a Unicode code point: `1` = `[\p{L}\p{N}]`, `2` = `[\p{Pd}−/]`, `0` = other. */
function classifyCodePoint(cp: number): 0 | 1 | 2 {
  if (cp < 0x80) {
    if ((cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122)) return 1;
    if (cp === 45 || cp === 47) return 2;
    return 0;
  }
  const ch = String.fromCodePoint(cp);
  if (ALNUM.test(ch)) return 1;
  if (UNICODE_SEP.test(ch)) return 2;
  return 0;
}

/**
 * Replaces internal `[\p{Pd}−/]+` runs bounded on both sides by `[\p{L}\p{N}]` with one
 * space whenever at least one adjacent alphanumeric segment has at least two characters.
 * Leaves 1-char/1-char pairs (`A/C`, `N/A`, `1/2`), leading/trailing separators (`-foo`,
 * `foo/`), and separator-only tokens (`-`, `/`, `---`) intact in one linear pass.
 */
function replaceInternalSeparators(text: string): string {
  if (!INTERNAL_SEPARATOR_CHAR.test(text)) return text;

  let prevAlnumEnd = -1;
  let prevAlnumCount = 0;
  let pendingSepStart = -1;
  let pendingSepEnd = -1;
  let lastCopied = 0;
  const parts: string[] = [];

  let i = 0;
  const len = text.length;
  while (i < len) {
    const start = i;
    const cp = text.codePointAt(i) as number;
    const kind = classifyCodePoint(cp);
    i += cp > 0xffff ? 2 : 1;

    if (kind === 1) {
      let cpCount = 1;
      while (i < len) {
        const nextCp = text.codePointAt(i) as number;
        if (classifyCodePoint(nextCp) !== 1) break;
        cpCount++;
        i += nextCp > 0xffff ? 2 : 1;
      }
      if (pendingSepEnd === start && (prevAlnumCount >= 2 || cpCount >= 2)) {
        parts.push(text.slice(lastCopied, pendingSepStart), ' ');
        lastCopied = pendingSepEnd;
      }
      pendingSepStart = -1;
      pendingSepEnd = -1;
      prevAlnumEnd = i;
      prevAlnumCount = cpCount;
    } else if (kind === 2) {
      while (i < len) {
        const nextCp = text.codePointAt(i) as number;
        if (classifyCodePoint(nextCp) !== 2) break;
        i += nextCp > 0xffff ? 2 : 1;
      }
      if (prevAlnumEnd === start) {
        pendingSepStart = start;
        pendingSepEnd = i;
      } else {
        pendingSepStart = -1;
        pendingSepEnd = -1;
      }
    } else {
      pendingSepStart = -1;
      pendingSepEnd = -1;
      prevAlnumEnd = -1;
      prevAlnumCount = 0;
    }
  }

  if (lastCopied === 0) return text;
  parts.push(text.slice(lastCopied));
  return parts.join('');
}

/**
 * Normalizes a query for the upstream search parameter without altering letter case:
 * 1. Trims and collapses internal whitespace runs to single spaces.
 * 2. Replaces internal dash/slash runs (`[\p{Pd}−/]+`) bounded by alphanumeric characters
 *    with one space when at least one adjacent alphanumeric segment has ≥ 2 characters
 *    (SaferProducts.gov treats dash/slash-joined words as OR clauses, whereas space-separated
 *    words require AND; keeping 1-char/1-char pairs avoids zero-match cliffs like `A C`).
 * 3. Rewrites standalone `&` tokens to `and` when accompanied by at least one alphanumeric
 *    token (SaferProducts.gov returns 0 matches for standalone `&`, while embedded forms
 *    such as `AT&T` match natively).
 */
export function toSearchTerm(query: string): string {
  const collapsed = query.trim().replace(/\s+/g, ' ');
  if (!collapsed) return '';
  const separated = replaceInternalSeparators(collapsed);
  const tokens = separated.split(' ');
  if (!tokens.includes('&') || !tokens.some((token) => ALNUM.test(token))) {
    return separated;
  }
  return tokens.map((token) => (token === '&' ? 'and' : token)).join(' ');
}

/**
 * Normalizes a query into the cache lookup key, sharing entries across case, whitespace,
 * dash/slash, and `&`/`and` variants.
 */
export function toCacheKey(query: string): string {
  return toSearchTerm(query).toLowerCase();
}

/**
 * Extracts the `.AspNetCore.Session=...` cookie pair from Step 1 response headers.
 * Uses `headers.getSetCookie()` where available and falls back to `headers.get('set-cookie')`
 * for minimal test stubs.
 */
function extractSessionCookie(headers: Headers): string | undefined {
  let candidates = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  if (candidates.length === 0) {
    const single = headers.get('set-cookie');
    if (single) candidates = [single];
  }

  for (const header of candidates) {
    const match = /(?:^|,\s*|\s)(\.AspNetCore\.Session=[^;,\s]+)/.exec(header);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

/** Parses a `Retry-After` header (delta-seconds or HTTP-date) into whole seconds. */
function parseRetryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return undefined;
  return Math.max(0, Math.ceil((targetMs - Date.now()) / 1000));
}

/** Decodes HTML entities and trims surrounding whitespace on a CSV text cell. */
function cleanText(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  return trimmed.length === 0 ? '' : normalizeText(trimmed).trim();
}

/** Returns normalized non-empty text, or `undefined` when blank. */
function optionalText(raw: string | undefined): string | undefined {
  const cleaned = cleanText(raw);
  return cleaned.length > 0 ? cleaned : undefined;
}

/** Validates calendar coordinates and formats them as ISO `YYYY-MM-DD`. */
function formatCalendarDate(year: number, month: number, day: number): string | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Converts a SaferProducts.gov date cell (`M/D/YYYY `, often with a trailing space) or
 * ISO `YYYY-MM-DD` cell into strict ISO `YYYY-MM-DD`, returning `undefined` when blank
 * or invalid.
 */
function parseCpscDate(raw: string | undefined): string | undefined {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return undefined;

  const usMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(trimmed);
  if (usMatch) {
    return formatCalendarDate(Number(usMatch[3]), Number(usMatch[1]), Number(usMatch[2]));
  }

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (isoMatch) {
    return formatCalendarDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  }

  return undefined;
}

/** Maps SaferProducts.gov victim age (`"-1"` sentinel for infants) to display text. */
function parseVictimAge(raw: string | undefined): string | undefined {
  const cleaned = cleanText(raw);
  if (!cleaned) return undefined;
  return cleaned === '-1' ? 'Under 1 year' : cleaned;
}

function compareStringsDesc(a: string, b: string): number {
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

/** Orders reports newest-first by `publication_date`, then `report_date`, then `report_number`. */
function compareReportsNewestFirst(a: IncidentReport, b: IncidentReport): number {
  return (
    compareStringsDesc(a.publication_date, b.publication_date) ||
    compareStringsDesc(a.report_date, b.report_date) ||
    compareStringsDesc(a.report_number, b.report_number)
  );
}

/** True when a row looks like a SaferProducts incident-report CSV header row. */
function isReportHeaderCandidate(row: readonly string[]): boolean {
  return (
    row[0]?.trim() === 'Report No.' ||
    row[1]?.trim() === 'Report Date' ||
    row[3]?.trim() === 'Publication Date'
  );
}

/** Validates that a detected report header matches the expected 40-column layout. */
function assertReportHeaderMatches(row: readonly string[]): void {
  if (row.length !== REPORT_COLUMN_COUNT) {
    throw serviceUnavailable(
      `SaferProducts.gov CSV export header layout changed unexpectedly (expected ${REPORT_COLUMN_COUNT} columns, got ${row.length}).`,
      { reason: 'upstream_error', retryable: false },
    );
  }
  for (const [index, expected] of EXPECTED_HEADER_COLUMNS) {
    const actual = row[index]?.trim();
    if (actual !== expected) {
      throw serviceUnavailable(
        `SaferProducts.gov CSV export header layout changed at column ${index} (expected "${expected}", got "${actual ?? ''}").`,
        { reason: 'upstream_error', retryable: false },
      );
    }
  }
}

/** True when a row is the 5-column SaferProducts recall header (`Title,Date,Summary,Recall Number,Recall URL`). */
function isRecallHeaderRow(row: readonly string[]): boolean {
  return (
    row.length === RECALL_COLUMN_COUNT &&
    row[0]?.trim() === 'Title' &&
    row[3]?.trim() === 'Recall Number'
  );
}

/**
 * Parses a SaferProducts.gov mixed-width CSV export into normalized, newest-first
 * {@link IncidentReport} records.
 *
 * Handles both standard headered exports (`Disclaimer:` + 40-column header + 40-column
 * reports) and recall-first exports (`Disclaimer:` + 5-column recall header + interleaved
 * 5-column recalls and headerless 40-column reports). Validates column layout whenever a
 * report header row is present and drops all excluded PII columns.
 *
 * @throws {McpError} `ServiceUnavailable` (`reason: 'upstream_error'`) — `retryable: false`
 *   on drifted header columns and `retryable: true` on transient HTML error pages or
 *   unrecognized bodies.
 */
export function parseReportsCsv(rawCsv: string): IncidentReport[] {
  if (HTML_PAGE_PATTERN.test(rawCsv)) {
    throw serviceUnavailable(
      'SaferProducts.gov returned an HTML page instead of CSV export data.',
      { reason: 'upstream_error', retryable: true },
    );
  }

  let text = rawCsv.charCodeAt(0) === 0xfeff ? rawCsv.slice(1) : rawCsv;
  let sawDisclaimer = false;
  if (text.startsWith('Disclaimer:')) {
    sawDisclaimer = true;
    const nlIndex = text.search(/\r\n|\n|\r/);
    if (nlIndex === -1) {
      text = '';
    } else {
      const step =
        text.charCodeAt(nlIndex) === 0x0d && text.charCodeAt(nlIndex + 1) === 0x0a ? 2 : 1;
      text = text.slice(nlIndex + step);
    }
  }

  const rows = parseCsvRows(text);
  const reports: IncidentReport[] = [];
  let sawKnownHeader = false;

  for (const row of rows) {
    if (row.length === 1 && row[0]?.trim() === '') continue;

    if (isReportHeaderCandidate(row)) {
      assertReportHeaderMatches(row);
      sawKnownHeader = true;
      continue;
    }

    if (isRecallHeaderRow(row)) {
      sawKnownHeader = true;
      continue;
    }

    if (row.length !== REPORT_COLUMN_COUNT) continue;

    const report_number = cleanText(row[0]);
    if (!report_number) continue;

    const report_date = parseCpscDate(row[1]) ?? (row[1] ?? '').trim();
    const sent_to_manufacturer_date = parseCpscDate(row[2]);
    const publication_date = parseCpscDate(row[3]) ?? (row[3] ?? '').trim();
    const submitter_category = cleanText(row[4]);
    const product_description = cleanText(row[5]);
    const product_category = cleanText(row[6]);
    const product_type = cleanText(row[8]);
    const manufacturer = optionalText(row[10]);
    const brand = optionalText(row[11]);
    const model = optionalText(row[12]);
    const upc = optionalText(row[14]);
    const incident_description = cleanText(row[21]);
    const severity = cleanText(row[26]) || 'Unspecified';
    const victim_age = parseVictimAge(row[29]);
    const company_comments = optionalText(row[38]);
    const associated_report_numbers = optionalText(row[39]);

    reports.push({
      report_number,
      report_date,
      ...(sent_to_manufacturer_date ? { sent_to_manufacturer_date } : {}),
      publication_date,
      submitter_category,
      product_description,
      product_category,
      product_type,
      ...(manufacturer ? { manufacturer } : {}),
      ...(brand ? { brand } : {}),
      ...(model ? { model } : {}),
      ...(upc ? { upc } : {}),
      incident_description,
      severity,
      ...(victim_age ? { victim_age } : {}),
      ...(company_comments ? { company_comments } : {}),
      ...(associated_report_numbers ? { associated_report_numbers } : {}),
    });
  }

  if (!sawDisclaimer && !sawKnownHeader && reports.length === 0) {
    throw serviceUnavailable('SaferProducts.gov returned an unexpected CSV export format.', {
      reason: 'upstream_error',
      retryable: true,
    });
  }

  reports.sort(compareReportsNewestFirst);
  return reports;
}

/**
 * Executes one HTTP step of the SaferProducts.gov 3-step export chain under a per-step
 * timeout clamped to `deadlineAt`, preserving caller cancellation and classifying 403
 * vs transient failures.
 */
async function fetchStep(
  url: string,
  init: RequestInit,
  loadSignal: AbortSignal,
  attemptSignal: AbortSignal,
  deadlineAt: number,
  stepName: string,
  options: { expectedStatus: number; readBody: boolean },
): Promise<{ response: Response; text: string }> {
  if (loadSignal.aborted) throw loadSignal.reason;
  if (attemptSignal.aborted) throw attemptSignal.reason;

  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) {
    throw serviceUnavailable(`SaferProducts.gov ${stepName} timed out.`, {
      reason: 'upstream_error',
      retryable: true,
    });
  }

  const stepTimeoutMs = Math.min(PER_STEP_TIMEOUT_MS, remainingMs);
  const stepController = new AbortController();
  const timeoutReason = new DOMException(
    `SaferProducts.gov ${stepName} timed out after ${stepTimeoutMs}ms.`,
    'TimeoutError',
  );
  const timer = setTimeout(() => stepController.abort(timeoutReason), stepTimeoutMs);
  const signal = AbortSignal.any([attemptSignal, stepController.signal]);

  try {
    const response = await fetch(url, { ...init, signal });

    if (response.status === 403) {
      await response.body?.cancel().catch(() => {});
      throw serviceUnavailable(`SaferProducts.gov blocked the ${stepName} request (HTTP 403).`, {
        reason: 'upstream_blocked',
        retryable: false,
        status: 403,
      });
    }

    if (response.status !== options.expectedStatus) {
      await response.body?.cancel().catch(() => {});
      const retryAfter = parseRetryAfterSeconds(response.headers.get('retry-after'));
      const retryable =
        response.status === 408 || response.status === 429 || response.status >= 500;
      throw serviceUnavailable(
        `SaferProducts.gov ${stepName} returned HTTP ${response.status} instead of ${options.expectedStatus}.`,
        {
          reason: 'upstream_error',
          retryable,
          status: response.status,
          ...(retryAfter !== undefined ? { retryAfter } : {}),
        },
      );
    }

    if (!options.readBody) {
      await response.body?.cancel().catch(() => {});
      return { response, text: '' };
    }

    const text = await response.text();
    return { response, text };
  } catch (err) {
    if (loadSignal.aborted || attemptSignal.aborted) throw err;
    if (err instanceof McpError) throw err;
    if (stepController.signal.aborted) {
      throw serviceUnavailable(
        `SaferProducts.gov ${stepName} timed out after ${stepTimeoutMs}ms.`,
        { reason: 'upstream_error', retryable: true },
        { cause: err },
      );
    }
    throw serviceUnavailable(
      `SaferProducts.gov ${stepName} request failed.`,
      { reason: 'upstream_error', retryable: true },
      { cause: err },
    );
  } finally {
    clearTimeout(timer);
  }
}

export class CpscReportsService {
  private readonly cache = new BoundedCache<IncidentReport[]>({
    name: 'cpsc-reports',
    ttlMs: CACHE_TTL_MS,
    maxBytes: CACHE_MAX_BYTES,
    maxEntryBytes: CACHE_MAX_ENTRY_BYTES,
  });

  /**
   * Searches SaferProducts.gov public incident reports for `query`, returning all
   * matching reports sorted newest-first by publication date.
   *
   * Results are cached per normalized query in a bounded in-process cache so paging and
   * local re-filtering avoid repeating the 3-step upstream session chain. Concurrent
   * callers share one in-flight load via `loadSignal` so one caller's abort never cancels
   * another caller's wait.
   */
  search(query: string, ctx: Context): Promise<readonly IncidentReport[]> {
    const searchTerm = toSearchTerm(query);
    const cacheKey = searchTerm.toLowerCase();

    return this.cache.getOrLoad(
      cacheKey,
      (loadSignal) => this.fetchReportsWithRetry(searchTerm, loadSignal, ctx),
      { signal: ctx.signal },
    );
  }

  /** Runs the full 3-step export chain + CSV parse inside one shared 50 s retry budget. */
  private async fetchReportsWithRetry(
    searchTerm: string,
    loadSignal: AbortSignal,
    ctx: Context,
  ): Promise<IncidentReport[]> {
    try {
      return await withRetry(
        async ({ signal: attemptSignal, remainingMs }) => {
          const deadlineAt = Date.now() + Math.min(DEADLINE_MS, remainingMs);

          // Step 1: establish the ASP.NET Core search session via manual redirect.
          const step1Url = `${BASE_URL}/PublicSearch?Term=${encodeURIComponent(searchTerm)}&handler=TermClick`;
          const step1 = await fetchStep(
            step1Url,
            {
              method: 'GET',
              redirect: 'manual',
              headers: { 'User-Agent': USER_AGENT },
            },
            loadSignal,
            attemptSignal,
            deadlineAt,
            'search initialization',
            { expectedStatus: 302, readBody: false },
          );

          const sessionCookie = extractSessionCookie(step1.response.headers);
          if (!sessionCookie) {
            throw serviceUnavailable('SaferProducts.gov did not return a session cookie.', {
              reason: 'upstream_error',
              retryable: true,
            });
          }

          // Step 2: load /PublicSearch/Result (mandatory to populate session state and detect 0-match).
          const step2 = await fetchStep(
            `${BASE_URL}/PublicSearch/Result`,
            {
              method: 'GET',
              headers: {
                'User-Agent': USER_AGENT,
                Cookie: sessionCookie,
              },
            },
            loadSignal,
            attemptSignal,
            deadlineAt,
            'search results page',
            { expectedStatus: 200, readBody: true },
          );

          if (step2.text.toLowerCase().includes(NO_MATCH_MARKER)) {
            return [];
          }

          // Step 3: export the session's matching rows as mixed-width CSV.
          const step3 = await fetchStep(
            `${BASE_URL}/PublicSearch/Result?target=csv&handler=export`,
            {
              method: 'GET',
              headers: {
                'User-Agent': USER_AGENT,
                Cookie: sessionCookie,
              },
            },
            loadSignal,
            attemptSignal,
            deadlineAt,
            'CSV export',
            { expectedStatus: 200, readBody: true },
          );

          return parseReportsCsv(step3.text);
        },
        {
          operation: 'SaferProducts incident reports search',
          context: ctx,
          baseDelayMs: 500,
          signal: loadSignal,
          deadlineMs: DEADLINE_MS,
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
      const message = err instanceof Error ? err.message : 'SaferProducts.gov request failed.';
      throw serviceUnavailable(
        message,
        { reason: 'upstream_error', retryable: true },
        { cause: err },
      );
    }
  }
}

// --- Init/accessor pattern ---

let _service: CpscReportsService | undefined;

export function initCpscReportsService(): void {
  _service = new CpscReportsService();
}

export function getCpscReportsService(): CpscReportsService {
  if (!_service) {
    throw new Error(
      'CpscReportsService not initialized — call initCpscReportsService() in setup()',
    );
  }
  return _service;
}
