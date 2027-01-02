/**
 * @fileoverview Tests for CpscReportsService — 3-step SaferProducts.gov session-cookie
 * route, mixed-width CSV parsing, PII exclusion, bounded caching, shared deadline, and
 * error classification.
 * @module tests/services/cpsc-reports/cpsc-reports-service.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CpscReportsService,
  parseReportsCsv,
  toCacheKey,
  toSearchTerm,
} from '@/services/cpsc-reports/cpsc-reports-service.js';

const EXPECTED_USER_AGENT =
  'Mozilla/5.0 (compatible; cpsc-recalls-mcp-server; +https://github.com/cyanheads/cpsc-recalls-mcp-server)';

const SAMPLE_CSV = readFileSync(
  new URL('../../fixtures/reports-sample.csv', import.meta.url),
  'utf8',
);
const RECALL_FIRST_CSV = readFileSync(
  new URL('../../fixtures/reports-recall-first.csv', import.meta.url),
  'utf8',
);

const ALLOWED_KEYS = new Set([
  'report_number',
  'report_date',
  'sent_to_manufacturer_date',
  'publication_date',
  'submitter_category',
  'product_description',
  'product_category',
  'product_type',
  'manufacturer',
  'brand',
  'model',
  'upc',
  'incident_description',
  'severity',
  'victim_age',
  'company_comments',
  'associated_report_numbers',
]);

const RESULTS_HTML = '<!DOCTYPE html><html><body><h2>Search Results</h2></body></html>';
const NO_MATCH_HTML =
  '<!DOCTYPE html><html><body><h2 class="t25 my-3 mt-5">Your search did not match any documents.</h2></body></html>';

function redirectWithSession(
  cookie = '.AspNetCore.Session=CfDJ8testSessionToken%3D; path=/; secure; samesite=strict; httponly',
) {
  const headers = new Headers({ location: '/PublicSearch/Result' });
  headers.append('set-cookie', cookie);
  return new Response(null, { status: 302, headers });
}

function htmlResponse(body: string, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

function csvResponse(body: string, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/csv; charset=utf-8' },
  });
}

function readHeader(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

/** Routes the standard 3-step SaferProducts.gov sequence cleanly. */
function mockThreeStepRoute(
  mockFetch: ReturnType<typeof vi.fn>,
  csvBody: string,
  options: { htmlBody?: string; sessionCookie?: string } = {},
) {
  const htmlBody = options.htmlBody ?? RESULTS_HTML;
  const sessionCookie =
    options.sessionCookie ??
    '.AspNetCore.Session=CfDJ8abc123; path=/; secure; samesite=strict; httponly';

  mockFetch.mockImplementation((url: string) => {
    if (url.includes('/PublicSearch?Term=')) {
      return Promise.resolve(redirectWithSession(sessionCookie));
    }
    if (url.endsWith('/PublicSearch/Result')) {
      return Promise.resolve(htmlResponse(htmlBody));
    }
    if (url.endsWith('/PublicSearch/Result?target=csv&handler=export')) {
      return Promise.resolve(csvResponse(csvBody));
    }
    return Promise.reject(new Error(`Unexpected URL: ${url}`));
  });
}

