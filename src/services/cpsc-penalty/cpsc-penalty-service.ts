/**
 * @fileoverview Service for fetching, normalizing, deduplicating, sorting, and caching
 * CPSC civil and criminal enforcement penalties from saferproducts.gov.
 * @module services/cpsc-penalty/cpsc-penalty-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache, fetchWithTimeout, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { normalizeText } from '@/services/cpsc-recall/normalize-text.js';
import type { PenaltyProductCategory, PenaltyRecord, RawPenalty } from './types.js';

const PENALTY_URL = 'https://www.saferproducts.gov/RestWebServices/Penalty?format=json';
/** Per-attempt timeout; each attempt gets the lesser of this and what remains of `DEADLINE_MS`. */
const TIMEOUT_MS = 30_000;
/**
 * Total budget for one fetch's retries and backoffs. Leaves 10 s under the MCP SDK's
 * default 60 s request timeout so callers receive a classified error rather than a transport
 * timeout.
 */
const DEADLINE_MS = 50_000;
/** Upper bound on how much of an upstream error-row message is echoed in the thrown error. */
const ERROR_ROW_MESSAGE_LIMIT = 200;

/** BoundedCache policy: 15-minute TTL and 4 MiB ceiling for the full ~200 KB penalty list. */
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX_BYTES = 4 * 1024 * 1024;
const CACHE_KEY = 'all';

/** Error-row message CPSC sends for a transient data-source failure rather than a bad request. */
const PROVIDER_FAILURE = /underlying provider failed/i;
/** Matches CPSC's historical sentinel release URL (`https://www.cpsc.govNA`). */
const PLACEHOLDER_URL = /^https?:\/\/(?:www\.)?cpsc\.govNA$/i;
/** Matches ISO date prefixes (`YYYY-MM-DD`) on upstream `PenaltyDate` strings. */
const ISO_DATE_PREFIX = /^(\d{4}-\d{2}-\d{2})(?:$|T)/;
/** Matches CPSC dollar strings (`"$19,000,000.00"`) with optional fractional cents. */
const FINE_PATTERN = /^\$?\s*(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d+))?$/;
/** Sentinel date CPSC uses on undated historical penalty rows. */
const PLACEHOLDER_DATE = '1973-01-01';

/**
 * True when an upstream row lacks the identifying fields present on every genuine penalty
 * record (`Firm`, `PenaltyType`, `FiscalYear`). Matches CPSC's HTTP 200 error-row convention.
 */
function isPenaltyErrorRow(row: unknown): boolean {
  if (typeof row !== 'object' || row === null) return true;
  const r = row as Partial<RawPenalty>;
  return (
    typeof r.Firm !== 'string' ||
    r.Firm.trim().length === 0 ||
    typeof r.PenaltyType !== 'string' ||
    r.PenaltyType.trim().length === 0 ||
    typeof r.FiscalYear !== 'string' ||
    r.FiscalYear.trim().length === 0
  );
}

/** Extracts a bounded diagnostic message from an upstream error row when one is present. */
function extractErrorRowMessage(row: unknown): string | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const r = row as Record<string, unknown>;
  for (const key of ['ReleaseTitle', 'Title', 'Message'] as const) {
    const value = r[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim().slice(0, ERROR_ROW_MESSAGE_LIMIT);
    }
  }
  return undefined;
}

/** Parses an upstream `PenaltyDate` to `YYYY-MM-DD`, omitting the `1973-01-01` placeholder. */
function normalizePenaltyDate(rawDate: string | null | undefined): string | undefined {
  if (typeof rawDate !== 'string') return undefined;
  const match = ISO_DATE_PREFIX.exec(rawDate.trim());
  const date = match?.[1];
  if (!date || date === PLACEHOLDER_DATE) return undefined;
  return date;
}

/** Parses a CPSC dollar fine string to a finite USD number, or `null` when absent/unparseable. */
function parseFineUsd(rawFine: string | null | undefined): number | null {
  if (typeof rawFine !== 'string') return null;
  const trimmed = rawFine.trim();
  if (!trimmed) return null;
  const match = FINE_PATTERN.exec(trimmed);
  if (!match?.[1]) return null;
  const whole = match[1].replaceAll(',', '');
  const frac = match[2];
  const parsed = Number(frac !== undefined ? `${whole}.${frac}` : whole);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Validates and returns an `http(s)` release URL, omitting `https://www.cpsc.govNA` and bad URLs. */
function normalizeReleaseUrl(rawUrl: string | null | undefined): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || PLACEHOLDER_URL.test(trimmed)) return undefined;
  if (/[\\\p{Cc}]/u.test(trimmed)) return undefined;
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return undefined;
  return trimmed;
}

/** Normalizes `Act`, omitting empty values and CPSC's literal `"NULL"` placeholder. */
function normalizeStatute(rawAct: string | null | undefined): string | undefined {
  if (typeof rawAct !== 'string') return undefined;
  const cleaned = normalizeText(rawAct).trim();
  if (!cleaned || cleaned.toUpperCase() === 'NULL') return undefined;
  return cleaned;
}

