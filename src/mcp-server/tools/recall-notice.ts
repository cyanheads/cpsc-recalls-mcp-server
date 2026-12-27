/**
 * @fileoverview Recall and warning notice provenance, fiscal-year URL derivation, and
 * Markdown verification links shared across CPSC notice tools.
 * @module mcp-server/tools/recall-notice
 */

import { z } from '@cyanheads/mcp-ts-core';
import { markdown, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { normalizeText } from '@/services/cpsc-recall/normalize-text.js';

/** The correction is a separate server assessment, never a rewrite of the record. */
export const SOURCE_NOTE =
  'Recall fields are CPSC record text, with HTML markup and character codes converted to plain text. This server does not otherwise edit or verify the source. CPSC records occasionally carry missing or inconsistent text. Before a consumer-facing decision, check the notice at cpsc_url when present. If flagged or absent, use the server-derived cpsc_url_corrected when available or look up the recall or warning number on the CPSC website.';

/** Source and inferred links have distinct provenance on every row. */
export const noticeSchema = z.object({
  cpsc_url: z
    .string()
    .optional()
    .describe(
      'Notice URL as supplied by CPSC when present in the primary recall feed; omitted for listing-sourced recalls and product safety warnings. Check data_quality_notes before following it.',
    ),
  cpsc_url_corrected: z
    .string()
    .optional()
    .describe(
      'Server-derived CPSC notice link — either a repaired scheme prefix on a malformed cpsc_url or a link constructed from the notice date and title when CPSC omitted a URL. The destination has not been verified.',
    ),
});

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const STRIPPED_QUOTE_MARKS = /[\u2018\u2019\u201c\u201d'"]/g;
const NON_ALNUM_RUN = /[^A-Za-z0-9]+/g;

/** A URL parser alone silently fixes missing slashes and normalizes encoded hosts. */
function isOfficial(url: string): boolean {
  return (
    /^https:\/\/(?:www\.)?cpsc\.gov(?:[/?#]|$)/i.test(url) &&
    !/[\\\p{Cc}]/u.test(url) &&
    URL.canParse(url)
  );
}

/**
 * Derives an unverified CPSC notice URL (`https://www.cpsc.gov/<section>/<FY>/<slug>`)
 * from an ISO `YYYY-MM-DD` date (using the federal fiscal year starting October 1) and
 * notice title. Runs in linear time and returns `undefined` when the date is invalid or
 * the title produces an empty slug.
 */
export function deriveCpscNoticeUrl(
  section: 'Recalls' | 'Warnings',
  isoDate: string,
  title: string,
): string | undefined {
  const match = ISO_DATE_PATTERN.exec(isoDate);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return undefined;
  }

  const fiscalYear = month >= 10 ? year + 1 : year;
  const cleaned = normalizeText(title).trim().replace(STRIPPED_QUOTE_MARKS, '');
  const hyphenated = cleaned.replace(NON_ALNUM_RUN, '-');
  // NON_ALNUM_RUN collapses adjacent punctuation to one '-', so at most one '-' sits at either end.
  const start = hyphenated.startsWith('-') ? 1 : 0;
  const end = hyphenated.endsWith('-') ? hyphenated.length - 1 : hyphenated.length;
  const slug = start < end ? hyphenated.slice(start, end) : '';
  if (!slug) return undefined;

  return `https://www.cpsc.gov/${section}/${fiscalYear}/${slug}`;
}

/** Append an assessment only for malformed source links. */
export function recallNotice(url: string, notes: string[]) {
  if (isOfficial(url)) return { cpsc_url: url };
  const corrected = url.replace(/^h+ttps?:\/+/i, 'https://');
  if (isOfficial(corrected)) {
    notes.push('Malformed cpsc_url. Use cpsc_url_corrected for verification.');
    return { cpsc_url: url, cpsc_url_corrected: corrected };
  }
  notes.push('Invalid cpsc_url. Look up the recall number on the CPSC website.');
  return { cpsc_url: url };
}

/** Keep non-official URLs in per-line code spans so GFM cannot autolink them or split paragraphs. */
function codeSpanLines(value: string): string {
  // A blank line ends a CommonMark paragraph even inside a code span.
  return value
    .split(/\r\n?|\n/)
    .map((line) => markdown().inlineCode(line).build())
    .join('\n');
}

/**
 * Renders `cpsc_url` and `cpsc_url_corrected` independently so neither field masks the
 * other when both are present, keeping non-official URLs visible as code spans.
 */
export function renderNotice(
  label: string,
  { cpsc_url, cpsc_url_corrected }: z.infer<typeof noticeSchema>,
): string {
  const parts: string[] = [];
  if (cpsc_url !== undefined) {
    parts.push(
      isOfficial(cpsc_url) ? markdownLink(label, cpsc_url) : `cpsc_url: ${codeSpanLines(cpsc_url)}`,
    );
  }
  if (cpsc_url_corrected !== undefined) {
    parts.push(
      isOfficial(cpsc_url_corrected)
        ? `cpsc_url_corrected (server-derived): ${markdownLink(label, cpsc_url_corrected)}`
        : `cpsc_url_corrected (server-derived): ${codeSpanLines(cpsc_url_corrected)}`,
    );
  }
  return parts.length > 0 ? parts.join('\n') : 'No CPSC notice URL available.';
}
