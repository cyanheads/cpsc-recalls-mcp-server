/**
 * @fileoverview Search and list CPSC civil and criminal enforcement penalties by company,
 * product category or release title, penalty type, and date range.
 * @module mcp-server/tools/definitions/cpsc-search-penalties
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
import { getCpscPenaltyService } from '@/services/cpsc-penalty/cpsc-penalty-service.js';
import type { PenaltyProductCategory, PenaltyRecord } from '@/services/cpsc-penalty/types.js';

/** Static jurisdiction note matching `cpsc_get_recall` and `cpsc_get_recent`. */
const JURISDICTION =
  'CPSC covers consumer products — toys, electronics, furniture, appliances, tools, clothing — including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks. Food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.';

/** Provenance and lookup guidance included on every response. */
const SOURCE_NOTE =
  'Penalty fields come from CPSC enforcement records, with HTML markup and character codes converted to plain text and duplicate entries merged. CPSC penalty records do not reliably link to recall numbers — search cpsc_search_recalls by company name to find related recalls. A company with no match here may have been penalized under a parent, subsidiary, or legal entity name.';

/** Most penalties one page holds; a larger `limit` is served as this many when clamped. */
const PAGE_CEILING = 500;

const productCategorySchema = z
  .object({
    type: z.string().describe('CPSC product category name, e.g. "Exercise Equipment".'),
    category_id: z.string().describe('CPSC product category identifier, e.g. "3277".'),
  })
  .describe('A CPSC product category associated with the penalty.');

const penaltySchema = z
  .object({
    company: z.string().describe('Penalized company or entity name as recorded by CPSC.'),
    penalty_type: z
      .string()
      .describe('Enforcement action type, normalized to lowercase ("civil" or "criminal").'),
    penalty_date: z
      .string()
      .optional()
      .describe(
        'Date the penalty was announced or entered, ISO 8601 ("YYYY-MM-DD"). Omitted on historical records where CPSC recorded no date.',
      ),
    fiscal_year: z
      .string()
      .describe(
        'Four-digit federal fiscal year recorded by CPSC, e.g. "2026". Distinct from penalty_date and always present, including on undated historical entries.',
      ),
    statute: z
      .string()
      .optional()
      .describe(
        'Act or statute cited by CPSC (e.g. "CPSA", "FHSA", "FFA"). Omitted when CPSC left the statute blank or recorded a null placeholder.',
      ),
    fine_usd: z
      .number()
      .nullable()
      .describe(
        'Monetary penalty amount in US dollars, or null when no monetary fine was recorded (such as injunctions, consent decrees, or criminal sentences without a listed fine).',
      ),
    product_categories: z
      .array(productCategorySchema)
      .describe('Product categories associated with the penalty. Empty when CPSC recorded none.'),
    release_title: z
      .string()
      .optional()
      .describe(
        'Official CPSC press release or enforcement notice title. Omitted on historical records where CPSC recorded no release.',
      ),
    release_url: z
      .string()
      .optional()
      .describe(
        'Official CPSC press release or enforcement document URL. Omitted on historical records where CPSC recorded no valid release link.',
      ),
  })
  .describe('A CPSC civil or criminal enforcement penalty.');

type OutputPenalty = z.infer<typeof penaltySchema>;

/** Formats a USD fine amount cleanly while preserving fractional cents if present. */
function formatFineUsd(amount: number): string {
  if (Number.isInteger(amount)) {
    return `$${amount.toLocaleString('en-US')}`;
  }
  return `$${amount.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  })}`;
}

/** Renders one product category entry as Markdown-escaped text. */
function renderCategory(category: PenaltyProductCategory): string {
  if (category.type && category.category_id) {
    return `${md(category.type)} (${md(category.category_id)})`;
  }
  if (category.type) return md(category.type);
  return `(${md(category.category_id)})`;
}

/** Renders one penalty record for the `content[]` text channel. */
function renderPenaltyBlock(p: OutputPenalty): string {
  const dateLabel = p.penalty_date !== undefined ? md(p.penalty_date) : 'Undated';
  const fineLabel = p.fine_usd !== null ? formatFineUsd(p.fine_usd) : 'Not specified';
  const productsText =
    p.product_categories.length > 0
      ? p.product_categories.map(renderCategory).join('; ')
      : 'Not specified';

  const lines = [
    `## ${md(p.company)} — ${dateLabel} (FY ${md(p.fiscal_year)})`,
    `**Type:** ${md(p.penalty_type)}  |  **Fine:** ${fineLabel}`,
  ];
  if (p.statute !== undefined) {
    lines.push(`**Statute:** ${md(p.statute)}`);
  }
  lines.push(`**Products:** ${productsText}`);
  if (p.release_title !== undefined) {
    lines.push(`**Release:** ${md(p.release_title)}`);
  }
  if (p.release_url !== undefined) {
    lines.push(markdownLink('CPSC release', p.release_url));
  }
  lines.push('---');
  return lines.join('\n');
}