/** Normalizes `ReleaseTitle`, omitting empty values and CPSC's literal `"NA"` placeholder. */
function normalizeReleaseTitle(rawTitle: string | null | undefined): string | undefined {
  if (typeof rawTitle !== 'string') return undefined;
  const cleaned = normalizeText(rawTitle).trim();
  if (!cleaned || cleaned === 'NA') return undefined;
  return cleaned;
}

function categoryKey(type: string, categoryId: string): string {
  return JSON.stringify([type, categoryId]);
}

/** Normalizes and deduplicates `ProductTypes` entries while preserving order. */
function normalizeProductCategories(
  rawTypes: RawPenalty['ProductTypes'],
): PenaltyProductCategory[] {
  if (!Array.isArray(rawTypes)) return [];
  const categories: PenaltyProductCategory[] = [];
  const seen = new Set<string>();
  for (const entry of rawTypes) {
    if (typeof entry !== 'object' || entry === null) continue;
    const type = typeof entry.Type === 'string' ? normalizeText(entry.Type).trim() : '';
    const category_id =
      typeof entry.CategoryID === 'string' ? normalizeText(entry.CategoryID).trim() : '';
    if (!type && !category_id) continue;
    const key = categoryKey(type, category_id);
    if (seen.has(key)) continue;
    seen.add(key);
    categories.push({ type, category_id });
  }
  return categories;
}

/** Converts one validated raw CPSC penalty row into a normalized {@link PenaltyRecord}. */
function normalizePenaltyRow(raw: RawPenalty): PenaltyRecord {
  const company = normalizeText(raw.Firm ?? '').trim();
  const penalty_type = normalizeText(raw.PenaltyType ?? '')
    .trim()
    .toLowerCase();
  const fiscal_year = normalizeText(raw.FiscalYear ?? '').trim();
  const penalty_date = normalizePenaltyDate(raw.PenaltyDate);
  const statute = normalizeStatute(raw.Act);
  const fine_usd = parseFineUsd(raw.Fine);
  const product_categories = normalizeProductCategories(raw.ProductTypes);
  const release_title = normalizeReleaseTitle(raw.ReleaseTitle);
  const release_url = normalizeReleaseUrl(raw.ReleaseURL);

  return {
    company,
    penalty_type,
    ...(penalty_date !== undefined && { penalty_date }),
    fiscal_year,
    ...(statute !== undefined && { statute }),
    fine_usd,
    product_categories,
    ...(release_title !== undefined && { release_title }),
    ...(release_url !== undefined && { release_url }),
  };
}

/** Deterministic case-insensitive ASCII/UTF-16 ascending comparison. */
function compareTextAsc(a: string, b: string): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al !== bl) return al < bl ? -1 : 1;
  if (a !== b) return a < b ? -1 : 1;
  return 0;
}

/** Compares fiscal-year strings descending (numeric when both are digits, lexicographic fallback). */
function compareFiscalYearDesc(a: string, b: string): number {
  if (a === b) return 0;
  const an = /^\d+$/.test(a) ? Number(a) : Number.NaN;
  const bn = /^\d+$/.test(b) ? Number(b) : Number.NaN;
  if (!Number.isNaN(an) && !Number.isNaN(bn) && an !== bn) return bn - an;
  return a > b ? -1 : 1;
}

/**
 * Sorts penalties newest-first: dated rows by `penalty_date` descending, then undated
 * rows by `fiscal_year` descending, with deterministic tie-breaks (`company` asc,
 * `penalty_type` asc, `fine_usd` desc, `fiscal_year` desc, `release_url` asc).
 */
function comparePenaltiesNewestFirst(a: PenaltyRecord, b: PenaltyRecord): number {
  const aDated = a.penalty_date !== undefined;
  const bDated = b.penalty_date !== undefined;
  if (aDated !== bDated) return aDated ? -1 : 1;

  if (a.penalty_date !== undefined && b.penalty_date !== undefined) {
    if (a.penalty_date !== b.penalty_date) {
      return a.penalty_date > b.penalty_date ? -1 : 1;
    }
  } else {
    const fy = compareFiscalYearDesc(a.fiscal_year, b.fiscal_year);
    if (fy !== 0) return fy;
  }

  const companyCmp = compareTextAsc(a.company, b.company);
  if (companyCmp !== 0) return companyCmp;

  const typeCmp = compareTextAsc(a.penalty_type, b.penalty_type);
  if (typeCmp !== 0) return typeCmp;

  if (a.fine_usd !== b.fine_usd) {
    if (a.fine_usd === null) return 1;
    if (b.fine_usd === null) return -1;
    return b.fine_usd - a.fine_usd;
  }

  const fyTie = compareFiscalYearDesc(a.fiscal_year, b.fiscal_year);
  if (fyTie !== 0) return fyTie;

  return compareTextAsc(a.release_url ?? '', b.release_url ?? '');
}

