/**
 * @fileoverview Domain types, canonical requested-action normalization, and citation
 * search normalization for CPSC Notices of Violation (NOVs).
 * @module services/cpsc-violations/types
 */

/**
 * Canonical `requested_action` filter and normalized output values covering all
 * valid CPSC `ACTION REQUESTED` spellings in the NOV workbook.
 */
export const REQUESTED_ACTION_VALUES = [
  'stop_sale_and_correct_future_production',
  'correct_future_production',
  'seize',
  'recall',
  'consumer_level_recall',
  'distribution_level_recall',
  'stop_sale',
  'other',
  'stop_operating',
  'release',
  'conditional_release_recondition',
  'recondition',
  'correct_online_listing',
  'unilateral_notice',
  'export',
] as const;

export type RequestedAction = (typeof REQUESTED_ACTION_VALUES)[number];

/**
 * One CPSC Notice of Violation row parsed from the visible `NOV Data` sheet.
 *
 * `FIRM ADDRESS` and `FIRM CITY` are excluded so individual seller street addresses
 * never enter parsed records. Rows are not deduplicated because CPSC omits internal
 * sample IDs from the public workbook.
 */
export interface ViolationRecord {
  citation: string;
  country?: string;
  data_quality_notes: string[];
  firm?: string;
  model?: string;
  nov_date: string;
  product?: string;
  requested_action: string;
  requested_action_normalized?: RequestedAction;
  violation: string;
}

/**
 * Cached snapshot of all CPSC Notices of Violation parsed from the latest workbook
 * linked on `https://www.cpsc.gov/Recalls/violations`.
 */
export interface ViolationsSnapshot {
  /** Newest `YYYY-MM` month present across all parsed violation rows. */
  readonly dataThrough: string;
  /** Posted workbook update date (`YYYY-MM-DD`) parsed from the violations page link text, when present. */
  readonly sourceUpdated?: string;
  /** Resolved HTTPS URL of the CPSC `.xlsx` workbook that produced this snapshot. */
  readonly sourceUrl: string;
  /** All parsed violation rows ordered newest-first. */
  readonly violations: readonly ViolationRecord[];
}

/** Prototype-safe lookup from whitespace-collapsed lowercase CPSC spellings to canonical actions. */
const NORMALIZED_ACTION_BY_RAW = new Map<string, RequestedAction>([
  ['ssc - stop sale and correct future production', 'stop_sale_and_correct_future_production'],
  ['stop sale and correct future production', 'stop_sale_and_correct_future_production'],
  ['cfp - correct future production', 'correct_future_production'],
  ['correct future production', 'correct_future_production'],
  ['seize', 'seize'],
  ['recall', 'recall'],
  ['rssc - consumer level recall', 'consumer_level_recall'],
  ['consumer level recall', 'consumer_level_recall'],
  ['dssc - distribution level recall', 'distribution_level_recall'],
  ['distribution level recall', 'distribution_level_recall'],
  ['stop sale', 'stop_sale'],
  ['other', 'other'],
  ['stop operating', 'stop_operating'],
  ['release', 'release'],
  ['conditional release with recondition', 'conditional_release_recondition'],
  ['conditional release for reconditioning', 'conditional_release_recondition'],
  ['recondition', 'recondition'],
  ['correct online listing', 'correct_online_listing'],
  ['unilateral notice', 'unilateral_notice'],
  ['export', 'export'],
]);

const WHITESPACE_RUN = /\s+/g;
const SECTION_MARKS = /§+/g;
const CFR_DOTTED = /\bc\. ?f\. ?r\.?(?![a-z])/gi;
const USC_DOTTED = /\bu\. ?s\. ?c\.?(?![a-z])/gi;

/**
 * Maps a raw CPSC `ACTION REQUESTED` cell value to its canonical {@link RequestedAction}.
 *
 * Handles legacy code prefixes (`SSC -`, `CFP -`, `RSSC -`, `DSSC -`), casing variants,
 * NBSPs, and stray outer or inner whitespace. Returns `undefined` for unrecognized or
 * column-shifted values (such as statutory citations placed in the action column).
 */
export function normalizeRequestedAction(raw: string): RequestedAction | undefined {
  const key = raw.trim().replace(WHITESPACE_RUN, ' ').toLowerCase();
  if (!key) return undefined;
  return NORMALIZED_ACTION_BY_RAW.get(key);
}

/**
 * True when a record's `requested_action_normalized` matches the caller's `filter`.
 *
 * `'recall'` acts as an umbrella matching `'recall'`, `'consumer_level_recall'`, and
 * `'distribution_level_recall'` because CPSC switched from prefixed recall labels to
 * plain `'Recall'` in 2024; every other filter matches its exact canonical value.
 */
export function matchesRequestedAction(
  normalized: RequestedAction | undefined,
  filter: RequestedAction,
): boolean {
  if (normalized === undefined) return false;
  if (filter === 'recall') {
    return (
      normalized === 'recall' ||
      normalized === 'consumer_level_recall' ||
      normalized === 'distribution_level_recall'
    );
  }
  return normalized === filter;
}

/**
 * Normalizes a CPSC citation string or caller query for word matching via `text-match.ts`.
 *
 * Folds dotted `C.F.R.` / `C.F.R` to `CFR` and `U.S.C.` / `U.S.C` to `USC`, replaces `§`
 * / `§§` section marks with spaces, collapses whitespace (including NBSP and narrow NBSP),
 * and trims. Runs in linear time with no backtracking quantifiers.
 */
export function normalizeCitationForSearch(text: string): string {
  return text
    .replace(SECTION_MARKS, ' ')
    .replace(WHITESPACE_RUN, ' ')
    .trim()
    .replace(CFR_DOTTED, 'CFR')
    .replace(USC_DOTTED, 'USC');
}
