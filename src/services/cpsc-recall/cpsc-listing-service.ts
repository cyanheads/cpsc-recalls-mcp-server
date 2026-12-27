/**
 * @fileoverview Shared conditional CPSC CSV listing service providing missing recalls
 * (absent from the primary Recall API), stop-use product safety warnings, and
 * warning-to-recall cross-links with If-Modified-Since 304 revalidation and bounded
 * service-owned single-flight refresh lifecycle.
 * @module services/cpsc-recall/cpsc-listing-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import {
  BoundedCache,
  fetchWithTimeout,
  logger,
  requestContextService,
  runtimeCaps,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { deriveCpscNoticeUrl } from '@/mcp-server/tools/recall-notice.js';
import { type CpscRecallService, getCpscRecallService } from './cpsc-recall-service.js';
import { buildColumnIndex, parseCsvRows } from './csv-parser.js';
import { normalizeText } from './normalize-text.js';
import { REMEDY_OPTIONS } from './remedy-options.js';
import type { RawProduct, RawRecall } from './types.js';

/** Official CPSC recall CSV listing endpoint. */
export const RECALLS_LISTING_URL =
  'https://www.cpsc.gov/s3fs-public/recall-data/recalls_recall_listing.csv';

/** Official CPSC product safety warning CSV listing endpoint. */
export const WARNINGS_LISTING_URL =
  'https://www.cpsc.gov/s3fs-public/recall-data/product_safety_warning_listing.csv';

/**
 * Joint announcements in the recall listing whose individual recalls are already carried
 * separately in the primary Recall API (e.g., `22048` summarizes `22045`–`22047`).
 */
export const EXCLUDED_JOINT_ANNOUNCEMENTS: ReadonlySet<string> = new Set(['22048']);

/** Freshness window before a cached listing snapshot revalidates with `If-Modified-Since`. */
export const FRESHNESS_TTL_MS = 24 * 60 * 60 * 1000;

/** Maximum time a cold list/search call waits on the full missing-recall diff before degrading. */
export const COLD_DIFF_WAIT_MS = 5_000;

/** Maximum time a cold recall search waits on the warnings count listing before degrading. */
export const COLD_WARNINGS_WAIT_MS = 5_000;

/** Eviction ceiling for `BoundedCache` — kept long so expired snapshots retain `Last-Modified`. */
const EVICTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MAX_BYTES = 16 * 1024 * 1024;
const PER_ATTEMPT_TIMEOUT_MS = 30_000;
/** Single bounded fetch deadline strictly under 50 s so callers receive classified errors. */
const FETCH_DEADLINE_MS = 45_000;
const RETRY_BASE_DELAY_MS = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEDUP_WINDOW_MS = 30 * DAY_MS;

