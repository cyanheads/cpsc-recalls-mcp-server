/**
 * @fileoverview Match UPCs in structured fields and flattened recall tables.
 * @module mcp-server/tools/matches-upc
 */

import type { RawRecall } from '@/services/cpsc-recall/types.js';

/**
 * Recognize printed groups before scanning individual numbers. A singular label
 * distinguishes six-digit halves (97041, 00155, 13157) from two table cells.
 * Other layouts include split UPC-A codes, EANs (16163, 14198), and repeated
 * seven/five pairs (12125). A hyphen before a space can continue a code
 * (01111) or separate two complete numbers in a range (02550, 02097).
 */
const NUMBER =
  /\bUPC(?: code)?(?: number)?(?:[:#] ?| #? ?)"?((?:\d[ -])?\d{6}[ -]\d{6})(?![\d-])|(?:\d[ -](?:\d{5}[ -]\d{5}[ -]\d|\d{10}[ -]\d|\d{5}[ -]\d{6}|\d{9}[ -]\d{3}|\d{6}[ -]\d[ -]\d{4})|\d{6}[ -]\d{5}[ -]\d|\d{7}[ -]\d{5})(?![\d-])|\d{6,}(?=- \d{6})|\d+(?:- ?\d+)*/gi;

/** Preserve suffix width. Ignore zero padding only for full-code equality. */
export function matchesUpc(
  recall: Pick<RawRecall, 'ProductUPCs' | 'Description'>,
  query: { digits: string; unpadded: string },
): boolean {
  const matches = (digits: string) =>
    digits.length >= 6 &&
    (digits.endsWith(query.digits) || digits.replace(/^0+/, '') === query.unpadded);

  if (recall.ProductUPCs.some(({ UPC }) => matches(UPC.replace(/[ -]/g, '')))) return true;
  const text = recall.Description;
  if (text === null) return false;

  /** Join short fragments only across single spaces and test them only at group ends. */
  let fragments = '';
  let end = 0;
  for (const token of text.matchAll(NUMBER)) {
    const digits = (token[1] ?? token[0]).replace(/[ -]/g, '');
    if (digits.length >= 6 || token.index !== end + 1 || text[end] !== ' ') {
      if (matches(fragments)) return true;
      fragments = '';
    }
    if (digits.length >= 6) {
      if (matches(digits)) return true;
    } else {
      fragments += digits;
    }
    end = token.index + token[0].length;
  }
  return matches(fragments);
}
