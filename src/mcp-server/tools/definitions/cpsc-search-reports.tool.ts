/**
 * @fileoverview Search public consumer product incident reports published on
 * SaferProducts.gov with publication-date filtering, severity filtering, pre-pagination
 * aggregates, and offset pagination.
 * @module mcp-server/tools/definitions/cpsc-search-reports
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createCountPaging } from '@/mcp-server/tools/count-paging.js';
import { escapeMarkdown as md } from '@/mcp-server/tools/markdown-escape.js';
import { getCpscReportsService } from '@/services/cpsc-reports/cpsc-reports-service.js';
import {
  type IncidentReport,
  REPORT_SEVERITY_OPTIONS,
  type ReportSeverityFilter,
} from '@/services/cpsc-reports/types.js';

/** Static jurisdiction note matching `cpsc_get_recall` and `cpsc_get_recent`. */
const JURISDICTION =
  'CPSC covers consumer products — toys, electronics, furniture, appliances, tools, clothing — including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks. Food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.';

/** The disclaimer as the SaferProducts.gov export words it (16 CFR 1102.42 requires one), plus a non-rate/non-defect caveat. */
const DISCLAIMER =
  'CPSC does not guarantee the accuracy, completeness, or adequacy of the contents of the Publicly Available Consumer Product Safety Information Database on SaferProducts.gov, particularly with respect to information submitted by people outside of CPSC. Report counts are not an injury rate, recall, or proof of a product defect.';

/** Provenance note explaining the unverified nature of public incident reports. */
const SOURCE_NOTE =
  'Public consumer incident reports from SaferProducts.gov (CPSC Publicly Available Consumer Product Safety Information Database), with HTML character references decoded to plain text. Reports are unverified submissions from consumers, healthcare professionals, and public agencies, plus optional manufacturer comments, and do not carry direct public report links in the export. Check cpsc_search_recalls to see whether CPSC has issued an official recall.';

/** Recovery hint override for deterministic, non-retryable SaferProducts.gov failures. */
const NON_RETRYABLE_UPSTREAM_HINT =
  'Do not retry this request unchanged — SaferProducts.gov returned a non-retryable error or unrecognized export layout. Check the message details or search official recalls with cpsc_search_recalls instead.';

/** Most reports one page holds; a larger `limit` is served as this many when clamping is on. */
const PAGE_CEILING = 200;

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const reportSchema = z
  .object({
    report_number: z.string().describe('SaferProducts.gov report number.'),
    report_date: z.string().describe('Date the report was submitted, ISO 8601.'),
    sent_to_manufacturer_date: z
      .string()
      .optional()
      .describe(
        'Date CPSC sent the report to the manufacturer, importer, or private labeler, ISO 8601. Omitted when absent.',
      ),
    publication_date: z
      .string()
      .describe('Date the report was published on SaferProducts.gov, ISO 8601.'),
    submitter_category: z
      .string()
      .describe(
        'Category of the submitter, e.g. Consumer, Health Care Professional, State Government Agency.',
      ),
    product_description: z.string().describe('Product description as submitted.'),
    product_category: z.string().describe('CPSC product category.'),
    product_type: z.string().describe('CPSC product type and code.'),
    manufacturer: z
      .string()
      .optional()
      .describe('Manufacturer, importer, or private labeler name. Omitted when absent.'),
    brand: z.string().optional().describe('Product brand name. Omitted when absent.'),
    model: z.string().optional().describe('Product model name or number. Omitted when absent.'),
    upc: z
      .string()
      .optional()
      .describe(
        'Unverified product UPC as submitted (may hold a barcode, free text, or non-UPC entry). Omitted when absent. Pass a single 6–14 digit barcode (optional single spaces or hyphens) to cpsc_search_recalls.upc to check official recalls.',
      ),
    incident_description: z
      .string()
      .describe('Unverified incident narrative submitted to SaferProducts.gov.'),
    severity: z.string().describe('Reported primary victim severity category.'),
    victim_age: z
      .string()
      .optional()
      .describe(
        'Reported primary victim age in years, or "Under 1 year" for infants. Omitted when absent.',
      ),
    company_comments: z
      .string()
      .optional()
      .describe(
        'Optional response submitted by the manufacturer, importer, or private labeler. Omitted when absent.',
      ),
    associated_report_numbers: z
      .string()
      .optional()
      .describe(
        'Related SaferProducts.gov report numbers linked to this report. Omitted when absent.',
      ),
  })
  .describe('A public consumer incident report from SaferProducts.gov.');