const HTML_PAGE_PATTERN = /^\s*<(!DOCTYPE\s+html|html[\s>])/i;
const RECALL_NUMBER_PATTERN = /^\s*(\d{2})-?(\d{3}[a-dA-D]?)\s*$/;
const WARNING_NUMBER_PATTERN = /^\s*(\d{2})-?(\d{3})\s*$/;
const LETTERED_RECALL_PATTERN = /^(\d{5})[a-d]$/;
const CSV_DATE_PATTERN = /^\s*([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})\s*$/;
const ISO_DATE_PREFIX_PATTERN = /^(\d{4})-(\d{2})-(\d{2})/;
const SELLER_CUSTOM_LABEL_PATTERN = /^(?:seller|retailer)/i;
const MANUFACTURER_CUSTOM_LABEL_PATTERN = /^manufacturer/i;
const COMBINING_MARKS_PATTERN = /\p{Mn}/gu;
const STRIPPED_QUOTE_MARKS_PATTERN = /[\u2018\u2019\u201c\u201d'"]/g;
const NON_ALNUM_RUN_PATTERN = /[^a-z0-9]+/g;

const RECALLS_REQUIRED_COLUMNS = ['Recall Number', 'Date', 'Recall Heading'] as const;
const WARNINGS_REQUIRED_COLUMNS = [
  'Product Safety Warning Date',
  'Product Safety Warning Title',
  'Name of product',
] as const;

const CACHE_KEYS = {
  warnings: 'warnings',
  warningLinks: 'warning-links',
  missingRecalls: 'missing-recalls',
} as const;

type DatasetKey = (typeof CACHE_KEYS)[keyof typeof CACHE_KEYS];

/** Prototype-safe English month map for deterministic `"Month DD, YYYY"` parsing. */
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

/** Prototype-safe canonical CPSC remedy lookup by lowercased option name. */
const CANONICAL_REMEDY_BY_LOWER = new Map<string, string>(
  REMEDY_OPTIONS.map((option) => [option.toLowerCase(), option]),
);

/** Normalized recall record sourced from `recalls_recall_listing.csv` when absent from the primary feed. */
export interface ListingRecall {
  readonly cpscUrlCorrected?: string;
  readonly description: string | null;
  readonly distributors: readonly string[];
  readonly hazards: readonly string[];
  readonly importers: readonly string[];
  readonly injuries: string;
  readonly manufacturerCountries: readonly string[];
  readonly manufacturers: readonly string[];
  readonly products: readonly RawProduct[];
  readonly recallDate: string;
  readonly recallNumber: string;
  readonly remedyOptions: readonly string[];
  readonly remedySummary: string;
  readonly retailers: readonly string[];
  readonly sourceNote: string;
  readonly title: string;
}

/** Normalized stop-use product safety warning sourced from `product_safety_warning_listing.csv`. */
export interface SafetyWarning {
  readonly consumerAction: string;
  readonly cpscUrlCorrected?: string;
  readonly description: string | null;
  readonly distributors: readonly string[];
  readonly hazards: readonly string[];
  readonly importers: readonly string[];
  readonly injuries: string;
  readonly manufacturerCountries: readonly string[];
  readonly manufacturers: readonly string[];
  readonly products: readonly RawProduct[];
  readonly retailers: readonly string[];
  readonly supersededByRecall?: string;
  readonly title: string;
  readonly warningDate: string;
  readonly warningNumber?: string;
}

/** Reason a list/search missing-recalls supplement degraded rather than merging listing rows. */
export type MissingRecallsDegradedReason = 'loading' | 'unavailable';

/** Outcome of {@link CpscListingService.getMissingRecallsForList}. */
export interface MissingRecallsResult {
  readonly degradedDetail?: string;
  readonly degradedReason?: MissingRecallsDegradedReason;
  readonly listingDate?: string;
  readonly recalls: readonly ListingRecall[];
}

/** Outcome of {@link CpscListingService.getWarnings}. */
export interface WarningsResult {
  readonly crossLinksUnavailable: boolean;
  readonly listingDate?: string;
  readonly warnings: readonly SafetyWarning[];
}

/** Outcome of {@link CpscListingService.getWarningsForRecallCount}. */
export interface WarningsCountResult {
  readonly listingDate?: string;
  readonly unavailable: boolean;
  readonly unavailableDetail?: string;
  readonly warnings: readonly SafetyWarning[];
}

/** Outcome of {@link CpscListingService.lookupWarningByNumber}. */
export interface WarningLookupResult {
  readonly crossLinksUnavailable: boolean;
  readonly listingDate?: string;
  readonly warning: SafetyWarning | null;
}

/** Optional configuration overrides for {@link CpscListingService}. */
export interface CpscListingServiceOptions {
  coldDiffWaitMs?: number;
  coldWarningsWaitMs?: number;
  freshnessTtlMs?: number;
  recallService?: CpscRecallService;
}

interface SnapshotMeta {
  readonly fileDate?: string;
  readonly lastModified?: string;
  readonly refreshedAt: number;
}

interface WarningsSnapshot extends SnapshotMeta {
  readonly data: readonly SafetyWarning[];
  readonly kind: 'warnings';
}

interface WarningLinksSnapshot extends SnapshotMeta {
  readonly data: ReadonlyMap<string, string>;
  readonly kind: 'warning-links';
}

interface MissingRecallsSnapshot extends SnapshotMeta {
  readonly data: readonly ListingRecall[];
  readonly kind: 'missing-recalls';
}

type ListingSnapshot = WarningsSnapshot | WarningLinksSnapshot | MissingRecallsSnapshot;

interface InFlightLoad<T> {
  readonly controller: AbortController;
  readonly promise: Promise<T>;
}

type CsvFetchOutcome =
  | { readonly lastModified?: string; readonly status: 304 }
  | {
      readonly colIndex: Map<string, number>;
      readonly lastModified?: string;
      readonly rows: string[][];
      readonly status: 200;
    };

interface ApiDedupIndex {
  readonly letteredBases: ReadonlySet<string>;
  readonly numbers: ReadonlySet<string>;
  readonly titleDatesMs: ReadonlyMap<string, readonly number[]>;
}

/** Formats validated calendar coordinates as ISO `YYYY-MM-DD`, returning `undefined` on invalid dates. */
function formatCalendarDate(year: number, month: number, day: number): string | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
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
 * Parses a deterministic CPSC CSV date (`"Month DD, YYYY"`) into ISO `"YYYY-MM-DD"`.
 * Returns `undefined` when blank, unrecognized, or not a real calendar date.
 */
export function parseCsvDate(raw: string): string | undefined {
  const match = CSV_DATE_PATTERN.exec(raw);
  if (!match) return undefined;
  const monthName = match[1]?.toLowerCase();
  const month = monthName ? MONTHS_BY_NAME.get(monthName) : undefined;
  if (month === undefined) return undefined;
  return formatCalendarDate(Number(match[3]), month, Number(match[2]));
}

/** Parses an ISO date prefix (`YYYY-MM-DD...`) to UTC midnight epoch milliseconds. */
function isoDateToUtcMs(isoDate: string): number {
  const match = ISO_DATE_PREFIX_PATTERN.exec(isoDate);
  if (!match) return Number.NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const utc = new Date(ms);
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return Number.NaN;
  }
  return ms;
}

