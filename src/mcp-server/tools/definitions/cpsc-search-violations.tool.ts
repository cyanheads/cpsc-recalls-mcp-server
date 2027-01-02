/**
 * @fileoverview Search and list CPSC Notices of Violation (NOVs) by firm, product, model,
 * statutory/regulatory citation, requested corrective action, and month range.
 * @module mcp-server/tools/definitions/cpsc-search-violations
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { createCountPaging } from '@/mcp-server/tools/count-paging.js';
import { escapeMarkdown as md } from '@/mcp-server/tools/markdown-escape.js';
import {
  isBlankOrHasSearchWords,
  matchesNormalizedWords,
  tokenizeSearchQuery,
} from '@/mcp-server/tools/text-match.js';
import { getCpscViolationsService } from '@/services/cpsc-violations/cpsc-violations-service.js';
import {
  matchesRequestedAction,
  normalizeCitationForSearch,
  REQUESTED_ACTION_VALUES,
  type ViolationsSnapshot,
} from '@/services/cpsc-violations/types.js';

/** Static jurisdiction note matching `cpsc_get_recall`, `cpsc_get_recent`, `cpsc_search_penalties`, and `cpsc_search_reports`. */
const JURISDICTION =
  'CPSC covers consumer products — toys, electronics, furniture, appliances, tools, clothing — including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks. Food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.';

/** Provenance and scope note distinguishing staff Notices of Violation from completed recalls, seizures, or penalties. */
const SOURCE_NOTE =
  "Notice of Violation (NOV) records come from CPSC's public violations spreadsheet on cpsc.gov. An NOV records a CPSC staff determination and requested corrective action — not a completed recall, seizure, or civil or criminal penalty. Rows are not deduplicated because CPSC omits internal sample identifiers, so identical rows reflect separate sampled violations. Check cpsc_search_recalls for official recalls and stop-use warnings, or cpsc_search_penalties for civil and criminal enforcement penalties.";

/** Recovery hint override for deterministic, non-retryable failures reading the CPSC violations spreadsheet. */
const NON_RETRYABLE_UPSTREAM_HINT =
  'Do not retry this request unchanged — cpsc.gov returned a non-retryable error, an unexpected link or redirect, or an unrecognized spreadsheet layout. Read the message details, or check cpsc_search_recalls or cpsc_search_penalties instead.';

/** Most violation rows one page holds; a larger `limit` is served as this many when clamped. */
const PAGE_CEILING = 500;

/** Strict `YYYY-MM` month input bound (months 01–12 only). */
const YEAR_MONTH_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])$/;

/** Matches normalized `YYYY-MM` or `YYYY-MM-DD` dates on parsed violation rows before month-range comparison. */
const NOV_MONTH_PREFIX = /^\d{4}-(?:0[1-9]|1[0-2])(?=$|-\d{2}$)/;

const yearMonthSchema = z
  .string()
  .regex(
    YEAR_MONTH_PATTERN,
    'Expected a month in "YYYY-MM" format with month 01–12, e.g. "2026-01".',
  )
  .describe('Year and month: "YYYY-MM" (01–12).');

/**
 * True when `citation` is blank (treated as omitted) or keeps at least one search word
 * after folding dotted `C.F.R.`/`U.S.C.` and replacing `§`/`§§` section marks.
 */
function isBlankOrHasCitationWords(value: string): boolean {
  return (
    value.trim().length === 0 || tokenizeSearchQuery(normalizeCitationForSearch(value)).length > 0
  );
}

