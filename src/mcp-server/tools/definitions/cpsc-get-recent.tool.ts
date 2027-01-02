/**
 * @fileoverview Fetch the most recent CPSC recalls or stop-use product safety warnings ordered
 * newest-first, scoped to a configurable UTC calendar date window.
 * @module mcp-server/tools/definitions/cpsc-get-recent
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createCountPaging } from '@/mcp-server/tools/count-paging.js';
import { escapeMarkdown as md } from '@/mcp-server/tools/markdown-escape.js';
import {
  noticeSchema,
  recallNotice,
  renderNotice,
  SOURCE_NOTE,
} from '@/mcp-server/tools/recall-notice.js';
import {
  applyNoRemedyOverride,
  filterNonDuplicateMissingRecalls,
  getCpscListingService,
  type ListingRecall,
  type MissingRecallsResult,
  type NoRemedyOverride,
  type SafetyWarning,
  type WarningsCountResult,
  type WarningsResult,
} from '@/services/cpsc-recall/cpsc-listing-service.js';
import { getCpscRecallService } from '@/services/cpsc-recall/cpsc-recall-service.js';
import { REMEDY_OPTIONS_DESCRIPTION } from '@/services/cpsc-recall/remedy-options.js';
import type { RawRecall } from '@/services/cpsc-recall/types.js';

/** Static jurisdiction note included in every response. */
const JURISDICTION =
  'CPSC covers consumer products — toys, electronics, furniture, appliances, tools, clothing — including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks. Food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.';

/** The longest window `days` accepts. */
const MAX_DAYS = 365;

/** Most recalls one page holds. */
const PAGE_CEILING = 1_000;

/** Format a Date as "YYYY-MM-DD". */
function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

const recentRecallSchema = z
  .object({
    notice_type: z
      .enum(['recall', 'warning'])
      .describe(
        'Whether this record is a formal recall ("recall") or a CPSC stop-use product safety warning ("warning").',
      ),
    recall_number: z
      .string()
      .optional()
      .describe(
        'Recall identifier on formal recalls; omitted on stop-use warnings. Pass to cpsc_get_recall for full detail.',
      ),
    warning_number: z
      .string()
      .optional()
      .describe(
        'Compact 5-digit CPSC stop-use warning identifier (e.g. "27155") on numbered warnings; omitted on recalls and unnumbered warnings.',
      ),
    superseded_by_recall: z
      .string()
      .optional()
      .describe(
        'Compact CPSC recall number (e.g. "26792") when a stop-use warning was later converted into a formal recall; pass to cpsc_get_recall with notice_type "recall" for the recall record.',
      ),
    recall_date: z.string().describe('Date issued, ISO 8601.'),
    title: z.string().describe('Recall or warning title.'),
    hazards: z.array(z.string().describe('Hazard description.')).describe('What is dangerous.'),
    remedy_options: z
      .array(z.string().describe('Remedy type.'))
      .optional()
      .describe(
        `${REMEDY_OPTIONS_DESCRIPTION} Present on recalls and omitted on stop-use warnings; reflects withdrawn remedies marked No Remedy Available in CPSC's recall listing. Open cpsc_get_recall for remedy or consumer-action instructions when the list is empty or omitted.`,
      ),
    products: z.array(z.string().describe('Product name.')).describe('Product names covered.'),
    ...noticeSchema.shape,
    data_quality_notes: z
      .array(z.string().describe('One issue or provenance note observed on the CPSC record.'))
      .describe(
        "The server flags absent hazard text, missing product entries, entries with no names at all, malformed notice links, unnumbered warnings, withdrawn remedies marked No Remedy Available in CPSC's recall listing, or supplemental recall listing provenance. These checks do not assess the notice itself. Empty when no issues were detected.",
      ),
  })
  .describe('A recent CPSC recall or stop-use product safety warning.');

type RecentRecall = z.infer<typeof recentRecallSchema>;