interface PageState {
  cpsc_jurisdiction: string;
  has_more: boolean;
  offset: number;
  source_note: string;
  total_found: number;
  truncated: boolean;
}

/** Renders the summary and provenance footer for a page of `returned` penalties. */
function renderFooter(page: PageState, returned: number): string {
  const truncNote = page.truncated ? ' (truncated)' : '';
  const paging = page.has_more
    ? ` More available — repeat with offset ${page.offset + returned}.`
    : '';
  const window =
    page.total_found === 0
      ? 'No penalties matched the search criteria.'
      : `Showing ${returned} of ${page.total_found} ${page.total_found === 1 ? 'penalty' : 'penalties'}${truncNote}, starting at offset ${page.offset}.${paging}`;
  return [
    window,
    `Source: ${page.source_note}`,
    `CPSC jurisdiction: ${page.cpsc_jurisdiction}`,
  ].join('\n');
}

interface ZeroMatchContext {
  companyWords: readonly string[];
  excludedUndated: number;
  hasCompany: boolean;
  hasDateBound: boolean;
  hasPenaltyType: boolean;
  hasProduct: boolean;
  productWords: readonly string[];
}

/** Explains why no penalties matched and which filter to adjust first. */
function buildZeroMatchNotice(info: ZeroMatchContext): string {
  const hasAnyFilter =
    info.hasCompany || info.hasProduct || info.hasPenaltyType || info.hasDateBound;
  if (!hasAnyFilter) {
    return 'No CPSC penalties were found.';
  }

  const parts = ['No CPSC penalties matched every search criterion.'];
  if (info.hasCompany) {
    parts.push(
      'A company with no match here may have been penalized under a parent, subsidiary, or different legal entity name — try a shorter name or parent company.',
    );
  }
  if (info.companyWords.length > 1 || info.productWords.length > 1) {
    parts.push(
      'A text filter with several words matches only penalties that contain every word — try fewer words.',
    );
  }
  if (info.hasProduct) {
    parts.push(
      'Product filters match CPSC product category names and release titles — try a broader product term or omit product to browse by company.',
    );
  }
  if (info.hasPenaltyType) {
    parts.push('Try omitting penalty_type to search both civil and criminal penalties.');
  }
  if (info.hasDateBound) {
    if (info.excludedUndated > 0) {
      const noun = info.excludedUndated === 1 ? 'entry' : 'entries';
      const verb = info.excludedUndated === 1 ? 'was' : 'were';
      parts.push(
        `${info.excludedUndated} undated historical ${noun} matched the other filters but ${verb} excluded because date bounds exclude records carrying only a fiscal_year. Drop date_start and date_end to include undated historical entries.`,
      );
    } else {
      parts.push(
        'Widen or drop date_start and date_end (date bounds also exclude undated historical entries carrying only a fiscal_year).',
      );
    }
  }
  parts.push(
    'For CPSC staff Notices of Violation (requested corrective actions that may not result in a penalty), check cpsc_search_violations.',
  );
  return parts.join(' ');
}

