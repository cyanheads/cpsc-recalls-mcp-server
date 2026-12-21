/** @fileoverview Recall notice provenance and verification links across the three tools. */

import { z } from '@cyanheads/mcp-ts-core';
import { markdown, markdownLink } from '@cyanheads/mcp-ts-core/utils';

/** The correction is a separate server assessment, never a rewrite of the record. */
export const SOURCE_NOTE =
  'Recall fields are CPSC record text, with HTML markup and character codes converted to plain text. This server does not otherwise edit or verify the source. CPSC records occasionally carry missing or inconsistent text. Before a consumer-facing decision, check the notice at cpsc_url. If flagged, use the server-derived cpsc_url_corrected when available or look up the recall number on the CPSC website.';

/** Source and inferred links have distinct provenance on every row. */
export const noticeSchema = z.object({
  cpsc_url: z
    .string()
    .describe('Notice URL as supplied by CPSC. Check data_quality_notes before following it.'),
  cpsc_url_corrected: z
    .string()
    .optional()
    .describe(
      'Server-derived verification link with only the scheme prefix repaired. The destination has not been verified.',
    ),
});

/** A URL parser alone silently fixes missing slashes and normalizes encoded hosts. */
function isOfficial(url: string): boolean {
  return (
    /^https:\/\/(?:www\.)?cpsc\.gov(?:[/?#]|$)/i.test(url) &&
    !/[\\\p{Cc}]/u.test(url) &&
    URL.canParse(url)
  );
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

/** Keep invalid sources visible in a code span so GFM cannot autolink them. */
export function renderNotice(
  label: string,
  { cpsc_url, cpsc_url_corrected }: z.infer<typeof noticeSchema>,
): string {
  if (isOfficial(cpsc_url)) return markdownLink(label, cpsc_url);
  // A blank line ends a CommonMark paragraph even inside a code span.
  const literal = cpsc_url
    .split(/\r\n?|\n/)
    .map((line) => markdown().inlineCode(line).build())
    .join('\n');
  const source = `cpsc_url: ${literal}`;
  return cpsc_url_corrected
    ? `${source}\ncpsc_url_corrected (server-derived): ${markdownLink(label, cpsc_url_corrected)}`
    : source;
}
