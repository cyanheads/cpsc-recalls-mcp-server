/**
 * @fileoverview Search CPSC consumer product recalls and stop-use product safety warnings
 * by product name, brand, retailer, hazard keyword, or date range.
 * @module mcp-server/tools/definitions/cpsc-search-recalls
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { markdownImage, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { createCountPaging } from '@/mcp-server/tools/count-paging.js';
import { escapeMarkdown as md } from '@/mcp-server/tools/markdown-escape.js';
import { matchesUpc } from '@/mcp-server/tools/matches-upc.js';
import {
  noticeSchema,
  recallNotice,
  renderNotice,
  SOURCE_NOTE,
} from '@/mcp-server/tools/recall-notice.js';
import { productSchema, recallProduct, renderCategory } from '@/mcp-server/tools/recall-product.js';
import {
  buildUpstreamWord,
  isBlankOrHasCountryWords,
  isBlankOrHasSearchWords,
  matchesManufacturerCountry,
  matchesNormalizedWords,
  normalizeCountryLabel,
  tokenizeCountryWords,
  tokenizeSearchQuery,
} from '@/mcp-server/tools/text-match.js';
import {
  applyNoRemedyOverride,
  filterNonDuplicateMissingRecalls,
  getCpscListingService,
  type ListingRecall,
  type MissingRecallsResult,
  NO_REMEDY_LISTING_UNAVAILABLE_NOTE,
  type NoRemedyOverride,
  type NoRemedyOverridesResult,
  type SafetyWarning,
  type WarningsCountResult,
  type WarningsResult,
} from '@/services/cpsc-recall/cpsc-listing-service.js';
import { getCpscRecallService } from '@/services/cpsc-recall/cpsc-recall-service.js';
import {
  REMEDY_OPTIONS,
  REMEDY_OPTIONS_DESCRIPTION,
} from '@/services/cpsc-recall/remedy-options.js';
import type { CpscSearchParams, RawRecall } from '@/services/cpsc-recall/types.js';

/**
 * Static jurisdiction note included in every response — the text the other two tools
 * carry, plus a routing sentence.
 */
const JURISDICTION =
  'CPSC covers consumer products — toys, electronics, furniture, appliances, tools, clothing — including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks. Food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies. Search here before routing a product near one of those lines to another agency.';

/**
 * Sent as `RecallDateStart` when a search would otherwise send no upstream parameter.
 * The unfiltered collection has been observed to lag the filtered responses, omitting the
 * newest recalls that any filtered request returns. The floor precedes the oldest CPSC
 * recall date (1973-06-08), so it never excludes a record.
 */
const RECALL_DATE_FLOOR = '1970-01-01';

/** Most recalls one page holds; a larger `limit` is served as this many. */
const PAGE_CEILING = 500;
const UPC_INPUT_PATTERN = /^(?:[0-9][ -]?){5,13}[0-9]$/;
const UPC_CONFIRMATION =
  'Open the full recall to confirm the UPC and product. Numbers in the description can be model numbers, serials, or other identifiers.';
const WARNING_UPC_CONFIRMATION =
  'Open the full stop-use warning to confirm the UPC and product. Numbers in the description can be model numbers, serials, or other identifiers.';

/** Rendered when CPSC left an included description null or empty. */
const ABSENT_TEXT = '_Not provided by CPSC._';

const CANONICAL_REMEDY_OPTIONS: ReadonlySet<string> = new Set(REMEDY_OPTIONS);
const INCLUDE_SECTIONS = ['description', 'counts'] as const;
const NOTICE_TYPES = ['recall', 'warning'] as const;
type NoticeType = (typeof NOTICE_TYPES)[number];

const EMPTY_FILTER_ERROR = 'Enter at least one letter, number, or searchable character.';
const EMPTY_COUNTRY_ERROR =
  'Enter at least one country word (e.g. "Vietnam", "United States", "South Korea").';

type TextFilterKey =
  | 'query'
  | 'product_name'
  | 'manufacturer'
  | 'retailer'
  | 'importer'
  | 'distributor'
  | 'title_search'
  | 'description_search'
  | 'remedy'
  | 'injury_search'
  | 'hazard_search';

interface TextFilter {
  key: TextFilterKey;
  /** Matching text fields for a listing-sourced recall. */
  listingText: (recall: ListingRecall) => ReadonlyArray<string | null>;
  /** The upstream parameter that narrows the fetch. */
  param?: keyof CpscSearchParams;
  /** The record text every word of the filter must appear in — the field CPSC matches for `param`. */
  text: (recall: RawRecall) => ReadonlyArray<string | null>;
  /** Matching text fields for a stop-use product safety warning. */
  warningText: (warning: SafetyWarning) => ReadonlyArray<string | null>;
}

/** A text filter the caller set, with its value trimmed and whitespace collapsed. */
interface AppliedFilter extends TextFilter {
  value: string;
  /** Normalized words of `value`, each required somewhere in `text`. */
  words: string[];
}

interface UpcQuery {
  digits: string;
  unpadded: string;
}

interface CountryFilter {
  value: string;
  words: string[];
}

const names = (entries: ReadonlyArray<{ Name: string }>) => entries.map((entry) => entry.Name);

/** Every free-text filter, in the order the effective query lists them. */
const TEXT_FILTERS: readonly TextFilter[] = [
  /** No upstream parameter: matches across title, products, and all four company roles (not description). */
  {
    key: 'query',
    text: (r) => [
      r.Title,
      ...names(r.Products),
      ...names(r.Manufacturers),
      ...names(r.Importers),
      ...names(r.Retailers),
      ...names(r.Distributors),
    ],
    listingText: (r) => [
      r.title,
      ...names(r.products),
      ...r.manufacturers,
      ...r.importers,
      ...r.retailers,
      ...r.distributors,
    ],
    warningText: (w) => [
      w.title,
      ...names(w.products),
      ...w.manufacturers,
      ...w.importers,
      ...w.retailers,
      ...w.distributors,
    ],
  },
  {
    key: 'product_name',
    param: 'ProductName',
    text: (r) => names(r.Products),
    listingText: (r) => names(r.products),
    warningText: (w) => names(w.products),
  },
  {
    key: 'manufacturer',
    param: 'Manufacturer',
    text: (r) => names(r.Manufacturers),
    listingText: (r) => r.manufacturers,
    warningText: (w) => w.manufacturers,
  },
  {
    key: 'retailer',
    param: 'Retailer',
    text: (r) => names(r.Retailers),
    listingText: (r) => r.retailers,
    warningText: (w) => w.retailers,
  },
  {
    key: 'importer',
    param: 'Importer',
    text: (r) => names(r.Importers),
    listingText: (r) => r.importers,
    warningText: (w) => w.importers,
  },
  {
    key: 'distributor',
    param: 'Distributor',
    text: (r) => names(r.Distributors),
    listingText: (r) => r.distributors,
    warningText: (w) => w.distributors,
  },
  {
    key: 'title_search',
    param: 'RecallTitle',
    text: (r) => [r.Title],
    listingText: (r) => [r.title],
    warningText: (w) => [w.title],
  },
  {
    key: 'description_search',
    param: 'RecallDescription',
    text: (r) => [r.Description],
    listingText: (r) => [r.description],
    warningText: (w) => [w.description],
  },
  {
    key: 'remedy',
    param: 'Remedy',
    text: (r) => names(r.Remedies),
    listingText: (r) => [r.remedySummary],
    warningText: (w) => [w.consumerAction],
  },
  {
    key: 'injury_search',
    param: 'Injury',
    text: (r) => names(r.Injuries),
    listingText: (r) => [r.injuries],
    warningText: (w) => [w.injuries],
  },
  /** No upstream parameter: CPSC recognizes `Hazard` but never matches it. */
  {
    key: 'hazard_search',
    text: (r) => [...names(r.Hazards), ...names(r.Products), ...names(r.Remedies), r.Title],
    listingText: (r) => [...r.hazards, ...names(r.products), r.remedySummary, r.title],
    warningText: (w) => [...w.hazards, ...names(w.products), w.consumerAction, w.title],
  },
];

function matchesListingUpc(description: string | null, query: UpcQuery): boolean {
  return matchesUpc({ ProductUPCs: [], Description: description }, query);
}