/** Creates the `cpsc_search_penalties` tool definition for the configured limit policy. */
export function createCpscSearchPenalties(clampLimits: boolean) {
  const paging = createCountPaging('cpsc_search_penalties', PAGE_CEILING, clampLimits, 'penalties');

  return tool('cpsc_search_penalties', {
    title: 'Search CPSC Penalties',
    description: `Search and list CPSC civil and criminal enforcement penalties (FY 1977 to present), ordered newest-first (dated penalties by penalty_date descending, then undated historical entries by fiscal_year descending). Call with no filters to browse the latest penalties, or narrow by company, product, penalty_type, date_start, and date_end. Filters combine with AND; company and product match records containing every normalized word in any order as a case-insensitive substring with no stemming (accents, apostrophes, marks, dashes, quotes, and standalone "&"/"and" are normalized, and hyphenated words also match spaced or joined forms while numeric codes stay literal). Setting date_start or date_end excludes historical entries that carry only a fiscal_year and no penalty_date. A page holds up to ${PAGE_CEILING} penalties; continue by adding the number returned to offset. To find related product recalls, search cpsc_search_recalls by company name; to check CPSC staff Notices of Violation (requested corrective actions that may not result in a penalty), search cpsc_search_violations. CPSC jurisdiction: consumer products, including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks; food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.`,
    annotations: { readOnlyHint: true, idempotentHint: true },

    input: z.object({
      company: z
        .string()
        .max(500)
        .refine(
          isBlankOrHasSearchWords,
          'Enter at least one letter or digit in company — punctuation alone cannot match any penalty.',
        )
        .optional()
        .describe(
          'Company or entity name to match, e.g. "Peloton", "Daikin", "General Electric". Matches penalties whose company name contains every word, in any order, each as a case-insensitive substring with no stemming. Normalizes accents, apostrophes, marks, dashes, quotes, and standalone "&"/"and"; hyphenated words (such as "General-Electric") also match spaced or joined forms while numeric codes (such as "10-20") stay literal. Try a parent, subsidiary, or shorter legal name if a brand returns no matches.',
        ),
      product: z
        .string()
        .max(500)
        .refine(
          isBlankOrHasSearchWords,
          'Enter at least one letter or digit in product — punctuation alone cannot match any penalty.',
        )
        .optional()
        .describe(
          'Product keyword to match, e.g. "treadmill", "fireworks", "air conditioners", "ATVs". Matches penalties whose product categories and release title together contain every word, in any order, each as a case-insensitive substring with no stemming. Normalizes accents, apostrophes, marks, dashes, quotes, and standalone "&"/"and"; hyphenated words (such as "air-conditioners") also match spaced or joined forms while numeric codes (such as "10-20") stay literal.',
        ),
      penalty_type: z
        .enum(['civil', 'criminal'])
        .optional()
        .describe(
          'Filter by enforcement action type: "civil" for civil fines and consent decrees, or "criminal" for criminal prosecutions and pleas. Omit to include both.',
        ),
      date_start: z
        .union([z.literal(''), z.iso.date().describe('ISO 8601 date: "YYYY-MM-DD".')])
        .optional()
        .describe(
          'Include only penalties dated on or after this date. ISO 8601 format: "YYYY-MM-DD". Must be a real calendar date. Setting a date bound excludes undated historical entries carrying only a fiscal_year.',
        ),
      date_end: z
        .union([z.literal(''), z.iso.date().describe('ISO 8601 date: "YYYY-MM-DD".')])
        .optional()
        .describe(
          'Include only penalties dated on or before this date. ISO 8601 format: "YYYY-MM-DD". Must be a real calendar date, and on or after date_start. Setting a date bound excludes undated historical entries carrying only a fiscal_year.',
        ),
      limit: paging.limit,
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          'Skip this many matching penalties before returning results. To page through total_found, raise offset by the number of penalties the previous page returned. An offset at or past total_found returns an empty result set rather than an error.',
        ),
    }),

    output: z.object({
      penalties: z
        .array(penaltySchema)
        .describe(
          'Matching CPSC penalties, ordered newest-first (dated penalties by penalty_date descending, then undated historical entries by fiscal_year descending).',
        ),
      total_found: z
        .number()
        .describe(
          'Total matching penalties, counted after every filter is applied and before offset and limit are applied.',
        ),
      truncated: z
        .boolean()
        .describe('True when matching penalties remain past this page — always equal to has_more.'),
      offset: z.number().describe('Number of matching penalties skipped before this window.'),
      has_more: z
        .boolean()
        .describe(
          'True when penalties remain past this window — call again with offset raised by the number of penalties returned.',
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
          'The search criteria as applied, joined with AND (each non-blank text filter trimmed and blank date bounds dropped), or "all penalties" when called with no filters.',
        ),
      notice: z
        .string()
        .optional()
        .describe(
          `Present when the page needs explaining: zero matches (with relaxation guidance and a parent/subsidiary name note), undated historical entries excluded by a date bound, an offset past the last match, or a page capped at ${PAGE_CEILING} penalties under a larger limit with more penalties remaining (with the offset to continue from).`,
        ),
    },

    errors: [
      {
        reason: 'invalid_date_range',
        code: JsonRpcErrorCode.ValidationError,
        when: 'date_start is later than date_end, so the range can never match',
        recovery: 'Swap date_start and date_end, or drop one of them, then search again.',
      },
      {
        reason: 'upstream_error',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'The CPSC enforcement penalty service (saferproducts.gov) was unavailable, timed out, reported a temporary failure reading its penalty data, or sent an unreadable response',
        recovery: 'The CPSC penalty service is occasionally unavailable. Retry in a few seconds.',
        retryable: true,
      },
      {
        reason: 'upstream_rejected',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'CPSC rejected the request instead of returning penalties, and it rejects the same request every time',
        recovery:
          'Do not retry this request unchanged — it fails deterministically. Read the message for what CPSC rejected.',
        retryable: false,
      },
    ],

    async handler(input, ctx) {
      const companyValue = input.company?.trim().replace(/\s+/g, ' ') || undefined;
      const productValue = input.product?.trim().replace(/\s+/g, ' ') || undefined;
      const penaltyType = input.penalty_type;
      const dateStart = input.date_start || undefined;
      const dateEnd = input.date_end || undefined;

      ctx.log.info('Searching CPSC penalties', {
        company: companyValue,
        product: productValue,
        penalty_type: penaltyType,
        date_start: dateStart,
        date_end: dateEnd,
        limit: input.limit,
        offset: input.offset,
      });

      if (dateStart && dateEnd && dateStart > dateEnd) {
        throw ctx.fail(
          'invalid_date_range',
          `date_start "${dateStart}" is later than date_end "${dateEnd}".`,
        );
      }

      const svc = getCpscPenaltyService();
      let allPenalties: readonly PenaltyRecord[];
      try {
        allPenalties = await svc.listPenalties(ctx);
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        const detail = err instanceof Error ? err.message : String(err);
        if (err instanceof McpError && err.data?.retryable === false) {
          throw ctx.fail('upstream_rejected', detail, undefined, { cause: err });
        }
        throw ctx.fail('upstream_error', `CPSC penalty request failed: ${detail}`, undefined, {
          cause: err,
        });
      }

      const companyWords = companyValue ? tokenizeSearchQuery(companyValue) : [];
      const productWords = productValue ? tokenizeSearchQuery(productValue) : [];
      const hasDateBound = dateStart !== undefined || dateEnd !== undefined;

      const matchedBeforeDates = allPenalties.filter((p) => {
        if (penaltyType && p.penalty_type !== penaltyType) return false;
        if (companyWords.length > 0 && !matchesNormalizedWords([p.company], companyWords)) {
          return false;
        }
        if (
          productWords.length > 0 &&
          !matchesNormalizedWords(
            [...p.product_categories.map((c) => c.type), p.release_title],
            productWords,
          )
        ) {
          return false;
        }
        return true;
      });

      let excludedUndated = 0;
      const matched = hasDateBound
        ? matchedBeforeDates.filter((p) => {
            if (p.penalty_date === undefined) {
              excludedUndated++;
              return false;
            }
            if (dateStart && p.penalty_date < dateStart) return false;
            if (dateEnd && p.penalty_date > dateEnd) return false;
            return true;
          })
        : matchedBeforeDates;

      const total_found = matched.length;
      const { rows, hasMore: has_more, capNotice } = paging.slice(matched, input, ctx);
      const returned = rows.length;

      const queryParts = [
        ...(companyValue ? [`company=${JSON.stringify(companyValue)}`] : []),
        ...(productValue ? [`product=${JSON.stringify(productValue)}`] : []),
        ...(penaltyType ? [`penalty_type=${JSON.stringify(penaltyType)}`] : []),
        ...(dateStart ? [`date_start=${dateStart}`] : []),
        ...(dateEnd ? [`date_end=${dateEnd}`] : []),
      ];
      const effectiveQuery = queryParts.length > 0 ? queryParts.join(' AND ') : 'all penalties';

      const undatedNotice =
        hasDateBound && excludedUndated > 0
          ? `Excluded ${excludedUndated} undated historical ${excludedUndated === 1 ? 'entry' : 'entries'} (carrying only a fiscal_year, no penalty_date) because a date bound was set.`
          : undefined;

      const notice =
        total_found === 0
          ? buildZeroMatchNotice({
              companyWords,
              excludedUndated,
              hasCompany: companyValue !== undefined,
              hasDateBound,
              hasPenaltyType: penaltyType !== undefined,
              hasProduct: productValue !== undefined,
              productWords,
            })
          : input.offset >= total_found
            ? [
                `Offset ${input.offset} is past the last of the ${total_found} matching ${total_found === 1 ? 'penalty' : 'penalties'}, so this page is empty. Use an offset below ${total_found}.`,
                undatedNotice,
              ]
                .filter(Boolean)
                .join(' ')
            : [capNotice, undatedNotice].filter(Boolean).join(' ') || undefined;

      ctx.enrich.echo(effectiveQuery);
      if (notice) ctx.enrich.notice(notice);

      ctx.log.info('Penalty search complete', {
        total_found,
        returned,
        offset: input.offset,
        has_more,
      });

      return {
        penalties: rows,
        total_found,
        truncated: has_more,
        offset: input.offset,
        has_more,
        cpsc_jurisdiction: JURISDICTION,
        source_note: SOURCE_NOTE,
      };
    },

    format(result) {
      const text = [
        ...result.penalties.map(renderPenaltyBlock),
        renderFooter(result, result.penalties.length),
      ].join('\n');
      return [{ type: 'text', text }];
    },
  });
}

/** Default definition used for discovery and standalone callers. */
export const cpscSearchPenalties = createCpscSearchPenalties(true);