/** Shapes one primary recall record for the response, applying any withdrawn-remedy override. */
function toRecentRecall(
  r: RawRecall,
  noRemedyOverrides?: ReadonlyMap<string, NoRemedyOverride>,
): RecentRecall {
  const applied = applyNoRemedyOverride(r, noRemedyOverrides);
  const effective = applied.recall;
  const hazards = effective.Hazards.map((h) => h.Name).filter(Boolean);
  const products = effective.Products.map((p) => p.Name).filter(Boolean);

  const data_quality_notes: string[] = [];
  if (hazards.length === 0) {
    data_quality_notes.push('CPSC listed no hazard description for this recall.');
  }
  if (effective.Products.length === 0) {
    data_quality_notes.push('CPSC listed no product entries for this recall.');
  } else if (products.length === 0) {
    data_quality_notes.push(
      'CPSC listed no product names for this recall. Check cpsc_get_recall for product categories.',
    );
  }
  const notice = recallNotice(effective.URL, data_quality_notes);
  if (applied.note !== undefined) {
    data_quality_notes.push(applied.note);
  }

  return {
    notice_type: 'recall',
    recall_number: effective.RecallNumber,
    recall_date: effective.RecallDate.slice(0, 10),
    title: effective.Title,
    hazards,
    remedy_options: effective.RemedyOptions.map((o) => o.Option).filter(Boolean),
    products,
    ...notice,
    data_quality_notes,
  };
}

/** Shapes one listing-sourced missing recall for the response. */
function toRecentListingRecall(r: ListingRecall): RecentRecall {
  const hazards = [...r.hazards];
  const products = r.products.map((p) => p.Name).filter(Boolean);

  const data_quality_notes: string[] = [];
  if (hazards.length === 0) {
    data_quality_notes.push('CPSC listed no hazard description for this recall.');
  }
  if (r.products.length === 0) {
    data_quality_notes.push('CPSC listed no product entries for this recall.');
  } else if (products.length === 0) {
    data_quality_notes.push(
      'CPSC listed no product names for this recall. Check cpsc_get_recall for product details.',
    );
  }
  data_quality_notes.push(r.sourceNote);

  return {
    notice_type: 'recall',
    recall_number: r.recallNumber,
    recall_date: r.recallDate,
    title: r.title,
    hazards,
    remedy_options: [...r.remedyOptions],
    products,
    ...(r.cpscUrlCorrected !== undefined ? { cpsc_url_corrected: r.cpscUrlCorrected } : {}),
    data_quality_notes,
  };
}

/** Shapes one stop-use product safety warning for the response. */
function toRecentWarning(w: SafetyWarning): RecentRecall {
  const hazards = [...w.hazards];
  const products = w.products.map((p) => p.Name).filter(Boolean);

  const data_quality_notes: string[] = [];
  if (hazards.length === 0) {
    data_quality_notes.push('CPSC listed no hazard description for this stop-use warning.');
  }
  if (w.products.length === 0) {
    data_quality_notes.push('CPSC listed no product entries for this stop-use warning.');
  } else if (products.length === 0) {
    data_quality_notes.push(
      'CPSC listed no product names for this stop-use warning. Check cpsc_get_recall for product details.',
    );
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
    hazards,
    products,
    ...(w.cpscUrlCorrected !== undefined ? { cpsc_url_corrected: w.cpscUrlCorrected } : {}),
    data_quality_notes,
  };
}

/** One record's `content[]` block; optional fields render via independent `if` checks. */
function renderRecallBlock(r: RecentRecall): string {
  const idTag =
    r.recall_number !== undefined
      ? `[${r.recall_number}]`
      : r.warning_number !== undefined
        ? `[Warning ${r.warning_number}]`
        : '[Unnumbered warning]';
  const hazardText = r.hazards.length > 0 ? md(r.hazards.join('; ')) : 'Not specified';
  const productText = r.products.length > 0 ? md(r.products.join(', ')) : 'Not specified';

  const lines = [`**${r.recall_date}** — ${idTag} ${md(r.title)}`, `Notice type: ${r.notice_type}`];
  if (r.warning_number !== undefined) {
    lines.push(`Warning number: ${r.warning_number}`);
  }
  if (r.superseded_by_recall !== undefined) {
    lines.push(`**Superseded by recall:** ${r.superseded_by_recall}`);
  }
  lines.push('CPSC source fields:');
  if (r.remedy_options !== undefined) {
    const remedyText =
      r.remedy_options.length > 0 ? md(r.remedy_options.join(', ')) : 'Not specified';
    lines.push(`Hazard: ${hazardText}  |  Remedy: ${remedyText}`);
  } else {
    lines.push(`Hazard: ${hazardText}`);
  }
  lines.push(`Products: ${productText}`);
  lines.push(renderNotice('CPSC page', r));
  if (r.data_quality_notes.length > 0) {
    lines.push(`**Data quality (server-assessed):** ${r.data_quality_notes.map(md).join(' ')}`);
  }
  lines.push('---');
  return lines.join('\n');
}

