/**
 * @fileoverview Shared conditional CPSC CSV listing service providing missing recalls
 * (absent from the primary Recall API), listing-vs-API alternate recall number resolution,
 * withdrawn-remedy (`No Remedy Available`) overrides, stop-use product safety warnings, and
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
export const JOINT_ANNOUNCEMENT_RECALLS: ReadonlyMap<string, readonly string[]> = new Map([
  ['22048', ['22045', '22046', '22047']],
]);

/**
 * Plain-text `data_quality_notes` disclosure used when a primary recall lookup cannot check
 * CPSC's recall listing for withdrawn remedies within the bounded wait.
 */
export const NO_REMEDY_LISTING_UNAVAILABLE_NOTE =
  "CPSC's recall listing could not be checked for withdrawn remedies; remedy_options reflect the primary CPSC recall feed only.";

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
/** Windows-1252 C1 numeric entities (`&#128;`–`&#159;` / `&#x80;`–`&#x9f;`) left raw by `normalizeText`. */
const WIN1252_ENTITY_PATTERN = /&#(12[89]|1[3-5]\d);|&#x([89][0-9a-f]);/gi;
/** Parenthesized trademark/registered marks `(tm)` / `(r)` (leaves `(c)` statutory subsections intact). */
const PAREN_TRADEMARK_PATTERN = /\((?:tm|r)\)/gi;
const WIN1252_DEDUP_CHARS = new Map<number, string>([
  [145, '\u2018'],
  [146, '\u2019'],
  [147, '\u201c'],
  [148, '\u201d'],
  [150, '\u2013'],
  [151, '\u2014'],
  [153, ''],
]);

const RECALLS_REQUIRED_COLUMNS = ['Recall Number', 'Date', 'Recall Heading'] as const;
const WARNINGS_REQUIRED_COLUMNS = [
  'Product Safety Warning Date',
  'Product Safety Warning Title',
  'Name of product',
] as const;

const CACHE_KEYS = {
  warnings: 'warnings',
  warningLinks: 'warning-links',
  noRemedyOverrides: 'no-remedy-overrides',
  missingRecalls: 'missing-recalls',
} as const;

const NO_REMEDY_AVAILABLE = 'No Remedy Available';
const NO_REMEDY_AVAILABLE_LOWER = NO_REMEDY_AVAILABLE.toLowerCase();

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

/**
 * Listing-derived remedy withdrawal metadata for a recall whose row in
 * `recalls_recall_listing.csv` includes `"No Remedy Available"`.
 */
export interface NoRemedyOverride {
  readonly listingDate?: string;
  readonly normalizedTitle: string;
  readonly recallNumber: string;
  readonly remedyOptions: readonly string[];
  readonly remedyText: string;
}

/** Result of {@link applyNoRemedyOverride}. */
export interface NoRemedyOverrideApplication {
  readonly applied: boolean;
  readonly note?: string;
  readonly recall: RawRecall;
}

/** Reason a list/search missing-recalls supplement degraded rather than merging listing rows. */
export type MissingRecallsDegradedReason = 'loading' | 'unavailable';

/** Outcome of {@link CpscListingService.getMissingRecallsForList}. */
export interface MissingRecallsResult {
  readonly degradedDetail?: string;
  readonly degradedReason?: MissingRecallsDegradedReason;
  readonly listingDate?: string;
  readonly noRemedyOverrides?: ReadonlyMap<string, NoRemedyOverride>;
  readonly overriddenNoRemedyRecalls?: readonly RawRecall[];
  readonly recalls: readonly ListingRecall[];
}

/** Outcome of {@link CpscListingService.lookupListingRecall}. */
export type ListingRecallLookupResult =
  | { readonly kind: 'missing'; readonly recall: ListingRecall }
  | {
      readonly kind: 'alias_single';
      readonly canonicalNumber: string;
      /** Present on cold lookups where the targeted ±30-day API query already fetched the record. */
      readonly rawRecall?: RawRecall;
      readonly title?: string;
    }
  | {
      readonly kind: 'alias_multiple';
      readonly canonicalNumbers: readonly string[];
    }
  | { readonly kind: 'none' };

/** Outcome of {@link CpscListingService.getNoRemedyOverrides}. */
export interface NoRemedyOverridesResult {
  readonly listingDate?: string;
  readonly overrides?: ReadonlyMap<string, NoRemedyOverride>;
  readonly unavailable: boolean;
  readonly unavailableDetail?: string;
}

