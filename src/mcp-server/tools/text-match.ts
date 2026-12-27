/**
 * @fileoverview Normalized word matching, CPSC character-class upstream narrowing, and
 * country-of-manufacture normalization shared across CPSC recall and penalty filters.
 * @module mcp-server/tools/text-match
 */

/** Non-NFD Latin letters folded to plain ASCII counterparts during text normalization. */
const SPECIAL_LATIN: Readonly<Record<string, string>> = {
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ı: 'i',
};

const SPECIAL_LATIN_PATTERN = /[øłđı]/g;

/**
 * CPSC SQL Server character classes for ASCII letters that appear with diacritics or
 * special Latin forms in CPSC records. Includes explicit uppercase `İ` because SQL Server
 * `CI_AS` does not fold lowercase `i`/`ı` to Turkish dotted `İ`, and `[sšş]` for `Š`/`Ş`.
 */
const ACCENT_CLASSES: Readonly<Record<string, string>> = {
  a: '[aàáâãäå]',
  c: '[cç]',
  d: '[dđ]',
  e: '[eèéêë]',
  i: '[iìíîïıİ]',
  l: '[lł]',
  n: '[nñ]',
  o: '[oòóôõöø]',
  s: '[sšş]',
  u: '[uùúûü]',
  y: '[yýÿ]',
};

