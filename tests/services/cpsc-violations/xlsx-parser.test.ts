/**
 * @fileoverview Unit, zip-bomb, OOXML edge-case, and linear-time thread-CPU tests for
 * CPSC Notices of Violation types and the zero-dependency OOXML `.xlsx` parser.
 * @module tests/services/cpsc-violations/xlsx-parser.test
 */

import { readFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import { matchesNormalizedWords, tokenizeSearchQuery } from '@/mcp-server/tools/text-match.js';
import { parseViolationsPage } from '@/services/cpsc-violations/cpsc-violations-service.js';
import {
  matchesRequestedAction,
  normalizeCitationForSearch,
  normalizeRequestedAction,
  REQUESTED_ACTION_VALUES,
  type RequestedAction,
} from '@/services/cpsc-violations/types.js';
import {
  MAX_XLSX_BYTES,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES,
  MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES,
  parseNovDate,
  parseSharedStringsXml,
  parseViolationsXlsx,
  parseWorksheetXml,
} from '@/services/cpsc-violations/xlsx-parser.js';
import { timeAcrossSizes } from '../../linear-time.js';

const SAMPLE_XLSX = readFileSync(new URL('../../fixtures/violations-sample.xlsx', import.meta.url));

const ALLOWED_RECORD_KEYS = new Set([
  'nov_date',
  'product',
  'model',
  'violation',
  'citation',
  'requested_action',
  'requested_action_normalized',
  'firm',
  'country',
  'data_quality_notes',
]);

interface SyntheticZipFile {
  readonly data: Buffer | string;
  readonly declaredUncompressedSize?: number;
  readonly flags?: number;
  readonly method?: number;
  readonly name: string;
}

/** Builds a valid (or deliberately malformed/spoofed) ZIP archive in memory for boundary tests. */
function buildZip(files: readonly SyntheticZipFile[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const raw = typeof file.data === 'string' ? Buffer.from(file.data, 'utf8') : file.data;
    const method = file.method ?? 8;
    const flags = file.flags ?? 0;
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const declaredUncompressed = file.declaredUncompressedSize ?? raw.byteLength;
    const nameBuf = Buffer.from(file.name, 'utf8');

    const local = Buffer.alloc(30 + nameBuf.byteLength);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14); // crc32 (not checked by parser)
    local.writeUInt32LE(compressed.byteLength, 18);
    local.writeUInt32LE(declaredUncompressed, 22);
    local.writeUInt16LE(nameBuf.byteLength, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const cd = Buffer.alloc(46 + nameBuf.byteLength);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(compressed.byteLength, 20);
    cd.writeUInt32LE(declaredUncompressed, 24);
    cd.writeUInt16LE(nameBuf.byteLength, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);

    localParts.push(local, compressed);
    cdParts.push(cd);
    offset += local.byteLength + compressed.byteLength;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const DEFAULT_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>' +
  '</Relationships>';

const MINIMAL_WORKBOOK_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
  '<workbookPr date1904="0"/>' +
  '<sheets><sheet name="NOV Data " sheetId="1" r:id="rId1"/></sheets>' +
  '</workbook>';

const MINIMAL_VALID_SHEET_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
  '<row r="1">' +
  '<c r="A1" t="inlineStr"><is><t>NOV Date</t></is></c>' +
  '<c r="B1" t="inlineStr"><is><t>PRODUCT NAME</t></is></c>' +
  '<c r="C1" t="inlineStr"><is><t>MODEL NO</t></is></c>' +
  '<c r="D1" t="inlineStr"><is><t>VIO 1 DESC</t></is></c>' +
  '<c r="E1" t="inlineStr"><is><t>VIO 1 CITATION</t></is></c>' +
  '<c r="F1" t="inlineStr"><is><t>ACTION REQUESTED</t></is></c>' +
  '<c r="G1" t="inlineStr"><is><t>FIRM NAME</t></is></c>' +
  '<c r="H1" t="inlineStr"><is><t>COUNTRY</t></is></c>' +
  '</row>' +
  '<row r="2">' +
  '<c r="A2"><v>45912</v></c>' +
  '<c r="B2" t="inlineStr"><is><t>Widget</t></is></c>' +
  '<c r="C2" t="inlineStr"><is><t>W-1</t></is></c>' +
  '<c r="D2" t="inlineStr"><is><t>Small Parts</t></is></c>' +
  '<c r="E2" t="inlineStr"><is><t>16 CFR 1501</t></is></c>' +
  '<c r="F2" t="inlineStr"><is><t>Seize</t></is></c>' +
  '<c r="G2" t="inlineStr"><is><t>Acme Corp</t></is></c>' +
  '<c r="H2" t="inlineStr"><is><t>USA</t></is></c>' +
  '</row>' +
  '</sheetData></worksheet>';

/** Asserts that `fn()` throws a non-retryable `McpError` (`ServiceUnavailable`, `upstream_error`). */
function expectNonRetryableWorkbookError(fn: () => unknown, pattern: RegExp): void {
  let thrown: unknown;
  try {
    fn();
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(McpError);
  const err = thrown as McpError;
  expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  expect(err.data?.reason).toBe('upstream_error');
  expect(err.data?.retryable).toBe(false);
  expect(err.message).toMatch(pattern);
}

describe('cpsc-violations types & helpers', () => {
  it('exposes the exact 15 canonical requested actions', () => {
    expect(REQUESTED_ACTION_VALUES).toHaveLength(15);
    expect(new Set(REQUESTED_ACTION_VALUES).size).toBe(15);
  });

  it('normalizes all 27 observed CPSC ACTION REQUESTED spellings and rejects unknown/shifted strings', () => {
    const cases: ReadonlyArray<readonly [string, RequestedAction | undefined]> = [
      ['SSC - Stop Sale and Correct Future Production', 'stop_sale_and_correct_future_production'],
      [' Stop Sale and Correct Future Production', 'stop_sale_and_correct_future_production'],
      ['CFP - Correct Future Production', 'correct_future_production'],
      ['Correct Future Production', 'correct_future_production'],
      ['Correct Future Production ', 'correct_future_production'],
      ['correct future production', 'correct_future_production'],
      ['Seize', 'seize'],
      ['Seize ', 'seize'],
      ['Recall', 'recall'],
      ['RSSC - Consumer Level Recall', 'consumer_level_recall'],
      ['Consumer Level Recall', 'consumer_level_recall'],
      ['DSSC - Distribution Level Recall', 'distribution_level_recall'],
      ['Stop Sale', 'stop_sale'],
      ['Stop Sale ', 'stop_sale'],
      ['Other', 'other'],
      ['Stop Operating', 'stop_operating'],
      ['Release', 'release'],
      ['Conditional Release with Recondition', 'conditional_release_recondition'],
      ['Conditional Release for Reconditioning ', 'conditional_release_recondition'],
      ['Recondition', 'recondition'],
      ['Correct Online Listing', 'correct_online_listing'],
      ['UNILATERAL NOTICE', 'unilateral_notice'],
      ['Export', 'export'],
      // Four shifted citation strings from the live workbook
      ['15 U.S.C. § 1278a', undefined],
      ['16 C.F.R. §§ 1615.1(o)(10)(i)', undefined],
      ['15 U.S.C. § 2063(a)(2)(B)', undefined],
      ['16 CFR 1500.121', undefined],
      // Edge cases and prototype-pollution probes
      ['', undefined],
      ['\u00a0   ', undefined],
      ['__proto__', undefined],
      ['constructor', undefined],
      ['toString', undefined],
    ];

    for (const [raw, expected] of cases) {
      expect(normalizeRequestedAction(raw), `raw=${JSON.stringify(raw)}`).toBe(expected);
    }
  });

  it('matches "recall" as an umbrella and every other requested_action exactly', () => {
    expect(matchesRequestedAction('recall', 'recall')).toBe(true);
    expect(matchesRequestedAction('consumer_level_recall', 'recall')).toBe(true);
    expect(matchesRequestedAction('distribution_level_recall', 'recall')).toBe(true);
    expect(matchesRequestedAction('seize', 'recall')).toBe(false);
    expect(matchesRequestedAction(undefined, 'recall')).toBe(false);

    expect(matchesRequestedAction('consumer_level_recall', 'consumer_level_recall')).toBe(true);
    expect(matchesRequestedAction('recall', 'consumer_level_recall')).toBe(false);
    expect(matchesRequestedAction('distribution_level_recall', 'consumer_level_recall')).toBe(
      false,
    );
    expect(matchesRequestedAction('seize', 'seize')).toBe(true);
    expect(matchesRequestedAction(undefined, 'seize')).toBe(false);
  });

  it('normalizes citations for search across C.F.R./CFR, U.S.C./USC, and §/§§ variants', () => {
    expect(normalizeCitationForSearch('16 C.F.R. § 1110.11')).toBe('16 CFR 1110.11');
    expect(normalizeCitationForSearch('16 C.F.R. §§ 1615.1(o)(10)(i)')).toBe(
      '16 CFR 1615.1(o)(10)(i)',
    );
    expect(normalizeCitationForSearch('15 U.S.C.  2063(a)(5)')).toBe('15 USC 2063(a)(5)');
    expect(normalizeCitationForSearch('15 U.S.C § 2056(e), 16 C.F.R. § 1263.4')).toBe(
      '15 USC 2056(e), 16 CFR 1263.4',
    );
    expect(normalizeCitationForSearch('Pub. L. 117–171, §\u202f3(a)')).toBe(
      'Pub. L. 117–171, 3(a)',
    );

    // Bidirectional matching via text-match.ts
    const queryWords = tokenizeSearchQuery(normalizeCitationForSearch('16 CFR 1110.11'));
    expect(
      matchesNormalizedWords([normalizeCitationForSearch('16 C.F.R. § 1110.11')], queryWords),
    ).toBe(true);

    const dottedQueryWords = tokenizeSearchQuery(
      normalizeCitationForSearch('15 U.S.C. § 2063(a)(2)(B)'),
    );
    expect(
      matchesNormalizedWords(
        [normalizeCitationForSearch('15 USC 2063(a)(2)(B)')],
        dottedQueryWords,
      ),
    ).toBe(true);
  });
});

describe('parseNovDate', () => {
  it('converts 1900-epoch integer and fractional serials in UTC with Lotus leap-day rule', () => {
    expect(parseNovDate('1', true, false)).toBe('1900-01-01');
    expect(parseNovDate('59', true, false)).toBe('1900-02-28');
    expect(parseNovDate('60', true, false)).toBeUndefined();
    expect(parseNovDate('61', true, false)).toBe('1900-03-01');
    expect(parseNovDate('39819', true, false)).toBe('2009-01-06');
    expect(parseNovDate('45912', true, false)).toBe('2025-09-12');
    expect(parseNovDate('45448.303344907406', true, false)).toBe('2024-06-05');
    expect(parseNovDate('45461.785497685189', true, false)).toBe('2024-06-18');
  });

  it('converts 1904-epoch serials when workbookPr date1904 is enabled', () => {
    expect(parseNovDate('0', true, true)).toBe('1904-01-01');
    expect(parseNovDate('38357', true, true)).toBe('2009-01-06');
    expect(parseNovDate('44450', true, true)).toBe('2025-09-12');
    expect(parseNovDate('-1', true, true)).toBeUndefined();
  });

  it('preserves month precision for CPSC month strings and rejects malformed or prototype-key values', () => {
    expect(parseNovDate('August, 2026', false)).toBe('2026-08');
    expect(parseNovDate('March. 2024', false)).toBe('2024-03');
    expect(parseNovDate('December 2023', false)).toBe('2023-12');
    expect(parseNovDate('February, 2025 ', false)).toBe('2025-02');
    expect(parseNovDate('2025-04', false)).toBe('2025-04');
    expect(parseNovDate('2025-04-15', false)).toBe('2025-04-15');
    expect(parseNovDate('2/29/2024', false)).toBe('2024-02-29');

    expect(parseNovDate('', false)).toBeUndefined();
    expect(parseNovDate('2/29/2025', false)).toBeUndefined();
    expect(parseNovDate('constructor 2026', false)).toBeUndefined();
    expect(parseNovDate('__proto__ 2026', false)).toBeUndefined();
  });
});

describe('parseViolationsXlsx on real trimmed fixture', () => {
  it('parses all 44 real rows, ignores hidden tabs, excludes street addresses, fixes inversions, and normalizes edge cases', () => {
    const { violations, dataThrough } = parseViolationsXlsx(SAMPLE_XLSX);

    expect(violations).toHaveLength(44);
    expect(dataThrough).toBe('2026-08');

    // Only allowed keys appear; hidden tabs and FIRM ADDRESS / FIRM CITY never leak.
    const serialized = JSON.stringify(violations);
    expect(serialized).not.toContain('HIDDEN_TAB_SENTINEL_PRODUCT');
    expect(serialized).not.toContain('14975 SW 75 TERRACE');
    expect(serialized).not.toContain('NO 78 XURI ROAD');
    expect(serialized).not.toContain('_x001A_');
    for (const row of violations) {
      for (const key of Object.keys(row)) {
        expect(ALLOWED_RECORD_KEYS.has(key), `unexpected key ${key}`).toBe(true);
      }
      expect(row.country?.toLowerCase()).not.toBe('null');
    }

    // Strict newest-first sort (fixing row 8731's 2025-09-12 inversion after December 2023).
    for (let i = 1; i < violations.length; i++) {
      const prev = violations[i - 1]!;
      const cur = violations[i]!;
      expect(prev.nov_date.slice(0, 7) >= cur.nov_date.slice(0, 7)).toBe(true);
      if (prev.nov_date.slice(0, 7) === cur.nov_date.slice(0, 7)) {
        expect(prev.nov_date >= cur.nov_date).toBe(true);
      }
    }
    const invertedRowIdx = violations.findIndex((r) => r.product === 'KWC M1911 AIRSOFT GUN');
    const dec2023Idx = violations.findIndex((r) => r.product === 'TWITTER OVERLORD BICYCLE');
    expect(invertedRowIdx).toBeGreaterThan(-1);
    expect(dec2023Idx).toBeGreaterThan(invertedRowIdx);
    expect(violations[invertedRowIdx]?.nov_date).toBe('2025-09-12');
    expect(violations[dec2023Idx]?.nov_date).toBe('2023-12');

    // Identical repeated rows are NOT deduplicated.
    const repeated = violations.filter(
      (r) => r.product === 'WOODEN TOY-MULTICOLORS-MINI' && r.firm === '808 SHOWCASE',
    );
    expect(repeated).toHaveLength(2);

    // Real 2026 ATV / CT125-8 Seize examples
    const ct125Seize = violations.filter(
      (r) =>
        r.nov_date.startsWith('2026-') &&
        r.model?.includes('CT125-8') &&
        matchesRequestedAction(r.requested_action_normalized, 'seize'),
    );
    expect(ct125Seize).toHaveLength(2);
    expect(ct125Seize[0]).toMatchObject({
      nov_date: '2026-07',
      product: 'ATV',
      model: 'CT125-8',
      citation: '16 C.F.R. § 1110.11',
      requested_action: 'Seize',
      requested_action_normalized: 'seize',
      firm: 'RICKY POWER SPORTS LLC',
      country: 'CHINA',
      data_quality_notes: [],
    });
    expect(ct125Seize[1]).toMatchObject({
      nov_date: '2026-06',
      product: "CHILDREN'S ATV",
      model: 'MARGAY CT125-8',
      citation: '15 U.S.C. § 2063(a)(2)(B)',
      requested_action: 'Seize',
      requested_action_normalized: 'seize',
      firm: 'ELIHA INTERNATIONAL INC',
      country: 'CHINA',
      data_quality_notes: [],
    });

    // Date edge cases: March. 2024, February, 2025 , fractional serial (2024-06-18), earliest (2009-01-06)
    expect(violations.find((r) => r.product === 'PLUSH BEAR')?.nov_date).toBe('2024-03');
    expect(violations.find((r) => r.product === 'SILICONE TEETHER')?.nov_date).toBe('2025-02');
    expect(violations.find((r) => r.firm === 'ZT SERVICES INC')?.nov_date).toBe('2024-06-18');
    expect(violations.at(-1)?.nov_date).toBe('2009-01-06');

    // _x001A_ cleaned, IEEE-754 float normalized, 15-digit EAN preserved, literal "null" country omitted
    expect(violations.find((r) => r.model === '552942')?.product).toBe('STEER N LAUNCH');
    expect(violations.find((r) => r.model === '558348')?.product).toBe(
      'MILITARY SUPER WARRIOR ROUND',
    );
    expect(violations.find((r) => r.firm === 'KAEMINGK INTERNATIONAL BV')?.model).toBe('80.8863');
    expect(violations.find((r) => r.firm === 'GREENBRIER INTERNATIONAL, INC')?.model).toBe(
      '177508109570011',
    );
    expect(violations.find((r) => r.firm === 'KEEZIO GROUP, LLC')).not.toHaveProperty('country');
    expect(violations.find((r) => r.firm === 'ADRIEL PENA')?.country).toBe('33193');

    // Shifted citation-in-action rows flagged; all 15 canonical action buckets covered by fixture
    const shifted = violations.filter((r) => r.requested_action_normalized === undefined);
    expect(shifted).toHaveLength(4);
    for (const row of shifted) {
      expect(row.data_quality_notes.some((n) => n.includes('column-shifted'))).toBe(true);
    }
    const normalizedSet = new Set(
      violations
        .map((r) => r.requested_action_normalized)
        .filter((v): v is RequestedAction => v !== undefined),
    );
    expect(normalizedSet.size).toBe(15);

    // Missing product and missing firm flagged in data_quality_notes
    const missingProd = violations.find((r) => r.firm === 'LOLOI RUGS');
    expect(missingProd).not.toHaveProperty('product');
    expect(missingProd?.data_quality_notes).toContain('Missing product name in CPSC workbook.');

    const missingFirm = violations.find((r) => r.product?.includes('CHEER KID BABY BATH SEAT'));
    expect(missingFirm).not.toHaveProperty('firm');
    expect(missingFirm?.data_quality_notes).toContain('Missing firm name in CPSC workbook.');
  });

  it('skips rows whose NOV Date cell contains only whitespace and all other columns are blank', () => {
    const sheetXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="1">' +
      '<c r="A1" t="inlineStr"><is><t>NOV Date</t></is></c>' +
      '<c r="B1" t="inlineStr"><is><t>PRODUCT NAME</t></is></c>' +
      '<c r="C1" t="inlineStr"><is><t>MODEL NO</t></is></c>' +
      '<c r="D1" t="inlineStr"><is><t>VIO 1 DESC</t></is></c>' +
      '<c r="E1" t="inlineStr"><is><t>VIO 1 CITATION</t></is></c>' +
      '<c r="F1" t="inlineStr"><is><t>ACTION REQUESTED</t></is></c>' +
      '<c r="G1" t="inlineStr"><is><t>FIRM NAME</t></is></c>' +
      '<c r="H1" t="inlineStr"><is><t>COUNTRY</t></is></c>' +
      '</row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>   \u00a0  </t></is></c></row>' +
      '<row r="3">' +
      '<c r="A3" t="inlineStr"><is><t>July 2026</t></is></c>' +
      '<c r="B3" t="inlineStr"><is><t>ATV</t></is></c>' +
      '<c r="D3" t="inlineStr"><is><t>GCC</t></is></c>' +
      '<c r="E3" t="inlineStr"><is><t>16 CFR 1110.11</t></is></c>' +
      '<c r="F3" t="inlineStr"><is><t>Seize</t></is></c>' +
      '<c r="G3" t="inlineStr"><is><t>ACME</t></is></c>' +
      '</row>' +
      '</sheetData></worksheet>';
    const parsed = parseWorksheetXml(sheetXml, []);
    expect(parsed.violations).toHaveLength(1);
    expect(parsed.violations[0]?.nov_date).toBe('2026-07');
  });
});

describe('parseViolationsXlsx OOXML features & error paths', () => {
  it('supports stored (method 0) ZIP members, date1904, rich text, <rPh> skips, _x005F_ literal escapes, and XML comments', () => {
    const wbXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<workbookPr date1904="1"/>' +
      '<!-- <sheet name="NOV Data" sheetId="99" r:id="rId99"/> -->' +
      '<sheets>' +
      '<sheet name="NOV Data" sheetId="2" state="hidden" r:id="rId9"/>' +
      '<sheet name="  NOV Data " sheetId="1" r:id="rId1"/>' +
      '</sheets></workbook>';

    const ssXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<si><r><t>A &amp; B </t></r><r><t xml:space="preserve">_x005F_x001A_ Toy</t></r><rPh sb="0" eb="1"><t>IGNORED_RUBY</t></rPh></si>' +
      '<si><t>Seize</t></si>' +
      '<si><t>Firm &#x27;One&#39;</t></si>' +
      '</sst>';

    const sheetXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="1">' +
      '<c r="A1" t="inlineStr"><is><t>NOV Date</t></is></c>' +
      '<c r="B1" t="inlineStr"><is><t>PRODUCT NAME</t></is></c>' +
      '<c r="C1" t="inlineStr"><is><t>MODEL NO</t></is></c>' +
      '<c r="D1" t="inlineStr"><is><t>VIO 1 DESC</t></is></c>' +
      '<c r="E1" t="inlineStr"><is><t>VIO 1 CITATION</t></is></c>' +
      '<c r="F1" t="inlineStr"><is><t>ACTION REQUESTED</t></is></c>' +
      '<c r="G1" t="inlineStr"><is><t>FIRM NAME</t></is></c>' +
      '<c r="H1" t="inlineStr"><is><t>COUNTRY</t></is></c>' +
      '</row>' +
      '<row r="2">' +
      '<c r="A2"><v>38357</v></c>' +
      '<c r="B2" t="s"><v>0</v></c>' +
      '<c r="C2"><v>12345678901234567</v></c>' +
      '<c r="D2" t="inlineStr"><is><t>Lead &lt;limit&gt;</t></is></c>' +
      '<c r="E2" t="inlineStr"><is><t>16 CFR 1303</t></is></c>' +
      '<c r="F2" t="s"><v>1</v></c>' +
      '<c r="G2" t="s"><v>2</v></c>' +
      '<c r="H2" t="inlineStr"><is><t>NULL</t></is></c>' +
      '</row>' +
      '</sheetData></worksheet>';

    const zip = buildZip([
      { name: 'xl/workbook.xml', data: wbXml, method: 0 },
      { name: 'xl/_rels/workbook.xml.rels', data: DEFAULT_RELS_XML, method: 0 },
      { name: 'xl/sharedStrings.xml', data: ssXml, method: 0 },
      { name: 'xl/worksheets/sheet1.xml', data: sheetXml, method: 0 },
    ]);

    const { violations, dataThrough } = parseViolationsXlsx(zip);
    expect(dataThrough).toBe('2009-01');
    expect(violations).toHaveLength(1);
    expect(violations[0]).toEqual({
      nov_date: '2009-01-06',
      product: 'A & B _x001A_ Toy',
      model: '12345678901234567',
      violation: 'Lead <limit>',
      citation: '16 CFR 1303',
      requested_action: 'Seize',
      requested_action_normalized: 'seize',
      firm: "Firm 'One'",
      data_quality_notes: [],
    });
  });

  it('rejects missing visible NOV Data sheet or missing required column headers non-retryably', () => {
    const hiddenOnlyWb =
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="NOV Data" sheetId="1" state="hidden" r:id="rId1"/></sheets></workbook>';
    const hiddenZip = buildZip([
      { name: 'xl/workbook.xml', data: hiddenOnlyWb },
      { name: 'xl/_rels/workbook.xml.rels', data: DEFAULT_RELS_XML },
      { name: 'xl/worksheets/sheet1.xml', data: MINIMAL_VALID_SHEET_XML },
    ]);
    expectNonRetryableWorkbookError(() => parseViolationsXlsx(hiddenZip), /visible "NOV Data"/i);

    const missingColSheet = MINIMAL_VALID_SHEET_XML.replace('ACTION REQUESTED', 'RENAMED COLUMN');
    const missingColZip = buildZip([
      { name: 'xl/workbook.xml', data: MINIMAL_WORKBOOK_XML },
      { name: 'xl/_rels/workbook.xml.rels', data: DEFAULT_RELS_XML },
      { name: 'xl/worksheets/sheet1.xml', data: missingColSheet },
    ]);
    expectNonRetryableWorkbookError(() => parseViolationsXlsx(missingColZip), /ACTION REQUESTED/);
  });

  it('enforces all zip-bomb and structural safety caps non-retryably', () => {
    // 1. Archive byte size > 16 MiB
    const oversizedArchive = new Uint8Array(MAX_XLSX_BYTES + 1);
    expectNonRetryableWorkbookError(() => parseViolationsXlsx(oversizedArchive), /archive limit/i);

    // 2. Entry count > 200
    const manyEntries: SyntheticZipFile[] = Array.from({ length: MAX_ZIP_ENTRIES + 1 }, (_, i) => ({
      name: `f${i}.txt`,
      data: 'x',
      method: 0,
    }));
    expectNonRetryableWorkbookError(() => parseViolationsXlsx(buildZip(manyEntries)), /ZIP limit/i);

    // 3. Declared per-entry uncompressed size > 32 MiB
    const declaredHugeZip = buildZip([
      {
        name: 'xl/workbook.xml',
        data: MINIMAL_WORKBOOK_XML,
        declaredUncompressedSize: MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES + 1,
      },
      { name: 'xl/_rels/workbook.xml.rels', data: DEFAULT_RELS_XML },
      { name: 'xl/worksheets/sheet1.xml', data: MINIMAL_VALID_SHEET_XML },
    ]);
    expectNonRetryableWorkbookError(() => parseViolationsXlsx(declaredHugeZip), /per-entry limit/i);

    // 4. Real deflate zip bomb (33 MiB of zeros compresses to ~33 KiB) with spoofed small header!
    const bombRaw = Buffer.alloc(MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES + 1024 * 1024, 0x20);
    const realBombZip = buildZip([
      { name: 'xl/workbook.xml', data: MINIMAL_WORKBOOK_XML },
      { name: 'xl/_rels/workbook.xml.rels', data: DEFAULT_RELS_XML },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: bombRaw,
        declaredUncompressedSize: 1024, // spoofed to bypass CD check so inflateRawSync enforces cap
      },
    ]);
    expect(realBombZip.byteLength).toBeLessThan(200_000);
    expectNonRetryableWorkbookError(
      () => parseViolationsXlsx(realBombZip),
      /uncompressed size limit/i,
    );

    // 5. Declared size mismatch (actual inflated bytes !== declared uncompressedSize)
    const mismatchZip = buildZip([
      {
        name: 'xl/workbook.xml',
        data: MINIMAL_WORKBOOK_XML,
        declaredUncompressedSize: 12,
      },
      { name: 'xl/_rels/workbook.xml.rels', data: DEFAULT_RELS_XML },
      { name: 'xl/worksheets/sheet1.xml', data: MINIMAL_VALID_SHEET_XML },
    ]);
    expectNonRetryableWorkbookError(
      () => parseViolationsXlsx(mismatchZip),
      /does not match declared size/i,
    );

    // 6. Cumulative total uncompressed bytes > 64 MiB across members read (25 + 25 + 15 = 65 MiB)
    const chunk25MiB = Buffer.alloc(25 * 1024 * 1024, 0x20);
    const chunk15MiB = Buffer.alloc(15 * 1024 * 1024, 0x20);
    const wb25 = Buffer.concat([
      Buffer.from(MINIMAL_WORKBOOK_XML, 'utf8'),
      chunk25MiB.subarray(0, 25 * 1024 * 1024 - MINIMAL_WORKBOOK_XML.length),
    ]);
    const ssXmlHead = '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';
    const ssXmlTail = '</sst>';
    const ss25 = Buffer.concat([
      Buffer.from(ssXmlHead, 'utf8'),
      chunk25MiB.subarray(0, 25 * 1024 * 1024 - ssXmlHead.length - ssXmlTail.length),
      Buffer.from(ssXmlTail, 'utf8'),
    ]);
    const sheet15 = Buffer.concat([
      Buffer.from(MINIMAL_VALID_SHEET_XML, 'utf8'),
      chunk15MiB.subarray(0, 15 * 1024 * 1024 - MINIMAL_VALID_SHEET_XML.length),
    ]);
    expect(wb25.byteLength + ss25.byteLength + sheet15.byteLength).toBeGreaterThan(
      MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES,
    );
    const cumulativeZip = buildZip([
      { name: 'xl/workbook.xml', data: wb25 },
      { name: 'xl/_rels/workbook.xml.rels', data: DEFAULT_RELS_XML },
      { name: 'xl/sharedStrings.xml', data: ss25 },
      { name: 'xl/worksheets/sheet1.xml', data: sheet15 },
    ]);
    expectNonRetryableWorkbookError(
      () => parseViolationsXlsx(cumulativeZip),
      /total uncompressed limit/i,
    );

    // 7. Non-ZIP input, encrypted flag, unsupported method, duplicate entry
    expectNonRetryableWorkbookError(
      () => parseViolationsXlsx(Buffer.from('<html>not a zip</html>')),
      /valid ZIP/i,
    );
    const encryptedZip = buildZip([
      { name: 'xl/workbook.xml', data: MINIMAL_WORKBOOK_XML, flags: 0x0001 },
    ]);
    expectNonRetryableWorkbookError(() => parseViolationsXlsx(encryptedZip), /encrypted/i);

    const dupZip = buildZip([
      { name: 'xl/workbook.xml', data: MINIMAL_WORKBOOK_XML },
      { name: 'xl/workbook.xml', data: MINIMAL_WORKBOOK_XML },
    ]);
    expectNonRetryableWorkbookError(() => parseViolationsXlsx(dupZip), /duplicate ZIP member/i);
  });
});

describe('linear-time CPU bounds on XML, citation, and HTML scanners', () => {
  it('parseSharedStringsXml stays linear on adversarial XML, entity, _xHHHH_, and line-break shapes', {
    timeout: 0,
  }, () => {
    const shapes: ReadonlyArray<readonly [string, (n: number) => string]> = [
      ['unclosed <si><t>', (n) => `${'<si><t>'.repeat(Math.floor(n / 7))}\ny`],
      [
        'repeated &amp runs',
        (n) => `<sst><si><t>${'&amp'.repeat(Math.floor(n / 4))}</t></si></sst>`,
      ],
      [
        'repeated _x escapes',
        (n) => `<sst><si><t>${'_x001A_ '.repeat(Math.floor(n / 8))}</t></si></sst>`,
      ],
      [
        'CRLF whitespace runs',
        (n) => `<sst><si><t>${'  \r\n'.repeat(Math.floor(n / 4))}</t></si></sst>`,
      ],
      [
        'dot-run + newline',
        (n) => `<sst><si><t>${'...'.repeat(Math.floor(n / 3))}\ny</t></si></sst>`,
      ],
    ];

    for (const [label, make] of shapes) {
      const { ms80k, ratio } = timeAcrossSizes(make, parseSharedStringsXml);
      expect(ratio, `${label} ratio=${ratio.toFixed(2)}`).toBeLessThan(64);
      expect(ms80k, `${label} ms80k=${ms80k.toFixed(2)}`).toBeLessThan(100);
    }
  });

  it('parseWorksheetXml stays linear on adversarial rows and whitespace shapes', {
    timeout: 0,
  }, () => {
    const headerRow =
      '<row r="1">' +
      '<c r="A1" t="inlineStr"><is><t>NOV Date</t></is></c>' +
      '<c r="B1" t="inlineStr"><is><t>PRODUCT NAME</t></is></c>' +
      '<c r="C1" t="inlineStr"><is><t>MODEL NO</t></is></c>' +
      '<c r="D1" t="inlineStr"><is><t>VIO 1 DESC</t></is></c>' +
      '<c r="E1" t="inlineStr"><is><t>VIO 1 CITATION</t></is></c>' +
      '<c r="F1" t="inlineStr"><is><t>ACTION REQUESTED</t></is></c>' +
      '<c r="G1" t="inlineStr"><is><t>FIRM NAME</t></is></c>' +
      '<c r="H1" t="inlineStr"><is><t>COUNTRY</t></is></c>' +
      '</row>';

    const shapes: ReadonlyArray<readonly [string, (n: number) => string]> = [
      [
        'empty self-closing cells',
        (n) =>
          `<worksheet><sheetData>${headerRow}<row r="2">${'<c r="A2"/>'.repeat(Math.floor(n / 11))}</row></sheetData></worksheet>`,
      ],
      [
        'CRLF whitespace inside sheetData',
        (n) =>
          `<worksheet><sheetData>${headerRow}${'  \r\n'.repeat(Math.floor(n / 4))}</sheetData></worksheet>`,
      ],
      [
        'long dot text + newline',
        (n) =>
          `<worksheet><sheetData>${headerRow}<row r="2"><c r="A2" t="inlineStr"><is><t>August, 2026</t></is></c><c r="B2" t="inlineStr"><is><t>${'...'.repeat(Math.floor(n / 3))}\ny</t></is></c></row></sheetData></worksheet>`,
      ],
    ];

    for (const [label, make] of shapes) {
      const { ms80k, ratio } = timeAcrossSizes(make, (xml) => parseWorksheetXml(xml, [], false));
      expect(ratio, `${label} ratio=${ratio.toFixed(2)}`).toBeLessThan(64);
      expect(ms80k, `${label} ms80k=${ms80k.toFixed(2)}`).toBeLessThan(100);
    }
  });

  it('normalizeCitationForSearch and parseViolationsPage stay linear on adversarial shapes', {
    timeout: 0,
  }, () => {
    const citationShapes: ReadonlyArray<readonly [string, (n: number) => string]> = [
      ['c. f. repetitions', (n) => `${'c. f. '.repeat(Math.floor(n / 6))}\ny`],
      ['section-mark CRLF runs', (n) => `${'§  \r\n'.repeat(Math.floor(n / 5))}`],
      ['dot-run + newline', (n) => `${'...'.repeat(Math.floor(n / 3))}\ny`],
    ];
    for (const [label, make] of citationShapes) {
      const { ms80k, ratio } = timeAcrossSizes(make, normalizeCitationForSearch);
      expect(ratio, `citation ${label} ratio=${ratio.toFixed(2)}`).toBeLessThan(64);
      expect(ms80k, `citation ${label} ms80k=${ms80k.toFixed(2)}`).toBeLessThan(100);
    }

    const validTail =
      '<a href="https://www.cpsc.gov/s3fs-public/nov.xlsx">Spreadsheet - Updated December 1, 2026</a>';
    const htmlShapes: ReadonlyArray<readonly [string, (n: number) => string]> = [
      ['unclosed <a> tags', (n) => `${'<a href="/x">'.repeat(Math.floor(n / 13))}${validTail}`],
      ['CRLF whitespace runs', (n) => `${'  \r\n'.repeat(Math.floor(n / 4))}${validTail}`],
      ['dot-run + newline', (n) => `${'...'.repeat(Math.floor(n / 3))}\ny${validTail}`],
    ];
    for (const [label, make] of htmlShapes) {
      const { ms80k, ratio } = timeAcrossSizes(make, (html) => parseViolationsPage(html));
      expect(ratio, `html ${label} ratio=${ratio.toFixed(2)}`).toBeLessThan(64);
      expect(ms80k, `html ${label} ms80k=${ms80k.toFixed(2)}`).toBeLessThan(100);
    }
  });
});