/** Outcome of {@link CpscListingService.getNoRemedyOverrideForRecall}. */
export interface NoRemedyOverrideLookupResult {
  readonly override?: NoRemedyOverride;
  readonly unavailable: boolean;
  readonly unavailableDetail?: string;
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

interface AlternateNumberEntry {
  readonly canonicalNumbers: readonly string[];
  readonly title?: string;
}

interface WarningsSnapshot extends SnapshotMeta {
  readonly data: readonly SafetyWarning[];
  readonly kind: 'warnings';
}

interface WarningLinksSnapshot extends SnapshotMeta {
  readonly data: ReadonlyMap<string, string>;
  readonly kind: 'warning-links';
}

interface NoRemedyOverridesSnapshot extends SnapshotMeta {
  readonly data: ReadonlyMap<string, NoRemedyOverride>;
  readonly kind: 'no-remedy-overrides';
}

interface MissingRecallsSnapshot extends SnapshotMeta {
  readonly alternateNumbers: ReadonlyMap<string, AlternateNumberEntry>;
  readonly data: readonly ListingRecall[];
  readonly kind: 'missing-recalls';
  readonly noRemedyOverrides: ReadonlyMap<string, NoRemedyOverride>;
  readonly overriddenNoRemedyRecalls: readonly RawRecall[];
}

type ListingSnapshot =
  WarningsSnapshot | WarningLinksSnapshot | NoRemedyOverridesSnapshot | MissingRecallsSnapshot;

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

interface ApiTitleEntry {
  readonly dateMs: number;
  readonly raw: RawRecall;
  readonly recallNumber: string;
}

interface ApiDedupIndex {
  readonly letteredBases: ReadonlySet<string>;
  readonly numbers: ReadonlySet<string>;
  readonly titleEntries: ReadonlyMap<string, readonly ApiTitleEntry[]>;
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
  const preNormalized = title
    .replace(WIN1252_ENTITY_PATTERN, (_match, dec: string | undefined, hex: string | undefined) => {
      const code = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex ?? '', 16);
      return WIN1252_DEDUP_CHARS.get(code) ?? '';
    })
    .replace(PAREN_TRADEMARK_PATTERN, '');
  return normalizeText(preNormalized)
    .normalize('NFD')
    .replace(COMBINING_MARKS_PATTERN, '')
    .toLowerCase()
    .replace(STRIPPED_QUOTE_MARKS_PATTERN, '')
    .replace(NON_ALNUM_RUN_PATTERN, ' ')
    .trim();
}

/** Normalizes a CPSC recall number to compact lowercase (`"26-282"` → `"26282"`, `"99-003A"` → `"99003a"`). */
export function normalizeRecallNumber(raw: string): string | undefined {
  const match = RECALL_NUMBER_PATTERN.exec(raw);
  if (!match) return undefined;
  return `${match[1]}${match[2]}`.toLowerCase();
}

/**
 * Synchronously resolves a static joint-announcement listing number (e.g. `"22-048"` or `"22048"`)
 * to its canonical API recall numbers without touching CSV caches or the network.
 */
export function getJointAnnouncementRecalls(recallNumber: string): readonly string[] | undefined {
  const canonical = normalizeRecallNumber(recallNumber);
  return canonical ? JOINT_ANNOUNCEMENT_RECALLS.get(canonical) : undefined;
}

/**
 * Formats the plain-text `data_quality_notes` provenance entry when a requested listing number
 * resolved to a different canonical recall number in the primary CPSC recall feed.
 */
export function formatAlternateRecallNumberNote(
  requestedNumber: string,
  canonicalNumber: string,
): string {
  return `Requested number "${requestedNumber}" appears in CPSC's recall listing under this recall's title and date; the primary CPSC recall feed carries it as "${canonicalNumber}".`;
}

/** True when a primary `RawRecall` already carries `"No Remedy Available"` in `RemedyOptions`. */
function hasNoRemedyAvailable(raw: RawRecall): boolean {
  return raw.RemedyOptions.some(
    (entry) => entry.Option.trim().toLowerCase() === NO_REMEDY_AVAILABLE_LOWER,
  );
}