const violationSchema = z
  .object({
    nov_date: z
      .string()
      .describe(
        'Date of the Notice of Violation: "YYYY-MM-DD" when CPSC recorded a calendar date, or "YYYY-MM" when CPSC recorded month precision only.',
      ),
    product: z
      .string()
      .optional()
      .describe('Product name as recorded by CPSC. Omitted when blank in the spreadsheet.'),
    model: z
      .string()
      .optional()
      .describe('Product model number or identifier as recorded by CPSC. Omitted when blank.'),
    violation: z
      .string()
      .describe(
        'Short CPSC violation description, e.g. "ATVs - Action Plan" or "General Certificate of Conformity".',
      ),
    citation: z
      .string()
      .describe(
        'Statutory or regulatory citation preserved verbatim from CPSC, e.g. "16 C.F.R. § 1110.11" or "15 U.S.C. § 2063(a)(2)(B)".',
      ),
    requested_action: z
      .string()
      .describe(
        'Corrective action requested by CPSC staff, preserved verbatim from the spreadsheet. Records a staff request, not a completed recall, seizure, or penalty.',
      ),
    requested_action_normalized: z
      .enum(REQUESTED_ACTION_VALUES)
      .optional()
      .describe(
        'Canonical requested-action value mapped from requested_action. Omitted on rows where CPSC recorded unrecognized or column-shifted action text.',
      ),
    firm: z
      .string()
      .optional()
      .describe('Firm or seller name as recorded by CPSC. Omitted when blank in the spreadsheet.'),
    country: z
      .string()
      .optional()
      .describe(
        'Country label as recorded by CPSC. Omitted when blank or recorded as a literal null placeholder.',
      ),
    data_quality_notes: z
      .array(z.string())
      .describe(
        'Data quality notes flagged while reading this row (such as missing product or firm names, or unrecognized/column-shifted requested action text). Empty when none apply.',
      ),
  })
  .describe('One CPSC Notice of Violation row from the public violations spreadsheet.');

type OutputViolation = z.infer<typeof violationSchema>;

/** Renders one violation row for the `content[]` Markdown surface with full field parity. */
function renderViolationBlock(v: OutputViolation): string {
  const heading = v.product !== undefined ? md(v.product) : 'Unspecified product';
  const actionLabel = v.requested_action
    ? v.requested_action_normalized !== undefined
      ? `${md(v.requested_action)} (${md(v.requested_action_normalized)})`
      : md(v.requested_action)
    : 'Not specified';

  const lines = [`## ${md(v.nov_date)} — ${heading}`];
  if (v.model !== undefined) {
    lines.push(`**Model:** ${md(v.model)}`);
  }
  if (v.firm !== undefined) {
    lines.push(`**Firm:** ${md(v.firm)}`);
  }
  if (v.country !== undefined) {
    lines.push(`**Country:** ${md(v.country)}`);
  }
  lines.push(`**Requested action:** ${actionLabel}`);
  lines.push(`**Citation:** ${v.citation ? md(v.citation) : 'Not specified'}`);
  lines.push(`**Violation:** ${v.violation ? md(v.violation) : 'Not specified'}`);
  if (v.data_quality_notes.length > 0) {
    lines.push(
      `**Data quality notes:** ${v.data_quality_notes.map((note) => md(note)).join('; ')}`,
    );
  }
  lines.push('---');
  return lines.join('\n');
}

interface ZeroMatchContext {
  citationWords: readonly string[];
  dataThrough: string;
  firmWords: readonly string[];
  hasCitation: boolean;
  hasFirm: boolean;
  hasModel: boolean;
  hasMonthBound: boolean;
  hasProduct: boolean;
  hasRequestedAction: boolean;
  modelWords: readonly string[];
  productWords: readonly string[];
}