/** Strips apostrophes and trademark/copyright marks. */
const STRIPPED_MARKS = /['‘’®™©]/g;

/** Unicode dashes and minus sign normalized to ASCII hyphen `-`. */
const DASHES = /[\p{Pd}−]/gu;

/** Curly double quotes normalized to ASCII `"`. Leaves `«`/`»` untouched (CP437 mojibake). */
const CURLY_DOUBLE_QUOTES = /[“”]/g;

/** Standalone `&` bounded by start/end or whitespace (preserves attached forms like `H&M`). */
const STANDALONE_AMPERSAND = /(^|\s)&(?=\s|$)/g;

/** Matches any Unicode letter or number so punctuation-only tokens can be distinguished. */
const HAS_ALNUM = /[\p{L}\p{N}]/u;

/** Separators for splitting a filter value into candidate fragments sent upstream. */
const UPSTREAM_SPLIT = /[\s'‘’"“”[\]®™©\p{Pd}−]+/u;

/** Combining marks only (`\p{Mn}` — never `\p{Diacritic}`, which strips ASCII `^` and `` ` ``). */
const COMBINING_MARKS = /\p{Mn}/gu;

/**
 * Folds accents, special Latin letters (`ø`, `ł`, `đ`, `ı`), apostrophes, trademark/copyright
 * marks, dashes, curly double quotes, and standalone `&` into one canonical lowercase form.
 */
function foldBase(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(COMBINING_MARKS, '')
    .replace(SPECIAL_LATIN_PATTERN, (ch) => SPECIAL_LATIN[ch] ?? ch)
    .replace(STRIPPED_MARKS, '')
    .replace(DASHES, '-')
    .replace(CURLY_DOUBLE_QUOTES, '"');
}

/**
 * Normalizes CPSC record text for every-word substring matching.
 *
 * Keeps ASCII `"` in record text so inch queries such as `10"` match, while folding
 * standalone `&` to `and` and preserving attached ampersands (`H&M`, `AT&T`).
 */
export function normalizeMatchText(text: string): string {
  return foldBase(text).replace(STANDALONE_AMPERSAND, '$1and');
}

/** True when a `"` at this position can open a quoted phrase. */
function isOpeningQuoteBoundary(ch: string | undefined): boolean {
  if (ch === undefined || ch === '(' || ch === '[' || ch === '{') return true;
  return /\s/.test(ch);
}

/** True when `ch` is an ASCII digit (`0`–`9`). */
function isAsciiDigit(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

/**
 * Strips balanced and non-inch ASCII `"` quotes from a folded query in O(n) time while
 * preserving digit-preceded inch marks (`10"`, `10" x 12"`, and inner inch marks inside
 * quoted phrases such as `"10" saw"`).
 */
function stripQueryQuotes(folded: string): string {
  let remainingQuotes = 0;
  for (let i = 0; i < folded.length; i++) {
    if (folded.charCodeAt(i) === 34) remainingQuotes++;
  }
  if (remainingQuotes === 0) return folded;

  const parts: string[] = [];
  let sliceStart = 0;
  let inQuote = false;

  for (let i = 0; i < folded.length; i++) {
    if (folded.charCodeAt(i) !== 34) continue;
    remainingQuotes--;
    const prev = i > 0 ? folded[i - 1] : undefined;

    let keep = false;
    if (inQuote) {
      if (isAsciiDigit(prev) && remainingQuotes % 2 === 1) {
        keep = true;
      } else {
        inQuote = false;
      }
    } else if (isOpeningQuoteBoundary(prev)) {
      inQuote = true;
    } else if (isAsciiDigit(prev)) {
      keep = true;
    }

    if (!keep) {
      if (i > sliceStart) parts.push(folded.slice(sliceStart, i));
      parts.push(' ');
      sliceStart = i + 1;
    }
  }

  if (sliceStart < folded.length) parts.push(folded.slice(sliceStart));
  return parts.join('');
}

/**
 * Splits a caller's free-text query into normalized search words.
 *
 * Strips balanced surrounding quotes (including phrases ending in a digit such as `"CR2032"`
 * or `"2024"`) while preserving inch marks (`10"`, `27”`, `"10" saw"`). Expands standalone
 * `&` to `and` only when accompanied by at least one alphanumeric token; rejects inputs
 * whose only remaining tokens are standalone `&` (with or without punctuation) by returning `[]`.
 */
export function tokenizeSearchQuery(query: string): string[] {
  const stripped = stripQueryQuotes(foldBase(query)).trim();
  if (!stripped) return [];
  const rawTokens = stripped.split(/\s+/);
  if (rawTokens.includes('&') && !rawTokens.some((token) => HAS_ALNUM.test(token))) {
    return [];
  }
  return rawTokens.map((token) => (token === '&' ? 'and' : token));
}

/**
 * True when a text filter is either blank/whitespace-only (treated as omitted) or retains
 * at least one normalized search word. False for nonblank punctuation-only or standalone-`&`
 * inputs such as `"`, `'`, `®`, `™`, `©`, or `&`.
 */
export function isBlankOrHasSearchWords(value: string): boolean {
  return value.trim().length === 0 || tokenizeSearchQuery(value).length > 0;
}

/**
 * True when every normalized query word appears somewhere across `fields` (words may land
 * in different entries).
 */
export function matchesNormalizedWords(
  fields: ReadonlyArray<string | null | undefined>,
  words: readonly string[],
): boolean {
  if (words.length === 0) return true;
  const haystack = normalizeMatchText(fields.filter((f): f is string => Boolean(f)).join('\n'));
  return words.every((word) => haystack.includes(word));
}

/** URL-encoded byte length of `fragment` as a query parameter value. */
function encodedByteLength(fragment: string): number {
  return new URLSearchParams({ w: fragment }).toString().length - 2;
}

/**
 * Picks the one narrowing fragment sent upstream for a CPSC text filter and expands ASCII
 * letters into CPSC SQL-Server character classes within `maxBytes` URL-encoded bytes.
 *
 * Splits on whitespace, apostrophes, dashes, quotes, brackets (`[` `]`), and `®`/`™`/`©`;
 * skips `and` and `&`; strips a trailing `s` when length ≥ 2 so possessives and plurals
 * (`Kohls` / `Kohl's`) share one upstream stem; never cuts inside a `[...]` class.
 */
export function buildUpstreamWord(value: string, maxBytes: number): string | undefined {
  let best = '';
  for (const rawFragment of value.split(UPSTREAM_SPLIT)) {
    if (!rawFragment) continue;
    const folded = rawFragment
      .toLowerCase()
      .normalize('NFD')
      .replace(COMBINING_MARKS, '')
      .replace(SPECIAL_LATIN_PATTERN, (ch) => SPECIAL_LATIN[ch] ?? ch);
    if (!folded || folded === 'and' || folded === '&') continue;
    const stem = folded.length >= 2 && folded.endsWith('s') ? folded.slice(0, -1) : folded;
    if (stem.length > best.length) best = stem;
  }
  if (!best) return undefined;

  let out = '';
  let bytes = 0;
  for (const ch of best) {
    const piece = ACCENT_CLASSES[ch] ?? ch;
    const pieceBytes = encodedByteLength(piece);
    if (bytes + pieceBytes > maxBytes) break;
    out += piece;
    bytes += pieceBytes;
  }
  return out || undefined;
}

/** Whole-string US spellings collapsed to `"United States"` for country counts. */
const WHOLE_US_ALIAS = /^(?:u\.s\.a\.?|u\.s\.?|usa|us|united\s+stateso?|united\s+state)$/i;

/** Token-level US spellings expanded to `"united states"` during whole-word country matching. */
const TOKEN_US_ALIAS =
  /(^|[^a-z0-9])(u\.s\.a\.?|u\.s\.?|usa|us|united\s+stateso|united\s+state)(?=$|[^a-z0-9])/gi;

/** Parenthesized notes dropped when bucketing `by_country` counts (`China (batteries)`). */
const PAREN_NOTE = /\s*\([^)]*\)/g;

/** Leading English article dropped when bucketing `by_country` counts (`The Netherlands`). */
const LEADING_THE = /^the\s+/i;

/** Trailing sentence periods stripped from `by_country` labels (`The United States and Taiwan.`). */
const TRAILING_PERIODS = /\.+$/;

/**
 * Normalizes a raw CPSC country string for `counts.by_country`: strips parenthesized notes,
 * leading `"The "`, and trailing sentence periods, collapses whitespace, and folds US
 * spelling variants to `"United States"`. Returns `undefined` when nothing remains.
 */
export function normalizeCountryLabel(raw: string): string | undefined {
  const withoutNotes = raw.replace(PAREN_NOTE, '').replace(/\s+/g, ' ').trim();
  if (!withoutNotes) return undefined;
  const withoutArticle = withoutNotes.replace(LEADING_THE, '');
  if (WHOLE_US_ALIAS.test(withoutArticle)) return 'United States';
  const cleaned = withoutArticle.replace(TRAILING_PERIODS, '').trim();
  if (!cleaned) return undefined;
  return WHOLE_US_ALIAS.test(cleaned) ? 'United States' : cleaned;
}

/** Extracts normalized whole words from a country entry or query, expanding US aliases. */
export function tokenizeCountryWords(text: string): string[] {
  const expanded = foldBase(text).replace(TOKEN_US_ALIAS, '$1united states');
  return expanded.split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * True when `manufacturer_country` is either blank/whitespace-only (omitted) or contains at
 * least one country word. False for nonblank punctuation-only inputs.
 */
export function isBlankOrHasCountryWords(value: string): boolean {
  return value.trim().length === 0 || tokenizeCountryWords(value).length > 0;
}

/**
 * Whole-word per-entry country match with US-alias normalization on both sides.
 *
 * Every query word must appear as a complete word in the same country entry, so `US` finds
 * `"United States"` without matching `"Austria"` or `"Australia"`, `"Vietnam"` finds
 * `"Vietnam (MMA008)"`, and `"Korea"` finds `"South Korea"`.
 */
export function matchesManufacturerCountry(
  countries: readonly string[],
  queryWords: readonly string[],
): boolean {
  if (queryWords.length === 0) return true;
  return countries.some((entry) => {
    const entryWords = new Set(tokenizeCountryWords(entry));
    return queryWords.every((word) => entryWords.has(word));
  });
}