/** Builds the plain-text `data_quality_notes` entry for an applied withdrawn-remedy override. */
function buildNoRemedyOverrideNote(override: NoRemedyOverride, raw: RawRecall): string {
  const updated = override.listingDate ? ` (updated ${override.listingDate})` : '';
  const base = `CPSC's recall listing${updated} marks this recall's remedy as no longer available; remedy_options reflect the listing while primary remedy instructions are preserved.`;
  const listingRemedy = override.remedyText.trim();
  if (!listingRemedy) return base;
  const primaryRemedy = raw.Remedies.map((r) => r.Name)
    .filter(Boolean)
    .join(' ');
  if (normalizeNoticeTitleForDedup(listingRemedy) === normalizeNoticeTitleForDedup(primaryRemedy)) {
    return base;
  }
  return `${base} Listing remedy text: ${listingRemedy}`;
}

/**
 * Applies a listing-sourced `"No Remedy Available"` override to a primary `RawRecall`
 * when `(recallNumber, normalizedTitle)` match and the primary record does not already
 * carry `"No Remedy Available"`.
 *
 * Returns a shallow clone replacing only `RemedyOptions` (preserving primary `Remedies`,
 * `ConsumerContact`, `LastPublishDate`, `URL`, and all other fields verbatim) plus a
 * plain-text `data_quality_notes` string that callers must Markdown-escape in `content[]`.
 */
export function applyNoRemedyOverride(
  raw: RawRecall,
  override: NoRemedyOverride | ReadonlyMap<string, NoRemedyOverride> | undefined,
): NoRemedyOverrideApplication {
  if (!override || hasNoRemedyAvailable(raw)) return { applied: false, recall: raw };
  const canonical = normalizeRecallNumber(raw.RecallNumber);
  if (!canonical) return { applied: false, recall: raw };

  const resolved = 'get' in override ? override.get(canonical) : override;
  if (!resolved || resolved.recallNumber !== canonical) {
    return { applied: false, recall: raw };
  }
  if (!resolved.remedyOptions.includes(NO_REMEDY_AVAILABLE)) {
    return { applied: false, recall: raw };
  }
  if (
    !resolved.normalizedTitle ||
    normalizeNoticeTitleForDedup(raw.Title) !== resolved.normalizedTitle
  ) {
    return { applied: false, recall: raw };
  }

  const updated: RawRecall = {
    ...raw,
    RemedyOptions: resolved.remedyOptions.map((option) => ({ Option: option })),
  };
  return {
    applied: true,
    recall: updated,
    note: buildNoRemedyOverrideNote(resolved, raw),
  };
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
  const titleEntries = new Map<string, ApiTitleEntry[]>();

  for (const recall of apiRecalls) {
    const number = recall.RecallNumber.trim().toLowerCase();
    if (number) {
      numbers.add(number);
      const letterMatch = LETTERED_RECALL_PATTERN.exec(number);
      if (letterMatch?.[1]) letteredBases.add(letterMatch[1]);
    }
    const normalizedTitle = normalizeNoticeTitleForDedup(recall.Title);
    const dateMs = isoDateToUtcMs(recall.RecallDate);
    if (number && normalizedTitle && Number.isFinite(dateMs)) {
      const entry: ApiTitleEntry = { dateMs, raw: recall, recallNumber: number };
      const entries = titleEntries.get(normalizedTitle);
      if (entries) entries.push(entry);
      else titleEntries.set(normalizedTitle, [entry]);
    }
  }

  return { numbers, letteredBases, titleEntries };
}

/**
 * Returns distinct canonical API recalls whose exact normalized title matches `title`
 * within ±30 days of `isoDate`, sorted ascending by canonical recall number.
 */