function compareDesc(a: string, b: string): number {
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

function compareAsc(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

const DATE_BOUNDS = ['date_start', 'date_end', 'updated_start', 'updated_end'] as const;

/**
 * End-of-day timestamp appended to `LastPublishDateEnd` so publications after midnight on
 * `updated_end` are included without rounding to next-day midnight on SQL Server's 3.33 ms grid.
 */
const UPDATED_END_SUFFIX = 'T23:59:59.997';

/**
 * CPSC refuses a query string over 2,048 bytes. Keep the existing forwarded word
 * lengths; a shorter Injury prefix leaves room for all nine words, four dates
 * (including `LastPublishDateEnd`'s `T23:59:59.997` suffix), format, and the
 * longest RemedyOption (2,043 bytes combined).
 */
const MAX_UPSTREAM_WORD_BYTES = 200;
const MAX_UPSTREAM_INJURY_WORD_BYTES = 160;

/** Format a Date as UTC ISO `"YYYY-MM-DD"`. */
function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Effective upper date covered by a search (`date_end` when supplied, otherwise the later
 * of UTC `today` and `date_start`), used to detect when a query extends past CPSC's
 * stop-use warning listing `Last-Modified` date.
 */
function effectiveSearchEnd(
  dateStart: string | undefined,
  dateEnd: string | undefined,
  today: string,
): string {
  if (dateEnd) return dateEnd;
  return dateStart && dateStart > today ? dateStart : today;
}

/**
 * Renders multi-line CPSC description prose as a Markdown-escaped blockquote.
 * Callers must leave a blank line after the returned block so CommonMark lazy
 * continuation does not pull following lines into the quote.
 */
function asSourceText(text: string): string {
  return md(text)
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

const recallSchema = z
  .object({
    notice_type: z
      .enum(NOTICE_TYPES)
      .describe(
        'Whether this record is a formal recall ("recall") or a CPSC stop-use product safety warning ("warning").',
      ),
    recall_number: z
      .string()
      .optional()
      .describe(
        'Recall identifier: 5 digits, e.g. "25043", with a letter a–d on some 1998–2001 records, e.g. "99003a". Present on recalls; omitted on stop-use warnings. Pass to cpsc_get_recall for full detail.',
      ),
    warning_number: z
      .string()
      .optional()
      .describe(
        'Compact 5-digit CPSC stop-use warning identifier (e.g. "27155") on numbered warnings; omitted on recalls and unnumbered warnings. Pass to cpsc_get_recall with notice_type "warning" for full detail.',
      ),
    superseded_by_recall: z
      .string()
      .optional()
      .describe(
        'Compact CPSC recall number (e.g. "26792") when a stop-use warning was later converted into a formal recall; pass to cpsc_get_recall with notice_type "recall" for the recall record.',
      ),
    recall_date: z.string().describe('Date the notice was issued, ISO 8601.'),
    last_updated: z
      .string()
      .optional()
      .describe(
        'Date last published, ISO 8601. Present on primary recall feed records; omitted on listing-sourced recalls and stop-use warnings.',
      ),
    title: z.string().describe('Official recall or stop-use warning title.'),
    description: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Full notice description including product identification details. Included only when include contains "description". Null when CPSC published the record without a description.',
      ),
    hazards: z
      .array(z.string().describe('Hazard description — what is dangerous.'))
      .describe('Hazard descriptions — what is dangerous about this product.'),
    remedy_options: z
      .array(z.string().describe('Remedy type.'))
      .optional()
      .describe(
        `${REMEDY_OPTIONS_DESCRIPTION} Multiple may apply. When CPSC's recall listing marks a recall "No Remedy Available" while the primary recall feed does not, the listing's classifications replace remedy_options and data_quality_notes records the withdrawal. Present on recalls; omitted on stop-use warnings. Read remedy_summary for instructions. If missing, consult the CPSC notice using the guidance in source_note.`,
      ),
    remedy_summary: z
      .string()
      .describe(
        'Full remedy or consumer action instructions — what the consumer should do and how to claim.',
      ),
    injuries: z
      .string()
      .describe(
        'CPSC incident and injury narrative, or an empty string if absent. Read the narrative before counting incidents: it can say that no injuries or deaths were reported.',
      ),
    products: z
      .array(productSchema)
      .describe('Products covered by this notice. A notice may cover multiple products.'),
    upcs: z
      .array(z.string().describe('UPC code.'))
      .describe(
        'UPC codes for this recall (sparse — ~4% of records have UPCs). CPSC lists UPCs for the recall as a whole, not per product, so on a recall covering several products a UPC cannot be tied to one of them.',
      ),
    manufacturers: z
      .array(z.string().describe('Manufacturer name.'))
      .describe('Manufacturer names. Often empty — importer or retailer may be listed instead.'),
    importers: z.array(z.string().describe('Importer name.')).describe('Importer company names.'),
    retailers: z
      .array(z.string().describe('Retailer name and sale details.'))
      .describe(
        'Retailer names and sale details (narrative text including stores, dates, price range).',
      ),
    distributors: z
      .array(z.string().describe('Distributor name.'))
      .describe('Distributor company names.'),
    manufacturer_countries: z
      .array(z.string().describe('Country of manufacture.'))
      .describe(
        'Countries of manufacture as supplied by CPSC. Empty when CPSC omitted country (common before 2002).',
      ),
    ...noticeSchema.shape,
    images: z
      .array(
        z
          .object({
            url: z.string().describe('Image URL.'),
            caption: z.string().describe('Image caption.'),
          })
          .describe('An image from the recall notice.'),
      )
      .describe('Product images from the recall notice.'),
    coordinated_recalls: z
      .array(z.string().describe('URL of a coordinated recall by another agency.'))
      .describe('URLs of coordinated recalls by other agencies (e.g., Health Canada).'),
    data_quality_notes: z
      .array(z.string().describe('One issue observed in the CPSC record.'))
      .describe(
        'The server flags absent hazard text, missing product entries, a malformed cpsc_url, listing-sourced recall provenance, withdrawn-remedy listing overrides, or an unnumbered stop-use warning. These checks do not assess the notice itself. Empty when no issues were detected.',
      ),
  })
  .describe('A CPSC recall or stop-use product safety warning record.');

const countsSchema = z.object({
  by_year: z
    .array(
      z
        .object({
          year: z.string().describe('Four-digit recall issue year (from recall_date).'),
          recalls: z.number().describe('Number of matching recalls issued in this year.'),
        })
        .describe('Recall count for one issue year.'),
    )
    .describe('Matching recalls grouped by issue year, sorted ascending by year.'),
  by_remedy_option: z
    .array(
      z
        .object({
          option: z
            .string()
            .describe(
              'Canonical CPSC remedy option, or "unspecified" when a recall carries no canonical remedy option.',
            ),
          recalls: z.number().describe('Number of matching recalls carrying this remedy option.'),
        })
        .describe('Recall count for one remedy option.'),
    )
    .describe(
      'Matching recalls grouped by canonical remedy option, sorted descending by recalls then alphabetically. A recall with multiple remedies counts once under each, so totals can exceed total_found.',
    ),
  by_country: z
    .array(
      z
        .object({
          country: z
            .string()
            .describe(
              'Normalized country of manufacture (parenthesized notes, leading "The", and trailing periods stripped; US aliases folded to "United States"), or "unspecified" when omitted.',
            ),
          recalls: z
            .number()
            .describe('Number of matching recalls naming this country of manufacture.'),
        })
        .describe('Recall count for one country of manufacture.'),
    )
    .describe(
      'Matching recalls grouped by country of manufacture, sorted descending by recalls then alphabetically. A recall naming multiple countries counts once under each, so totals can exceed total_found.',
    ),
});

type SearchRecall = z.infer<typeof recallSchema>;
type SearchCounts = z.infer<typeof countsSchema>;

interface CountableNotice {
  readonly countries: readonly string[];
  readonly date: string;
  readonly remedyOptions: readonly string[];
}

/** Shapes one primary recall feed record for the response. */
function toSearchRecall(
  r: RawRecall,
  includeDescription: boolean,
  extraNotes?: readonly string[],
): SearchRecall {
  const hazards = r.Hazards.map((h) => h.Name).filter(Boolean);
  const products = r.Products.map(recallProduct);

  const data_quality_notes: string[] = [];
  if (hazards.length === 0) {
    data_quality_notes.push('CPSC listed no hazard description for this recall.');
  }
  if (products.length === 0) {
    data_quality_notes.push('CPSC listed no product entries for this recall.');
  }
  const notice = recallNotice(r.URL, data_quality_notes);
  if (extraNotes) {
    data_quality_notes.push(...extraNotes);
  }

  return {
    notice_type: 'recall',
    recall_number: r.RecallNumber,
    recall_date: r.RecallDate.slice(0, 10),
    last_updated: r.LastPublishDate.slice(0, 10),
    title: r.Title,
    ...(includeDescription ? { description: r.Description } : {}),
    hazards,
    remedy_options: r.RemedyOptions.map((o) => o.Option).filter(Boolean),
    remedy_summary: r.Remedies.map((rem) => rem.Name)
      .filter(Boolean)
      .join(' '),
    injuries: names(r.Injuries).filter(Boolean).join(' '),
    products,
    upcs: r.ProductUPCs.map((u) => u.UPC).filter(Boolean),
    manufacturers: r.Manufacturers.map((m) => m.Name).filter(Boolean),
    importers: r.Importers.map((i) => i.Name).filter(Boolean),
    retailers: r.Retailers.map((ret) => ret.Name).filter(Boolean),
    distributors: r.Distributors.map((d) => d.Name).filter(Boolean),
    manufacturer_countries: r.ManufacturerCountries.map((c) => c.Country).filter(Boolean),
    ...notice,
    images: r.Images.map((img) => ({ url: img.URL, caption: img.Caption })),
    coordinated_recalls: r.Inconjunctions.map((inj) => inj.URL).filter(Boolean),
    data_quality_notes,
  };
}

/** Shapes one listing-sourced missing recall for the response. */
function toListingSearchRecall(r: ListingRecall, includeDescription: boolean): SearchRecall {
  const hazards = [...r.hazards];
  const products = r.products.map(recallProduct);

  const data_quality_notes: string[] = [];
  if (hazards.length === 0) {
    data_quality_notes.push('CPSC listed no hazard description for this recall.');
  }
  if (products.length === 0) {
    data_quality_notes.push('CPSC listed no product entries for this recall.');
  }
  data_quality_notes.push(r.sourceNote);

  return {
    notice_type: 'recall',
    recall_number: r.recallNumber,
    recall_date: r.recallDate,
    title: r.title,
    ...(includeDescription ? { description: r.description } : {}),
    hazards,
    remedy_options: [...r.remedyOptions],
    remedy_summary: r.remedySummary,
    injuries: r.injuries,
    products,
    upcs: [],
    manufacturers: [...r.manufacturers],
    importers: [...r.importers],
    retailers: [...r.retailers],
    distributors: [...r.distributors],
    manufacturer_countries: [...r.manufacturerCountries],
    ...(r.cpscUrlCorrected !== undefined ? { cpsc_url_corrected: r.cpscUrlCorrected } : {}),
    images: [],
    coordinated_recalls: [],
    data_quality_notes,
  };
}

/** Shapes one stop-use product safety warning for the response. */
function toWarningSearchRecall(w: SafetyWarning, includeDescription: boolean): SearchRecall {
  const hazards = [...w.hazards];
  const products = w.products.map(recallProduct);

  const data_quality_notes: string[] = [];
  if (hazards.length === 0) {
    data_quality_notes.push('CPSC listed no hazard description for this stop-use warning.');
  }
  if (products.length === 0) {
    data_quality_notes.push('CPSC listed no product entries for this stop-use warning.');
  }
  if (w.warningNumber === undefined) {
    data_quality_notes.push('CPSC published this stop-use warning without a warning number.');
  }

  return {
    notice_type: 'warning',
    ...(w.warningNumber !== undefined ? { warning_number: w.warningNumber } : {}),
    ...(w.supersededByRecall !== undefined ? { superseded_by_recall: w.supersededByRecall } : {}),
    recall_date: w.warningDate,
    title: w.title,
    ...(includeDescription ? { description: w.description } : {}),
    hazards,
    remedy_summary: w.consumerAction,
    injuries: w.injuries,
    products,
    upcs: [],
    manufacturers: [...w.manufacturers],
    importers: [...w.importers],
    retailers: [...w.retailers],
    distributors: [...w.distributors],
    manufacturer_countries: [...w.manufacturerCountries],
    ...(w.cpscUrlCorrected !== undefined ? { cpsc_url_corrected: w.cpscUrlCorrected } : {}),
    images: [],
    coordinated_recalls: [],
    data_quality_notes,
  };
}

/** Aggregates pre-paging counts by issue year, canonical remedy option, and normalized country. */
function computeCounts(matched: readonly CountableNotice[]): SearchCounts {
  if (matched.length === 0) {
    return { by_year: [], by_remedy_option: [], by_country: [] };
  }

  const yearCounts = new Map<string, number>();
  const remedyCounts = new Map<string, number>();
  const countryCounts = new Map<string, number>();

  for (const r of matched) {
    const year = r.date.slice(0, 4);
    if (year) yearCounts.set(year, (yearCounts.get(year) ?? 0) + 1);

    const remedies = new Set<string>();
    for (const option of r.remedyOptions) {
      if (CANONICAL_REMEDY_OPTIONS.has(option)) remedies.add(option);
    }
    if (remedies.size === 0) {
      remedyCounts.set('unspecified', (remedyCounts.get('unspecified') ?? 0) + 1);
    } else {
      for (const option of remedies) {
        remedyCounts.set(option, (remedyCounts.get(option) ?? 0) + 1);
      }
    }

    const countries = new Set<string>();
    for (const rawCountry of r.countries) {
      const normalized = normalizeCountryLabel(rawCountry);
      if (normalized) countries.add(normalized);
    }
    if (countries.size === 0) {
      countryCounts.set('unspecified', (countryCounts.get('unspecified') ?? 0) + 1);
    } else {
      for (const country of countries) {
        countryCounts.set(country, (countryCounts.get(country) ?? 0) + 1);
      }
    }
  }

  const byDescCountThenName = (a: [string, number], b: [string, number]) =>
    b[1] - a[1] || a[0].localeCompare(b[0], 'en');

  return {
    by_year: [...yearCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b, 'en'))
      .map(([year, recalls]) => ({ year, recalls })),
    by_remedy_option: [...remedyCounts.entries()]
      .sort(byDescCountThenName)
      .map(([option, recalls]) => ({ option, recalls })),
    by_country: [...countryCounts.entries()]
      .sort(byDescCountThenName)
      .map(([country, recalls]) => ({ country, recalls })),
  };
}

interface FilterCriteria {
  readonly countryFilter: CountryFilter | undefined;
  readonly dateEnd: string | undefined;
  readonly dateStart: string | undefined;
  readonly hazardFilter: AppliedFilter | undefined;
  readonly otherFilters: readonly AppliedFilter[];
  readonly remedyOption: string | undefined;
  readonly upcQuery: UpcQuery | undefined;
}

/** Filters listing-sourced recalls by all active search criteria, tracking pre-hazard count. */
function filterListingRecalls(recalls: readonly ListingRecall[], criteria: FilterCriteria) {
  const { hazardFilter } = criteria;
  const beforeHazard = recalls.filter(
    (r) =>
      (!criteria.dateStart || r.recallDate >= criteria.dateStart) &&
      (!criteria.dateEnd || r.recallDate <= criteria.dateEnd) &&
      criteria.otherFilters.every((f) => matchesNormalizedWords(f.listingText(r), f.words)) &&
      (!criteria.countryFilter ||
        matchesManufacturerCountry(r.manufacturerCountries, criteria.countryFilter.words)) &&
      (!criteria.remedyOption || r.remedyOptions.includes(criteria.remedyOption)) &&
      (!criteria.upcQuery || matchesListingUpc(r.description, criteria.upcQuery)),
  );
  const matched = hazardFilter
    ? beforeHazard.filter((r) =>
        matchesNormalizedWords(hazardFilter.listingText(r), hazardFilter.words),
      )
    : beforeHazard;
  return { matchedBeforeHazard: beforeHazard, matched };
}

/** Filters stop-use warnings by all active search criteria, tracking pre-hazard count. */
function filterWarnings(warnings: readonly SafetyWarning[], criteria: FilterCriteria) {
  const { hazardFilter } = criteria;
  const beforeHazard = warnings.filter(
    (w) =>
      (!criteria.dateStart || w.warningDate >= criteria.dateStart) &&
      (!criteria.dateEnd || w.warningDate <= criteria.dateEnd) &&
      criteria.otherFilters.every((f) => matchesNormalizedWords(f.warningText(w), f.words)) &&
      (!criteria.countryFilter ||
        matchesManufacturerCountry(w.manufacturerCountries, criteria.countryFilter.words)) &&
      (!criteria.upcQuery || matchesListingUpc(w.description, criteria.upcQuery)),
  );
  const matched = hazardFilter
    ? beforeHazard.filter((w) =>
        matchesNormalizedWords(hazardFilter.warningText(w), hazardFilter.words),
      )
    : beforeHazard;
  return { matchedBeforeHazard: beforeHazard, matched };
}

/** One recall or stop-use warning `content[]` block. */
function renderRecallBlock(r: SearchRecall): string {
  const lines: string[] = [];
  const headingId =
    r.recall_number !== undefined
      ? `[${r.recall_number}]`
      : r.warning_number !== undefined
        ? `[Warning ${md(r.warning_number)}]`
        : '[Unnumbered warning]';
  lines.push(`## ${headingId} — ${md(r.title)} (${r.recall_date})`);
  lines.push('CPSC source fields:');
  lines.push(`**Notice type:** ${r.notice_type}`);
  if (r.recall_number !== undefined && r.warning_number !== undefined) {
    lines.push(`**Warning number:** ${md(r.warning_number)}`);
  }
  if (r.superseded_by_recall !== undefined) {
    lines.push(
      `**Superseded by recall:** ${md(r.superseded_by_recall)} (call cpsc_get_recall with recall_number "${md(r.superseded_by_recall)}" and notice_type "recall")`,
    );
  }
  if (r.last_updated !== undefined) {
    lines.push(`**Last updated:** ${r.last_updated}`);
  }

  const hazardText = r.hazards.length > 0 ? md(r.hazards.join('; ')) : 'Not specified';
  lines.push(`**Hazard:** ${hazardText}`);

  if (r.remedy_options !== undefined) {
    const remedyTypes =
      r.remedy_options.length > 0 ? md(r.remedy_options.join(', ')) : 'Not specified';
    const remedyText = r.remedy_summary ? md(r.remedy_summary) : 'See CPSC recall page.';
    lines.push(`**Remedy:** ${remedyTypes} — ${remedyText}`);
  } else {
    const actionText = r.remedy_summary ? md(r.remedy_summary) : 'See CPSC warning page.';
    lines.push(`**Consumer action:** ${actionText}`);
  }
  lines.push(`**Incidents / injuries:** ${r.injuries ? md(r.injuries) : 'Not specified'}`);

  const productNames = r.products
    .map(
      (p) =>
        `${md(p.name)} (${p.units_recalled ? md(p.units_recalled) : 'units not specified'})${renderCategory(p)}`,
    )
    .join('; ');
  lines.push(`**Products:** ${productNames || 'Not specified'}`);

  if (r.upcs.length > 0) {
    lines.push(`**UPCs:** ${md(r.upcs.join(', '))}`);
  }

  const soldBy = r.retailers.length > 0 ? md(r.retailers.join('; ')) : 'Not specified';
  lines.push(`**Sold by:** ${soldBy}`);

  /**
   * Manufacturer, importer, and distributor are distinct roles and CPSC org names contain
   * commas, so each role gets its own line and entries are separated with '; '.
   */
  if (r.manufacturers.length > 0) {
    lines.push(`**Manufacturer:** ${md(r.manufacturers.join('; '))}`);
  }
  if (r.importers.length > 0) {
    lines.push(`**Importer:** ${md(r.importers.join('; '))}`);
  }
  if (r.manufacturers.length === 0 && r.importers.length === 0) {
    lines.push('**Manufacturer/Importer:** Not specified');
  }
  if (r.distributors.length > 0) {
    lines.push(`**Distributor:** ${md(r.distributors.join('; '))}`);
  }
  if (r.manufacturer_countries.length > 0) {
    lines.push(`**Country of manufacture:** ${md(r.manufacturer_countries.join('; '))}`);
  }

  if (r.description !== undefined) {
    if (r.description !== null && r.description.trim().length > 0) {
      lines.push('**Description:**');
      lines.push(asSourceText(r.description));
      lines.push('');
    } else {
      lines.push(`**Description:** ${ABSENT_TEXT}`);
    }
  }

  if (r.images.length > 0) {
    const imgList = r.images.map((img) => markdownImage(img.caption, img.url)).join('; ');
    lines.push(`**Images (${r.images.length}):** ${imgList}`);
  } else {
    lines.push(`**Images:** None`);
  }
  if (r.coordinated_recalls.length > 0) {
    const links = r.coordinated_recalls.map((url) => markdownLink(url, url)).join('; ');
    lines.push(`**Coordinated recalls:** ${links}`);
  }
  lines.push(renderNotice(r.notice_type === 'warning' ? 'View warning' : 'View recall', r));
  if (r.data_quality_notes.length > 0) {
    lines.push(`**Data quality (server-assessed):** ${r.data_quality_notes.map(md).join(' ')}`);
  }
  lines.push('---');
  return lines.join('\n');
}

/** Pre-paging breakdown section rendered when `include` contains `"counts"`. */
function renderCounts(counts: SearchCounts, isWarningResult: boolean): string {
  const byYear =
    counts.by_year.length > 0
      ? counts.by_year.map((b) => `${md(b.year)}: ${b.recalls}`).join(', ')
      : 'None';
  const byRemedy =
    counts.by_remedy_option.length > 0
      ? counts.by_remedy_option.map((b) => `${md(b.option)}: ${b.recalls}`).join(', ')
      : 'None';
  const byCountry =
    counts.by_country.length > 0
      ? counts.by_country.map((b) => `${md(b.country)}: ${b.recalls}`).join('; ')
      : 'None';
  const heading = isWarningResult
    ? '## Counts (all matching stop-use warnings)'
    : '## Counts (all matching recalls)';
  const caveat = isWarningResult
    ? 'Multi-country counts can exceed total_found because a stop-use warning naming multiple countries counts once under each; stop-use warnings do not carry remedy_option classifications.'
    : 'Multi-remedy and multi-country counts can exceed total_found because a recall with multiple values counts once under each.';
  return [
    heading,
    `**By year:** ${byYear}`,
    `**By remedy option:** ${byRemedy}`,
    `**By country:** ${byCountry}`,
    caveat,
    '---',
  ].join('\n');
}

interface PageState {
  cpsc_jurisdiction: string;
  has_more: boolean;
  listing_date?: string | undefined;
  offset: number;
  source_note: string;
  total_found: number;
  truncated: boolean;
  warnings_found?: number | undefined;
  warnings_listing_date?: string | undefined;
}

/** The text after the record blocks, for a page that returned `returned` records. */
function renderFooter(page: PageState, returned: number, isWarningResult: boolean): string {
  const truncNote = page.truncated ? ' (truncated)' : '';
  const paging = page.has_more
    ? ` More available — repeat with offset ${page.offset + returned}.`
    : '';
  const noun = isWarningResult ? 'stop-use warnings' : 'recalls';
  const window =
    page.total_found === 0
      ? `No ${noun} matched the search criteria.`
      : `Showing ${returned} of ${page.total_found} ${noun}${truncNote}, starting at offset ${page.offset}.${paging}`;
  const lines = [window];
  if (page.warnings_found !== undefined) {
    lines.push(
      page.warnings_found > 0
        ? `Stop-use warnings also matching: ${page.warnings_found} (call cpsc_search_recalls with notice_type: "warning" to list them).`
        : `Stop-use warnings also matching: ${page.warnings_found}.`,
    );
  }
  if (page.listing_date !== undefined) {
    lines.push(`Warning listing updated: ${page.listing_date}`);
  }
  if (
    page.warnings_listing_date !== undefined &&
    page.warnings_listing_date !== page.listing_date
  ) {
    lines.push(`Warning listing updated: ${page.warnings_listing_date}`);
  }
  lines.push(`Source: ${page.source_note}`);
  lines.push(`CPSC jurisdiction: ${page.cpsc_jurisdiction}`);
  return lines.join('\n');
}

/**
 * Why nothing matched, and which criterion to relax first. A suggestion never drops the
 * only criterion, since a search with none fails `missing_criteria`.
 */
function zeroMatchNotice(
  filters: readonly AppliedFilter[],
  matchedBeforeHazard: number,
  hasDateBound: boolean,
  hasRemedyOption: boolean,
  hasUpc: boolean,
  hasCountry: boolean,
  noticeType: NoticeType,
  warningsFound?: number,
  warningLag?: { readonly dateStart: string | undefined; readonly listingDate: string },
): string {
  const isWarning = noticeType === 'warning';
  if (
    isWarning &&
    warningLag !== undefined &&
    warningLag.dateStart !== undefined &&
    warningLag.dateStart > warningLag.listingDate
  ) {
    return [
      `CPSC's stop-use warning listing was last updated ${warningLag.listingDate}, so stop-use warnings issued after ${warningLag.listingDate} are not yet in the listing (date_start ${warningLag.dateStart} is after ${warningLag.listingDate}).`,
      `Check cpsc.gov for newer stop-use warnings, or lower date_start to ${warningLag.listingDate} or earlier to search older warnings.`,
      JURISDICTION,
    ].join(' ');
  }
  const plural = isWarning ? 'stop-use warnings' : 'recalls';
  const singular = isWarning ? 'stop-use warning' : 'recall';
  const parts = [
    isWarning && warningLag !== undefined
      ? `No stop-use warnings in CPSC's listing (last updated ${warningLag.listingDate}) matched every search criterion.`
      : `No ${plural} matched every search criterion.`,
  ];
  if (!isWarning && warningsFound !== undefined && warningsFound > 0) {
    parts.push(
      `${warningsFound} CPSC stop-use warning${warningsFound === 1 ? '' : 's'} also matched — call cpsc_search_recalls with notice_type: "warning" to list them.`,
    );
  }
  const hazardOnly =
    filters.length === 1 &&
    filters[0]?.key === 'hazard_search' &&
    !hasDateBound &&
    !hasRemedyOption &&
    !hasUpc &&
    !hasCountry;
  if (hazardOnly) {
    parts.push(
      isWarning
        ? "No stop-use warning's hazard descriptions, product names, consumer action instructions, or titles contain every hazard_search word — try another hazard term."
        : "No recall's hazard descriptions, product names, remedy instructions, or recall titles contain every hazard_search word — try another hazard term.",
    );
  } else if (filters.some((f) => f.key === 'hazard_search') && matchedBeforeHazard > 0) {
    parts.push(
      `${matchedBeforeHazard} ${matchedBeforeHazard === 1 ? singular : plural} matched before hazard_search was applied, and hazard_search removed all of them — try another hazard term or drop hazard_search.`,
    );
  }
  if (filters.some((f) => f.words.length > 1)) {
    parts.push(
      'A text filter with several words matches only records that contain every word — try fewer words.',
    );
  }
  if (filters.some((f) => f.key === 'manufacturer')) {
    parts.push(
      isWarning
        ? 'Many stop-use warnings name the seller, importer, or retailer rather than the manufacturer — try the same name in importer, retailer, or distributor.'
        : 'Many recalls name the importer, retailer, or distributor rather than the manufacturer — try the same name in importer, retailer, or distributor.',
    );
  }
  if (filters.some((f) => f.key === 'injury_search')) {
    parts.push(
      isWarning
        ? 'Some stop-use warnings have no incident narrative. Try another term or search by product.'
        : 'Some recalls have no incident narrative. Try another term or search by product.',
    );
  }
  if (hasRemedyOption) {
    parts.push(
      'Records with unclassified remedies cannot match remedy_option. Try searching the instructions with remedy.',
    );
  }
  if (hasUpc) {
    parts.push(
      isWarning
        ? 'CPSC stop-use warnings rarely include UPCs. A UPC miss does not rule out a warning. Search by brand and product next.'
        : 'CPSC records rarely include UPCs. A UPC miss does not rule out a recall. Search by brand and product next.',
    );
  }
  if (hasCountry) {
    parts.push(
      isWarning
        ? 'Many CPSC stop-use warnings omit country of manufacture, so a country filter skips warnings that omit it.'
        : 'Country of manufacture is missing from most recalls before 2002, so a country filter skips older records that omit it.',
    );
  }
  if (hasDateBound) {
    parts.push(
      filters.length > 0 || hasRemedyOption || hasUpc || hasCountry
        ? 'Widen or drop the date bounds.'
        : 'Widen the date bounds.',
    );
  }
  if (isWarning && warningLag !== undefined) {
    parts.push(
      `Stop-use warnings issued after ${warningLag.listingDate} are not yet in CPSC's warning listing.`,
    );
  }
  parts.push(JURISDICTION);
  return parts.join(' ');
}

const textFilterSchema = (description: string) =>
  z
    .string()
    .max(500)
    .refine(isBlankOrHasSearchWords, EMPTY_FILTER_ERROR)
    .optional()
    .describe(description);

/** Creates the list definition for the configured limit policy. */
export function createCpscSearchRecalls(clampLimits: boolean) {
  const paging = createCountPaging('cpsc_search_recalls', PAGE_CEILING, clampLimits);
  return tool('cpsc_search_recalls', {
    title: 'Search CPSC Recalls',
    description: `Search consumer product recalls and stop-use product safety warnings from the CPSC (Consumer Product Safety Commission) — toys, electronics, furniture, appliances, children's products, tools, and clothing. Set notice_type to "recall" (default) for formal product recalls (also reporting warnings_found when stop-use warnings match the same criteria) or "warning" for CPSC stop-use product safety warnings. Give at least one filter or date bound; to browse the latest recalls or warnings without one, use cpsc_get_recent. Filters combine with AND, and a text filter matches records whose field contains every one of its words, in any order — each word as a case-insensitive substring with no stemming, so "fire" also matches fireworks and "battery" misses batteries; search a stem instead ("batter" finds battery and batteries). Apostrophes, accents, trademark/copyright marks, dashes, surrounding quotes, and standalone & vs "and" are normalized (inch marks like 10" stay intact), and hyphenated words (such as "bed-rail") also match spaced or joined forms while numeric codes (such as "10-20") stay literal, though omitting a mid-word apostrophe or mark (such as "ONeill" for "O'Neill") can still miss. Start with query when you have a brand or store and a product — it matches across title, product names, and manufacturer, importer, retailer, and distributor names; narrow with title_search (CPSC titles carry the brand, product, and hazard phrasing) or a specific role filter. For hazard types ("fire", "choking", "burn"), use hazard_search, which matches hazard descriptions, product names, remedy instructions, and recall titles. Use injury_search for incident narratives, remedy_option for a classified remedy (recalls only), manufacturer_country for country of manufacture, and upc for barcode candidates. Use include with "description" to return full descriptions on every row or "counts" for pre-paging totals by year, remedy option, and country. When manufacturer finds nothing, try query, importer, retailer, or distributor: many recalls name one of those as the responsible company. Page past limit with offset — total_found counts every match and has_more says whether more remain; a page holds up to ${PAGE_CEILING} recalls. Continue by adding the number returned to offset. Pass a recall_number or warning_number to cpsc_get_recall for the full record, including the complete description, and all images. For CPSC staff Notices of Violation (requested corrective actions that may not lead to a recall), check cpsc_search_violations. CPSC jurisdiction: consumer products, including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks; food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.`,
    annotations: { readOnlyHint: true, idempotentHint: true },

    /**
     * `Hazard` is the upstream CPSC query parameter, so a caller working from the
     * saferproducts.gov API docs reaches for that spelling. It maps one-to-one onto
     * `hazard_search`, the working replacement for a parameter CPSC never matches.
     */
    inputAliases: { hazard: 'hazard_search' },

    input: z.object({
      notice_type: z
        .enum(NOTICE_TYPES)
        .default('recall')
        .describe(
          'Type of CPSC notice to search: "recall" (default) for formal product recalls, or "warning" for CPSC stop-use product safety warnings.',
        ),
      query: textFilterSchema(
        'General keyword search across title, product names, and manufacturer, importer, retailer, or distributor names — not descriptions. Matches notices where every word appears across those fields, in any order, each as a case-insensitive substring with no stemming, e.g. "Walmart space heater", "Target high chair", "Graco stroller". Normalizes apostrophes, accents, marks, dashes, quotes, and standalone &; hyphenated words (such as "bed-rail") also match spaced or joined forms while numeric codes stay literal; omitting a mid-word apostrophe or mark (e.g. "ONeill") can still miss. Start here when you have a brand or store and a product; narrow with title_search or a specific role filter.',
      ),
      product_name: textFilterSchema(
        'Product name to search for, e.g. "crib", "space heater", "bicycle". Matches recalls whose product names contain every word, in any order, each as a case-insensitive substring with no stemming — partial words work. Normalizes apostrophes, accents, marks, dashes, quotes, and standalone &; hyphenated words also match spaced or joined forms while numeric codes stay literal; omitting a mid-word apostrophe or mark (e.g. "ONeill") can still miss.',
      ),
      manufacturer: textFilterSchema(
        'Manufacturer name, e.g. "Samsung", "LEGO". Matches recalls whose manufacturer names contain every word, in any order, each as a case-insensitive substring with no stemming. Normalizes apostrophes, accents, marks, dashes, quotes, and standalone &; hyphenated words also match spaced or joined forms while numeric codes stay literal; omitting a mid-word apostrophe or mark (e.g. "ONeill") can still miss. Many recalls name the importer, retailer, or distributor rather than the manufacturer — try query or those role filters when this finds nothing.',
      ),
      retailer: textFilterSchema(
        'Retailer name, e.g. "Walmart", "Target", "Amazon". Matches recalls whose retailer text (store name, dates sold, and price) contains every word, in any order, each as a case-insensitive substring with no stemming. Normalizes apostrophes, accents, marks, dashes, quotes, and standalone &; hyphenated words also match spaced or joined forms while numeric codes stay literal; omitting a mid-word apostrophe or mark (e.g. "ONeill") can still miss.',
      ),
      importer: textFilterSchema(
        'Importer company name. Matches recalls whose importer names contain every word, in any order, each as a case-insensitive substring with no stemming. Normalizes apostrophes, accents, marks, dashes, quotes, and standalone &; hyphenated words also match spaced or joined forms while numeric codes stay literal; omitting a mid-word apostrophe or mark (e.g. "ONeill") can still miss. Use when searching for recalls by the company that brought the product into the US.',
      ),
      distributor: textFilterSchema(
        'Distributor company name, e.g. "Walmart", "Costco". Matches recalls whose distributor names contain every word, in any order, each as a case-insensitive substring with no stemming — a role distinct from retailer and importer, and listed on far fewer recalls. Normalizes apostrophes, accents, marks, dashes, quotes, and standalone &; hyphenated words also match spaced or joined forms while numeric codes stay literal; omitting a mid-word apostrophe or mark (e.g. "ONeill") can still miss.',
      ),
      title_search: textFilterSchema(
        'Keyword search within the recall title, e.g. "chandelier", "space heater", "Graco crib". Matches titles containing every word, in any order, each as a case-insensitive substring with no stemming. Normalizes apostrophes, accents, marks, dashes, quotes, and standalone &; hyphenated words also match spaced or joined forms while numeric codes stay literal; omitting a mid-word apostrophe or mark (e.g. "ONeill") can still miss. CPSC titles name the brand, the product, and the hazard; use query first when brand or store and product may sit in different fields, or title_search to narrow to titles.',
      ),
      description_search: textFilterSchema(
        'Keyword search within the recall description only — not the title, hazard text, or remedy instructions; matches descriptions containing every word, in any order, each as a case-insensitive substring with no stemming. Normalizes apostrophes, accents, marks, dashes, quotes, and standalone &; hyphenated words also match spaced or joined forms while numeric codes stay literal; omitting a mid-word apostrophe or mark (e.g. "ONeill") can still miss. Use for product details not captured in product_name — model numbers, colors, sale channels. For hazard concepts, prefer hazard_search; for the recall headline, prefer title_search.',
      ),
      remedy: textFilterSchema(
        'Keyword search within the free-text remedy instructions, e.g. "repair", "refund", "firmware update"; matches instructions containing every word, in any order, each as a case-insensitive substring with no stemming. Normalizes apostrophes, accents, marks, dashes, quotes, and standalone &; hyphenated words also match spaced or joined forms while numeric codes stay literal; omitting a mid-word apostrophe or mark (e.g. "ONeill") can still miss. This searches the remedy text, not the remedy_options categories — "repair" matches records whose remedy_options list only "Refund" but whose instructions describe a free repair kit. Use remedy_option for the classified category. Use hazard_search instead to match remedy text as one of several fields.',
      ),
      remedy_option: z
        .preprocess(
          (value) => {
            if (typeof value !== 'string') return value;
            const folded = value.trim().toLowerCase();
            return folded
              ? (REMEDY_OPTIONS.find((option) => option.toLowerCase() === folded) ?? value)
              : undefined;
          },
          z
            .enum(REMEDY_OPTIONS, {
              error: `Choose one remedy option: ${REMEDY_OPTIONS.join(', ')}.`,
            })
            .optional(),
        )
        .optional()
        .describe(
          'One CPSC remedy classification (recalls only; rejected when notice_type is "warning"). Includes recalls whose remedy CPSC later marked "No Remedy Available" in its recall listing, and excludes superseded classifications on those recalls. Use remedy to search instructions, including recalls with no classification and stop-use warnings.',
        ),
      injury_search: textFilterSchema(
        'Keyword search within the CPSC incident and injury narrative. Matches every word in any order as a case-insensitive substring with no stemming. Normalizes apostrophes, accents, marks, dashes, quotes, and standalone &; hyphenated words also match spaced or joined forms while numeric codes stay literal; omitting a mid-word apostrophe or mark (e.g. "ONeill") can still miss. Read the narrative: it can deny that an incident occurred, and some recalls have no narrative.',
      ),
      upc: z
        .string()
        .regex(
          UPC_INPUT_PATTERN,
          'Enter 6–14 digits with at most one ASCII space or hyphen between digits.',
        )
        .optional()
        .describe(
          'Search structured UPCs and numeric candidates in descriptions by full code or trailing digits. Enter 6–14 digits with at most one ASCII space or hyphen between digits. Adjacent codes in descriptions count separately. Spacing can be ambiguous, so confirm a hit in the full recall. CPSC rarely lists UPCs, so a miss calls for a brand and product search.',
        ),
      hazard_search: textFilterSchema(
        'Hazard or safety-concept keyword, e.g. "fire", "choking", "burn", "tip-over dresser". Matches when every word appears in the hazard descriptions, product names, remedy instructions, or recall titles — each word in any of the four, in any order, as a case-insensitive substring with no stemming. Normalizes apostrophes, accents, marks, dashes, quotes, and standalone &; hyphenated words also match spaced or joined forms while numeric codes stay literal; omitting a mid-word apostrophe or mark (e.g. "ONeill") can still miss. The filter to use for hazard types; combine it with another filter to narrow a broad hazard.',
      ),
      manufacturer_country: z
        .string()
        .max(500)
        .refine(isBlankOrHasCountryWords, EMPTY_COUNTRY_ERROR)
        .optional()
        .describe(
          'Country of manufacture, e.g. "Vietnam", "United States", "South Korea". Matches whole words within a single country entry, folding US variants (US, U.S, U.S., U.S.A, U.S.A., USA, United State, United Stateso) to "United States" so "US" skips Austria and Australia while "Vietnam" matches "Vietnam (MMA008)" and "Korea" matches "South Korea". Most recalls before 2002 omit country.',
        ),
      include: z
        .array(z.enum(INCLUDE_SECTIONS))
        .optional()
        .describe(
          'Optional extra data to include: "description" adds each recall\'s full description text (null when CPSC omitted it), and "counts" adds pre-paging summary totals by year, remedy option, and country. Not a search criterion and omitted from effectiveQuery.',
        ),
      date_start: z
        .union([z.literal(''), z.iso.date().describe('ISO 8601 date: "YYYY-MM-DD".')])
        .optional()
        .describe(
          'Include only recalls on or after this date. ISO 8601 format: "YYYY-MM-DD". Must be a real calendar date — "2026-02-31" and "2026-99-99" are rejected.',
        ),
      date_end: z
        .union([z.literal(''), z.iso.date().describe('ISO 8601 date: "YYYY-MM-DD".')])
        .optional()
        .describe(
          'Include only recalls on or before this date. ISO 8601 format: "YYYY-MM-DD". Must be a real calendar date, and on or after date_start.',
        ),
      updated_start: z
        .union([z.literal(''), z.iso.date().describe('ISO 8601 date: "YYYY-MM-DD".')])
        .optional()
        .describe(
          'Include only recalls last published by CPSC on or after this date. ISO 8601 format: "YYYY-MM-DD". A separate axis from date_start: a 2003 recall re-published in 2025 matches updated_start "2025-01-01". Use to answer "what has CPSC updated recently". Must be a real calendar date. Recalls only; rejected when notice_type is "warning".',
        ),
      updated_end: z
        .union([z.literal(''), z.iso.date().describe('ISO 8601 date: "YYYY-MM-DD".')])
        .optional()
        .describe(
          'Include only recalls last published by CPSC on or before this date. ISO 8601 format: "YYYY-MM-DD". Must be a real calendar date, and on or after updated_start. Recalls only; rejected when notice_type is "warning".',
        ),
      limit: paging.limit,
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          'Skip this many matching records before returning results. To page through total_found, raise offset by the number of recalls the previous page returned. An offset at or past total_found returns an empty result set rather than an error.',
        ),
    }),

    output: z.object({
      recalls: z
        .array(recallSchema)
        .describe('Matching recalls or stop-use warnings, ordered newest-first.'),
      counts: countsSchema
        .optional()
        .describe(
          'Pre-paging counts across all total_found matching records, included only when include contains "counts". Counts track notices (not units or injuries); multi-remedy and multi-country counts can exceed total_found.',
        ),
      total_found: z
        .number()
        .describe(
          'Total matching records, counted after every filter is applied and before offset and limit are applied.',
        ),
      warnings_found: z
        .number()
        .optional()
        .describe(
          'Count of CPSC stop-use product safety warnings also matching these criteria (not included in total_found). Included on recall searches when compatible with the active filters and the warning listing is available; omitted with a notice otherwise.',
        ),
      listing_date: z
        .string()
        .optional()
        .describe(
          'ISO 8601 UTC date (YYYY-MM-DD) the CPSC product safety warning listing was last updated, included when notice_type is "warning".',
        ),
      warnings_listing_date: z
        .string()
        .optional()
        .describe(
          'ISO 8601 UTC date (YYYY-MM-DD) the CPSC product safety warning listing was last updated, included on recall searches whenever warnings_found is returned and the listing date is available.',
        ),
      truncated: z
        .boolean()
        .describe('True when matching records remain past this page — always equal to has_more.'),
      offset: z.number().describe('Number of matching records skipped before this window.'),
      has_more: z
        .boolean()
        .describe(
          'True when records remain past this window — call again with offset raised by the number of recalls returned.',
        ),
      cpsc_jurisdiction: z
        .string()
        .describe(
          'Which products CPSC covers, including those near the lines of other agencies, and which agencies own food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF), with a reminder to search here before routing such a product away.',
        ),
      source_note: z.string().describe(SOURCE_NOTE),
    }),

    enrichment: {
      effectiveQuery: z
        .string()
        .describe(
          'The search criteria as applied, joined with AND: notice_type="warning" when searching stop-use warnings (omitted for default recalls), each non-blank text filter and manufacturer_country trimmed, the hazard alias resolved to hazard_search, remedy_option normalized to its canonical value, UPC echoed as supplied, blank date bounds dropped, and include omitted.',
        ),
      notice: z
        .string()
        .optional()
        .describe(
          `Present when the page needs explaining: zero matches (with which criterion to relax), an offset past the last match, a page capped at ${PAGE_CEILING} recalls under a larger limit with more records remaining, matching stop-use warnings found on a recall search, warning listing lag past its last-updated date, or excluded/unavailable supplemental CPSC listings.`,
        ),
    },

    errors: [
      {
        reason: 'unsupported_warning_filter',
        code: JsonRpcErrorCode.ValidationError,
        when: 'notice_type is "warning" and updated_start, updated_end, or remedy_option was provided',
        recovery:
          'Remove updated_start, updated_end, and remedy_option when searching stop-use warnings, or set notice_type to "recall" to search formal recalls with those filters.',
      },
      {
        reason: 'missing_criteria',
        code: JsonRpcErrorCode.ValidationError,
        when: 'No search criterion was given: all filters and date bounds were omitted or blank',
        recovery:
          'Set at least one criterion — query, title_search, product_name, manufacturer, importer, retailer, distributor, description_search, remedy, remedy_option, injury_search, hazard_search, manufacturer_country, upc, or a date bound (date_start, date_end, updated_start, updated_end). To browse the latest recalls or stop-use warnings without a filter, call cpsc_get_recent instead.',
      },
      {
        reason: 'invalid_date_range',
        code: JsonRpcErrorCode.ValidationError,
        when: 'date_start is later than date_end, or updated_start is later than updated_end, so the range can never match',
        recovery:
          'Swap the two dates, or drop one of them. date_start and date_end bound the recall issue date; updated_start and updated_end bound the date CPSC last published the record.',
      },
      {
        reason: 'upstream_error',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'The CPSC recall or product safety warning service was unavailable, timed out, reported a temporary failure reading its data, or sent an unreadable response',
        recovery: 'The CPSC recall service is occasionally unavailable. Retry in a few seconds.',
        retryable: true,
      },
      {
        reason: 'upstream_rejected',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'CPSC rejected the request instead of returning records, and it rejects the same request every time',
        recovery:
          'Do not retry this request unchanged — it fails deterministically. Read the message for what CPSC rejected, then change a filter value and call again.',
        retryable: false,
      },
    ],

    async handler(input, ctx) {
      const noticeType: NoticeType = input.notice_type;
      ctx.log.info('Searching CPSC notices', {
        notice_type: noticeType,
        query: input.query,
        product_name: input.product_name,
        manufacturer: input.manufacturer,
        retailer: input.retailer,
        importer: input.importer,
        distributor: input.distributor,
        title_search: input.title_search,
        description_search: input.description_search,
        remedy: input.remedy,
        remedy_option: input.remedy_option,
        injury_search: input.injury_search,
        upc: input.upc,
        hazard_search: input.hazard_search,
        manufacturer_country: input.manufacturer_country,
        include: input.include,
        date_start: input.date_start,
        date_end: input.date_end,
        updated_start: input.updated_start,
        updated_end: input.updated_end,
        limit: input.limit,
        offset: input.offset,
      });

      /** A blank or whitespace-only text filter is omitted, as the date fields already treat "". */
      const filters = TEXT_FILTERS.flatMap((filter): AppliedFilter[] => {
        const value = input[filter.key]?.trim().split(/\s+/).join(' ');
        if (!value) return [];
        return [{ ...filter, value, words: tokenizeSearchQuery(value) }];
      });
      const countryValue = input.manufacturer_country?.trim().split(/\s+/).join(' ');
      const countryFilter: CountryFilter | undefined = countryValue
        ? { value: countryValue, words: tokenizeCountryWords(countryValue) }
        : undefined;
      const dateBounds = DATE_BOUNDS.flatMap((key) => {
        const value = input[key];
        return value ? [{ key, value }] : [];
      });

      const { remedy_option: remedyOption, upc } = input;

      if (noticeType === 'warning') {
        const unsupported = [
          ...(input.updated_start ? ['updated_start'] : []),
          ...(input.updated_end ? ['updated_end'] : []),
          ...(remedyOption ? ['remedy_option'] : []),
        ];
        if (unsupported.length > 0) {
          throw ctx.fail(
            'unsupported_warning_filter',
            `CPSC stop-use product safety warnings do not support ${unsupported.join(', ')}.`,
          );
        }
      }

      if (
        filters.length === 0 &&
        !countryFilter &&
        dateBounds.length === 0 &&
        !remedyOption &&
        !upc
      ) {
        throw ctx.fail(
          'missing_criteria',
          'cpsc_search_recalls needs at least one filter or date bound. limit and offset alone do not narrow a search.',
        );
      }

      if (input.date_start && input.date_end && input.date_start > input.date_end) {
        throw ctx.fail(
          'invalid_date_range',
          `date_start "${input.date_start}" is later than date_end "${input.date_end}".`,
        );
      }

      if (input.updated_start && input.updated_end && input.updated_start > input.updated_end) {
        throw ctx.fail(
          'invalid_date_range',
          `updated_start "${input.updated_start}" is later than updated_end "${input.updated_end}".`,
        );
      }

      const hazardFilter = filters.find((f) => f.key === 'hazard_search');
      const otherFilters = filters.filter((f) => f !== hazardFilter);
      const digits = upc?.replace(/[ -]/g, '');
      const upcQuery: UpcQuery | undefined =
        digits === undefined ? undefined : { digits, unpadded: digits.replace(/^0+/, '') };

      const criteria: FilterCriteria = {
        countryFilter,
        dateEnd: input.date_end || undefined,
        dateStart: input.date_start || undefined,
        hazardFilter,
        otherFilters,
        remedyOption,
        upcQuery,
      };

      const includes = new Set(input.include ?? []);
      const includeDescription = includes.has('description');
      const includeCounts = includes.has('counts');
      const today = toIsoDate(new Date());
      const effectiveEnd = effectiveSearchEnd(criteria.dateStart, criteria.dateEnd, today);

      const effectiveQuery = [
        ...(noticeType === 'warning' ? ['notice_type="warning"'] : []),
        ...filters.map((f) => `${f.key}=${JSON.stringify(f.value)}`),
        ...(countryFilter ? [`manufacturer_country=${JSON.stringify(countryFilter.value)}`] : []),
        ...(remedyOption ? [`remedy_option=${JSON.stringify(remedyOption)}`] : []),
        ...(upc ? [`upc=${JSON.stringify(upc)}`] : []),
        ...dateBounds.map((d) => `${d.key}=${d.value}`),
      ].join(' AND ');

      if (noticeType === 'warning') {
        let warningsResult: WarningsResult;
        try {
          warningsResult = await getCpscListingService().getWarnings(ctx, {
            includeCrossLinks: true,
          });
        } catch (err) {
          if (ctx.signal?.aborted || isAbortError(err)) throw err;
          const detail = err instanceof Error ? err.message : String(err);
          if (err instanceof McpError && err.data?.retryable === false) {
            throw ctx.fail('upstream_rejected', detail, undefined, { cause: err });
          }
          throw ctx.fail(
            'upstream_error',
            `CPSC product safety warning listing request failed: ${detail}`,
            undefined,
            { cause: err },
          );
        }

        const { matchedBeforeHazard, matched } = filterWarnings(warningsResult.warnings, criteria);
        const total_found = matched.length;
        const counts = includeCounts
          ? computeCounts(
              matched.map((w) => ({
                date: w.warningDate,
                remedyOptions: [],
                countries: w.manufacturerCountries,
              })),
            )
          : undefined;
        const {
          rows,
          hasMore: has_more,
          capNotice,
        } = paging.slice(matched, input, ctx, 'stop-use warnings');
        const recalls = rows.map((w) => toWarningSearchRecall(w, includeDescription));
        const returned = recalls.length;
        const warningLagDate =
          warningsResult.listingDate !== undefined && effectiveEnd > warningsResult.listingDate
            ? warningsResult.listingDate
            : undefined;

        const noticeParts: string[] = [];
        const baseNotice =
          total_found === 0
            ? zeroMatchNotice(
                filters,
                matchedBeforeHazard.length,
                dateBounds.length > 0,
                false,
                upc !== undefined,
                countryFilter !== undefined,
                'warning',
                undefined,
                warningLagDate !== undefined
                  ? { dateStart: criteria.dateStart, listingDate: warningLagDate }
                  : undefined,
              )
            : input.offset >= total_found
              ? `Offset ${input.offset} is past the last of the ${total_found} matching stop-use warning${total_found === 1 ? '' : 's'}, so this page is empty. Use an offset below ${total_found}.`
              : [capNotice, upc && WARNING_UPC_CONFIRMATION].filter(Boolean).join(' ');
        if (baseNotice) noticeParts.push(baseNotice);

        if (total_found > 0 && warningLagDate !== undefined) {
          noticeParts.push(
            `CPSC's stop-use warning listing was last updated ${warningLagDate}; stop-use warnings issued after ${warningLagDate} are not yet included.`,
          );
        }

        if (warningsResult.crossLinksUnavailable) {
          noticeParts.push(
            'Superseded-by-recall cross-links could not be checked because the CPSC recall listing was unavailable.',
          );
        }

        const notice = noticeParts.join(' ');
        ctx.enrich.echo(effectiveQuery);
        if (notice) ctx.enrich.notice(notice);

        ctx.log.info('Search complete', {
          notice_type: noticeType,
          total_found,
          returned,
          offset: input.offset,
          has_more,
        });

        return {
          total_found,
          offset: input.offset,
          cpsc_jurisdiction: JURISDICTION,
          source_note: SOURCE_NOTE,
          recalls,
          ...(counts !== undefined ? { counts } : {}),
          ...(warningsResult.listingDate !== undefined
            ? { listing_date: warningsResult.listingDate }
            : {}),
          truncated: has_more,
          has_more,
        };
      }

      const hasUpdatedBound = Boolean(input.updated_start || input.updated_end);
      const hasRemedyOption = remedyOption !== undefined;

      const params: CpscSearchParams = {
        ...(input.date_start && { RecallDateStart: input.date_start }),
        ...(input.date_end && { RecallDateEnd: input.date_end }),
        ...(input.updated_start && { LastPublishDateStart: input.updated_start }),
        ...(input.updated_end && {
          LastPublishDateEnd: `${input.updated_end}${UPDATED_END_SUFFIX}`,
        }),
        ...(remedyOption && { RemedyOption: remedyOption }),
      };
      for (const filter of filters) {
        if (!filter.param) continue;
        const maxBytes =
          filter.param === 'Injury' ? MAX_UPSTREAM_INJURY_WORD_BYTES : MAX_UPSTREAM_WORD_BYTES;
        const word = buildUpstreamWord(filter.value, maxBytes);
        if (word) params[filter.param] = word;
      }
      if (Object.keys(params).length === 0) params.RecallDateStart = RECALL_DATE_FLOOR;

      const svc = getCpscRecallService();
      const childController = new AbortController();
      const supplementSignal = ctx.signal
        ? AbortSignal.any([ctx.signal, childController.signal])
        : childController.signal;
      const supplementCtx = Object.create(ctx, {
        signal: { value: supplementSignal, enumerable: true, configurable: true },
      }) as typeof ctx;

      let raw: RawRecall[];
      let missingResult: MissingRecallsResult | undefined;
      let noRemedyOverridesResult: NoRemedyOverridesResult | undefined;
      let warningsCountResult: WarningsCountResult | undefined;
      let missingPromise: Promise<MissingRecallsResult> | undefined;
      let noRemedyOverridesPromise: Promise<NoRemedyOverridesResult> | undefined;
      let warningsCountPromise: Promise<WarningsCountResult> | undefined;

      try {
        const listingSvc = getCpscListingService();
        if (!hasUpdatedBound || hasRemedyOption) {
          missingPromise = listingSvc.getMissingRecallsForList(supplementCtx);
          // Attach no-op handler immediately so an early rejection before `svc.search` settles never fires UnhandledPromiseRejection.
          missingPromise.catch(() => {});
          if (!hasUpdatedBound && !hasRemedyOption) {
            warningsCountPromise = listingSvc.getWarningsForRecallCount(supplementCtx);
            warningsCountPromise.catch(() => {});
          }
        } else {
          noRemedyOverridesPromise = listingSvc.getNoRemedyOverrides(supplementCtx);
          noRemedyOverridesPromise.catch(() => {});
        }

        try {
          raw = await svc.search(params, ctx);
        } catch (err) {
          if (ctx.signal?.aborted || isAbortError(err)) throw err;
          const detail = err instanceof Error ? err.message : String(err);
          if (err instanceof McpError && err.data?.retryable === false) {
            throw ctx.fail('upstream_rejected', detail, undefined, { cause: err });
          }
          throw ctx.fail('upstream_error', `CPSC API request failed: ${detail}`, undefined, {
            cause: err,
          });
        }

        const [missingSettled, noRemedySettled, warningsSettled] = await Promise.allSettled([
          missingPromise,
          noRemedyOverridesPromise,
          warningsCountPromise,
        ]);

        if (ctx.signal?.aborted) {
          throw ctx.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
        }

        if (missingSettled.status === 'rejected') {
          if (isAbortError(missingSettled.reason)) throw missingSettled.reason;
          missingResult = {
            recalls: [],
            degradedReason: 'unavailable',
            degradedDetail:
              missingSettled.reason instanceof Error
                ? missingSettled.reason.message
                : String(missingSettled.reason),
          };
        } else {
          missingResult = missingSettled.value;
        }

        if (noRemedySettled.status === 'rejected') {
          if (isAbortError(noRemedySettled.reason)) throw noRemedySettled.reason;
          noRemedyOverridesResult = {
            unavailable: true,
            unavailableDetail:
              noRemedySettled.reason instanceof Error
                ? noRemedySettled.reason.message
                : String(noRemedySettled.reason),
          };
        } else {
          noRemedyOverridesResult = noRemedySettled.value;
        }

        if (warningsSettled.status === 'rejected') {
          if (isAbortError(warningsSettled.reason)) throw warningsSettled.reason;
          warningsCountResult = {
            warnings: [],
            unavailable: true,
            unavailableDetail:
              warningsSettled.reason instanceof Error
                ? warningsSettled.reason.message
                : String(warningsSettled.reason),
          };
        } else {
          warningsCountResult = warningsSettled.value;
        }
      } finally {
        childController.abort();
        await Promise.allSettled([missingPromise, noRemedyOverridesPromise, warningsCountPromise]);
      }

      const noRemedyOverrides: ReadonlyMap<string, NoRemedyOverride> | undefined =
        missingResult?.noRemedyOverrides ?? noRemedyOverridesResult?.overrides;

      let candidateRaw: readonly RawRecall[] = raw;
      let mergedOverridden = false;
      if (hasRemedyOption && missingResult?.overriddenNoRemedyRecalls?.length) {
        const seenNumbers = new Set(raw.map((r) => r.RecallNumber.toLowerCase()));
        const extras: RawRecall[] = [];
        for (const candidate of missingResult.overriddenNoRemedyRecalls) {
          const key = candidate.RecallNumber.toLowerCase();
          if (seenNumbers.has(key)) continue;
          const recallDate = candidate.RecallDate.slice(0, 10);
          if (input.date_start && recallDate < input.date_start) continue;
          if (input.date_end && (!recallDate || recallDate > input.date_end)) continue;
          const publishDate = candidate.LastPublishDate.slice(0, 10);
          if (input.updated_start && publishDate < input.updated_start) continue;
          if (input.updated_end && (!publishDate || publishDate > input.updated_end)) continue;
          seenNumbers.add(key);
          extras.push(candidate);
        }
        if (extras.length > 0) {
          candidateRaw = [...raw, ...extras];
          mergedOverridden = true;
        }
      }

      /**
       * Deduplicate listing-sourced recalls against the primary feed before filtering so
       * an authoritative feed record is never duplicated by a listing row. Word and country
       * checks then run over the full set (with withdrawn-remedy overrides applied first)
       * so total_found and counts aggregate post-filter and pre-window.
       */
      const uniqueMissing = hasUpdatedBound
        ? []
        : filterNonDuplicateMissingRecalls(candidateRaw, missingResult?.recalls ?? []);

      const resolvedApi = candidateRaw.map((r) => {
        const applied = applyNoRemedyOverride(r, noRemedyOverrides);
        return applied.note !== undefined
          ? { raw: applied.recall, noRemedyNote: applied.note }
          : { raw: applied.recall };
      });

      const apiBeforeHazard = resolvedApi.filter(
        ({ raw: r }) =>
          otherFilters.every((f) => matchesNormalizedWords(f.text(r), f.words)) &&
          (!countryFilter ||
            matchesManufacturerCountry(
              r.ManufacturerCountries.map((c) => c.Country).filter(Boolean),
              countryFilter.words,
            )) &&
          (!remedyOption || r.RemedyOptions.some(({ Option }) => Option === remedyOption)) &&
          (!upcQuery || matchesUpc(r, upcQuery)),
      );
      const apiMatched = hazardFilter
        ? apiBeforeHazard.filter(({ raw: r }) =>
            matchesNormalizedWords(hazardFilter.text(r), hazardFilter.words),
          )
        : apiBeforeHazard;

      const missingFiltered = filterListingRecalls(uniqueMissing, criteria);
      const matchedBeforeHazardCount =
        apiBeforeHazard.length + missingFiltered.matchedBeforeHazard.length;

      type MergedRecallEntry =
        | {
            readonly kind: 'api';
            readonly noRemedyNote?: string;
            readonly recallDate: string;
            readonly raw: RawRecall;
          }
        | {
            readonly kind: 'listing';
            readonly recallDate: string;
            readonly listing: ListingRecall;
          };

      const sortedMissing = missingFiltered.matched.toSorted(
        (a, b) =>
          compareDesc(a.recallDate, b.recallDate) ||
          compareDesc(a.recallNumber, b.recallNumber) ||
          compareAsc(a.title, b.title),
      );

      const merged: MergedRecallEntry[] = [
        ...apiMatched.map((entry) => ({
          kind: 'api' as const,
          recallDate: entry.raw.RecallDate.slice(0, 10),
          raw: entry.raw,
          ...(entry.noRemedyNote !== undefined ? { noRemedyNote: entry.noRemedyNote } : {}),
        })),
        ...sortedMissing.map((r) => ({
          kind: 'listing' as const,
          recallDate: r.recallDate,
          listing: r,
        })),
      ];
      if (sortedMissing.length > 0 || mergedOverridden) {
        merged.sort((a, b) => compareDesc(a.recallDate, b.recallDate));
      }

      const warningsFound =
        !hasUpdatedBound &&
        !hasRemedyOption &&
        warningsCountResult !== undefined &&
        !warningsCountResult.unavailable
          ? filterWarnings(warningsCountResult.warnings, criteria).matched.length
          : undefined;
      const warningsListingDate =
        warningsFound !== undefined ? warningsCountResult?.listingDate : undefined;

      const total_found = merged.length;
      const counts = includeCounts
        ? computeCounts(
            merged.map((entry) =>
              entry.kind === 'api'
                ? {
                    date: entry.raw.RecallDate,
                    remedyOptions: entry.raw.RemedyOptions.map((o) => o.Option),
                    countries: entry.raw.ManufacturerCountries.map((c) => c.Country),
                  }
                : {
                    date: entry.listing.recallDate,
                    remedyOptions: entry.listing.remedyOptions,
                    countries: entry.listing.manufacturerCountries,
                  },
            ),
          )
        : undefined;
      const { rows, hasMore: has_more, capNotice } = paging.slice(merged, input, ctx);
      const recalls = rows.map((entry) =>
        entry.kind === 'api'
          ? toSearchRecall(
              entry.raw,
              includeDescription,
              entry.noRemedyNote !== undefined ? [entry.noRemedyNote] : undefined,
            )
          : toListingSearchRecall(entry.listing, includeDescription),
      );
      const returned = recalls.length;

      const noticeParts: string[] = [];
      const baseNotice =
        total_found === 0
          ? zeroMatchNotice(
              filters,
              matchedBeforeHazardCount,
              dateBounds.length > 0,
              hasRemedyOption,
              upc !== undefined,
              countryFilter !== undefined,
              'recall',
              warningsFound,
            )
          : input.offset >= total_found
            ? `Offset ${input.offset} is past the last of the ${total_found} matching recall${total_found === 1 ? '' : 's'}, so this page is empty. Use an offset below ${total_found}.`
            : [capNotice, upc && UPC_CONFIRMATION].filter(Boolean).join(' ');
      if (baseNotice) noticeParts.push(baseNotice);

      if (hasUpdatedBound) {
        noticeParts.push(
          'Listing-sourced recalls and CPSC stop-use product safety warnings do not carry last-updated dates, so they are excluded and warnings_found is omitted.',
        );
      } else if (hasRemedyOption) {
        noticeParts.push(
          'warnings_found is omitted because CPSC stop-use product safety warnings do not carry remedy_option classifications.',
        );
      }

      if (!hasUpdatedBound && missingResult?.degradedReason) {
        const state =
          missingResult.degradedReason === 'loading' ? 'was still loading' : 'was unavailable';
        if (!missingResult.noRemedyOverrides) {
          noticeParts.push(
            `The supplemental CPSC recall listing ${state}, so results reflect the primary CPSC recall feed only and withdrawn-remedy status could not be checked.`,
          );
        } else if (hasRemedyOption && !missingResult.overriddenNoRemedyRecalls) {
          noticeParts.push(
            `The supplemental CPSC recall listing ${state}, so listing-only recalls are omitted and withdrawn-remedy matches for remedy_option may be incomplete.`,
          );
        } else {
          noticeParts.push(
            `The supplemental CPSC recall listing ${state}, so results reflect the primary CPSC recall feed only.`,
          );
        }
      } else if (hasUpdatedBound && hasRemedyOption && missingResult?.degradedReason) {
        const state =
          missingResult.degradedReason === 'loading' ? 'was still loading' : 'was unavailable';
        if (!missingResult.noRemedyOverrides) {
          noticeParts.push(
            `CPSC's recall listing ${state}, so withdrawn-remedy status could not be checked and remedy_option matches may be incomplete.`,
          );
        } else if (!missingResult.overriddenNoRemedyRecalls) {
          noticeParts.push(
            `CPSC's recall listing ${state}, so withdrawn-remedy matches for remedy_option may be incomplete.`,
          );
        }
      } else if (hasUpdatedBound && !hasRemedyOption && noRemedyOverridesResult?.unavailable) {
        noticeParts.push(NO_REMEDY_LISTING_UNAVAILABLE_NOTE);
      }

      if (!hasUpdatedBound && !hasRemedyOption && warningsCountResult?.unavailable) {
        noticeParts.push(
          'warnings_found is omitted because the CPSC stop-use product safety warning listing was unavailable.',
        );
      }

      if (total_found > 0 && warningsFound !== undefined && warningsFound > 0) {
        noticeParts.push(
          `${warningsFound} CPSC stop-use warning${warningsFound === 1 ? '' : 's'} also matched — call cpsc_search_recalls with notice_type: "warning" to list them.`,
        );
      }

      if (warningsListingDate !== undefined && effectiveEnd > warningsListingDate) {
        noticeParts.push(
          `warnings_found reflects CPSC's stop-use warning listing as of ${warningsListingDate}; stop-use warnings issued after ${warningsListingDate} are not yet included.`,
        );
      }

      const notice = noticeParts.join(' ');
      ctx.enrich.echo(effectiveQuery);
      if (notice) ctx.enrich.notice(notice);

      ctx.log.info('Search complete', {
        notice_type: noticeType,
        total_found,
        warnings_found: warningsFound,
        returned,
        offset: input.offset,
        has_more,
      });

      return {
        total_found,
        offset: input.offset,
        cpsc_jurisdiction: JURISDICTION,
        source_note: SOURCE_NOTE,
        recalls,
        ...(counts !== undefined ? { counts } : {}),
        ...(warningsFound !== undefined ? { warnings_found: warningsFound } : {}),
        ...(warningsListingDate !== undefined
          ? { warnings_listing_date: warningsListingDate }
          : {}),
        truncated: has_more,
        has_more,
      };
    },

    format(result) {
      const isWarningResult =
        result.recalls.length > 0
          ? result.recalls.every((r) => r.notice_type === 'warning')
          : result.listing_date !== undefined && result.warnings_found === undefined;
      const parts = [
        ...result.recalls.map(renderRecallBlock),
        ...(result.counts ? [renderCounts(result.counts, isWarningResult)] : []),
        renderFooter(result, result.recalls.length, isWarningResult),
      ];
      return [{ type: 'text', text: parts.join('\n') }];
    },
  });
}

/** Default definition used for discovery. */
export const cpscSearchRecalls = createCpscSearchRecalls(true);