const severityCountSchema = z
  .object({
    severity: z.string().describe('Reported primary victim severity category.'),
    reports: z.number().describe('Number of matching reports with this severity.'),
  })
  .describe('Report count for one severity category.');

const yearCountSchema = z
  .object({
    year: z.string().describe('Four-digit publication year.'),
    reports: z.number().describe('Number of matching reports published in this year.'),
  })
  .describe('Report count for one publication year.');

type ReportRow = z.infer<typeof reportSchema>;

/** True when `report` matches the requested `severity` filter. */
function matchesSeverity(report: IncidentReport, severity: ReportSeverityFilter): boolean {
  if (severity === 'Injury') {
    return report.severity === 'Injury' || report.severity.startsWith('Injury - ');
  }
  return report.severity === severity;
}

/** True when `report.publication_date` falls within the inclusive `[dateStart, dateEnd]` range. */
function matchesPublicationDate(
  report: IncidentReport,
  dateStart: string | undefined,
  dateEnd: string | undefined,
): boolean {
  if (!dateStart && !dateEnd) return true;
  if (!ISO_DATE_PATTERN.test(report.publication_date)) return false;
  if (dateStart && report.publication_date < dateStart) return false;
  if (dateEnd && report.publication_date > dateEnd) return false;
  return true;
}

