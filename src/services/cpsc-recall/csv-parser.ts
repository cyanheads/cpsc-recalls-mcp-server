/**
 * @fileoverview Zero-dependency linear-time RFC-4180 CSV parser supporting UTF-8 BOMs,
 * embedded newlines in quoted fields, and mixed-width rows across CPSC listings and exports.
 * @module services/cpsc-recall/csv-parser
 */

/**
 * Parses RFC-4180 CSV text into rows of fields in one linear scan.
 *
 * Strips a leading UTF-8 BOM (`U+FEFF`), preserves variable column counts across rows
 * (needed when SaferProducts.gov interleaves 5-column recalls with 40-column reports),
 * normalizes CRLF inside quoted fields to LF, and omits a trailing empty line at EOF.
 */
export function parseCsvRows(raw: string): string[][] {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const len = text.length;
  if (len === 0) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;

  while (i < len) {
    if (text.charCodeAt(i) === 0x22 /* " */) {
      i++;
      let field = '';
      let segStart = i;
      let closed = false;
      while (i < len) {
        const code = text.charCodeAt(i);
        if (code === 0x22 /* " */) {
          field += text.slice(segStart, i);
          if (i + 1 < len && text.charCodeAt(i + 1) === 0x22) {
            field += '"';
            i += 2;
            segStart = i;
          } else {
            i++;
            closed = true;
            break;
          }
        } else if (code === 0x0d /* \r */ && i + 1 < len && text.charCodeAt(i + 1) === 0x0a) {
          field += `${text.slice(segStart, i)}\n`;
          i += 2;
          segStart = i;
        } else {
          i++;
        }
      }
      if (!closed) field += text.slice(segStart, i);
      // Consume any unquoted tail before the next comma or line ending (defensive for malformed quotes).
      const tailStart = i;
      while (i < len) {
        const code = text.charCodeAt(i);
        if (code === 0x2c || code === 0x0a || code === 0x0d) break;
        i++;
      }
      if (i > tailStart) field += text.slice(tailStart, i);
      row.push(field);
    } else {
      const start = i;
      while (i < len) {
        const code = text.charCodeAt(i);
        if (code === 0x2c || code === 0x0a || code === 0x0d) break;
        i++;
      }
      row.push(text.slice(start, i));
    }

    if (i < len && text.charCodeAt(i) === 0x2c /* , */) {
      i++;
      // A trailing comma before EOF starts a final empty field on the current row.
      if (i === len) {
        row.push('');
        rows.push(row);
        row = [];
      }
      continue;
    }

    if (i < len) {
      if (text.charCodeAt(i) === 0x0d /* \r */) {
        i++;
        if (i < len && text.charCodeAt(i) === 0x0a /* \n */) i++;
      } else if (text.charCodeAt(i) === 0x0a /* \n */) {
        i++;
      }
    }

    rows.push(row);
    row = [];
  }

  return rows;
}

/**
 * Builds a prototype-safe lookup map from trimmed column header names to their zero-based
 * column index (first occurrence wins).
 */
export function buildColumnIndex(headers: readonly string[]): Map<string, number> {
  const index = new Map<string, number>();
  for (let i = 0; i < headers.length; i++) {
    const name = headers[i]?.trim();
    if (name && !index.has(name)) index.set(name, i);
  }
  return index;
}