/** Explains why no violation rows matched and which filter to adjust first. */
function buildZeroMatchNotice(info: ZeroMatchContext): string {
  const hasAnyFilter =
    info.hasFirm ||
    info.hasProduct ||
    info.hasModel ||
    info.hasCitation ||
    info.hasRequestedAction ||
    info.hasMonthBound;
  if (!hasAnyFilter) {
    return 'No CPSC Notices of Violation were found.';
  }

  const parts = ['No CPSC Notices of Violation matched every search criterion.'];
  if (info.hasFirm) {
    parts.push(
      'Firm names vary across notices (including spaced vs joined spellings, importers, and parent entities) — try a shorter firm name.',
    );
  }
  if (
    info.firmWords.length > 1 ||
    info.productWords.length > 1 ||
    info.modelWords.length > 1 ||
    info.citationWords.length > 1
  ) {
    parts.push(
      'A text filter with several words matches only violation rows that contain every word — try fewer words.',
    );
  }
  if (info.hasModel) {
    parts.push(
      'Many CPSC violation rows omit the model column — try omitting model and searching by product or firm.',
    );
  }
  if (info.hasCitation) {
    parts.push(
      'Citation formats vary across statutes and standards — try a shorter section number (such as "1110.11" or "2063") or omit citation.',
    );
  }
  if (info.hasRequestedAction) {
    parts.push(
      'Try omitting requested_action to include all requested actions and rows with unclassified action text.',
    );
  }
  if (info.hasMonthBound) {
    parts.push(
      `Widen or drop month_start and month_end (current violation data runs through ${info.dataThrough}).`,
    );
  }
  parts.push(
    'You can also check cpsc_search_recalls for completed recalls and stop-use warnings, or cpsc_search_penalties for civil and criminal penalties.',
  );
  return parts.join(' ');
}