/** Shifts a valid ISO `YYYY-MM-DD` date by `deltaDays` UTC calendar days. */
function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const ms = isoDateToUtcMs(isoDate);
  return new Date(ms + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

/** Deterministically parses an HTTP `Last-Modified` header into UTC ISO `YYYY-MM-DD`. */
function parseLastModifiedToIsoDate(header: string | undefined): string | undefined {
  const trimmed = header?.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Normalizes a notice title for exact ±30-day deduplication between CSV listings and
 * the primary Recall API: decodes HTML residue, strips accents/quotes/punctuation,
 * lowercases, collapses whitespace, and trims. Runs in linear time.
 */
export function normalizeNoticeTitleForDedup(title: string): string {
  return normalizeText(title)
    .normalize('NFD')
    .replace(COMBINING_MARKS_PATTERN, '')
    .toLowerCase()
    .replace(STRIPPED_QUOTE_MARKS_PATTERN, '')
    .replace(NON_ALNUM_RUN_PATTERN, ' ')
    .trim();
}

/** Normalizes a CPSC recall number to compact lowercase (`"26-282"` → `"26282"`, `"99-003A"` → `"99003a"`). */
function normalizeRecallNumber(raw: string): string | undefined {
  const match = RECALL_NUMBER_PATTERN.exec(raw);
  if (!match) return undefined;
  return `${match[1]}${match[2]}`.toLowerCase();
}

/** Normalizes a CPSC product safety warning number to compact 5 digits (`"27-155"` → `"27155"`). */
function normalizeWarningNumber(raw: string): string | undefined {
  const match = WARNING_NUMBER_PATTERN.exec(raw);
  if (!match) return undefined;
  return `${match[1]}${match[2]}`;
}

/** Reads, HTML-normalizes, and trims a CSV cell by header name. */
function cleanCell(
  row: readonly string[],
  colIndex: ReadonlyMap<string, number>,
  name: string,
): string {
  const idx = colIndex.get(name);
  if (idx === undefined) return '';
  const raw = row[idx];
  if (!raw) return '';
  return normalizeText(raw).trim();
}

/** Appends `value` to `target` when non-empty and not already present verbatim. */
function pushUnique(target: string[], value: string): void {
  if (value && !target.includes(value)) target.push(value);
}

/** Builds a `RawProduct[]` list from CSV product name and units (empty when name is blank). */
function buildProducts(productName: string, units: string): RawProduct[] {
  if (!productName) return [];
  return [
    {
      CategoryID: '',
      Description: '',
      Model: '',
      Name: productName,
      NumberOfUnits: units,
      Type: '',
    },
  ];
}

/** Extracts canonical `REMEDY_OPTIONS` from a comma-separated CSV `Remedy Type` cell. */
function parseRemedyOptions(raw: string): string[] {
  if (!raw) return [];
  const result: string[] = [];
  for (const part of raw.split(',')) {
    const canonical = CANONICAL_REMEDY_BY_LOWER.get(part.trim().toLowerCase());
    if (canonical && !result.includes(canonical)) result.push(canonical);
  }
  return result;
}

/** Formats the domain-framed `data_quality_notes` provenance line for a listing-sourced recall. */
function buildMissingRecallSourceNote(fileDate: string | undefined): string {
  const updated = fileDate ? ` (updated ${fileDate})` : '';
  return `Sourced from CPSC recall listing${updated}; absent from the primary CPSC recall feed. Use cpsc_url_corrected or look up the recall number on cpsc.gov to verify.`;
}

/** Builds an API deduplication index covering recall numbers, lettered bases, and ±30-day titles. */
function buildApiDedupIndex(apiRecalls: readonly RawRecall[]): ApiDedupIndex {
  const numbers = new Set<string>();
  const letteredBases = new Set<string>();
  const titleDatesMs = new Map<string, number[]>();

  for (const recall of apiRecalls) {
    const number = recall.RecallNumber.trim().toLowerCase();
    if (number) {
      numbers.add(number);
      const letterMatch = LETTERED_RECALL_PATTERN.exec(number);
      if (letterMatch?.[1]) letteredBases.add(letterMatch[1]);
    }
    const normalizedTitle = normalizeNoticeTitleForDedup(recall.Title);
    const dateMs = isoDateToUtcMs(recall.RecallDate);
    if (normalizedTitle && Number.isFinite(dateMs)) {
      const dates = titleDatesMs.get(normalizedTitle);
      if (dates) dates.push(dateMs);
      else titleDatesMs.set(normalizedTitle, [dateMs]);
    }
  }

  return { numbers, letteredBases, titleDatesMs };
}

/** True when a candidate recall is already covered by `apiIndex`. */
function isCoveredByApiIndex(
  canonicalNumber: string,
  isoDate: string,
  title: string,
  apiIndex: ApiDedupIndex,
): boolean {
  const lower = canonicalNumber.toLowerCase();
  if (apiIndex.numbers.has(lower)) return true;
  if (lower.length === 5 && apiIndex.letteredBases.has(lower)) return true;

  const normalizedTitle = normalizeNoticeTitleForDedup(title);
  if (!normalizedTitle) return false;
  const candidateMs = isoDateToUtcMs(isoDate);
  if (!Number.isFinite(candidateMs)) return false;

  const apiDates = apiIndex.titleDatesMs.get(normalizedTitle);
  return apiDates?.some((ms) => Math.abs(ms - candidateMs) <= DEDUP_WINDOW_MS) ?? false;
}

/**
 * Deduplicates listing-sourced missing recalls against a query's API results by recall
 * number, unlettered base of a lettered API family, and exact normalized title within ±30 days.
 */
export function filterNonDuplicateMissingRecalls(
  apiRecalls: readonly RawRecall[],
  missingRecalls: readonly ListingRecall[],
): ListingRecall[] {
  if (apiRecalls.length === 0 || missingRecalls.length === 0) return [...missingRecalls];
  const apiIndex = buildApiDedupIndex(apiRecalls);
  return missingRecalls.filter(
    (recall) =>
      !isCoveredByApiIndex(recall.recallNumber, recall.recallDate, recall.title, apiIndex),
  );
}

/** Extracts shared notice fields and custom-label organization folding from a CPSC CSV row. */
function parseCommonNoticeFields(row: readonly string[], colIndex: ReadonlyMap<string, number>) {
  const productName = cleanCell(row, colIndex, 'Name of product');
  const units = cleanCell(row, colIndex, 'Units');
  const descriptionText = cleanCell(row, colIndex, 'Description');
  const hazardText = cleanCell(row, colIndex, 'Hazard Description');
  const consumerAction = cleanCell(row, colIndex, 'Consumer Action');
  const injuries = cleanCell(row, colIndex, 'Incidents');
  const soldAt = cleanCell(row, colIndex, 'Sold At');
  const importersText = cleanCell(row, colIndex, 'Importers');
  const manufacturersText = cleanCell(row, colIndex, 'Manufacturers');
  const distributorsText = cleanCell(row, colIndex, 'Distributors');
  const manufacturedIn = cleanCell(row, colIndex, 'Manufactured In');
  const customLabel = cleanCell(row, colIndex, 'Custom Label');
  const customField = cleanCell(row, colIndex, 'Custom Field');

  const retailers: string[] = [];
  pushUnique(retailers, soldAt);
  if (SELLER_CUSTOM_LABEL_PATTERN.test(customLabel)) pushUnique(retailers, customField);

  const manufacturers: string[] = [];
  pushUnique(manufacturers, manufacturersText);
  if (MANUFACTURER_CUSTOM_LABEL_PATTERN.test(customLabel)) pushUnique(manufacturers, customField);

  return {
    description: descriptionText || null,
    hazards: hazardText ? [hazardText] : [],
    consumerAction,
    injuries,
    products: buildProducts(productName, units),
    manufacturers,
    importers: importersText ? [importersText] : [],
    retailers,
    distributors: distributorsText ? [distributorsText] : [],
    manufacturerCountries: manufacturedIn ? [manufacturedIn] : [],
  };
}

/** Maps a single validated recall CSV row into a {@link ListingRecall}, or `undefined` if statically excluded. */
function parseRecallCandidateRow(
  row: readonly string[],
  colIndex: ReadonlyMap<string, number>,
  fileDate: string | undefined,
): ListingRecall | undefined {
  const recallNumber = normalizeRecallNumber(cleanCell(row, colIndex, 'Recall Number'));
  if (!recallNumber || EXCLUDED_JOINT_ANNOUNCEMENTS.has(recallNumber)) return undefined;

  const recallDate = parseCsvDate(cleanCell(row, colIndex, 'Date'));
  if (!recallDate) return undefined;

  const { consumerAction, ...common } = parseCommonNoticeFields(row, colIndex);
  if (common.products.length === 0 && common.description === null) return undefined;

  const title = cleanCell(row, colIndex, 'Recall Heading');
  const remedyText = cleanCell(row, colIndex, 'Remedy');
  const remedyOptions = parseRemedyOptions(cleanCell(row, colIndex, 'Remedy Type'));
  const cpscUrlCorrected = deriveCpscNoticeUrl('Recalls', recallDate, title);

  return {
    recallNumber,
    recallDate,
    title,
    ...common,
    remedyOptions,
    remedySummary: remedyText || consumerAction,
    ...(cpscUrlCorrected !== undefined ? { cpscUrlCorrected } : {}),
    sourceNote: buildMissingRecallSourceNote(fileDate),
  };
}

/** Deterministic descending string comparison. */
function compareDesc(a: string, b: string): number {
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

/** Deterministic ascending string comparison. */
function compareAsc(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Orders listing recalls newest-first (`recallDate` desc, `recallNumber` desc, `title` asc). */
function compareListingRecallsNewestFirst(a: ListingRecall, b: ListingRecall): number {
  return (
    compareDesc(a.recallDate, b.recallDate) ||
    compareDesc(a.recallNumber, b.recallNumber) ||
    compareAsc(a.title, b.title)
  );
}

/** Orders safety warnings newest-first (`warningDate` desc, `warningNumber` desc, `title` asc). */
function compareWarningsNewestFirst(a: SafetyWarning, b: SafetyWarning): number {
  const dateCmp = compareDesc(a.warningDate, b.warningDate);
  if (dateCmp !== 0) return dateCmp;

  if (a.warningNumber !== b.warningNumber) {
    if (a.warningNumber === undefined) return 1;
    if (b.warningNumber === undefined) return -1;
    return compareDesc(a.warningNumber, b.warningNumber);
  }

  return compareAsc(a.title, b.title);
}

/** Extracts `warningNumber -> recallNumber` cross-links from `recalls_recall_listing.csv`. */
function extractWarningLinks(
  rows: readonly string[][],
  colIndex: ReadonlyMap<string, number>,
): Map<string, string> {
  const links = new Map<string, string>();
  if (!colIndex.has('Product Safety Warning Number') || !colIndex.has('Recall Number')) {
    return links;
  }
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const warningNumber = normalizeWarningNumber(
      cleanCell(row, colIndex, 'Product Safety Warning Number'),
    );
    if (!warningNumber || links.has(warningNumber)) continue;
    const recallNumber = normalizeRecallNumber(cleanCell(row, colIndex, 'Recall Number'));
    if (recallNumber) links.set(warningNumber, recallNumber);
  }
  return links;
}

/** Computes surviving missing recalls from parsed `recalls_recall_listing.csv` rows vs API recalls. */
function diffMissingRecalls(
  rows: readonly string[][],
  colIndex: ReadonlyMap<string, number>,
  apiRecalls: readonly RawRecall[],
  fileDate: string | undefined,
): ListingRecall[] {
  const apiIndex = buildApiDedupIndex(apiRecalls);
  const seen = new Set<string>();
  const kept: ListingRecall[] = [];

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const candidate = parseRecallCandidateRow(row, colIndex, fileDate);
    if (!candidate || seen.has(candidate.recallNumber)) continue;
    if (
      isCoveredByApiIndex(candidate.recallNumber, candidate.recallDate, candidate.title, apiIndex)
    ) {
      continue;
    }
    seen.add(candidate.recallNumber);
    kept.push(candidate);
  }

  kept.sort(compareListingRecallsNewestFirst);
  return kept;
}

/** Parses `product_safety_warning_listing.csv` rows into normalized, newest-first warnings. */
function parseWarnings(
  rows: readonly string[][],
  colIndex: ReadonlyMap<string, number>,
): SafetyWarning[] {
  const warnings: SafetyWarning[] = [];

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const warningDate = parseCsvDate(cleanCell(row, colIndex, 'Product Safety Warning Date'));
    const title = cleanCell(row, colIndex, 'Product Safety Warning Title');
    if (!warningDate || !title) continue;

    const warningNumber = normalizeWarningNumber(
      cleanCell(row, colIndex, 'Product Safety Warning Number'),
    );
    const cpscUrlCorrected = deriveCpscNoticeUrl('Warnings', warningDate, title);

    warnings.push({
      ...(warningNumber !== undefined ? { warningNumber } : {}),
      warningDate,
      title,
      ...parseCommonNoticeFields(row, colIndex),
      ...(cpscUrlCorrected !== undefined ? { cpscUrlCorrected } : {}),
    });
  }

  warnings.sort(compareWarningsNewestFirst);
  return warnings;
}

/** Attaches `supersededByRecall` without mutating the cached warnings snapshot. */
function applyWarningCrossLinks(
  warnings: readonly SafetyWarning[],
  links: ReadonlyMap<string, string>,
): readonly SafetyWarning[] {
  if (links.size === 0) return warnings;
  return warnings.map((warning) => {
    const recallNumber = warning.warningNumber ? links.get(warning.warningNumber) : undefined;
    return recallNumber ? { ...warning, supersededByRecall: recallNumber } : warning;
  });
}

/** Creates an abort error matching `signal.reason` when aborted. */
function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

/** Throws immediately when `signal` is already aborted. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReasonOf(signal);
}

/** Creates a derived `Context` whose `signal` is `signal` without mutating the caller's context. */
function withContextSignal(ctx: Context, signal: AbortSignal): Context {
  return Object.create(ctx, {
    signal: { value: signal, enumerable: true, configurable: true },
  }) as Context;
}

/**
 * Awaits `promise` while racing caller cancellation (`signal`) and an optional wait cap
 * (`waitMs`), detaching all timers and abort listeners on every exit path.
 */
function awaitWithLimit<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<{ readonly kind: 'resolved'; readonly value: T }>;
function awaitWithLimit<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  waitMs: number,
): Promise<{ readonly kind: 'resolved'; readonly value: T } | { readonly kind: 'timeout' }>;
function awaitWithLimit<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  waitMs?: number,
): Promise<{ readonly kind: 'resolved'; readonly value: T } | { readonly kind: 'timeout' }> {
  throwIfAborted(signal);

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let removeAbortListener: (() => void) | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      removeAbortListener?.();
      removeAbortListener = undefined;
    };

    if (signal) {
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(abortReasonOf(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      removeAbortListener = () => signal.removeEventListener('abort', onAbort);
    }

    if (waitMs !== undefined) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ kind: 'timeout' });
      }, waitMs);
    }

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ kind: 'resolved', value });
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * Shared conditional loader for CPSC recall and product safety warning CSV listings.
 *
 * Keeps only lightweight derived snapshots (`warnings`, `warning-links`, `missing-recalls`)
 * inside a `BoundedCache` with `If-Modified-Since` 304 revalidation and service-owned
 * single-flight refresh controllers torn down cleanly in {@link shutdown}.
 */