interface PageState {
  has_more: boolean;
  listing_date?: string | undefined;
  offset: number;
  period: { start: string; end: string; days: number };
  recalls: readonly RecentRecall[];
  total_found: number;
  truncated: boolean;
  warnings_found?: number | undefined;
  warnings_listing_date?: string | undefined;
}

/** The text before the record blocks, for a page that returned `returned` records. */
function renderHeader(page: PageState, returned: number): string {
  const { start, end, days } = page.period;
  const isWarningFeed =
    (page.listing_date !== undefined && page.warnings_found === undefined) ||
    (page.recalls.length > 0 && page.recalls.every((r) => r.notice_type === 'warning'));
  const heading = isWarningFeed ? 'Recent CPSC Stop-Use Warnings' : 'Recent CPSC Recalls';
  const noun = isWarningFeed ? 'warning' : 'recall';
  const truncNote = page.truncated ? ' (truncated)' : '';
  const windowNote =
    page.truncated || page.offset > 0
      ? `, showing ${returned} from offset ${page.offset}${truncNote}`
      : '';
  const lines = [
    `# ${heading} — ${start} to ${end} (${days} day${days === 1 ? '' : 's'})`,
    '',
    `Found ${page.total_found} ${noun}${page.total_found !== 1 ? 's' : ''}${windowNote}.`,
  ];
  if (page.warnings_found !== undefined) {
    lines.push(`Stop-use warnings in this window: ${page.warnings_found}`);
  }
  if (page.listing_date !== undefined) {
    lines.push(`Warning listing updated: ${page.listing_date}`);
  }
  if (page.warnings_listing_date !== undefined) {
    lines.push(`Warning listing updated: ${page.warnings_listing_date}`);
  }
  if (page.has_more) {
    lines.push(`More available — repeat with offset ${page.offset + returned}.`);
  }
  lines.push('', '---');
  return lines.join('\n');
}

/** The text after the record blocks. */
function renderFooter(page: { source_note: string; cpsc_jurisdiction: string }): string {
  return `Source: ${page.source_note}\nCPSC jurisdiction: ${page.cpsc_jurisdiction}`;
}