/** Creates the `cpsc_search_violations` tool definition for the configured limit policy. */
export function createCpscSearchViolations(clampLimits: boolean) {
  const paging = createCountPaging(
    'cpsc_search_violations',
    PAGE_CEILING,
    clampLimits,
    'violation rows',
  );

  return tool('cpsc_search_violations', {
    title: 'Search CPSC Notices of Violation',
    description: `Search and list CPSC Notices of Violation (NOVs) from cpsc.gov (2009 to present), ordered newest-first. An NOV records a CPSC staff violation determination and requested corrective action (such as seizure, stop sale, recall, or correcting future production) — not a completed recall, seizure, or enforcement penalty. Call with no filters to browse the newest violation rows, or narrow by firm, product, model, citation, requested_action, month_start, and month_end. Filters combine with AND; firm, product, model, and citation match rows containing every normalized word in any order as a case-insensitive substring with no stemming (accents, apostrophes, marks, dashes, quotes, and standalone "&"/"and" are normalized, hyphenated words also match spaced or joined forms while numeric codes stay literal, and citation also folds "C.F.R."/"U.S.C." and section marks "§"). Filtering requested_action="recall" matches "recall", "consumer_level_recall", and "distribution_level_recall". A page holds up to ${PAGE_CEILING} violation rows; continue by adding the number returned to offset. Check cpsc_search_recalls for official recalls and stop-use warnings, or cpsc_search_penalties for civil and criminal enforcement penalties. CPSC jurisdiction: consumer products, including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks; food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.`,
    annotations: { readOnlyHint: true, idempotentHint: true },

    input: z.object({
      firm: z
        .string()
        .max(500)
        .refine(
          isBlankOrHasSearchWords,
          'Enter at least one letter or digit in firm — punctuation alone cannot match any violation.',
        )
        .optional()
        .describe(
          'Firm or seller name to match, e.g. "Ricky Power Sports", "Amazon". Matches rows whose firm contains every word, in any order, each as a case-insensitive substring with no stemming. Normalizes accents, apostrophes, marks, dashes, quotes, and standalone "&"/"and"; hyphenated words also match spaced or joined forms while numeric codes stay literal. Blank is treated as omitted.',
        ),
      product: z
        .string()
        .max(500)
        .refine(
          isBlankOrHasSearchWords,
          'Enter at least one letter or digit in product — punctuation alone cannot match any violation.',
        )
        .optional()
        .describe(
          'Product keyword to match, e.g. "ATV", "plush bear", "crib". Matches rows whose product name contains every word, in any order, each as a case-insensitive substring with no stemming. Normalizes accents, apostrophes, marks, dashes, quotes, and standalone "&"/"and"; hyphenated words also match spaced or joined forms while numeric codes stay literal. Blank is treated as omitted.',
        ),
      model: z
        .string()
        .max(500)
        .refine(
          isBlankOrHasSearchWords,
          'Enter at least one letter or digit in model — punctuation alone cannot match any violation.',
        )
        .optional()
        .describe(
          'Model number or identifier to match, e.g. "CT125-8". Matches rows whose model contains every word, in any order, each as a case-insensitive substring with no stemming. Normalizes accents, apostrophes, marks, dashes, quotes, and standalone "&"/"and"; hyphenated words also match spaced or joined forms while numeric codes stay literal. Blank is treated as omitted.',
        ),
      citation: z
        .string()
        .max(500)
        .refine(
          isBlankOrHasCitationWords,
          'Enter at least one letter or digit in citation — section marks or punctuation alone cannot match any violation.',
        )
        .optional()
        .describe(
          'Statutory or regulatory citation to match, e.g. "16 CFR 1110.11", "16 C.F.R. § 1110.11", "15 USC 2063". Matches rows whose citation contains every word, in any order, as a case-insensitive substring with no stemming after folding "C.F.R."/"U.S.C." to "CFR"/"USC" and ignoring "§" section marks. Blank is treated as omitted.',
        ),
      requested_action: z
        .enum(REQUESTED_ACTION_VALUES)
        .optional()
        .describe(
          'Filter by normalized CPSC staff requested action. Use "recall" as an umbrella matching "recall", "consumer_level_recall", and "distribution_level_recall", or pick an exact value such as "seize", "stop_sale", or "correct_future_production". Omit to include all actions (including rows with unclassified action text).',
        ),
      month_start: z
        .union([z.literal(''), yearMonthSchema])
        .optional()
        .describe(
          'Include only violation rows from this month or later (inclusive). Format: "YYYY-MM" with month 01–12. Matches both month-only ("YYYY-MM") and day-dated ("YYYY-MM-DD") rows. Blank is treated as omitted.',
        ),
      month_end: z
        .union([z.literal(''), yearMonthSchema])
        .optional()
        .describe(
          'Include only violation rows from this month or earlier (inclusive). Format: "YYYY-MM" with month 01–12, on or after month_start. Matches both month-only ("YYYY-MM") and day-dated ("YYYY-MM-DD") rows. Blank is treated as omitted.',
        ),
      limit: paging.limit,
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          'Skip this many matching violation rows before returning results. To page through total_found, raise offset by the number of violation rows the previous page returned. An offset at or past total_found returns an empty result set rather than an error.',
        ),
    }),

    output: z.object({
      violations: z
        .array(violationSchema)
        .describe(
          'Matching CPSC Notice of Violation rows, ordered newest-first. Identical rows are preserved rather than deduplicated because CPSC omits internal sample identifiers.',
        ),
      total_found: z
        .number()
        .describe(
          'Total matching violation rows counted after all filters and before offset and limit (counts individual spreadsheet rows, since CPSC provides no notice ID).',
        ),
      source_updated: z
        .string()
        .optional()
        .describe(
          'Posted update date ("YYYY-MM-DD") from the cpsc.gov violations page link text. Distinct from data_through; omitted when not present on the page.',
        ),
      data_through: z
        .string()
        .describe(
          'Newest violation month ("YYYY-MM") present across rows in the CPSC violations spreadsheet. Distinct from source_updated.',
        ),
      source_url: z
        .string()
        .describe(
          'Official HTTPS cpsc.gov URL of the CPSC violations spreadsheet that supplied these rows.',
        ),
      truncated: z
        .boolean()
        .describe(
          'True when matching violation rows remain past this page — always equal to has_more.',
        ),
      offset: z.number().describe('Number of matching violation rows skipped before this window.'),
      has_more: z
        .boolean()
        .describe(
          'True when violation rows remain past this window — call again with offset raised by the number of violation rows returned.',
        ),
      cpsc_jurisdiction: z
        .string()
        .describe(
          'Which products CPSC covers, including those near the lines of other agencies, and which agencies own food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF).',
        ),
      source_note: z.string().describe(SOURCE_NOTE),
    }),

    enrichment: {
      effectiveQuery: z
        .string()
        .describe(
          'The search criteria as applied, joined with AND (each non-blank text filter trimmed and blank month bounds dropped), or "all violations" when called with no filters.',
        ),
      notice: z
        .string()
        .optional()
        .describe(
          `Present when the page needs explaining: zero matches (with filter relaxation guidance), an offset past the last match, or a page capped at ${PAGE_CEILING} violation rows under a larger limit with more violation rows remaining (with the offset to continue from).`,
        ),
    },

    errors: [
      {
        reason: 'invalid_date_range',
        code: JsonRpcErrorCode.ValidationError,
        when: 'month_start is later than month_end, so the month range can never match',
        recovery: 'Swap month_start and month_end, or drop one of them, then search again.',
      },
      {
        reason: 'upstream_blocked',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'cpsc.gov rejected the violations page or spreadsheet request with HTTP 403 access denied',
        recovery:
          'Do not retry the same request immediately — cpsc.gov blocked access. Wait briefly, or check cpsc_search_recalls or cpsc_search_penalties instead.',
        retryable: false,
      },
      {
        reason: 'upstream_error',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'cpsc.gov was unavailable, timed out, or returned an unreadable or unrecognized violations spreadsheet',
        recovery:
          'The cpsc.gov violations spreadsheet is occasionally unavailable. Retry in a few seconds.',
        retryable: true,
      },
    ],

    async handler(input, ctx) {
      const firmValue = input.firm?.trim().replace(/\s+/g, ' ') || undefined;
      const productValue = input.product?.trim().replace(/\s+/g, ' ') || undefined;
      const modelValue = input.model?.trim().replace(/\s+/g, ' ') || undefined;
      const citationValue = input.citation?.trim().replace(/\s+/g, ' ') || undefined;
      const requestedAction = input.requested_action;
      const monthStart = input.month_start || undefined;
      const monthEnd = input.month_end || undefined;

      ctx.log.info('Searching CPSC Notices of Violation', {
        firm: firmValue,
        product: productValue,
        model: modelValue,
        citation: citationValue,
        requested_action: requestedAction,
        month_start: monthStart,
        month_end: monthEnd,
        limit: input.limit,
        offset: input.offset,
      });

      if (monthStart && monthEnd && monthStart > monthEnd) {
        throw ctx.fail(
          'invalid_date_range',
          `month_start "${monthStart}" is later than month_end "${monthEnd}".`,
        );
      }

      const svc = getCpscViolationsService();
      let snapshot: ViolationsSnapshot;
      try {
        snapshot = await svc.getSnapshot(ctx);
      } catch (err) {
        if (ctx.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        const detail = err instanceof Error ? err.message : String(err);
        if (err instanceof McpError && err.data?.reason === 'upstream_blocked') {
          throw ctx.fail('upstream_blocked', detail, undefined, { cause: err });
        }
        throw ctx.fail(
          'upstream_error',
          detail,
          err instanceof McpError && err.data?.retryable === false
            ? { retryable: false, recovery: { hint: NON_RETRYABLE_UPSTREAM_HINT } }
            : undefined,
          { cause: err },
        );
      }

      const firmWords = firmValue ? tokenizeSearchQuery(firmValue) : [];
      const productWords = productValue ? tokenizeSearchQuery(productValue) : [];
      const modelWords = modelValue ? tokenizeSearchQuery(modelValue) : [];
      const citationWords = citationValue
        ? tokenizeSearchQuery(normalizeCitationForSearch(citationValue))
        : [];
      const hasMonthBound = monthStart !== undefined || monthEnd !== undefined;

      const matched = snapshot.violations.filter((row) => {
        if (
          requestedAction !== undefined &&
          !matchesRequestedAction(row.requested_action_normalized, requestedAction)
        ) {
          return false;
        }
        if (hasMonthBound) {
          if (!NOV_MONTH_PREFIX.test(row.nov_date)) return false;
          const rowMonth = row.nov_date.slice(0, 7);
          if (monthStart && rowMonth < monthStart) return false;
          if (monthEnd && rowMonth > monthEnd) return false;
        }
        if (firmWords.length > 0 && !matchesNormalizedWords([row.firm], firmWords)) {
          return false;
        }
        if (productWords.length > 0 && !matchesNormalizedWords([row.product], productWords)) {
          return false;
        }
        if (modelWords.length > 0 && !matchesNormalizedWords([row.model], modelWords)) {
          return false;
        }
        if (
          citationWords.length > 0 &&
          !matchesNormalizedWords([normalizeCitationForSearch(row.citation)], citationWords)
        ) {
          return false;
        }
        return true;
      });

      const total_found = matched.length;
      const { rows, hasMore: has_more, capNotice } = paging.slice(matched, input, ctx);

      const queryParts = [
        ...(firmValue ? [`firm=${JSON.stringify(firmValue)}`] : []),
        ...(productValue ? [`product=${JSON.stringify(productValue)}`] : []),
        ...(modelValue ? [`model=${JSON.stringify(modelValue)}`] : []),
        ...(citationValue ? [`citation=${JSON.stringify(citationValue)}`] : []),
        ...(requestedAction ? [`requested_action=${JSON.stringify(requestedAction)}`] : []),
        ...(monthStart ? [`month_start=${monthStart}`] : []),
        ...(monthEnd ? [`month_end=${monthEnd}`] : []),
      ];
      const effectiveQuery = queryParts.length > 0 ? queryParts.join(' AND ') : 'all violations';

      const notice =
        total_found === 0
          ? buildZeroMatchNotice({
              citationWords,
              dataThrough: snapshot.dataThrough,
              firmWords,
              hasCitation: citationValue !== undefined,
              hasFirm: firmValue !== undefined,
              hasModel: modelValue !== undefined,
              hasMonthBound,
              hasProduct: productValue !== undefined,
              hasRequestedAction: requestedAction !== undefined,
              modelWords,
              productWords,
            })
          : input.offset >= total_found
            ? `Offset ${input.offset} is past the last of the ${total_found} matching ${total_found === 1 ? 'violation row' : 'violation rows'}, so this page is empty. Use an offset below ${total_found}.`
            : capNotice;

      ctx.enrich.echo(effectiveQuery);
      if (notice) ctx.enrich.notice(notice);

      ctx.log.info('Violations search complete', {
        total_found,
        returned: rows.length,
        offset: input.offset,
        has_more,
      });

      return {
        violations: rows,
        total_found,
        ...(snapshot.sourceUpdated !== undefined ? { source_updated: snapshot.sourceUpdated } : {}),
        data_through: snapshot.dataThrough,
        source_url: snapshot.sourceUrl,
        truncated: has_more,
        offset: input.offset,
        has_more,
        cpsc_jurisdiction: JURISDICTION,
        source_note: SOURCE_NOTE,
      };
    },

    format(result) {
      const returned = result.violations.length;
      const truncNote = result.truncated ? ' (truncated)' : '';
      const pagingNote = result.has_more
        ? ` More available — repeat with offset ${result.offset + returned}.`
        : '';

      const headerLine =
        result.total_found === 0
          ? 'No CPSC Notices of Violation matched the search criteria (0 violation rows).'
          : `Showing ${returned} of ${result.total_found} ${result.total_found === 1 ? 'violation row' : 'violation rows'}${truncNote}, starting at offset ${result.offset}.${pagingNote}`;

      const metaLine = [
        ...(result.source_updated !== undefined
          ? [`**Source updated:** ${md(result.source_updated)}`]
          : []),
        `**Data through:** ${md(result.data_through)}`,
        `**Source:** ${markdownLink('CPSC Notices of Violation workbook', result.source_url)}`,
      ].join(' | ');

      const lines = [headerLine, metaLine];
      if (returned > 0) {
        lines.push('');
        for (const row of result.violations) {
          lines.push(renderViolationBlock(row));
        }
      }
      lines.push(result.source_note);
      lines.push(`CPSC jurisdiction: ${result.cpsc_jurisdiction}`);

      return [{ type: 'text', text: lines.join('\n') }];
    },
  });
}

/** Default definition used for discovery and standalone callers. */
export const cpscSearchViolations = createCpscSearchViolations(true);