function findTitleMatchingApiRecalls(
  isoDate: string,
  title: string,
  apiIndex: ApiDedupIndex,
): ApiTitleEntry[] {
  const normalizedTitle = normalizeNoticeTitleForDedup(title);
  if (!normalizedTitle) return [];
  const candidateMs = isoDateToUtcMs(isoDate);
  if (!Number.isFinite(candidateMs)) return [];

  const entries = apiIndex.titleEntries.get(normalizedTitle);
  if (!entries) return [];

  const byNumber = new Map<string, ApiTitleEntry>();
  for (const entry of entries) {
    if (
      Math.abs(entry.dateMs - candidateMs) <= DEDUP_WINDOW_MS &&
      !byNumber.has(entry.recallNumber)
    ) {
      byNumber.set(entry.recallNumber, entry);
    }
  }
  return [...byNumber.values()].sort((a, b) => compareAsc(a.recallNumber, b.recallNumber));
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
  return findTitleMatchingApiRecalls(isoDate, title, apiIndex).length > 0;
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
  if (!recallNumber || JOINT_ANNOUNCEMENT_RECALLS.has(recallNumber)) return undefined;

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

/** Extracts lightweight `No Remedy Available` override metadata from `recalls_recall_listing.csv`. */
function extractNoRemedyOverrides(
  rows: readonly string[][],
  colIndex: ReadonlyMap<string, number>,
  fileDate: string | undefined,
): Map<string, NoRemedyOverride> {
  const overrides = new Map<string, NoRemedyOverride>();
  if (
    !colIndex.has('Recall Number') ||
    !colIndex.has('Recall Heading') ||
    !colIndex.has('Remedy Type')
  ) {
    return overrides;
  }

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const recallNumber = normalizeRecallNumber(cleanCell(row, colIndex, 'Recall Number'));
    if (!recallNumber || overrides.has(recallNumber)) continue;

    const remedyOptions = parseRemedyOptions(cleanCell(row, colIndex, 'Remedy Type'));
    if (!remedyOptions.includes(NO_REMEDY_AVAILABLE)) continue;

    const normalizedTitle = normalizeNoticeTitleForDedup(
      cleanCell(row, colIndex, 'Recall Heading'),
    );
    if (!normalizedTitle) continue;

    const remedyText = cleanCell(row, colIndex, 'Remedy');
    overrides.set(recallNumber, {
      recallNumber,
      normalizedTitle,
      remedyOptions,
      remedyText,
      ...(fileDate !== undefined ? { listingDate: fileDate } : {}),
    });
  }
  return overrides;
}

/** Collects raw primary API recalls whose `(number, normalizedTitle)` matches a CSV `No Remedy Available` override while primary lacks it. */
function collectOverriddenNoRemedyRecalls(
  apiRecalls: readonly RawRecall[],
  noRemedyOverrides: ReadonlyMap<string, NoRemedyOverride>,
): RawRecall[] {
  if (noRemedyOverrides.size === 0) return [];
  const seen = new Set<string>();
  const matched: RawRecall[] = [];

  for (const raw of apiRecalls) {
    const canonical = normalizeRecallNumber(raw.RecallNumber);
    if (!canonical || seen.has(canonical) || hasNoRemedyAvailable(raw)) continue;
    const override = noRemedyOverrides.get(canonical);
    if (!override?.normalizedTitle) continue;
    if (normalizeNoticeTitleForDedup(raw.Title) !== override.normalizedTitle) continue;
    seen.add(canonical);
    matched.push(raw);
  }
  return matched;
}

/**
 * Computes surviving missing recalls, ±30-day listing-to-API alternate recall numbers,
 * and raw primary recalls affected by CSV `"No Remedy Available"` overrides.
 */
function computeMissingRecalls(
  rows: readonly string[][],
  colIndex: ReadonlyMap<string, number>,
  apiRecalls: readonly RawRecall[],
  noRemedyOverrides: ReadonlyMap<string, NoRemedyOverride>,
  fileDate: string | undefined,
): {
  readonly alternateNumbers: Map<string, AlternateNumberEntry>;
  readonly overriddenNoRemedyRecalls: RawRecall[];
  readonly recalls: ListingRecall[];
} {
  const apiIndex = buildApiDedupIndex(apiRecalls);
  const seen = new Set<string>();
  const kept: ListingRecall[] = [];
  const alternateNumbers = new Map<string, AlternateNumberEntry>();

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const candidate = parseRecallCandidateRow(row, colIndex, fileDate);
    if (!candidate || seen.has(candidate.recallNumber)) continue;

    const recallNumber = candidate.recallNumber;
    if (apiIndex.numbers.has(recallNumber)) continue;
    if (recallNumber.length === 5 && apiIndex.letteredBases.has(recallNumber)) continue;

    const titleMatches = findTitleMatchingApiRecalls(
      candidate.recallDate,
      candidate.title,
      apiIndex,
    );
    if (titleMatches.length > 0) {
      const existing = alternateNumbers.get(recallNumber);
      if (existing) {
        const merged = new Set<string>(existing.canonicalNumbers);
        for (const match of titleMatches) merged.add(match.recallNumber);
        const sorted = [...merged].sort(compareAsc);
        alternateNumbers.set(recallNumber, {
          canonicalNumbers: sorted,
          ...(sorted.length === 1 && existing.title !== undefined ? { title: existing.title } : {}),
        });
      } else {
        const sorted = titleMatches.map((match) => match.recallNumber);
        const singleTitle = titleMatches.length === 1 ? titleMatches[0]?.raw.Title : undefined;
        alternateNumbers.set(recallNumber, {
          canonicalNumbers: sorted,
          ...(singleTitle !== undefined ? { title: singleTitle } : {}),
        });
      }
      continue;
    }

    seen.add(recallNumber);
    alternateNumbers.delete(recallNumber);
    kept.push(candidate);
  }

  kept.sort(compareListingRecallsNewestFirst);
  const overriddenNoRemedyRecalls = collectOverriddenNoRemedyRecalls(apiRecalls, noRemedyOverrides);
  return { recalls: kept, alternateNumbers, overriddenNoRemedyRecalls };
}