/** Creates the list definition for the configured limit policy. */
export function createCpscGetRecent(clampLimits: boolean) {
  const paging = createCountPaging('cpsc_get_recent', PAGE_CEILING, clampLimits);
  return tool('cpsc_get_recent', {
    title: 'Get Recent CPSC Recalls',
    description: `Fetch the most recent CPSC consumer product recalls or stop-use product safety warnings, newest-first, for the last N UTC calendar days including today (default 30, up to 365). Defaults to formal recalls (notice_type "recall") and reports warnings_found for the same window; pass notice_type "warning" to list recent CPSC stop-use product safety warnings. Use for "what's been recalled lately?" or a product safety feed; to filter by product, brand, hazard, or an older date range, use cpsc_search_recalls. A page holds up to ${PAGE_CEILING.toLocaleString('en-US')} recalls. Continue by adding the number returned to offset. Narrowing days drops the oldest notices because the window is anchored to today. Pass a recall_number or warning_number to cpsc_get_recall (with matching notice_type) for the full record. CPSC jurisdiction: consumer products, including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks; food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.`,
    annotations: { readOnlyHint: true },

    input: z.object({
      days: z
        .number()
        .int()
        .min(1)
        .max(MAX_DAYS)
        .default(30)
        .describe(
          'Count this many UTC calendar days including today. Use 1 for today alone. Defaults to 30. Use 7 for a weekly digest, 90 for a quarterly review.',
        ),
      limit: paging.limit,
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          'Skip this many recalls in the window before returning results. To page through total_found, raise offset by the number of recalls the previous page returned. An offset at or past total_found returns an empty result set rather than an error.',
        ),
      notice_type: z
        .enum(['recall', 'warning'])
        .default('recall')
        .describe(
          'Notice corpus to list: "recall" (default) for formal CPSC recalls, or "warning" for CPSC stop-use product safety warnings.',
        ),
    }),

    output: z.object({
      recalls: z
        .array(recentRecallSchema)
        .describe('Recent recalls or stop-use warnings, newest-first.'),
      period: z
        .object({
          start: z.string().describe('Start date of the query window, ISO 8601.'),
          end: z.string().describe('End date (today), ISO 8601.'),
          days: z.number().describe('Window length in days.'),
        })
        .describe('Inclusive UTC date range queried.'),
      total_found: z
        .number()
        .describe(
          'Total recalls or stop-use warnings in this period for the selected notice_type, counted before offset and limit are applied.',
        ),
      warnings_found: z
        .number()
        .optional()
        .describe(
          'Count of CPSC stop-use product safety warnings issued in this window (not included in total_found). Included when notice_type is "recall" and the warning listing is available; omitted with a notice otherwise. Check warnings_listing_date for when the warning listing was last updated.',
        ),
      warnings_listing_date: z
        .string()
        .optional()
        .describe(
          'ISO 8601 UTC date (YYYY-MM-DD) the CPSC product safety warning listing was last updated, included when notice_type is "recall" and warnings_found is present.',
        ),
      listing_date: z
        .string()
        .optional()
        .describe(
          'ISO 8601 UTC date (YYYY-MM-DD) the CPSC product safety warning listing was last updated, included when notice_type is "warning".',
        ),
      truncated: z
        .boolean()
        .describe(
          'True when records in the window remain past this page — always equal to has_more.',
        ),
      offset: z.number().describe('Number of records skipped before this window.'),
      has_more: z
        .boolean()
        .describe(
          'True when records remain past this window — call again with offset raised by the number of records returned.',
        ),
      cpsc_jurisdiction: z
        .string()
        .describe(
          'Which products CPSC covers, including those near the lines of other agencies, and which agencies own food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF).',
        ),
      source_note: z.string().describe(SOURCE_NOTE),
    }),

    enrichment: {
      notice: z
        .string()
        .optional()
        .describe(
          `Present when the page needs explaining: an empty window, an offset past the last record, a page capped at ${PAGE_CEILING} recalls under a larger limit with more remaining, supplemental listing degradation, a non-zero stop-use warning count hint, warning listing lag past the last update date, or unavailable warning cross-links.`,
        ),
    },

    errors: [
      {
        reason: 'upstream_error',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'The CPSC recall or warning service was unavailable, timed out, reported a temporary failure reading its notice data, or sent an unreadable response',
        recovery: 'The CPSC notice service is occasionally unavailable. Retry in a few seconds.',
        retryable: true,
      },
      {
        reason: 'upstream_rejected',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'CPSC rejected the request instead of returning notices, and it rejects the same request every time',
        recovery:
          'Do not retry this request unchanged — it fails deterministically. Read the message for what CPSC rejected, then try a different days window.',
        retryable: false,
      },
    ],

    async handler(input, ctx) {
      const endDate = new Date();
      const startDate = new Date(endDate);
      startDate.setUTCDate(endDate.getUTCDate() - (input.days - 1));

      const dateStart = toIsoDate(startDate);
      const dateEnd = toIsoDate(endDate);
      const period = { start: dateStart, end: dateEnd, days: input.days };
      const noticeType = input.notice_type;

      ctx.log.info('Fetching recent CPSC notices', {
        notice_type: noticeType,
        days: input.days,
        date_start: dateStart,
        date_end: dateEnd,
        limit: input.limit,
        offset: input.offset,
      });

      if (noticeType === 'warning') {
        let warningsResult: WarningsResult;
        try {
          warningsResult = await getCpscListingService().getWarnings(ctx, {
            includeCrossLinks: true,
          });
        } catch (err) {
          if (ctx.signal?.aborted) throw err;
          const detail = err instanceof Error ? err.message : String(err);
          if (err instanceof McpError && err.data?.retryable === false) {
            throw ctx.fail('upstream_rejected', detail, undefined, { cause: err });
          }
          throw ctx.fail(
            'upstream_error',
            `CPSC warning listing request failed: ${detail}`,
            undefined,
            { cause: err },
          );
        }

        const inWindow = warningsResult.warnings.filter(
          (w) => w.warningDate >= dateStart && w.warningDate <= dateEnd,
        );
        const total_found = inWindow.length;
        const {
          rows,
          hasMore: has_more,
          capNotice,
        } = paging.slice(inWindow, input, ctx, 'stop-use warnings');
        const recalls = rows.map(toRecentWarning);

        const listingDate = warningsResult.listingDate;
        const hasWarningLag = listingDate !== undefined && dateEnd > listingDate;
        const expandHint =
          input.days < MAX_DAYS
            ? ` Raise days (up to ${MAX_DAYS}) for a longer window.`
            : ` ${MAX_DAYS} days is the longest window this tool covers — use cpsc_search_recalls with notice_type "warning", date_start, and date_end to reach older warnings.`;

        const noticeParts: string[] = [];
        if (total_found === 0) {
          if (hasWarningLag && dateStart > listingDate) {
            noticeParts.push(
              `CPSC's product safety warning listing was last updated on ${listingDate}, so stop-use warnings issued between ${dateStart} and ${dateEnd} are not in the listing yet.${expandHint}`,
            );
          } else if (hasWarningLag) {
            noticeParts.push(
              `No CPSC stop-use product safety warnings are listed between ${dateStart} and ${listingDate}; CPSC's warning listing was last updated on ${listingDate}, so warnings issued after ${listingDate} (through ${dateEnd}) are not in the listing yet.${expandHint}`,
            );
          } else {
            noticeParts.push(
              `No CPSC stop-use product safety warnings were issued between ${dateStart} and ${dateEnd}.${expandHint}`,
            );
          }
        } else {
          if (input.offset >= total_found) {
            noticeParts.push(
              `Offset ${input.offset} is past the last of the ${total_found} stop-use warning${total_found === 1 ? '' : 's'} in this window, so this page is empty. Use an offset below ${total_found}.`,
            );
          } else if (capNotice) {
            noticeParts.push(capNotice);
          }
          if (hasWarningLag) {
            noticeParts.push(
              `CPSC's product safety warning listing was last updated on ${listingDate}; stop-use warnings issued after ${listingDate} are not yet in the listing.`,
            );
          }
        }
        if (warningsResult.crossLinksUnavailable) {
          noticeParts.push(
            'Superseded-by-recall cross-links could not be checked because the CPSC recall listing was unavailable.',
          );
        }
        if (noticeParts.length > 0) {
          ctx.enrich.notice(noticeParts.join(' '));
        }

        ctx.log.info('Recent stop-use warnings fetched', {
          total_found,
          returned: recalls.length,
          offset: input.offset,
          has_more,
        });

        return {
          period,
          total_found,
          ...(warningsResult.listingDate !== undefined
            ? { listing_date: warningsResult.listingDate }
            : {}),
          offset: input.offset,
          cpsc_jurisdiction: JURISDICTION,
          source_note: SOURCE_NOTE,
          recalls,
          truncated: has_more,
          has_more,
        };
      }

      const svc = getCpscRecallService();
      const listing = getCpscListingService();

      const auxController = new AbortController();
      const auxSignal = ctx.signal
        ? AbortSignal.any([ctx.signal, auxController.signal])
        : auxController.signal;
      const auxCtx = Object.create(ctx, {
        signal: { value: auxSignal, enumerable: true, configurable: true },
      }) as typeof ctx;

      const primaryPromise = svc.getRecent(dateStart, dateEnd, ctx).then(
        (value) => ({ ok: true as const, value }),
        (reason: unknown) => {
          auxController.abort(
            new DOMException('Primary recent recall fetch failed.', 'AbortError'),
          );
          return { ok: false as const, reason };
        },
      );
      const missingPromise = listing.getMissingRecallsForList(auxCtx).then(
        (value): MissingRecallsResult => value,
        (err: unknown): MissingRecallsResult => ({
          recalls: [],
          degradedReason: 'unavailable',
          degradedDetail: err instanceof Error ? err.message : String(err),
        }),
      );
      const warningsCountPromise = listing.getWarningsForRecallCount(auxCtx).then(
        (value): WarningsCountResult => value,
        (err: unknown): WarningsCountResult => ({
          warnings: [],
          unavailable: true,
          unavailableDetail: err instanceof Error ? err.message : String(err),
        }),
      );

      const [primaryResult, missingResult, warningsCountResult] = await Promise.all([
        primaryPromise,
        missingPromise,
        warningsCountPromise,
      ]);

      if (!primaryResult.ok) {
        const err = primaryResult.reason;
        if (ctx.signal?.aborted) throw err;
        const detail = err instanceof Error ? err.message : String(err);
        if (err instanceof McpError && err.data?.retryable === false) {
          throw ctx.fail('upstream_rejected', detail, undefined, { cause: err });
        }
        throw ctx.fail('upstream_error', `CPSC API request failed: ${detail}`, undefined, {
          cause: err,
        });
      }
      if (ctx.signal?.aborted) {
        throw ctx.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }

      const raw = primaryResult.value;
      const inWindowMissing = missingResult.recalls.filter(
        (r) => r.recallDate >= dateStart && r.recallDate <= dateEnd,
      );
      const uniqueMissing = filterNonDuplicateMissingRecalls(raw, inWindowMissing);
      const mapPrimary = (r: RawRecall) => toRecentRecall(r, missingResult.noRemedyOverrides);
      const merged =
        uniqueMissing.length === 0
          ? raw.map(mapPrimary)
          : [...raw.map(mapPrimary), ...uniqueMissing.map(toRecentListingRecall)].sort((a, b) =>
              a.recall_date === b.recall_date ? 0 : a.recall_date > b.recall_date ? -1 : 1,
            );

      const total_found = merged.length;
      const { rows: recalls, hasMore: has_more, capNotice } = paging.slice(merged, input, ctx);
      const returned = recalls.length;

      const warningsFound = warningsCountResult.unavailable
        ? undefined
        : warningsCountResult.warnings.filter(
            (w) => w.warningDate >= dateStart && w.warningDate <= dateEnd,
          ).length;
      const warningsListingDate =
        warningsFound !== undefined ? warningsCountResult.listingDate : undefined;

      const noticeParts: string[] = [];
      if (total_found === 0) {
        noticeParts.push(
          `No CPSC recalls were issued between ${dateStart} and ${dateEnd}.${
            input.days < MAX_DAYS
              ? ` Raise days (up to ${MAX_DAYS}) for a longer window.`
              : ` ${MAX_DAYS} days is the longest window this tool covers — use cpsc_search_recalls with date_start and date_end to reach older recalls.`
          }`,
        );
      } else if (input.offset >= total_found) {
        noticeParts.push(
          `Offset ${input.offset} is past the last of the ${total_found} recall${total_found === 1 ? '' : 's'} in this window, so this page is empty. Use an offset below ${total_found}.`,
        );
      } else if (capNotice) {
        noticeParts.push(capNotice);
      }

      if (missingResult.degradedReason) {
        const state =
          missingResult.degradedReason === 'loading' ? 'is still loading' : 'was unavailable';
        noticeParts.push(
          missingResult.noRemedyOverrides === undefined
            ? `Supplemental CPSC recall listing ${state}; results reflect the primary CPSC recall feed only and withdrawn-remedy status could not be checked.`
            : `Supplemental CPSC recall listing ${state}; results reflect the primary CPSC recall feed only (withdrawn-remedy overrides were applied from the cached recall listing).`,
        );
      }

      if (warningsCountResult.unavailable) {
        noticeParts.push(
          'CPSC stop-use product safety warning count was unavailable for this window; call cpsc_get_recent with notice_type "warning" to check warnings directly.',
        );
      } else if (warningsFound !== undefined) {
        if (warningsFound > 0) {
          noticeParts.push(
            `Also found ${warningsFound} CPSC stop-use product safety warning${warningsFound === 1 ? '' : 's'} in this window (not included in total_found) — call cpsc_get_recent with days ${input.days} and notice_type "warning" to list them.`,
          );
        }
        if (warningsListingDate !== undefined && dateEnd > warningsListingDate) {
          noticeParts.push(
            `CPSC's product safety warning listing was last updated on ${warningsListingDate}, so warnings_found does not include stop-use warnings issued after ${warningsListingDate}.`,
          );
        }
      }

      if (noticeParts.length > 0) {
        ctx.enrich.notice(noticeParts.join(' '));
      }

      ctx.log.info('Recent recalls fetched', {
        total_found,
        returned,
        offset: input.offset,
        has_more,
        ...(warningsFound !== undefined ? { warnings_found: warningsFound } : {}),
        ...(warningsListingDate !== undefined
          ? { warnings_listing_date: warningsListingDate }
          : {}),
      });

      return {
        period,
        total_found,
        ...(warningsFound !== undefined ? { warnings_found: warningsFound } : {}),
        ...(warningsListingDate !== undefined
          ? { warnings_listing_date: warningsListingDate }
          : {}),
        offset: input.offset,
        cpsc_jurisdiction: JURISDICTION,
        source_note: SOURCE_NOTE,
        recalls,
        truncated: has_more,
        has_more,
      };
    },

    format(result) {
      const text = [
        renderHeader(result, result.recalls.length),
        ...result.recalls.map(renderRecallBlock),
        renderFooter(result),
      ].join('\n');
      return [{ type: 'text', text }];
    },
  });
}

/** Default definition used for discovery. */
export const cpscGetRecent = createCpscGetRecent(true);