/**
 * Normalizes, deduplicates, and sorts raw CPSC penalty rows newest-first.
 *
 * Duplicate rows sharing `(Firm, PenaltyDate, FiscalYear, PenaltyType.toLowerCase(), Fine,
 * ReleaseURL)` are merged into a single record with their `ProductTypes` unioned in order
 * (e.g. collapsing CPSC's 7 duplicate June 2026 Daikin rows while keeping multi-company
 * settlements and civil+criminal pairs separate).
 */
export function normalizePenalties(rawRows: readonly RawPenalty[]): PenaltyRecord[] {
  const byKey = new Map<string, { record: PenaltyRecord; categoryKeys: Set<string> }>();

  for (const raw of rawRows) {
    const record = normalizePenaltyRow(raw);
    const dedupKey = JSON.stringify([
      record.company,
      record.penalty_date ?? '',
      record.fiscal_year,
      record.penalty_type,
      record.fine_usd,
      record.release_url ?? '',
    ]);

    const existing = byKey.get(dedupKey);
    if (!existing) {
      const categoryKeys = new Set(
        record.product_categories.map((c) => categoryKey(c.type, c.category_id)),
      );
      byKey.set(dedupKey, { record, categoryKeys });
      continue;
    }

    for (const category of record.product_categories) {
      const catKey = categoryKey(category.type, category.category_id);
      if (!existing.categoryKeys.has(catKey)) {
        existing.categoryKeys.add(catKey);
        existing.record.product_categories.push(category);
      }
    }
    if (existing.record.statute === undefined && record.statute !== undefined) {
      existing.record.statute = record.statute;
    }
    if (existing.record.release_title === undefined && record.release_title !== undefined) {
      existing.record.release_title = record.release_title;
    }
  }

  return Array.from(byKey.values(), (entry) => entry.record).sort(comparePenaltiesNewestFirst);
}

/** Fetches and caches CPSC civil and criminal enforcement penalties. */
export class CpscPenaltyService {
  private readonly cache = new BoundedCache<readonly PenaltyRecord[]>({
    name: 'cpsc-penalties',
    ttlMs: CACHE_TTL_MS,
    maxBytes: CACHE_MAX_BYTES,
  });

  /**
   * Returns all normalized, deduplicated penalties ordered newest-first.
   *
   * Shares a single in-flight upstream load across concurrent callers via `BoundedCache`
   * using the cache's loader signal so one caller's cancellation does not abort another's.
   */
  listPenalties(ctx: Context): Promise<readonly PenaltyRecord[]> {
    return this.cache.getOrLoad(CACHE_KEY, (loadSignal) => this.fetchPenalties(loadSignal, ctx), {
      signal: ctx.signal,
    });
  }

  /** Fetches the full penalty feed under one `DEADLINE_MS` budget and retry boundary. */
  private async fetchPenalties(loadSignal: AbortSignal, ctx: Context): Promise<PenaltyRecord[]> {
    const rawRows = await withRetry(
      async ({ signal, remainingMs }) => {
        const response = await fetchWithTimeout(
          PENALTY_URL,
          Math.min(TIMEOUT_MS, remainingMs),
          ctx,
          { signal },
        );
        const text = await response.text();
        // Some upstream error pages return HTTP 200 with HTML.
        if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
          throw serviceUnavailable(
            'CPSC penalty endpoint returned HTML instead of JSON — likely a transient service issue.',
          );
        }
        let data: unknown;
        try {
          data = JSON.parse(text);
        } catch {
          throw serviceUnavailable('CPSC penalty endpoint returned unparseable response.');
        }
        if (!Array.isArray(data)) {
          throw serviceUnavailable('CPSC penalty response was not a JSON array.');
        }
        const errorRow = data.find(isPenaltyErrorRow);
        if (errorRow !== undefined) {
          const upstreamMessage = extractErrorRowMessage(errorRow);
          if (upstreamMessage && PROVIDER_FAILURE.test(upstreamMessage)) {
            throw serviceUnavailable(`CPSC reported a temporary failure: ${upstreamMessage}`, {
              retryable: true,
            });
          }
          throw serviceUnavailable(
            upstreamMessage
              ? `CPSC rejected the request: ${upstreamMessage}`
              : 'CPSC rejected the request without saying why.',
            // Deterministic — repeating the same request produces the same error row.
            { retryable: false },
          );
        }
        return data as RawPenalty[];
      },
      {
        operation: 'CPSC penalties read',
        context: ctx,
        baseDelayMs: 500,
        signal: loadSignal,
        deadlineMs: DEADLINE_MS,
      },
    );

    return normalizePenalties(rawRows);
  }
}

// --- Init/accessor pattern ---

let _service: CpscPenaltyService | undefined;

/** Initializes the singleton {@link CpscPenaltyService} during server `setup()`. */
export function initCpscPenaltyService(): void {
  _service = new CpscPenaltyService();
}

/** Returns the initialized {@link CpscPenaltyService} singleton. */
export function getCpscPenaltyService(): CpscPenaltyService {
  if (!_service) {
    throw new Error(
      'CpscPenaltyService not initialized — call initCpscPenaltyService() in setup()',
    );
  }
  return _service;
}