/** Counts filtered reports by severity: descending by count, then alphabetical by severity. */
function countBySeverity(
  reports: readonly IncidentReport[],
): Array<{ severity: string; reports: number }> {
  const counts = new Map<string, number>();
  for (const report of reports) {
    counts.set(report.severity, (counts.get(report.severity) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([severity, count]) => ({ severity, reports: count }))
    .sort((a, b) => {
      if (b.reports !== a.reports) return b.reports - a.reports;
      if (a.severity === b.severity) return 0;
      return a.severity < b.severity ? -1 : 1;
    });
}

/** Counts filtered reports by four-digit publication year, sorted ascending. */
function countByYear(reports: readonly IncidentReport[]): Array<{ year: string; reports: number }> {
  const counts = new Map<string, number>();
  for (const report of reports) {
    const yearMatch = /^(\d{4})/.exec(report.publication_date);
    if (!yearMatch?.[1]) continue;
    counts.set(yearMatch[1], (counts.get(yearMatch[1]) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([year, count]) => ({ year, reports: count }))
    .sort((a, b) => (a.year < b.year ? -1 : a.year > b.year ? 1 : 0));
}

/**
 * Renders unverified third-party text as a Markdown-escaped blockquote so consumer and
 * company narratives stay visually separated from server labels and metadata.
 *
 * Callers must follow the returned block with a blank line to prevent CommonMark lazy
 * continuation from pulling subsequent metadata lines into the quote.
 */
function asSourceText(text: string): string {
  return md(text)
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

/** Renders one incident report block for `content[]`, covering every optional field independently. */
function renderReportBlock(r: ReportRow): string {
  const lines: string[] = [];
  lines.push(`## [${md(r.report_number)}] — Published ${md(r.publication_date)}`);
  lines.push(`**Report date:** ${md(r.report_date)} | **Submitter:** ${md(r.submitter_category)}`);
  if (r.sent_to_manufacturer_date) {
    lines.push(`**Sent to manufacturer:** ${md(r.sent_to_manufacturer_date)}`);
  }
  lines.push(`**Severity:** ${md(r.severity)}`);
  if (r.victim_age) {
    lines.push(`**Victim age:** ${md(r.victim_age)}`);
  }
  lines.push(
    `**Product category:** ${md(r.product_category)} | **Product type:** ${md(r.product_type)}`,
  );
  if (r.manufacturer) {
    lines.push(`**Manufacturer:** ${md(r.manufacturer)}`);
  }
  if (r.brand) {
    lines.push(`**Brand:** ${md(r.brand)}`);
  }
  if (r.model) {
    lines.push(`**Model:** ${md(r.model)}`);
  }
  if (r.upc) {
    lines.push(`**UPC (unverified):** ${md(r.upc)}`);
  }
  if (r.associated_report_numbers) {
    lines.push(`**Associated reports:** ${md(r.associated_report_numbers)}`);
  }
  lines.push('');

  lines.push('**Product description (unverified submitter text):**');
  lines.push(r.product_description ? asSourceText(r.product_description) : '_Not provided._');
  lines.push('');

  lines.push('**Incident description (unverified submitter text):**');
  lines.push(r.incident_description ? asSourceText(r.incident_description) : '_Not provided._');
  lines.push('');

  if (r.company_comments) {
    lines.push('**Company comments (unverified company response):**');
    lines.push(asSourceText(r.company_comments));
    lines.push('');
  }

  lines.push('---');
  return lines.join('\n');
}

/** Creates the `cpsc_search_reports` tool definition for the configured limit policy. */
export function createCpscSearchReports(clampLimits: boolean) {
  const paging = createCountPaging('cpsc_search_reports', PAGE_CEILING, clampLimits, 'reports');

  return tool('cpsc_search_reports', {
    title: 'Search CPSC Incident Reports',
    description: `Search public consumer product incident reports published on SaferProducts.gov (CPSC Publicly Available Consumer Product Safety Information Database). Use this tool alongside or after cpsc_search_recalls when checking whether consumers, healthcare professionals, or public agencies have reported safety problems with a product, brand, or model, even when no official recall exists. Reports are unverified submissions and optional manufacturer comments — report counts are not an injury rate, recall, or proof of a product defect. Filter matches by publication date (date_start, date_end) and primary victim severity ("Injury" matches every "Injury - ..." category, or pick an exact category). Results sort newest-first by publication date; total_found, counts_by_severity, and counts_by_year summarize every filtered match before pagination. A page holds up to ${PAGE_CEILING} reports; continue by adding the number returned to offset. Check cpsc_search_recalls for official CPSC recalls. CPSC jurisdiction: consumer products, including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks; food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.`,
    annotations: { readOnlyHint: true },

    input: z.object({
      query: z
        .string()
        .trim()
        .min(1, 'Enter a product, brand, or model term to search.')
        .max(200)
        .describe(
          'Product, brand, or model terms to search for on SaferProducts.gov — every word must match, e.g. "RestNest", "Millie Moon", "Samsung refrigerator", "Fisher-Price".',
        ),
      date_start: z
        .union([z.literal(''), z.iso.date().describe('ISO 8601 date: "YYYY-MM-DD".')])
        .optional()
        .describe(
          'Include only reports published on SaferProducts.gov on or after this date. ISO 8601 format: "YYYY-MM-DD". Must be a real calendar date.',
        ),
      date_end: z
        .union([z.literal(''), z.iso.date().describe('ISO 8601 date: "YYYY-MM-DD".')])
        .optional()
        .describe(
          'Include only reports published on SaferProducts.gov on or before this date. ISO 8601 format: "YYYY-MM-DD". Must be a real calendar date, and on or after date_start.',
        ),
      severity: z
        .enum(REPORT_SEVERITY_OPTIONS)
        .optional()
        .describe(
          'Filter by reported primary victim severity. Use "Injury" to match every injury severity category ("Injury - ..."), or pick a specific category such as "Death", "Injury - Hospital Admission", "Injury - Emergency Department Treatment Received", "Incident, No Injury", "No Incident, No Injury", or "Unspecified".',
        ),
      limit: paging.limit,
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          'Skip this many matching reports before returning results. To page through total_found, raise offset by the number of reports the previous page returned. An offset at or past total_found returns an empty result set rather than an error.',
        ),
    }),

    output: z.object({
      reports: z
        .array(reportSchema)
        .describe('Matching public incident reports, ordered newest-first by publication date.'),
      total_found: z
        .number()
        .describe(
          'Total matching reports after applying date and severity filters, counted before offset and limit.',
        ),
      counts_by_severity: z
        .array(severityCountSchema)
        .describe(
          'Report counts grouped by severity across all matching reports before pagination, ordered descending by count with alphabetical tie-breaking. Empty when total_found is 0.',
        ),
      counts_by_year: z
        .array(yearCountSchema)
        .describe(
          'Report counts grouped by publication year across all matching reports before pagination, ordered chronologically ascending. Empty when total_found is 0.',
        ),
      truncated: z
        .boolean()
        .describe('True when matching reports remain past this page — always equal to has_more.'),
      offset: z.number().describe('Number of matching reports skipped before this window.'),
      has_more: z
        .boolean()
        .describe(
          'True when reports remain past this window — call again with offset raised by the number of reports returned.',
        ),
      disclaimer: z
        .string()
        .describe(
          'Mandatory 16 CFR 1102.42 SaferProducts.gov accuracy disclaimer and non-rate, non-defect caveat.',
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
          'The search criteria as applied, joined with AND: the trimmed query plus any active date_start, date_end, or severity filter.',
        ),
      notice: z
        .string()
        .optional()
        .describe(
          `Present when the page needs explaining: zero matches, an offset past the last match, or a page capped at ${PAGE_CEILING} reports under a larger limit with more reports remaining (with the offset to continue from).`,
        ),
    },

    errors: [
      {
        reason: 'invalid_date_range',
        code: JsonRpcErrorCode.ValidationError,
        when: 'date_start is later than date_end, so the publication date range can never match',
        recovery:
          'Swap date_start and date_end, or drop one bound so date_start is on or before date_end.',
      },
      {
        reason: 'upstream_blocked',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'SaferProducts.gov rejected the request with HTTP 403 access denied',
        recovery:
          'Do not retry the same request immediately. Simplify punctuation in the query, wait briefly, or search official recalls with cpsc_search_recalls instead.',
        retryable: false,
      },
      {
        reason: 'upstream_error',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'SaferProducts.gov was unavailable, timed out, failed to start a search session, or returned an unreadable export',
        recovery:
          'SaferProducts.gov is occasionally unavailable or slow on broad queries. Retry in a few seconds or narrow the query terms.',
        retryable: true,
      },
    ],

    async handler(input, ctx) {
      const normalizedQuery = input.query.replace(/\s+/g, ' ');
      const dateStart = input.date_start || undefined;
      const dateEnd = input.date_end || undefined;

      ctx.log.info('Searching SaferProducts.gov incident reports', {
        query: normalizedQuery,
        date_start: dateStart,
        date_end: dateEnd,
        severity: input.severity,
        limit: input.limit,
        offset: input.offset,
      });

      if (dateStart && dateEnd && dateStart > dateEnd) {
        throw ctx.fail(
          'invalid_date_range',
          `date_start "${dateStart}" is later than date_end "${dateEnd}".`,
        );
      }

      const svc = getCpscReportsService();
      let allReports: readonly IncidentReport[];
      try {
        allReports = await svc.search(normalizedQuery, ctx);
      } catch (err) {
        if (ctx.signal.aborted) throw err;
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

      const matched = allReports.filter(
        (report) =>
          matchesPublicationDate(report, dateStart, dateEnd) &&
          (input.severity === undefined || matchesSeverity(report, input.severity)),
      );

      const total_found = matched.length;
      const counts_by_severity = countBySeverity(matched);
      const counts_by_year = countByYear(matched);
      const { rows, hasMore: has_more, capNotice } = paging.slice(matched, input, ctx);

      const effectiveQuery = [
        `query=${JSON.stringify(normalizedQuery)}`,
        ...(dateStart ? [`date_start=${dateStart}`] : []),
        ...(dateEnd ? [`date_end=${dateEnd}`] : []),
        ...(input.severity ? [`severity=${JSON.stringify(input.severity)}`] : []),
      ].join(' AND ');

      const notice =
        total_found === 0
          ? allReports.length === 0
            ? `No public incident reports on SaferProducts.gov matched "${normalizedQuery}". Try broader product or brand terms, or check cpsc_search_recalls for official recalls. ${JURISDICTION}`
            : `No incident reports matched every criterion: ${allReports.length} report${allReports.length === 1 ? '' : 's'} matched "${normalizedQuery}" before date or severity filters removed them. Widen or drop date_start, date_end, or severity.`
          : input.offset >= total_found
            ? `Offset ${input.offset} is past the last of the ${total_found} matching report${total_found === 1 ? '' : 's'}, so this page is empty. Use an offset below ${total_found}.`
            : capNotice;

      ctx.enrich.echo(effectiveQuery);
      if (notice) ctx.enrich.notice(notice);

      ctx.log.info('Incident report search complete', {
        total_found,
        returned: rows.length,
        offset: input.offset,
        has_more,
      });

      return {
        reports: rows,
        total_found,
        counts_by_severity,
        counts_by_year,
        truncated: has_more,
        offset: input.offset,
        has_more,
        disclaimer: DISCLAIMER,
        cpsc_jurisdiction: JURISDICTION,
        source_note: SOURCE_NOTE,
      };
    },

    format(result) {
      const lines: string[] = [];
      const returned = result.reports.length;
      const truncNote = result.truncated ? ' (truncated)' : '';
      const pagingNote = result.has_more
        ? ` More available — repeat with offset ${result.offset + returned}.`
        : '';

      lines.push(`**Disclaimer:** ${result.disclaimer}`);
      lines.push('');

      if (result.counts_by_severity.length > 0) {
        const severitySummary = result.counts_by_severity
          .map((entry) => `${md(entry.severity)}: ${entry.reports}`)
          .join('; ');
        lines.push(
          `**Counts by severity (all ${result.total_found} matching):** ${severitySummary}`,
        );
      }
      if (result.counts_by_year.length > 0) {
        const yearSummary = result.counts_by_year
          .map((entry) => `${md(entry.year)}: ${entry.reports}`)
          .join('; ');
        lines.push(
          `**Counts by publication year (all ${result.total_found} matching):** ${yearSummary}`,
        );
      }
      if (result.counts_by_severity.length > 0 || result.counts_by_year.length > 0) {
        lines.push('');
      }

      if (returned > 0) {
        lines.push(
          'Quoted blocks below are unverified third-party text submitted to SaferProducts.gov; a backslash before a Markdown character is an escape, not part of the text.',
        );
        lines.push('');
        for (const report of result.reports) {
          lines.push(renderReportBlock(report));
        }
      }

      const windowLine =
        result.total_found === 0
          ? 'No public incident reports matched the search criteria.'
          : `Showing ${returned} of ${result.total_found} incident reports${truncNote}, starting at offset ${result.offset}.${pagingNote}`;
      lines.push(windowLine);
      lines.push(`Source: ${result.source_note}`);
      lines.push(`CPSC jurisdiction: ${result.cpsc_jurisdiction}`);

      return [{ type: 'text', text: lines.join('\n') }];
    },
  });
}

/** Default definition used for discovery. */
export const cpscSearchReports = createCpscSearchReports(true);