describe('toSearchTerm / toCacheKey', () => {
  it('rewrites internal dash/slash runs when an adjacent alnum segment has >= 2 chars, before & -> and', () => {
    const cases: Array<[input: string, expected: string]> = [
      ['Fisher-Price', 'Fisher Price'],
      ['Fisher–Price', 'Fisher Price'],
      ['Fisher—Price', 'Fisher Price'],
      ['Fisher−Price', 'Fisher Price'],
      ['Fisher--Price', 'Fisher Price'],
      ['Fisher/-Price', 'Fisher Price'],
      ['RF28R7351SR/AA', 'RF28R7351SR AA'],
      ['RF28R7351SR//AA', 'RF28R7351SR AA'],
      ['e-bike', 'e bike'],
      ['T-shirt', 'T shirt'],
      ['O-ring', 'O ring'],
      ['3-in-1', '3 in 1'],
      ['3-in-1-crib', '3 in 1 crib'],
      ['840-191-603723', '840 191 603723'],
      ['Fisher-Price & Co', 'Fisher Price and Co'],
      ['  Fisher-Price   &   Co  ', 'Fisher Price and Co'],
      ['Black-and-Decker', 'Black and Decker'],
      ['A/C-unit', 'A/C unit'],
      ['unit-A/C', 'unit A/C'],
      ['1/2-inch', '1/2 inch'],
      ['AT&T-wireless', 'AT&T wireless'],
      ['(Fisher-Price)', '(Fisher Price)'],
      ['---foo-bar---', '---foo bar---'],
      ['Café-Crème', 'Café Crème'],
      ['\u{1D400}\u{1D401}/\u{1D402}', '\u{1D400}\u{1D401} \u{1D402}'],
    ];
    for (const [input, expected] of cases) {
      expect(toSearchTerm(input), input).toBe(expected);
    }

    // Preserved without collapsing to empty or altering 1-char/1-char pairs.
    const unchanged = [
      '-',
      '/',
      '---',
      '-foo',
      'foo/',
      'foo- bar',
      'foo -bar',
      'AT&T',
      'A/C',
      'N/A',
      '1/2',
      '3-D',
      '&',
      '& -',
      '\u{1D400}/\u{1D401}', // non-BMP 1-char/1-char surrogate pair stays intact
    ];
    for (const input of unchanged) {
      expect(toSearchTerm(input), input).toBe(input);
    }
    expect(toSearchTerm('')).toBe('');
    expect(toSearchTerm('   \t\r\n  ')).toBe('');

    // Cache key shares entries across case, whitespace, dash/slash, and & variants.
    const fpKey = toCacheKey('Fisher Price');
    for (const variant of [
      'Fisher-Price',
      'FISHER–PRICE',
      'fisher—price',
      'Fisher--Price',
      '  Fisher/Price  ',
    ]) {
      expect(toCacheKey(variant), variant).toBe(fpKey);
    }
    expect(toCacheKey('Fisher-Price & Co')).toBe(toCacheKey('fisher price and co'));
  });

  it('stays linear across 64x input growth on worst-case separator and line-break shapes', {
    timeout: 0,
  }, () => {
    const timePerCall = (input: string): number => {
      const calls = Math.max(1, Math.ceil(320_000 / input.length));
      const start = process.threadCpuUsage();
      for (let i = 0; i < calls; i++) toSearchTerm(input);
      const elapsed = process.threadCpuUsage(start);
      return (elapsed.user + elapsed.system) / 1_000 / calls;
    };

    const shapes: Array<[name: string, make: (n: number) => string]> = [
      [
        'repeated hyphenated terms + trailing newline',
        (n) => `${'Fisher-Price '.repeat(Math.floor(n / 13))}\ny`,
      ],
      ['repeated CRLF whitespace', (n) => '  \r\n'.repeat(Math.floor(n / 4))],
      ['alternating 1-char and hyphen', (n) => 'a-'.repeat(Math.floor(n / 2))],
      ['repeated multi-char and multi-dash', (n) => 'aa--'.repeat(Math.floor(n / 4))],
      ['single long dash run between 1-char segments', (n) => `a${'-'.repeat(n - 2)}b`],
      [
        'single long Unicode dash/slash run between 2-char segments',
        (n) => `aa${'–/—-'.repeat(Math.floor((n - 4) / 4))}bb`,
      ],
      ['repeated preserved 1-char/1-char pairs', (n) => 'a/b '.repeat(Math.floor(n / 4))],
      ['repeated standalone ampersands', (n) => 'a & b '.repeat(Math.floor(n / 6))],
    ];

    for (const [name, make] of shapes) {
      const small = make(5_000);
      const large = make(320_000);
      timePerCall(small);
      timePerCall(large);
      let minRatio = Number.POSITIVE_INFINITY;
      for (let trial = 0; trial < 3; trial++) {
        const tSmall = timePerCall(small);
        const tLarge = timePerCall(large);
        minRatio = Math.min(minRatio, tLarge / Math.max(tSmall, 0.001));
        expect(tLarge, name).toBeLessThan(1_000);
      }
      expect(minRatio, name).toBeLessThan(256);
    }
  });
});