export class CpscListingService {
  private readonly cache = new BoundedCache<ListingSnapshot>({
    name: 'cpsc-listing',
    ttlMs: EVICTION_TTL_MS,
    maxBytes: CACHE_MAX_BYTES,
  });

  private readonly inFlight = new Map<DatasetKey, InFlightLoad<ListingSnapshot>>();
  private readonly injectedRecallService: CpscRecallService | undefined;
  private readonly freshnessTtlMs: number;
  private readonly coldDiffWaitMs: number;
  private readonly coldWarningsWaitMs: number;

  constructor(options: CpscListingServiceOptions = {}) {
    this.injectedRecallService = options.recallService;
    this.freshnessTtlMs = options.freshnessTtlMs ?? FRESHNESS_TTL_MS;
    this.coldDiffWaitMs = options.coldDiffWaitMs ?? COLD_DIFF_WAIT_MS;
    this.coldWarningsWaitMs = options.coldWarningsWaitMs ?? COLD_WARNINGS_WAIT_MS;
  }

  /**
   * Returns missing recalls for list/search merging.
   *
   * Fresh snapshots return immediately; stale snapshots return stale data immediately
   * while kicking off a single-flight `If-Modified-Since` revalidation; cold calls wait
   * up to `coldDiffWaitMs` before degrading cleanly while ALWAYS rethrowing caller abort.
   */
  async getMissingRecallsForList(ctx: Context): Promise<MissingRecallsResult> {
    throwIfAborted(ctx.signal);

    const cached = this.getSnapshot<MissingRecallsSnapshot>(CACHE_KEYS.missingRecalls);
    if (cached) {
      if (!this.isFresh(cached) && !runtimeCaps.isWorkerLike) {
        this.startMissingRecallsRefresh(cached, ctx);
      }
      return {
        recalls: cached.data,
        ...(cached.fileDate !== undefined ? { listingDate: cached.fileDate } : {}),
      };
    }

    const load = this.startMissingRecallsRefresh(undefined, ctx);
    try {
      const outcome = await awaitWithLimit(load.promise, ctx.signal, this.coldDiffWaitMs);
      if (outcome.kind === 'timeout') {
        if (runtimeCaps.isWorkerLike) {
          load.controller.abort(new DOMException('Cold listing diff wait elapsed.', 'AbortError'));
        }
        return {
          recalls: [],
          degradedReason: 'loading',
          degradedDetail:
            'Supplemental CPSC recall listing is still loading; results reflect the primary CPSC recall feed only.',
        };
      }
      return {
        recalls: outcome.value.data,
        ...(outcome.value.fileDate !== undefined ? { listingDate: outcome.value.fileDate } : {}),
      };
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      return {
        recalls: [],
        degradedReason: 'unavailable',
        degradedDetail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Resolves one recall absent from the primary Recall API by recall number.
   *
   * Rejects `EXCLUDED_JOINT_ANNOUNCEMENTS` with zero upstream calls, reuses fresh or
   * matching stale snapshots, awaits revalidation on stale misses, and on cold misses
   * fetches `recalls_recall_listing.csv` plus ONE targeted ±30-day Recall API query.
   * Throws on upstream failure or caller abort so callers never confuse outages with misses.
   */
  async lookupMissingRecall(recallNumber: string, ctx: Context): Promise<ListingRecall | null> {
    throwIfAborted(ctx.signal);

    const canonical = normalizeRecallNumber(recallNumber);
    if (!canonical || EXCLUDED_JOINT_ANNOUNCEMENTS.has(canonical)) return null;

    const cached = this.getSnapshot<MissingRecallsSnapshot>(CACHE_KEYS.missingRecalls);
    if (cached) {
      const match = cached.data.find((r) => r.recallNumber === canonical) ?? null;
      if (this.isFresh(cached)) return match;

      if (match) {
        if (!runtimeCaps.isWorkerLike) {
          this.startMissingRecallsRefresh(cached, ctx);
        }
        return match;
      }

      const load = this.startMissingRecallsRefresh(cached, ctx);
      try {
        const { value } = await awaitWithLimit(load.promise, ctx.signal);
        return value.data.find((r) => r.recallNumber === canonical) ?? null;
      } catch (err) {
        if (ctx.signal?.aborted && runtimeCaps.isWorkerLike) {
          load.controller.abort(abortReasonOf(ctx.signal));
        }
        throw err;
      }
    }

    // Cold path: download the recall listing CSV once, update warning-links, discard 10k rows.
    const csv = await this.fetchCsv(
      RECALLS_LISTING_URL,
      RECALLS_REQUIRED_COLUMNS,
      undefined,
      ctx.signal,
      ctx,
      'CPSC recall listing read',
    );
    if (csv.status === 304) {
      throw serviceUnavailable('CPSC recall listing returned unexpected HTTP 304 without cache.');
    }

    const fileDate = parseLastModifiedToIsoDate(csv.lastModified);
    this.storeWarningLinksSnapshot(
      extractWarningLinks(csv.rows, csv.colIndex),
      csv.lastModified,
      fileDate,
    );

    let candidate: ListingRecall | undefined;
    for (let i = 1; i < csv.rows.length; i++) {
      const row = csv.rows[i];
      if (!row) continue;
      if (normalizeRecallNumber(cleanCell(row, csv.colIndex, 'Recall Number')) !== canonical) {
        continue;
      }
      const parsed = parseRecallCandidateRow(row, csv.colIndex, fileDate);
      if (parsed) {
        candidate = parsed;
        break;
      }
    }

    if (!candidate) return null;

    // Verify candidate against ONE targeted ±30-day Recall API query.
    const nearbyRecalls = await this.getRecallService().search(
      {
        RecallDateStart: shiftIsoDate(candidate.recallDate, -30),
        RecallDateEnd: shiftIsoDate(candidate.recallDate, 30),
      },
      ctx,
    );
    const apiIndex = buildApiDedupIndex(nearbyRecalls);
    if (
      isCoveredByApiIndex(candidate.recallNumber, candidate.recallDate, candidate.title, apiIndex)
    ) {
      return null;
    }

    return structuredClone(candidate);
  }

  /**
   * Loads CPSC product safety warnings (revalidating with `If-Modified-Since` when stale).
   *
   * Throws on warnings listing failure or caller abort. When `includeCrossLinks` is true
   * (default), also resolves warning→recall cross-links independently of the Recall API,
   * degrading with `crossLinksUnavailable: true` if `recalls_recall_listing.csv` fails.
   */
  async getWarnings(
    ctx: Context,
    options?: { includeCrossLinks?: boolean },
  ): Promise<WarningsResult> {
    throwIfAborted(ctx.signal);

    const includeCrossLinks = options?.includeCrossLinks ?? true;
    if (!includeCrossLinks) {
      const snapshot = await this.ensureWarningsSnapshot(ctx);
      return {
        warnings: snapshot.data,
        ...(snapshot.fileDate !== undefined ? { listingDate: snapshot.fileDate } : {}),
        crossLinksUnavailable: false,
      };
    }

    const [warningsSettled, linksSettled] = await Promise.allSettled([
      this.ensureWarningsSnapshot(ctx),
      this.ensureWarningLinksSnapshot(ctx),
    ]);

    throwIfAborted(ctx.signal);

    if (warningsSettled.status === 'rejected') {
      throw warningsSettled.reason;
    }

    const warningsSnapshot = warningsSettled.value;
    if (linksSettled.status === 'rejected') {
      ctx.log.warning(
        'Failed to load CPSC warning-to-recall cross-links; omitting superseded links',
        {
          error:
            linksSettled.reason instanceof Error
              ? linksSettled.reason.message
              : String(linksSettled.reason),
        },
      );
      return {
        warnings: warningsSnapshot.data,
        ...(warningsSnapshot.fileDate !== undefined
          ? { listingDate: warningsSnapshot.fileDate }
          : {}),
        crossLinksUnavailable: true,
      };
    }

    return {
      warnings: applyWarningCrossLinks(warningsSnapshot.data, linksSettled.value.data),
      ...(warningsSnapshot.fileDate !== undefined
        ? { listingDate: warningsSnapshot.fileDate }
        : {}),
      crossLinksUnavailable: false,
    };
  }

  /**
   * Fast non-blocking warnings helper for `warnings_found` on recall searches and recent feeds.
   *
   * Uses only the `'warnings'` snapshot (never touches `recalls_recall_listing.csv` or the
   * Recall API), returns stale data immediately while revalidating in the background, waits
   * up to `coldWarningsWaitMs` when cold, and degrades cleanly while rethrowing caller abort.
   */
  async getWarningsForRecallCount(ctx: Context): Promise<WarningsCountResult> {
    throwIfAborted(ctx.signal);

    const cached = this.getSnapshot<WarningsSnapshot>(CACHE_KEYS.warnings);
    if (cached) {
      if (!this.isFresh(cached) && !runtimeCaps.isWorkerLike) {
        this.startWarningsRefresh(cached, ctx);
      }
      return {
        warnings: cached.data,
        ...(cached.fileDate !== undefined ? { listingDate: cached.fileDate } : {}),
        unavailable: false,
      };
    }

    const load = this.startWarningsRefresh(undefined, ctx);
    try {
      const outcome = await awaitWithLimit(load.promise, ctx.signal, this.coldWarningsWaitMs);
      if (outcome.kind === 'timeout') {
        if (runtimeCaps.isWorkerLike) {
          load.controller.abort(
            new DOMException('Cold warnings listing wait elapsed.', 'AbortError'),
          );
        }
        return {
          warnings: [],
          unavailable: true,
          unavailableDetail: 'CPSC product safety warning listing is still loading.',
        };
      }
      return {
        warnings: outcome.value.data,
        ...(outcome.value.fileDate !== undefined ? { listingDate: outcome.value.fileDate } : {}),
        unavailable: false,
      };
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      return {
        warnings: [],
        unavailable: true,
        unavailableDetail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Looks up one numbered warning by 5-digit (or hyphenated `YY-NNN`) warning number. */
  async lookupWarningByNumber(
    warningNumber: string,
    ctx: Context,
    options?: { includeCrossLinks?: boolean },
  ): Promise<WarningLookupResult> {
    throwIfAborted(ctx.signal);

    const canonical = normalizeWarningNumber(warningNumber);
    if (!canonical) {
      return { warning: null, crossLinksUnavailable: false };
    }

    const { warnings, listingDate, crossLinksUnavailable } = await this.getWarnings(ctx, options);
    const warning = warnings.find((w) => w.warningNumber === canonical) ?? null;
    return {
      warning,
      ...(listingDate !== undefined ? { listingDate } : {}),
      crossLinksUnavailable,
    };
  }

  /**
   * Aborts every service-owned in-flight refresh controller and awaits settlement so server
   * teardown completes with zero floating promises or timers.
   */
  async shutdown(): Promise<void> {
    const loads = [...this.inFlight.values()];
    this.inFlight.clear();
    const reason = new DOMException('CpscListingService shut down.', 'AbortError');
    for (const load of loads) {
      load.controller.abort(reason);
    }
    await Promise.allSettled(loads.map((load) => load.promise));
  }

  private getRecallService(): CpscRecallService {
    return this.injectedRecallService ?? getCpscRecallService();
  }

  private getSnapshot<T extends ListingSnapshot>(key: DatasetKey): T | undefined {
    return this.cache.get(key) as T | undefined;
  }

  private isFresh(snapshot: SnapshotMeta): boolean {
    return Date.now() - snapshot.refreshedAt < this.freshnessTtlMs;
  }

  private storeWarningLinksSnapshot(
    links: Map<string, string>,
    lastModified: string | undefined,
    fileDate: string | undefined,
  ): WarningLinksSnapshot {
    const snapshot: WarningLinksSnapshot = {
      kind: 'warning-links',
      ...(lastModified !== undefined ? { lastModified } : {}),
      ...(fileDate !== undefined ? { fileDate } : {}),
      refreshedAt: Date.now(),
      data: structuredClone(links),
    };
    this.cache.set(CACHE_KEYS.warningLinks, snapshot);
    return snapshot;
  }

  private async ensureSnapshot<T extends ListingSnapshot>(
    key: DatasetKey,
    startRefresh: (cached: T | undefined) => InFlightLoad<T>,
    ctx: Context,
  ): Promise<T> {
    const cached = this.getSnapshot<T>(key);
    if (cached && this.isFresh(cached)) return cached;

    const load = startRefresh(cached);
    try {
      return (await awaitWithLimit(load.promise, ctx.signal)).value;
    } catch (err) {
      if (ctx.signal?.aborted && runtimeCaps.isWorkerLike) {
        load.controller.abort(abortReasonOf(ctx.signal));
      }
      throw err;
    }
  }

  private ensureWarningsSnapshot(ctx: Context): Promise<WarningsSnapshot> {
    return this.ensureSnapshot(
      CACHE_KEYS.warnings,
      (cached) => this.startWarningsRefresh(cached, ctx),
      ctx,
    );
  }

  private ensureWarningLinksSnapshot(ctx: Context): Promise<WarningLinksSnapshot> {
    return this.ensureSnapshot(
      CACHE_KEYS.warningLinks,
      (cached) => this.startWarningLinksRefresh(cached, ctx),
      ctx,
    );
  }

  private refreshCachedSnapshot<T extends ListingSnapshot>(
    key: DatasetKey,
    cached: T | undefined,
    lastModifiedHeader: string | undefined,
    label: string,
  ): T {
    if (!cached) {
      throw serviceUnavailable(`${label} returned unexpected HTTP 304 without cache.`);
    }
    const lastModified = lastModifiedHeader ?? cached.lastModified;
    const fileDate = parseLastModifiedToIsoDate(lastModified) ?? cached.fileDate;
    const refreshed: T = {
      ...cached,
      ...(lastModified !== undefined ? { lastModified } : {}),
      ...(fileDate !== undefined ? { fileDate } : {}),
      refreshedAt: Date.now(),
    };
    this.cache.set(key, refreshed);
    return refreshed;
  }

  /**
   * Starts or joins the single-flight service-owned load for `key`.
   *
   * Attaches a tracked observation handler so background refreshes (stale-while-revalidate
   * or cold waits that returned early) never produce unhandled promise rejections while
   * remaining fully awaited and cancellable via {@link shutdown}.
   */
  private getOrStartInFlight<T extends ListingSnapshot>(
    key: DatasetKey,
    run: (loadSignal: AbortSignal) => Promise<T>,
  ): InFlightLoad<T> {
    const existing = this.inFlight.get(key) as InFlightLoad<T> | undefined;
    if (existing) return existing;

    const controller = new AbortController();
    const promise = run(controller.signal).finally(() => {
      if (this.inFlight.get(key)?.controller === controller) {
        this.inFlight.delete(key);
      }
    });

    // Prevent unhandledRejection if no caller is currently attached when a background refresh fails.
    promise.catch((err: unknown) => {
      if (controller.signal.aborted) return;
      logger.warning(
        `CPSC listing background refresh failed for ${key}`,
        requestContextService.createRequestContext({
          operation: 'cpsc-listing-background-refresh',
          additionalContext: {
            dataset: key,
            error: err instanceof Error ? err.message : String(err),
          },
        }),
      );
    });

    const entry: InFlightLoad<T> = { controller, promise };
    this.inFlight.set(key, entry);
    return entry;
  }

  private startWarningsRefresh(
    cached: WarningsSnapshot | undefined,
    ctx: Context,
  ): InFlightLoad<WarningsSnapshot> {
    return this.getOrStartInFlight<WarningsSnapshot>(CACHE_KEYS.warnings, async (loadSignal) => {
      const csv = await this.fetchCsv(
        WARNINGS_LISTING_URL,
        WARNINGS_REQUIRED_COLUMNS,
        cached?.lastModified,
        loadSignal,
        ctx,
        'CPSC product safety warning listing read',
      );

      if (csv.status === 304) {
        return this.refreshCachedSnapshot(
          CACHE_KEYS.warnings,
          cached,
          csv.lastModified,
          'CPSC product safety warning listing',
        );
      }

      const fileDate = parseLastModifiedToIsoDate(csv.lastModified);
      const parsed = parseWarnings(csv.rows, csv.colIndex);
      const snapshot: WarningsSnapshot = {
        kind: 'warnings',
        ...(csv.lastModified !== undefined ? { lastModified: csv.lastModified } : {}),
        ...(fileDate !== undefined ? { fileDate } : {}),
        refreshedAt: Date.now(),
        // structuredClone detaches short field slices from the raw CSV buffer.
        data: structuredClone(parsed),
      };
      this.cache.set(CACHE_KEYS.warnings, snapshot);
      return snapshot;
    });
  }

  private startWarningLinksRefresh(
    cached: WarningLinksSnapshot | undefined,
    ctx: Context,
  ): InFlightLoad<WarningLinksSnapshot> {
    return this.getOrStartInFlight<WarningLinksSnapshot>(
      CACHE_KEYS.warningLinks,
      async (loadSignal) => {
        const csv = await this.fetchCsv(
          RECALLS_LISTING_URL,
          RECALLS_REQUIRED_COLUMNS,
          cached?.lastModified,
          loadSignal,
          ctx,
          'CPSC recall listing cross-links read',
        );

        if (csv.status === 304) {
          return this.refreshCachedSnapshot(
            CACHE_KEYS.warningLinks,
            cached,
            csv.lastModified,
            'CPSC recall listing',
          );
        }

        const fileDate = parseLastModifiedToIsoDate(csv.lastModified);
        return this.storeWarningLinksSnapshot(
          extractWarningLinks(csv.rows, csv.colIndex),
          csv.lastModified,
          fileDate,
        );
      },
    );
  }

  private startMissingRecallsRefresh(
    cached: MissingRecallsSnapshot | undefined,
    ctx: Context,
  ): InFlightLoad<MissingRecallsSnapshot> {
    return this.getOrStartInFlight<MissingRecallsSnapshot>(
      CACHE_KEYS.missingRecalls,
      async (loadSignal) => {
        const csv = await this.fetchCsv(
          RECALLS_LISTING_URL,
          RECALLS_REQUIRED_COLUMNS,
          cached?.lastModified,
          loadSignal,
          ctx,
          'CPSC recall listing read',
        );

        if (csv.status === 304) {
          return this.refreshCachedSnapshot(
            CACHE_KEYS.missingRecalls,
            cached,
            csv.lastModified,
            'CPSC recall listing',
          );
        }

        const fileDate = parseLastModifiedToIsoDate(csv.lastModified);
        this.storeWarningLinksSnapshot(
          extractWarningLinks(csv.rows, csv.colIndex),
          csv.lastModified,
          fileDate,
        );

        const apiRecalls = await this.getRecallService().search(
          { RecallDateStart: '1970-01-01' },
          withContextSignal(ctx, loadSignal),
        );
        const missing = diffMissingRecalls(csv.rows, csv.colIndex, apiRecalls, fileDate);

        const snapshot: MissingRecallsSnapshot = {
          kind: 'missing-recalls',
          ...(csv.lastModified !== undefined ? { lastModified: csv.lastModified } : {}),
          ...(fileDate !== undefined ? { fileDate } : {}),
          refreshedAt: Date.now(),
          // structuredClone detaches short slices so GC frees the 18.6 MB raw CSV string immediately.
          data: structuredClone(missing),
        };
        this.cache.set(CACHE_KEYS.missingRecalls, snapshot);
        return snapshot;
      },
    );
  }

  /**
   * Fetches and validates a CPSC CSV listing under a single `<50 s` retry budget, using
   * `If-Modified-Since` for conditional 304 revalidation.
   */
  private fetchCsv(
    url: string,
    requiredColumns: readonly string[],
    ifModifiedSince: string | undefined,
    loadSignal: AbortSignal | undefined,
    ctx: Context,
    operation: string,
  ): Promise<CsvFetchOutcome> {
    return withRetry(
      async ({ signal: attemptSignal, remainingMs }) => {
        let response: Response;
        try {
          response = await fetchWithTimeout(
            url,
            Math.min(PER_ATTEMPT_TIMEOUT_MS, remainingMs),
            ctx,
            {
              ...(ifModifiedSince ? { headers: { 'If-Modified-Since': ifModifiedSince } } : {}),
              expectedStatuses: [304],
              errorHeaders: ['last-modified'],
              signal: attemptSignal,
            },
          );
        } catch (err) {
          if (err instanceof McpError && err.data?.status === 304) {
            const headers = err.data.headers as Record<string, string> | undefined;
            return {
              status: 304 as const,
              ...(headers?.['last-modified']
                ? { lastModified: headers['last-modified'] }
                : ifModifiedSince
                  ? { lastModified: ifModifiedSince }
                  : {}),
            };
          }
          throw err;
        }

        if (response.status !== 200) {
          throw serviceUnavailable(
            `CPSC listing returned HTTP ${response.status} instead of 200.`,
            { retryable: true, status: response.status },
          );
        }

        const text = await response.text();
        if (HTML_PAGE_PATTERN.test(text)) {
          throw serviceUnavailable('CPSC listing returned HTML instead of CSV.', {
            retryable: true,
          });
        }
        if (!/\S/.test(text)) {
          throw serviceUnavailable('CPSC listing returned an empty CSV.', {
            retryable: true,
          });
        }

        const rows = parseCsvRows(text);
        if (rows.length === 0 || !rows[0]) {
          throw serviceUnavailable('CPSC listing returned an empty CSV.', {
            retryable: true,
          });
        }

        const colIndex = buildColumnIndex(rows[0]);
        for (const col of requiredColumns) {
          if (!colIndex.has(col)) {
            throw serviceUnavailable(`CPSC listing CSV is missing required column "${col}".`, {
              retryable: false,
            });
          }
        }

        const lastModified = response.headers.get('last-modified')?.trim() || undefined;
        return {
          status: 200 as const,
          rows,
          colIndex,
          ...(lastModified !== undefined ? { lastModified } : {}),
        };
      },
      {
        operation,
        context: ctx,
        baseDelayMs: RETRY_BASE_DELAY_MS,
        ...(loadSignal !== undefined ? { signal: loadSignal } : {}),
        deadlineMs: FETCH_DEADLINE_MS,
      },
    );
  }
}

// --- Init/accessor/shutdown pattern ---

let _service: CpscListingService | undefined;

/** Initializes the singleton {@link CpscListingService} during server `setup()`. */
export function initCpscListingService(options?: CpscListingServiceOptions): void {
  _service = new CpscListingService(options);
}

/** Returns the initialized {@link CpscListingService} singleton. */
export function getCpscListingService(): CpscListingService {
  if (!_service) {
    throw new Error(
      'CpscListingService not initialized — call initCpscListingService() in setup()',
    );
  }
  return _service;
}

/** Aborts and awaits all active refresh controllers on the singleton during server `teardown()`. */
export async function shutdownCpscListingService(): Promise<void> {
  if (!_service) return;
  await _service.shutdown();
}