/** Resolves a normalized recall number against a cached {@link MissingRecallsSnapshot}. */
function lookupCachedListingRecall(
  snapshot: MissingRecallsSnapshot,
  canonical: string,
): ListingRecallLookupResult | undefined {
  const missingMatch = snapshot.data.find((r) => r.recallNumber === canonical);
  if (missingMatch) return { kind: 'missing', recall: missingMatch };

  const alias = snapshot.alternateNumbers.get(canonical);
  if (!alias || alias.canonicalNumbers.length === 0) return undefined;
  const [singleNumber] = alias.canonicalNumbers;
  if (alias.canonicalNumbers.length === 1 && singleNumber !== undefined) {
    return {
      kind: 'alias_single',
      canonicalNumber: singleNumber,
      ...(alias.title !== undefined ? { title: alias.title } : {}),
    };
  }
  return { kind: 'alias_multiple', canonicalNumbers: [...alias.canonicalNumbers] };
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
 * Keeps only lightweight derived snapshots (`warnings`, `warning-links`, `no-remedy-overrides`,
 * `missing-recalls`) inside a `BoundedCache` with `If-Modified-Since` 304 revalidation and
 * service-owned single-flight refresh controllers torn down cleanly in {@link shutdown}.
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
   * Returns missing recalls, withdrawn-remedy overrides, and affected primary recalls for
   * list/search merging.
   *
   * Fresh snapshots return immediately; stale snapshots return stale data immediately
   * while kicking off a single-flight `If-Modified-Since` revalidation; cold calls wait
   * up to `coldDiffWaitMs` before degrading cleanly while ALWAYS rethrowing caller abort.
   * Even when degraded, returns cached CSV-only `noRemedyOverrides` if already loaded.
   */
  async getMissingRecallsForList(ctx: Context): Promise<MissingRecallsResult> {
    const result = await this.loadWithColdWait<MissingRecallsSnapshot>(
      CACHE_KEYS.missingRecalls,
      (cached) => this.startMissingRecallsRefresh(cached, ctx),
      this.coldDiffWaitMs,
      'Cold listing diff wait elapsed.',
      ctx,
    );
    if (result.kind === 'timeout') {
      return this.buildDegradedMissingRecallsResult(
        'loading',
        'Supplemental CPSC recall listing is still loading; results reflect the primary CPSC recall feed only.',
      );
    }
    if (result.kind === 'error') {
      return this.buildDegradedMissingRecallsResult('unavailable', result.detail);
    }
    return {
      recalls: result.snapshot.data,
      noRemedyOverrides: result.snapshot.noRemedyOverrides,
      overriddenNoRemedyRecalls: result.snapshot.overriddenNoRemedyRecalls,
      ...(result.snapshot.fileDate !== undefined ? { listingDate: result.snapshot.fileDate } : {}),
    };
  }

  /**
   * Resolves one recall number absent from the primary Recall API against CPSC's recall listing.
   *
   * Resolves static {@link JOINT_ANNOUNCEMENT_RECALLS} synchronously with zero upstream calls,
   * reuses fresh or matching stale snapshots (both missing recalls and ±30-day alternate numbers),
   * awaits revalidation on stale misses, and on cold misses fetches `recalls_recall_listing.csv`
   * plus ONE targeted ±30-day Recall API query — reusing the fetched `RawRecall` directly for
   * 1-to-1 alternate numbers so callers issue zero extra API requests.
   * Throws on upstream failure or caller abort so callers never confuse outages with misses.
   */
  async lookupListingRecall(
    recallNumber: string,
    ctx: Context,
  ): Promise<ListingRecallLookupResult> {
    throwIfAborted(ctx.signal);

    const canonical = normalizeRecallNumber(recallNumber);
    if (!canonical) return { kind: 'none' };

    const jointTargets = JOINT_ANNOUNCEMENT_RECALLS.get(canonical);
    if (jointTargets) {
      return { kind: 'alias_multiple', canonicalNumbers: [...jointTargets] };
    }

    const cached = this.getSnapshot<MissingRecallsSnapshot>(CACHE_KEYS.missingRecalls);
    if (cached) {
      const hit = lookupCachedListingRecall(cached, canonical);
      if (this.isFresh(cached)) return hit ?? { kind: 'none' };

      if (hit) {
        if (!runtimeCaps.isWorkerLike) {
          this.startMissingRecallsRefresh(cached, ctx);
        }
        return hit;
      }

      const load = this.startMissingRecallsRefresh(cached, ctx);
      try {
        const { value } = await awaitWithLimit(load.promise, ctx.signal);
        return lookupCachedListingRecall(value, canonical) ?? { kind: 'none' };
      } catch (err) {
        if (ctx.signal?.aborted && runtimeCaps.isWorkerLike) {
          load.controller.abort(abortReasonOf(ctx.signal));
        }
        throw err;
      }
    }

    // Cold path: download the recall listing CSV once, update warning-links & no-remedy-overrides, discard 10k rows.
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
    this.storeRecallsCsvSnapshots(csv.rows, csv.colIndex, csv.lastModified, fileDate);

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

    if (!candidate) return { kind: 'none' };

    // Verify candidate against ONE targeted ±30-day Recall API query.
    const nearbyRecalls = await this.getRecallService().search(
      {
        RecallDateStart: shiftIsoDate(candidate.recallDate, -30),
        RecallDateEnd: shiftIsoDate(candidate.recallDate, 30),
      },
      ctx,
    );
    const apiIndex = buildApiDedupIndex(nearbyRecalls);
    if (apiIndex.numbers.has(canonical)) return { kind: 'none' };
    if (canonical.length === 5 && apiIndex.letteredBases.has(canonical)) return { kind: 'none' };

    const titleMatches = findTitleMatchingApiRecalls(
      candidate.recallDate,
      candidate.title,
      apiIndex,
    );
    const [singleMatch] = titleMatches;
    if (titleMatches.length === 1 && singleMatch !== undefined) {
      return {
        kind: 'alias_single',
        canonicalNumber: singleMatch.recallNumber,
        title: singleMatch.raw.Title,
        rawRecall: singleMatch.raw,
      };
    }
    if (titleMatches.length > 1) {
      return {
        kind: 'alias_multiple',
        canonicalNumbers: titleMatches.map((match) => match.recallNumber),
      };
    }

    return { kind: 'missing', recall: structuredClone(candidate) };
  }

  /**
   * Resolves one truly missing recall absent from the primary Recall API by recall number.
   *
   * Prefer {@link lookupListingRecall} when callers also distinguish 1-to-1 and 1-to-many
   * listing-vs-API alternate recall numbers.
   */
  async lookupMissingRecall(recallNumber: string, ctx: Context): Promise<ListingRecall | null> {
    const outcome = await this.lookupListingRecall(recallNumber, ctx);
    return outcome.kind === 'missing' ? outcome.recall : null;
  }

  /**
   * Fast CSV-only loader for `"No Remedy Available"` overrides (`recalls_recall_listing.csv` only,
   * never triggering the full Recall API diff).
   *
   * Returns fresh or stale snapshots immediately (revalidating stale snapshots in the background
   * with `If-Modified-Since`), waits up to `coldDiffWaitMs` when cold, degrades cleanly on timeout
   * or CSV error, and ALWAYS rethrows caller abort.
   */
  async getNoRemedyOverrides(ctx: Context): Promise<NoRemedyOverridesResult> {
    const result = await this.loadWithColdWait<NoRemedyOverridesSnapshot>(
      CACHE_KEYS.noRemedyOverrides,
      (cached) => this.startNoRemedyOverridesRefresh(cached, ctx),
      this.coldDiffWaitMs,
      'Cold recall listing overrides wait elapsed.',
      ctx,
    );
    if (result.kind === 'timeout') {
      return {
        unavailable: true,
        unavailableDetail: 'CPSC recall listing is still loading.',
      };
    }
    if (result.kind === 'error') {
      return {
        unavailable: true,
        unavailableDetail: result.detail,
      };
    }
    return {
      overrides: result.snapshot.data,
      ...(result.snapshot.fileDate !== undefined ? { listingDate: result.snapshot.fileDate } : {}),
      unavailable: false,
    };
  }

  /**
   * Checks CPSC's recall listing for a `"No Remedy Available"` override matching `raw`.
   *
   * Skips all listing I/O when `raw` already carries `"No Remedy Available"`. Otherwise reads
   * only the CSV-only `no-remedy-overrides` snapshot under `coldDiffWaitMs` (never blocking on
   * the full Recall API diff), rethrows caller aborts, and degrades cleanly on timeout or error.
   */
  async getNoRemedyOverrideForRecall(
    raw: RawRecall,
    ctx: Context,
  ): Promise<NoRemedyOverrideLookupResult> {
    throwIfAborted(ctx.signal);

    if (hasNoRemedyAvailable(raw)) return { unavailable: false };
    const canonical = normalizeRecallNumber(raw.RecallNumber);
    if (!canonical) return { unavailable: false };

    const result = await this.getNoRemedyOverrides(ctx);
    if (result.unavailable) {
      return {
        unavailable: true,
        ...(result.unavailableDetail !== undefined
          ? { unavailableDetail: result.unavailableDetail }
          : {}),
      };
    }

    const candidate = result.overrides?.get(canonical);
    if (
      !candidate?.normalizedTitle ||
      normalizeNoticeTitleForDedup(raw.Title) !== candidate.normalizedTitle
    ) {
      return { unavailable: false };
    }
    return { override: candidate, unavailable: false };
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
    const result = await this.loadWithColdWait<WarningsSnapshot>(
      CACHE_KEYS.warnings,
      (cached) => this.startWarningsRefresh(cached, ctx),
      this.coldWarningsWaitMs,
      'Cold warnings listing wait elapsed.',
      ctx,
    );
    if (result.kind === 'timeout') {
      return {
        warnings: [],
        unavailable: true,
        unavailableDetail: 'CPSC product safety warning listing is still loading.',
      };
    }
    if (result.kind === 'error') {
      return {
        warnings: [],
        unavailable: true,
        unavailableDetail: result.detail,
      };
    }
    return {
      warnings: result.snapshot.data,
      ...(result.snapshot.fileDate !== undefined ? { listingDate: result.snapshot.fileDate } : {}),
      unavailable: false,
    };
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

  private buildDegradedMissingRecallsResult(
    degradedReason: MissingRecallsDegradedReason,
    degradedDetail: string,
  ): MissingRecallsResult {
    const cachedOverrides = this.getSnapshot<NoRemedyOverridesSnapshot>(
      CACHE_KEYS.noRemedyOverrides,
    );
    return {
      recalls: [],
      degradedReason,
      degradedDetail,
      ...(cachedOverrides !== undefined
        ? {
            noRemedyOverrides: cachedOverrides.data,
            ...(cachedOverrides.fileDate !== undefined
              ? { listingDate: cachedOverrides.fileDate }
              : {}),
          }
        : {}),
    };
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

  private storeNoRemedyOverridesSnapshot(
    overrides: Map<string, NoRemedyOverride>,
    lastModified: string | undefined,
    fileDate: string | undefined,
  ): NoRemedyOverridesSnapshot {
    const snapshot: NoRemedyOverridesSnapshot = {
      kind: 'no-remedy-overrides',
      ...(lastModified !== undefined ? { lastModified } : {}),
      ...(fileDate !== undefined ? { fileDate } : {}),
      refreshedAt: Date.now(),
      // structuredClone detaches short field slices from the raw 18.6 MB CSV string.
      data: structuredClone(overrides),
    };
    this.cache.set(CACHE_KEYS.noRemedyOverrides, snapshot);
    return snapshot;
  }

  /** Updates both lightweight CSV-only snapshots from one HTTP 200 `recalls_recall_listing.csv` body. */
  private storeRecallsCsvSnapshots(
    rows: readonly string[][],
    colIndex: ReadonlyMap<string, number>,
    lastModified: string | undefined,
    fileDate: string | undefined,
  ): {
    readonly noRemedyOverrides: NoRemedyOverridesSnapshot;
    readonly warningLinks: WarningLinksSnapshot;
  } {
    const warningLinks = this.storeWarningLinksSnapshot(
      extractWarningLinks(rows, colIndex),
      lastModified,
      fileDate,
    );
    const noRemedyOverrides = this.storeNoRemedyOverridesSnapshot(
      extractNoRemedyOverrides(rows, colIndex, fileDate),
      lastModified,
      fileDate,
    );
    return { warningLinks, noRemedyOverrides };
  }

  /**
   * Returns a cached snapshot immediately (kicking off background revalidation when stale
   * outside worker-like runtimes), or waits up to `waitMs` on a cold load while always
   * rethrowing caller cancellation.
   */
  private async loadWithColdWait<T extends ListingSnapshot>(
    key: DatasetKey,
    startRefresh: (cached: T | undefined) => InFlightLoad<T>,
    waitMs: number,
    timeoutMessage: string,
    ctx: Context,
  ): Promise<
    | { readonly kind: 'ok'; readonly snapshot: T }
    | { readonly kind: 'timeout' }
    | { readonly kind: 'error'; readonly detail: string }
  > {
    throwIfAborted(ctx.signal);

    const cached = this.getSnapshot<T>(key);
    if (cached) {
      if (!this.isFresh(cached) && !runtimeCaps.isWorkerLike) {
        startRefresh(cached);
      }
      return { kind: 'ok', snapshot: cached };
    }

    const load = startRefresh(undefined);
    try {
      const outcome = await awaitWithLimit(load.promise, ctx.signal, waitMs);
      if (outcome.kind === 'timeout') {
        if (runtimeCaps.isWorkerLike) {
          load.controller.abort(new DOMException(timeoutMessage, 'AbortError'));
        }
        return { kind: 'timeout' };
      }
      return { kind: 'ok', snapshot: outcome.value };
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      return { kind: 'error', detail: err instanceof Error ? err.message : String(err) };
    }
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
        return this.storeRecallsCsvSnapshots(csv.rows, csv.colIndex, csv.lastModified, fileDate)
          .warningLinks;
      },
    );
  }

  private startNoRemedyOverridesRefresh(
    cached: NoRemedyOverridesSnapshot | undefined,
    ctx: Context,
  ): InFlightLoad<NoRemedyOverridesSnapshot> {
    return this.getOrStartInFlight<NoRemedyOverridesSnapshot>(
      CACHE_KEYS.noRemedyOverrides,
      async (loadSignal) => {
        const csv = await this.fetchCsv(
          RECALLS_LISTING_URL,
          RECALLS_REQUIRED_COLUMNS,
          cached?.lastModified,
          loadSignal,
          ctx,
          'CPSC recall listing withdrawn-remedy overrides read',
        );

        if (csv.status === 304) {
          return this.refreshCachedSnapshot(
            CACHE_KEYS.noRemedyOverrides,
            cached,
            csv.lastModified,
            'CPSC recall listing',
          );
        }

        const fileDate = parseLastModifiedToIsoDate(csv.lastModified);
        return this.storeRecallsCsvSnapshots(csv.rows, csv.colIndex, csv.lastModified, fileDate)
          .noRemedyOverrides;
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
          const refreshed = this.refreshCachedSnapshot(
            CACHE_KEYS.missingRecalls,
            cached,
            csv.lastModified,
            'CPSC recall listing',
          );
          this.cache.set(CACHE_KEYS.noRemedyOverrides, {
            kind: 'no-remedy-overrides',
            ...(refreshed.lastModified !== undefined
              ? { lastModified: refreshed.lastModified }
              : {}),
            ...(refreshed.fileDate !== undefined ? { fileDate: refreshed.fileDate } : {}),
            refreshedAt: refreshed.refreshedAt,
            data: refreshed.noRemedyOverrides,
          });
          return refreshed;
        }

        const fileDate = parseLastModifiedToIsoDate(csv.lastModified);
        const { noRemedyOverrides } = this.storeRecallsCsvSnapshots(
          csv.rows,
          csv.colIndex,
          csv.lastModified,
          fileDate,
        );

        const apiRecalls = await this.getRecallService().search(
          { RecallDateStart: '1970-01-01' },
          withContextSignal(ctx, loadSignal),
        );
        const { recalls, alternateNumbers, overriddenNoRemedyRecalls } = computeMissingRecalls(
          csv.rows,
          csv.colIndex,
          apiRecalls,
          noRemedyOverrides.data,
          fileDate,
        );

        const snapshot: MissingRecallsSnapshot = {
          kind: 'missing-recalls',
          ...(csv.lastModified !== undefined ? { lastModified: csv.lastModified } : {}),
          ...(fileDate !== undefined ? { fileDate } : {}),
          refreshedAt: Date.now(),
          // structuredClone detaches slices so GC frees the 18.6 MB CSV and 28 MB API responses.
          data: structuredClone(recalls),
          alternateNumbers: structuredClone(alternateNumbers),
          noRemedyOverrides: noRemedyOverrides.data,
          overriddenNoRemedyRecalls: structuredClone(overriddenNoRemedyRecalls),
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