describe('parseReportsCsv', () => {
  it('parses the headered fixture, decodes entities, maps -1 age, normalizes dates, sorts newest-first, and drops PII', () => {
    const reports = parseReportsCsv(SAMPLE_CSV);

    expect(reports).toHaveLength(12);

    // Sorted newest-first by publication_date desc.
    const pubDates = reports.map((r) => r.publication_date);
    expect(pubDates).toEqual([...pubDates].sort().reverse());
    expect(reports[0]?.report_number).toBe('20261112-9EB00-2147305300');
    expect(reports[0]?.publication_date).toBe('2026-12-02');
    expect(reports[11]?.report_number).toBe('20220424-86644-2147356558');
    expect(reports[11]?.publication_date).toBe('2022-05-25');

    // Dates trimmed from "M/D/YYYY " to ISO YYYY-MM-DD.
    const restNest = reports.find((r) => r.report_number === '20250620-BEBC4-2147330338');
    expect(restNest).toMatchObject({
      report_date: '2025-06-20',
      sent_to_manufacturer_date: '2025-06-25',
      publication_date: '2025-07-10',
      submitter_category: 'Consumer',
      product_category: 'Baby',
      product_type: 'Bassinets or Cradles (1537)',
      manufacturer: 'Keesley',
      brand: 'Keesley',
      model: 'Keesley Rest Nest',
      severity: 'No Incident, No Injury',
      victim_age: 'Under 1 year',
    });
    expect(restNest).not.toHaveProperty('upc');
    expect(restNest).not.toHaveProperty('company_comments');
    expect(restNest).not.toHaveProperty('associated_report_numbers');

    // HTML entity decoding (&#8482; -> ™), trailing space trimming on brand, and col 14 UPC.
    const samsung = reports.find((r) => r.report_number === '20240331-EDA3F-2147340044');
    expect(samsung?.product_description).toContain('Family Hub™');
    expect(samsung?.product_description).not.toContain('&#8482;');
    expect(samsung?.brand).toBe('SamSung');
    expect(samsung?.upc).toBe('887276192352');

    // Associated report numbers and submitter-entered non-barcode col 14 UPC preserved.
    const linked = reports.find((r) => r.report_number === '20220424-86644-2147356558');
    expect(linked?.associated_report_numbers).toBe('20210323-B713D-2147365213');
    expect(linked?.upc).toBe('S/N 07GG43BH602');

    // Blank victim age and blank UPC omitted, not empty string.
    const noAge = reports.find((r) => r.report_number === '20261112-9EB00-2147305300');
    expect(noAge).not.toHaveProperty('victim_age');
    expect(noAge).not.toHaveProperty('upc');

    // State Government Agency submitter preserved.
    const stateAgency = reports.find((r) => r.report_number === '20250818-B1E94-2147328582');
    expect(stateAgency?.submitter_category).toBe('State Government Agency');

    // Strict PII exclusion: only the 17 allowed keys exist on every report, and excluded
    // location/serial/sex values from fixture columns never appear in emitted fields.
    for (const report of reports) {
      for (const key of Object.keys(report)) {
        expect(ALLOWED_KEYS.has(key), `unexpected key ${key}`).toBe(true);
      }
    }
    const serializedRestNest = JSON.stringify(restNest);
    expect(serializedRestNest).not.toContain('Deptford');
    expect(serializedRestNest).not.toContain('New Jersey');
    expect(serializedRestNest).not.toContain('08096');
    expect(serializedRestNest).not.toContain('Female');

    const hospitalized = reports.find((r) => r.report_number === '20261106-D52A7-2147305695');
    expect(hospitalized?.upc).toBe('490070633145');
    expect(JSON.stringify(hospitalized)).not.toContain('91058701452466413178');
    expect(JSON.stringify(hospitalized)).not.toContain('Toledo');
    expect(JSON.stringify(hospitalized)).not.toContain('43612');

    const millieUpc = reports.find((r) => r.report_number === '20260610-428E8-2147317246');
    expect(millieUpc?.upc).toBe('840191603723');
  });

  it('parses recall-first headerless mixed-width CSVs, drops 5-column recall rows, and keeps company comments', () => {
    const reports = parseReportsCsv(RECALL_FIRST_CSV);

    expect(reports).toHaveLength(14);
    expect(reports[0]?.report_number).toBe('20261012-A9E04-2147307960');
    expect(reports[0]?.publication_date).toBe('2026-10-30');
    expect(reports[13]?.report_number).toBe('20201015-D95FC-2023841');
    expect(reports[13]?.publication_date).toBe('2020-12-04');

    // Recall rows (e.g. 21702, 23201, 21128, 21129) must not appear as reports.
    const numbers = new Set(reports.map((r) => r.report_number));
    for (const recallNum of ['21702', '23201', '21128', '21129']) {
      expect(numbers.has(recallNum)).toBe(false);
    }

    // Company comments preserved and leading whitespace trimmed.
    const earliest = reports.find((r) => r.report_number === '20201015-D95FC-2023841');
    expect(earliest?.company_comments).toMatch(/^The safety and satisfaction of our Members/);
    expect(earliest?.brand).toBe('Peloton');

    // Serial number & PII excluded from recall-first rows while col 14 UPC aligns identically.
    const tread = reports.find((r) => r.report_number === '20210505-A6F27-2147364323');
    expect(tread).not.toHaveProperty('upc');
    expect(JSON.stringify(tread)).not.toContain('72010A5611173229');
    expect(JSON.stringify(tread)).not.toContain('San Diego');
    expect(JSON.stringify(tread)).not.toContain('92123');

    const naUpc = reports.find((r) => r.report_number === '20250815-ECEEB-2147328638');
    expect(naUpc?.upc).toBe('n/a');
    const pastedSerialUpc = reports.find((r) => r.report_number === '20250428-F0FEC-2147331675');
    expect(pastedSerialUpc?.upc).toBe('RAIDPS211125136');
  });

  it('returns an empty list for a recall-only CSV with zero 40-column reports', () => {
    const recallOnly = [
      'Disclaimer: CPSC does not guarantee accuracy.',
      'Title,Date,Summary,Recall Number,Recall URL',
      '"Acme Recalls Widget",5/11/2023 ,"Summary text",23201,https://www.cpsc.gov/Recalls/2023/acme',
    ].join('\n');

    expect(parseReportsCsv(recallOnly)).toEqual([]);
  });

  it('handles UTF-8 BOM, multiline quoted fields, malformed optional dates, blank severity, and tie-break sorting', () => {
    const header = SAMPLE_CSV.split('\n')[1]!;
    const makeRow = (overrides: Record<number, string>) => {
      const cols = Array.from({ length: 40 }, () => '');
      cols[0] = '20250101-AAA-1';
      cols[1] = '1/1/2025 ';
      cols[2] = 'not-a-date';
      cols[3] = '1/15/2025 ';
      cols[4] = 'Consumer';
      cols[5] = 'Widget "Pro"\nSecond line';
      cols[6] = 'Home';
      cols[8] = 'Gadgets (100)';
      cols[21] = 'Line one\n"Quoted" line two';
      cols[26] = '';
      for (const [idx, val] of Object.entries(overrides)) {
        cols[Number(idx)] = val;
      }
      return cols.map((c) => `"${c.replaceAll('"', '""')}"`).join(',');
    };

    const csv = `\uFEFFDisclaimer: CPSC disclaimer, with commas.\n${header}\n${makeRow({ 0: '20250101-AAA-1', 1: '1/1/2025 ', 3: '1/15/2025 ' })}\n${makeRow({ 0: '20250101-BBB-2', 1: '1/2/2025 ', 3: '1/15/2025 ' })}\n${makeRow({ 0: '20250101-CCC-3', 1: '1/2/2025 ', 3: '1/15/2025 ' })}\n`;
    const parsed = parseReportsCsv(csv);

    expect(parsed.map((r) => r.report_number)).toEqual([
      '20250101-CCC-3',
      '20250101-BBB-2',
      '20250101-AAA-1',
    ]);
    expect(parsed[2]).toMatchObject({
      product_description: 'Widget "Pro"\nSecond line',
      incident_description: 'Line one\n"Quoted" line two',
      severity: 'Unspecified',
    });
    expect(parsed[2]).not.toHaveProperty('sent_to_manufacturer_date');
  });

  it('extracts UPC edge cases verbatim (leading zeros, tabs, spacing, hyphens, entities, free text) while excluding adjacent columns', () => {
    const header = SAMPLE_CSV.split('\n')[1]!;
    const makeRow = (id: string, upc: string, adjacentOverrides: Record<number, string> = {}) => {
      const cols = Array.from({ length: 40 }, () => '');
      cols[0] = id;
      cols[1] = '1/1/2026 ';
      cols[3] = '1/15/2026 ';
      cols[4] = 'Consumer';
      cols[5] = 'Test Product';
      cols[6] = 'Baby';
      cols[8] = 'Diapers (1512)';
      cols[13] = 'EXCLUDED-SERIAL-999';
      cols[14] = upc;
      cols[15] = '1/1/2025';
      cols[16] = 'LOT-EXCLUDED';
      cols[17] = 'Excluded Retailer';
      cols[18] = 'Excluded State';
      cols[19] = '2/1/2025';
      cols[20] = 'Yes';
      cols[21] = 'Test incident.';
      cols[22] = 'Excluded City';
      cols[23] = 'Excluded Region';
      cols[24] = '99999';
      cols[25] = 'Excluded Location';
      cols[26] = 'Incident, No Injury';
      cols[27] = 'Female';
      for (const [idx, val] of Object.entries(adjacentOverrides)) {
        cols[Number(idx)] = val;
      }
      return cols.map((c) => `"${c.replaceAll('"', '""')}"`).join(',');
    };

    const cases: Array<[id: string, raw: string, expected: string | undefined]> = [
      ['20260101-UPC-01', '075380778160', '075380778160'],
      ['20260101-UPC-02', '00027084884685', '00027084884685'],
      ['20260101-UPC-03', '\t746775384814', '746775384814'],
      ['20260101-UPC-04', '    81000541903 ', '81000541903'],
      ['20260101-UPC-05', '8 40191 61802 4', '8 40191 61802 4'],
      ['20260101-UPC-06', '8-87961 88039-7', '8-87961 88039-7'],
      ['20260101-UPC-07', '705235334226 7467752', '705235334226 7467752'],
      ['20260101-UPC-08', "490070656793'", "490070656793'"],
      ['20260101-UPC-09', 'A &amp; B &#8482;', 'A & B ™'],
      ['20260101-UPC-10', 'Not available ', 'Not available'],
      ['20260101-UPC-11', '   \t  ', undefined],
      ['20260101-UPC-12', '', undefined],
    ];

    const csv = `Disclaimer: test\n${header}\n${cases.map(([id, raw]) => makeRow(id, raw)).join('\n')}\n`;
    const parsed = parseReportsCsv(csv);
    expect(parsed).toHaveLength(cases.length);

    for (const [id, _raw, expected] of cases) {
      const report = parsed.find((r) => r.report_number === id);
      expect(report, id).toBeDefined();
      if (expected === undefined) {
        expect(report, id).not.toHaveProperty('upc');
      } else {
        expect(report?.upc, id).toBe(expected);
      }
      for (const key of Object.keys(report!)) {
        expect(ALLOWED_KEYS.has(key), `unexpected key ${key}`).toBe(true);
      }
      const serialized = JSON.stringify(report);
      for (const excluded of [
        'EXCLUDED-SERIAL-999',
        'LOT-EXCLUDED',
        'Excluded Retailer',
        'Excluded State',
        'Excluded City',
        'Excluded Region',
        '99999',
        'Excluded Location',
        'Female',
      ]) {
        expect(serialized).not.toContain(excluded);
      }
    }
  });

  it('throws retryable upstream_error on transient HTML/unrecognized bodies and non-retryable on drifted CSV headers including column 14 UPC', () => {
    const header = SAMPLE_CSV.split('\n')[1]!;
    const driftedHeader = header.replace('(Primary) Victim Severity', 'Severity Renamed');
    const driftedUpcHeader = header.replace(',UPC,', ',Barcode,');
    const widenedHeader = `${header},Extra Column`;

    for (const [bad, expectedRetryable] of [
      ['<!DOCTYPE html><html><body>Error</body></html>', true],
      ['Service Temporarily Unavailable', true],
      [`Disclaimer: text\n${driftedHeader}\n`, false],
      [`Disclaimer: text\n${driftedUpcHeader}\n`, false],
      [`Disclaimer: text\n${widenedHeader}\n`, false],
    ] as const) {
      let caught: unknown;
      try {
        parseReportsCsv(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(McpError);
      expect((caught as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((caught as McpError).data).toMatchObject({
        reason: 'upstream_error',
        retryable: expectedRetryable,
      });
    }
  });
});

describe('CpscReportsService', () => {
  let ctx: ReturnType<typeof createMockContext>;
  let service: CpscReportsService;
  const mockFetch = vi.fn();

  beforeEach(() => {
    ctx = createMockContext();
    service = new CpscReportsService();
    mockFetch.mockReset();
    mockFetch.mockRejectedValue(new Error('unmocked fetch'));
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('executes the 3-step session-cookie route with explicit User-Agent and caches normalized queries', async () => {
    mockThreeStepRoute(mockFetch, SAMPLE_CSV);

    const first = await service.search('  RestNest  ', ctx);
    expect(first).toHaveLength(12);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    const [step1Url, step1Init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const [step2Url, step2Init] = mockFetch.mock.calls[1] as [string, RequestInit];
    const [step3Url, step3Init] = mockFetch.mock.calls[2] as [string, RequestInit];

    expect(step1Url).toBe(
      'https://www.saferproducts.gov/PublicSearch?Term=RestNest&handler=TermClick',
    );
    expect(step1Init.redirect).toBe('manual');
    expect(readHeader(step1Init, 'user-agent')).toBe(EXPECTED_USER_AGENT);

    expect(step2Url).toBe('https://www.saferproducts.gov/PublicSearch/Result');
    expect(readHeader(step2Init, 'user-agent')).toBe(EXPECTED_USER_AGENT);
    expect(readHeader(step2Init, 'cookie')).toBe('.AspNetCore.Session=CfDJ8abc123');

    expect(step3Url).toBe(
      'https://www.saferproducts.gov/PublicSearch/Result?target=csv&handler=export',
    );
    expect(readHeader(step3Init, 'user-agent')).toBe(EXPECTED_USER_AGENT);
    expect(readHeader(step3Init, 'cookie')).toBe('.AspNetCore.Session=CfDJ8abc123');

    // Equivalent normalized query hits BoundedCache with zero additional upstream requests.
    const second = await service.search('restnest', ctx);
    expect(second).toBe(first);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('rewrites standalone & to "and" for upstream search and cache sharing while preserving embedded & and bare "&"', async () => {
    mockThreeStepRoute(mockFetch, SAMPLE_CSV);

    const bd = await service.search('  Black   &   Decker  ', ctx);
    expect(bd).toHaveLength(12);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(String(mockFetch.mock.calls[0]?.[0])).toBe(
      'https://www.saferproducts.gov/PublicSearch?Term=Black%20and%20Decker&handler=TermClick',
    );

    // Equivalent "Black and Decker" shares the exact cache entry (0 additional upstream requests).
    const bdCached = await service.search('Black and Decker', ctx);
    expect(bdCached).toBe(bd);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    // Multiple standalone ampersands rewrite in one pass.
    await service.search('A & B & C', ctx);
    expect(String(mockFetch.mock.calls[3]?.[0])).toBe(
      'https://www.saferproducts.gov/PublicSearch?Term=A%20and%20B%20and%20C&handler=TermClick',
    );

    // Embedded ampersands stay intact.
    await service.search('AT&T', ctx);
    expect(String(mockFetch.mock.calls[6]?.[0])).toBe(
      'https://www.saferproducts.gov/PublicSearch?Term=AT%26T&handler=TermClick',
    );
    await service.search('C&T', ctx);
    expect(String(mockFetch.mock.calls[9]?.[0])).toBe(
      'https://www.saferproducts.gov/PublicSearch?Term=C%26T&handler=TermClick',
    );

    // Lone "&" without a real word is NOT expanded into "and".
    await service.search('&', ctx);
    expect(String(mockFetch.mock.calls[12]?.[0])).toBe(
      'https://www.saferproducts.gov/PublicSearch?Term=%26&handler=TermClick',
    );
  });

  it('normalizes internal dashes and slashes into spaces when an adjacent segment has >= 2 chars and shares cache entries', async () => {
    mockThreeStepRoute(mockFetch, SAMPLE_CSV);

    // Hyphenated, Unicode-dashed, repeated-dash, and spaced forms share ONE cache entry.
    const fp = await service.search('Fisher-Price', ctx);
    expect(fp).toHaveLength(12);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(String(mockFetch.mock.calls[0]?.[0])).toBe(
      'https://www.saferproducts.gov/PublicSearch?Term=Fisher%20Price&handler=TermClick',
    );

    for (const equivalent of [
      'Fisher–Price', // U+2013 en-dash
      'Fisher—Price', // U+2014 em-dash
      'Fisher−Price', // U+2212 minus sign
      'Fisher--Price',
      'Fisher/Price',
      'Fisher Price',
      '  fisher-price  ',
    ]) {
      const hit = await service.search(equivalent, ctx);
      expect(hit, equivalent).toBe(fp);
    }
    expect(mockFetch).toHaveBeenCalledTimes(3);

    // Slashed and double-slashed model numbers share cache with spaced variant.
    const rf = await service.search('RF28R7351SR/AA', ctx);
    expect(mockFetch).toHaveBeenCalledTimes(6);
    expect(String(mockFetch.mock.calls[3]?.[0])).toBe(
      'https://www.saferproducts.gov/PublicSearch?Term=RF28R7351SR%20AA&handler=TermClick',
    );
    expect(await service.search('RF28R7351SR//AA', ctx)).toBe(rf);
    expect(await service.search('RF28R7351SR AA', ctx)).toBe(rf);
    expect(mockFetch).toHaveBeenCalledTimes(6);

    // Remaining rewritten shapes (1-char adjacent to >=2-char, chained, numeric, combined with &).
    const rewrittenCases: Array<[input: string, expectedTerm: string]> = [
      ['e-bike', 'e bike'],
      ['T-shirt', 'T shirt'],
      ['O-ring', 'O ring'],
      ['3-in-1', '3 in 1'],
      ['840-191-603723', '840 191 603723'],
      ['Fisher-Price & Co', 'Fisher Price and Co'],
      ['A/C-unit', 'A/C unit'],
      ['1/2-inch', '1/2 inch'],
      ['AT&T-wireless', 'AT&T wireless'],
    ];
    let expectedCalls = 6;
    for (const [input, expectedTerm] of rewrittenCases) {
      await service.search(input, ctx);
      expect(String(mockFetch.mock.calls[expectedCalls]?.[0]), input).toBe(
        `https://www.saferproducts.gov/PublicSearch?Term=${encodeURIComponent(expectedTerm)}&handler=TermClick`,
      );
      expectedCalls += 3;
    }

    // Combined & + dash variant shares cache with spaced "and" form.
    await service.search('Fisher Price and Co', ctx);
    expect(mockFetch).toHaveBeenCalledTimes(expectedCalls);

    // Preserved inputs: separator-only, leading/trailing separators, embedded &, and 1-char/1-char pairs.
    const preservedCases = ['-', '/', '---', '-foo', 'foo/', 'AT&T', 'A/C', 'N/A', '1/2', '3-D'];
    for (const input of preservedCases) {
      await service.search(input, ctx);
      expect(String(mockFetch.mock.calls[expectedCalls]?.[0]), input).toBe(
        `https://www.saferproducts.gov/PublicSearch?Term=${encodeURIComponent(input)}&handler=TermClick`,
      );
      expectedCalls += 3;
    }
  });

  it('extracts .AspNetCore.Session when multiple Set-Cookie headers or a get()-only stub are returned', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url.includes('/PublicSearch?Term=')) {
        return Promise.resolve({
          status: 302,
          body: null,
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'set-cookie'
                ? 'other=1; path=/, .AspNetCore.Session=FallbackToken99; path=/; httponly'
                : null,
          },
        } as unknown as Response);
      }
      if (url.endsWith('/PublicSearch/Result')) return Promise.resolve(htmlResponse(RESULTS_HTML));
      return Promise.resolve(csvResponse(SAMPLE_CSV));
    });

    const reports = await service.search('RestNest', ctx);
    expect(reports).toHaveLength(12);
    expect(readHeader(mockFetch.mock.calls[1]?.[1] as RequestInit, 'cookie')).toBe(
      '.AspNetCore.Session=FallbackToken99',
    );
  });

  it('short-circuits on zero-match HTML after 2 upstream requests without calling CSV export', async () => {
    mockThreeStepRoute(mockFetch, SAMPLE_CSV, { htmlBody: NO_MATCH_HTML });

    const reports = await service.search('zzxq998877notaproduct', ctx);
    expect(reports).toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(String(mockFetch.mock.calls[1]?.[0])).toBe(
      'https://www.saferproducts.gov/PublicSearch/Result',
    );

    // Cached empty result avoids repeat upstream requests.
    const cached = await service.search('ZZXQ998877NOTAPRODUCT', ctx);
    expect(cached).toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['step 1', 1],
    ['step 2', 2],
    ['step 3', 3],
  ] as const)(
    'maps HTTP 403 on %s to non-retryable upstream_blocked without retrying or caching',
    async (_label, failOnStep) => {
      mockFetch.mockImplementation((url: string) => {
        if (url.includes('/PublicSearch?Term=')) {
          return Promise.resolve(
            failOnStep === 1 ? htmlResponse('Access Denied', 403) : redirectWithSession(),
          );
        }
        if (url.endsWith('/PublicSearch/Result')) {
          return Promise.resolve(
            failOnStep === 2 ? htmlResponse('Access Denied', 403) : htmlResponse(RESULTS_HTML),
          );
        }
        return Promise.resolve(
          failOnStep === 3 ? htmlResponse('Access Denied', 403) : csvResponse(SAMPLE_CSV),
        );
      });

      const err = await service.search('blocked-term', ctx).catch((e) => e);
      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data).toMatchObject({ reason: 'upstream_blocked', retryable: false });
      expect(mockFetch).toHaveBeenCalledTimes(failOnStep);

      // Failed call is not cached; next call still attempts upstream.
      await expect(service.search('blocked-term', ctx)).rejects.toMatchObject({
        data: { reason: 'upstream_blocked', retryable: false },
      });
      expect(mockFetch).toHaveBeenCalledTimes(failOnStep * 2);
    },
  );

  it.each([400, 404, 410, 422] as const)(
    'fails fast without retrying on deterministic HTTP %d',
    async (status) => {
      mockFetch.mockResolvedValue(htmlResponse(`HTTP ${status}`, status));

      const err = await service.search(`deterministic-${status}`, ctx).catch((e) => e);
      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: false, status });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    },
  );

  it('fails fast in 3 fetches (1 pass, zero retries) on drifted 40-column CSV header including column 14 UPC', async () => {
    const header = SAMPLE_CSV.split('\n')[1]!;
    for (const [query, driftedHeader] of [
      ['drifted-header', header.replace('(Primary) Victim Severity', 'Severity Renamed')],
      ['drifted-upc-header', header.replace(',UPC,', ',Barcode,')],
    ] as const) {
      mockFetch.mockClear();
      mockThreeStepRoute(mockFetch, `Disclaimer: test\n${driftedHeader}\n`);

      const err = await service.search(query, ctx).catch((e) => e);
      expect(err, query).toBeInstanceOf(McpError);
      expect(err.code, query).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data, query).toMatchObject({ reason: 'upstream_error', retryable: false });
      expect(mockFetch, query).toHaveBeenCalledTimes(3);
    }
  });

  it.each([408, 429, 503] as const)(
    'retries transient HTTP %d on export and succeeds when a later attempt recovers',
    async (status) => {
      vi.useFakeTimers();
      let exportCalls = 0;
      mockFetch.mockImplementation((url: string) => {
        if (url.includes('/PublicSearch?Term=')) return Promise.resolve(redirectWithSession());
        if (url.endsWith('/PublicSearch/Result'))
          return Promise.resolve(htmlResponse(RESULTS_HTML));
        exportCalls++;
        if (exportCalls === 1) return Promise.resolve(htmlResponse(`Status ${status}`, status));
        return Promise.resolve(csvResponse(SAMPLE_CSV));
      });

      const promise = service.search(`RestNest-${status}`, ctx);
      await vi.advanceTimersByTimeAsync(1_000);
      const reports = await promise;

      expect(reports).toHaveLength(12);
      expect(exportCalls).toBe(2);
      expect(mockFetch).toHaveBeenCalledTimes(6);
    },
  );

  it('retries missing session cookie and rejects as retryable upstream_error once exhausted', async () => {
    vi.useFakeTimers();
    mockFetch.mockImplementation(() =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { location: '/PublicSearch/Result' } }),
      ),
    );

    const promise = service.search('no-cookie', ctx).catch((e) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await promise;

    expect(err).toBeInstanceOf(McpError);
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('bounds the entire 3-step chain and retries under one 50 s deadline', async () => {
    vi.useFakeTimers();
    mockFetch.mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );

    let settled = false;
    let caught: unknown;
    const promise = service.search('slow-query', ctx).then(
      () => {
        settled = true;
      },
      (err: unknown) => {
        settled = true;
        caught = err;
      },
    );

    // Step 1 times out at 30 s and schedules a retry; total deadline fires at 50 s.
    await vi.advanceTimersByTimeAsync(49_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await promise;

    expect(settled).toBe(true);
    expect(caught).toBeInstanceOf(McpError);
    expect((caught as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((caught as McpError).data).toMatchObject({ reason: 'upstream_error', retryable: true });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('isolates concurrent callers sharing one BoundedCache load when one aborts', async () => {
    const step1Gate = Promise.withResolvers<Response>();
    let step1Signal: AbortSignal | undefined;

    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/PublicSearch?Term=')) {
        step1Signal = init?.signal ?? undefined;
        return step1Gate.promise;
      }
      if (url.endsWith('/PublicSearch/Result')) return Promise.resolve(htmlResponse(RESULTS_HTML));
      return Promise.resolve(csvResponse(SAMPLE_CSV));
    });

    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const ctxA = createMockContext({ signal: controllerA.signal });
    const ctxB = createMockContext({ signal: controllerB.signal });

    const callA = service.search('RestNest', ctxA);
    const callB = service.search('  restnest  ', ctxB);

    // Only one upstream chain started.
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Caller A aborts; shared loadSignal must stay live for Caller B.
    const abortReason = new DOMException('Caller A cancelled', 'AbortError');
    controllerA.abort(abortReason);
    await expect(callA).rejects.toBe(abortReason);
    expect(step1Signal?.aborted).toBe(false);

    // Release Step 1; Caller B completes and caches the result.
    step1Gate.resolve(redirectWithSession());
    const resultB = await callB;
    expect(resultB).toHaveLength(12);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    // Subsequent call hits cache with zero extra fetches.
    const resultC = await service.search('RESTNEST', ctx);
    expect(resultC).toBe(resultB);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('aborts the in-flight upstream fetch and rethrows cancellation when the sole caller aborts', async () => {
    let observedSignal: AbortSignal | undefined;
    mockFetch.mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          observedSignal = init?.signal ?? undefined;
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );

    const controller = new AbortController();
    const call = service.search('RestNest', createMockContext({ signal: controller.signal }));
    const reason = new DOMException('Request cancelled', 'AbortError');
    controller.abort(reason);

    await expect(call).rejects.toBe(reason);
    expect(observedSignal?.aborted).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('throws a clear initialization error when accessed before initCpscReportsService()', async () => {
    vi.resetModules();
    const fresh = await import('@/services/cpsc-reports/cpsc-reports-service.js');
    expect(() => fresh.getCpscReportsService()).toThrow(/initCpscReportsService/);
  });
});
