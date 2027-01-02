/**
 * @fileoverview Tests for CpscListingService — CSV date/title helpers, deduplication,
 * fixture-backed missing-recall diff and warning parsing, If-Modified-Since 304
 * revalidation, bounded cold waits, abort isolation, targeted cold lookup, error
 * classification, and shutdown settlement.
 * @module tests/services/cpsc-recall/cpsc-listing-service.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyNoRemedyOverride,
  COLD_DIFF_WAIT_MS,
  COLD_WARNINGS_WAIT_MS,
  CpscListingService,
  FRESHNESS_TTL_MS,
  filterNonDuplicateMissingRecalls,
  formatAlternateRecallNumberNote,
  getJointAnnouncementRecalls,
  JOINT_ANNOUNCEMENT_RECALLS,
  NO_REMEDY_LISTING_UNAVAILABLE_NOTE,
  normalizeNoticeTitleForDedup,
  normalizeRecallNumber,
  parseCsvDate,
  RECALLS_LISTING_URL,
  WARNINGS_LISTING_URL,
} from '@/services/cpsc-recall/cpsc-listing-service.js';
import type { CpscRecallService } from '@/services/cpsc-recall/cpsc-recall-service.js';
import type { RawRecall } from '@/services/cpsc-recall/types.js';
import { timeAcrossSizes } from '../../linear-time.js';

const recallsFixtureCsv = readFileSync(
  new URL('../../fixtures/recalls-listing-sample.csv', import.meta.url),
  'utf8',
);
const warningsFixtureCsv = readFileSync(
  new URL('../../fixtures/warnings-listing-sample.csv', import.meta.url),
  'utf8',
);

const RECALLS_LAST_MODIFIED = 'Mon, 21 Dec 2026 13:46:28 GMT';
const WARNINGS_LAST_MODIFIED = 'Mon, 21 Dec 2026 13:46:27 GMT';

function csvResponse(body: string, lastModified?: string, status = 200): Response {
  const headers: Record<string, string> = { 'content-type': 'text/csv' };
  if (lastModified) headers['last-modified'] = lastModified;
  return new Response(body, { status, headers });
}

function notModifiedResponse(lastModified?: string): Response {
  const headers: Record<string, string> = {};
  if (lastModified) headers['last-modified'] = lastModified;
  // 304 is a null-body status under Fetch / Node undici.
  return new Response(null, { status: 304, headers });
}

function makeRawRecall(
  overrides: Partial<RawRecall> & Pick<RawRecall, 'RecallNumber' | 'RecallDate' | 'Title'>,
): RawRecall {
  return {
    RecallID: 1,
    LastPublishDate: overrides.RecallDate,
    Description: 'Recall description.',
    URL: `https://www.cpsc.gov/Recalls/2026/${overrides.RecallNumber}`,
    ConsumerContact: null,
    SoldAtLabel: null,
    Products: [
      {
        Name: 'Sample Product',
        Description: '',
        Model: '',
        Type: '',
        CategoryID: '',
        NumberOfUnits: '100',
      },
    ],
    Inconjunctions: [],
    Images: [],
    Injuries: [],
    Manufacturers: [],
    Retailers: [],
    Importers: [],
    Distributors: [],
    ManufacturerCountries: [],
    ProductUPCs: [],
    Hazards: [{ Name: 'Fire hazard', HazardType: '', HazardTypeID: '' }],
    Remedies: [],
    RemedyOptions: [],
    ...overrides,
  };
}

/** API recall set mirroring the live CPSC Recall API records relevant to recalls-listing-sample.csv. */
function makeFixtureApiRecalls(): RawRecall[] {
  return [
    makeRawRecall({
      RecallNumber: '26792',
      RecallDate: '2026-09-24T00:00:00',
      Title:
        'NEWDERY Power Banks Recalled Due to Fire and Burn Hazards; Risk of Serious Injury; Sold on Amazon',
    }),
    makeRawRecall({
      RecallNumber: '26595',
      RecallDate: '2026-07-02T00:00:00',
      Title:
        'Rowenta Recalls Cordless Vacuum Cleaners Due to Risk of Serious Injury from Fire and Burn Hazards',
    }),
    makeRawRecall({
      RecallNumber: '25011',
      RecallDate: '2024-10-17T00:00:00',
      // Exact same title as 25-466 (2025-09-18), 336 days earlier — must NOT drop 25-466.
      Title:
        'Anker Power Banks Recalled Due to Fire and Burn Hazards; Manufactured by Anker Innovations',
    }),
    makeRawRecall({
      RecallNumber: '25010',
      RecallDate: '2024-10-10T00:00:00',
      // Exact same title and date as 25-016 — MUST drop 25-016.
      Title:
        'NPW Group Recalls Halloween Projector Flashlights Due to Fire and Burn Hazards; Sold Exclusively at Target',
    }),
    makeRawRecall({
      RecallNumber: '00061b',
      RecallDate: '2000-02-03T00:00:00',
      // Lettered family base covers 00-061 AND matches 00-194 (2000-02-02) by title within ±30 d.
      Title: "Ladies' Robes Recalled by HANRO USA",
    }),
    makeRawRecall({
      RecallNumber: '99163a',
      RecallDate: '1999-08-29T00:00:00',
      Title: 'CPSC, Firms Recall Work Lights',
    }),
  ];
}

function getHeader(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

describe('cpsc-listing-service pure helpers', () => {
  describe('parseCsvDate', () => {
    it('parses single- and double-digit CPSC CSV dates deterministically', () => {
      expect(parseCsvDate('December 17, 2026')).toBe('2026-12-17');
      expect(parseCsvDate('December 3, 2026')).toBe('2026-12-03');
      expect(parseCsvDate('  July 02, 2026  ')).toBe('2026-07-02');
      expect(parseCsvDate('february 29, 2024')).toBe('2024-02-29');
      expect(parseCsvDate('September 7, 1977')).toBe('1977-09-07');
    });

    it('rejects invalid calendar dates, unknown or prototype-key months, and non-CSV formats', () => {
      expect(parseCsvDate('')).toBeUndefined();
      expect(parseCsvDate('February 29, 2025')).toBeUndefined();
      expect(parseCsvDate('February 30, 2026')).toBeUndefined();
      expect(parseCsvDate('April 31, 2026')).toBeUndefined();
      expect(parseCsvDate('2026-12-17')).toBeUndefined();
      expect(parseCsvDate('constructor 1, 2026')).toBeUndefined();
      expect(parseCsvDate('__proto__ 1, 2026')).toBeUndefined();
      expect(parseCsvDate('toString 1, 2026')).toBeUndefined();
    });
  });

  describe('normalizeNoticeTitleForDedup', () => {
    it('folds case, HTML residue, quotes, accents, and punctuation consistently', () => {
      expect(normalizeNoticeTitleForDedup("Ladies' Robes Recalled by HANRO USA")).toBe(
        normalizeNoticeTitleForDedup('Ladies’ Robes Recalled by HANRO USA!'),
      );
      expect(normalizeNoticeTitleForDedup('CPSC, Fairlong &amp; Co.&nbsp;Recall — Café')).toBe(
        'cpsc fairlong co recall cafe',
      );
    });

    it('folds Windows-1252 entities and parenthesized trademark/registered marks without stripping (c) subsections', () => {
      expect(
        normalizeNoticeTitleForDedup(
          'Blitz USA Recalls Enviro-Flo(tm) Plus Fuel Containers Due to Fire Hazard',
        ),
      ).toBe(
        normalizeNoticeTitleForDedup(
          'Blitz USA Recalls Enviro-Flo&#153; Plus Fuel Containers Due to Fire Hazard',
        ),
      );
      expect(
        normalizeNoticeTitleForDedup(
          'CPSC, Kadant Composites Inc. Announce Recall of Certain GeoDeck™ Decking and Railing Materials',
        ),
      ).toBe(
        normalizeNoticeTitleForDedup(
          'CPSC, Kadant Composites Inc. Announce Recall of Certain GeoDeck&#153; Decking and Railing Materials',
        ),
      );
      expect(normalizeNoticeTitleForDedup('Gerry® TrailTech™ Carriers')).toBe(
        normalizeNoticeTitleForDedup('Gerry(R) TrailTech&#x99; Carriers'),
      );
      expect(normalizeNoticeTitleForDedup('Kid&#146;s Bed&#150;Rail')).toBe(
        normalizeNoticeTitleForDedup("Kid's Bed–Rail"),
      );
      // Parenthesized "(c)" (e.g., statutory subsection) must remain distinct.
      expect(normalizeNoticeTitleForDedup('Rule 1110(c) Notice')).toContain('1110 c notice');
    });

    it('preserves ASCII decimal entities 120–126 for normalizeText while intercepting 128–159', () => {
      expect(normalizeNoticeTitleForDedup('&#120;&#121;&#122; foo&#123;bar&#126;baz')).toBe(
        'xyz foo bar baz',
      );
      expect(normalizeNoticeTitleForDedup('Model&#128;X&#159;Y')).toBe('modelxy');
    });

    it('runs in linear time on adversarial punctuation and line-break shapes', () => {
      for (const make of [
        (length: number) => `${'---"’'.repeat(Math.floor(length / 5))}a`,
        (length: number) => `${'...'.repeat(Math.floor(length / 3))}\ny`,
        (length: number) => '  \r\n'.repeat(Math.floor(length / 4)),
      ]) {
        const { ms80k, ratio } = timeAcrossSizes(make, (title) =>
          normalizeNoticeTitleForDedup(title),
        );
        expect(ratio).toBeLessThan(64);
        expect(ms80k).toBeLessThan(50);
      }
    }, 0);
  });

  describe('filterNonDuplicateMissingRecalls', () => {
    const baseListing = {
      description: 'desc',
      distributors: [],
      hazards: ['Fire'],
      importers: [],
      injuries: '',
      manufacturerCountries: [],
      manufacturers: [],
      products: [],
      remedyOptions: ['Refund'],
      remedySummary: 'Stop using.',
      retailers: [],
      sourceNote: 'Sourced from CPSC recall listing.',
    };

    it('drops exact recall numbers, unlettered bases of lettered families, and ±30d title matches while keeping ≥31d matches', () => {
      const api = [
        makeRawRecall({
          RecallNumber: '25010',
          RecallDate: '2024-10-10T00:00:00',
          Title: 'Flashlight Recall',
        }),
        makeRawRecall({
          RecallNumber: '99163B',
          RecallDate: '1999-08-29T00:00:00',
          Title: 'Work Lights',
        }),
        makeRawRecall({
          RecallNumber: '25011',
          RecallDate: '2024-10-17T00:00:00',
          Title: 'Anker Power Banks',
        }),
      ];

      const missing = [
        {
          ...baseListing,
          recallNumber: '25010',
          recallDate: '2024-10-10',
          title: 'Different Title',
        },
        {
          ...baseListing,
          recallNumber: '99163',
          recallDate: '1999-08-29',
          title: 'Unrelated Title',
        },
        {
          ...baseListing,
          recallNumber: '25016',
          recallDate: '2024-11-09',
          title: 'Flashlight Recall!',
        }, // +30d exact boundary -> drop
        {
          ...baseListing,
          recallNumber: '25017',
          recallDate: '2024-11-10',
          title: 'Flashlight Recall!',
        }, // +31d -> keep
        {
          ...baseListing,
          recallNumber: '25466',
          recallDate: '2025-09-18',
          title: 'Anker Power Banks',
        }, // +336d -> keep
      ];

      const filtered = filterNonDuplicateMissingRecalls(api, missing);
      expect(filtered.map((r) => r.recallNumber)).toEqual(['25017', '25466']);
    });
  });
  describe('joint announcement and alternate-number helpers', () => {
    it('maps static joint announcements synchronously without normalization boilerplate', () => {
      expect(JOINT_ANNOUNCEMENT_RECALLS.get('22048')).toEqual(['22045', '22046', '22047']);
      expect(getJointAnnouncementRecalls('22-048')).toEqual(['22045', '22046', '22047']);
      expect(getJointAnnouncementRecalls(' 22048 ')).toEqual(['22045', '22046', '22047']);
      expect(getJointAnnouncementRecalls('25016')).toBeUndefined();
      expect(getJointAnnouncementRecalls('invalid')).toBeUndefined();
    });

    it('normalizes recall numbers and formats domain-framed alternate-number provenance notes', () => {
      expect(normalizeRecallNumber(' 25-016 ')).toBe('25016');
      expect(normalizeRecallNumber('00-061B')).toBe('00061b');
      expect(normalizeRecallNumber('16- 255')).toBeUndefined();
      expect(formatAlternateRecallNumberNote('25016', '25010')).toBe(
        'Requested number "25016" appears in CPSC\'s recall listing under this recall\'s title and date; the primary CPSC recall feed carries it as "25010".',
      );
      expect(NO_REMEDY_LISTING_UNAVAILABLE_NOTE).toContain("CPSC's recall listing");
      expect(NO_REMEDY_LISTING_UNAVAILABLE_NOTE).not.toMatch(/\b(?:API|upstream|array)\b/i);
    });
  });

  describe('applyNoRemedyOverride', () => {
    const blendJetRaw = makeRawRecall({
      RecallNumber: '24069',
      RecallDate: '2023-12-28T00:00:00',
      LastPublishDate: '2023-12-28T00:00:00',
      Title:
        'BlendJet Recalls 4.8 Million BlendJet 2 Portable Blenders Due to Fire and Laceration Hazards',
      ConsumerContact: 'BlendJet toll-free at 844-334-0562.',
      URL: 'https://www.cpsc.gov/Recalls/2024/BlendJet',
      RemedyOptions: [{ Option: 'Replace' }],
      Remedies: [{ Name: 'Contact BlendJet for a free replacement base.' }],
    });

    const blendJetOverride = {
      recallNumber: '24069',
      normalizedTitle: normalizeNoticeTitleForDedup(blendJetRaw.Title),
      remedyOptions: ['Dispose', 'No Remedy Available'] as const,
      remedyText:
        'The firm is no longer in business and the recall remedy is no longer available. Discard this product. Do not donate or resell.',
      listingDate: '2026-12-21',
    };

    it('replaces RemedyOptions on a shallow clone, preserves primary text/contact/dates, and emits a plain-text note with differing listing text', () => {
      const result = applyNoRemedyOverride(blendJetRaw, blendJetOverride);

      expect(result.applied).toBe(true);
      expect(result.recall).not.toBe(blendJetRaw);
      expect(blendJetRaw.RemedyOptions).toEqual([{ Option: 'Replace' }]);
      expect(result.recall.RemedyOptions).toEqual([
        { Option: 'Dispose' },
        { Option: 'No Remedy Available' },
      ]);
      expect(result.recall.Remedies).toBe(blendJetRaw.Remedies);
      expect(result.recall.ConsumerContact).toBe('BlendJet toll-free at 844-334-0562.');
      expect(result.recall.LastPublishDate).toBe('2023-12-28T00:00:00');
      expect(result.recall.URL).toBe('https://www.cpsc.gov/Recalls/2024/BlendJet');
      expect(result.note).toBe(
        "CPSC's recall listing (updated 2026-12-21) marks this recall's remedy as no longer available; remedy_options reflect the listing while primary remedy instructions are preserved. Listing remedy text: The firm is no longer in business and the recall remedy is no longer available. Discard this product. Do not donate or resell.",
      );
      expect(result.note).not.toMatch(/\b(?:API|upstream|array)\b/i);

      // Also accepts a ReadonlyMap keyed by canonical lowercase recall number.
      const fromMap = applyNoRemedyOverride(blendJetRaw, new Map([['24069', blendJetOverride]]));
      expect(fromMap.applied).toBe(true);
      expect(fromMap.recall.RemedyOptions).toEqual(result.recall.RemedyOptions);
      expect(fromMap.note).toBe(result.note);
    });

    it('preserves primary unavailable text on 16073, omits blank listing text on 15091, omits whitespace/punctuation-equivalent listing text, and leaves Markdown chars plain', () => {
      const altardRaw = makeRawRecall({
        RecallNumber: '16073',
        RecallDate: '2016-01-14T00:00:00',
        Title: "Altar'd State Recalls Monogrammed Coffee Mugs Due to Fire Hazard",
        RemedyOptions: [{ Option: 'Dispose' }],
        Remedies: [
          {
            Name: 'The remedy is not available. Destroy and discard this product. The firm does not have the financial resources to fund the recall.',
          },
        ],
      });
      const altardResult = applyNoRemedyOverride(altardRaw, {
        recallNumber: '16073',
        normalizedTitle: normalizeNoticeTitleForDedup(altardRaw.Title),
        remedyOptions: ['Dispose', 'No Remedy Available'],
        remedyText:
          "Consumers should immediately stop using the recalled coffee mugs and contact Altar'd State for instructions on returning the product for a full refund.",
        listingDate: '2026-12-21',
      });
      expect(altardResult.applied).toBe(true);
      expect(altardResult.recall.Remedies[0]?.Name).toContain('The remedy is not available.');
      expect(altardResult.recall.RemedyOptions).toEqual([
        { Option: 'Dispose' },
        { Option: 'No Remedy Available' },
      ]);
      expect(altardResult.note).toContain('Listing remedy text: Consumers should immediately stop');

      const rapalaRaw = makeRawRecall({
        RecallNumber: '15091',
        RecallDate: '2015-03-06T00:00:00',
        Title: 'Rapala Recalls StrikeMaster Ice Augers Due To Injury Hazard',
        RemedyOptions: [{ Option: 'Refund' }],
        Remedies: [{ Name: 'Return to Rapala for a full refund or $700 credit.' }],
      });
      const rapalaResult = applyNoRemedyOverride(rapalaRaw, {
        recallNumber: '15091',
        normalizedTitle: normalizeNoticeTitleForDedup(rapalaRaw.Title),
        remedyOptions: ['No Remedy Available'],
        remedyText: '',
      });
      expect(rapalaResult.applied).toBe(true);
      expect(rapalaResult.recall.RemedyOptions).toEqual([{ Option: 'No Remedy Available' }]);
      expect(rapalaResult.note).toBe(
        "CPSC's recall listing marks this recall's remedy as no longer available; remedy_options reflect the listing while primary remedy instructions are preserved.",
      );

      // Punctuation / non-breaking-space equivalent text should not duplicate in the note.
      const sameTextRaw = makeRawRecall({
        RecallNumber: '15733',
        RecallDate: '2015-07-01T00:00:00',
        Title: 'Sample Same Text Recall',
        RemedyOptions: [],
        Remedies: [{ Name: 'This recall remedy is no longer available. Destroy this product' }],
      });
      const sameTextResult = applyNoRemedyOverride(sameTextRaw, {
        recallNumber: '15733',
        normalizedTitle: normalizeNoticeTitleForDedup(sameTextRaw.Title),
        remedyOptions: ['No Remedy Available'],
        remedyText: 'This recall remedy is no longer available.\u00a0Destroy this product.',
        listingDate: '2026-12-21',
      });
      expect(sameTextResult.applied).toBe(true);
      expect(sameTextResult.note).not.toContain('Listing remedy text:');

      // Special Markdown characters remain plain text (not escaped inside the service).
      const mdResult = applyNoRemedyOverride(blendJetRaw, {
        ...blendJetOverride,
        remedyText: 'See [notice](https://example.com) *immediately* & discard.',
      });
      expect(mdResult.note).toContain('See [notice](https://example.com) *immediately* & discard.');
    });

    it('is a no-op when primary already has No Remedy Available, or when number/title/options do not match', () => {
      const alreadyNra = makeRawRecall({
        RecallNumber: '24006',
        RecallDate: '2023-10-12T00:00:00',
        Title: 'Already Withdrawn Recall',
        RemedyOptions: [{ Option: 'No Remedy Available' }],
      });
      expect(
        applyNoRemedyOverride(alreadyNra, {
          recallNumber: '24006',
          normalizedTitle: normalizeNoticeTitleForDedup(alreadyNra.Title),
          remedyOptions: ['Dispose', 'No Remedy Available'],
          remedyText: 'Different text',
        }),
      ).toEqual({ applied: false, recall: alreadyNra });

      // Title mismatch (e.g., pre-2000 title phrasing variant) -> no-op.
      expect(
        applyNoRemedyOverride(blendJetRaw, {
          ...blendJetOverride,
          normalizedTitle: normalizeNoticeTitleForDedup('Completely Different Title'),
        }),
      ).toEqual({ applied: false, recall: blendJetRaw });

      // Recall number mismatch -> no-op.
      expect(
        applyNoRemedyOverride(blendJetRaw, {
          ...blendJetOverride,
          recallNumber: '25157',
        }),
      ).toEqual({ applied: false, recall: blendJetRaw });

      // Missing override -> no-op.
      expect(applyNoRemedyOverride(blendJetRaw, undefined)).toEqual({
        applied: false,
        recall: blendJetRaw,
      });

      // Override lacking No Remedy Available -> no-op.
      expect(
        applyNoRemedyOverride(blendJetRaw, {
          ...blendJetOverride,
          remedyOptions: ['Dispose'],
        }),
      ).toEqual({ applied: false, recall: blendJetRaw });
    });
  });
});

describe('CpscListingService', () => {
  let ctx: ReturnType<typeof createMockContext>;
  let mockSearch: ReturnType<typeof vi.fn>;
  let recallService: CpscRecallService;
  let service: CpscListingService;
  const mockFetch = vi.fn();

  beforeEach(() => {
    ctx = createMockContext();
    mockSearch = vi.fn().mockResolvedValue(makeFixtureApiRecalls());
    recallService = {
      search: mockSearch,
      getByNumber: vi.fn(),
      getRecent: vi.fn(),
    } as unknown as CpscRecallService;
    service = new CpscListingService({ recallService });
    mockFetch.mockReset();
    mockFetch.mockRejectedValue(new Error('unmocked fetch'));
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(async () => {
    await service.shutdown();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe('fixture-backed missing recalls diff', () => {
    it('applies every exclusion rule on recalls-listing-sample.csv and populates warning-links from the same 200 body', async () => {
      mockFetch.mockImplementation((url: string) => {
        if (url === RECALLS_LISTING_URL) {
          return Promise.resolve(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED));
        }
        if (url === WARNINGS_LISTING_URL) {
          return Promise.resolve(csvResponse(warningsFixtureCsv, WARNINGS_LAST_MODIFIED));
        }
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });

      const result = await service.getMissingRecallsForList(ctx);

      expect(result.degradedReason).toBeUndefined();
      expect(result.listingDate).toBe('2026-12-21');
      expect(mockSearch).toHaveBeenCalledTimes(1);
      expect(mockSearch).toHaveBeenCalledWith(
        { RecallDateStart: '1970-01-01' },
        expect.any(Object),
      );

      // Kept: 26760, 26418, 26282, 25466 (Δ=336d vs 25011), 16039 (FY 2016).
      // Dropped: 26792 & 26595 (in API), 25016 (Δ=0d title), 00194 (Δ=-1d title), 22048 (excluded),
      // 11315 (empty prod+desc), 00061 & 99163 (lettered API family), 16- 255 & 76-068S (invalid).
      expect(result.recalls.map((r) => r.recallNumber)).toEqual([
        '26760',
        '26418',
        '26282',
        '25466',
        '16039',
      ]);

      const weber = result.recalls.find((r) => r.recallNumber === '26282')!;
      expect(weber).toMatchObject({
        recallNumber: '26282',
        recallDate: '2026-02-26',
        remedyOptions: ['Replace'],
        manufacturerCountries: ['China and Cambodia'],
        cpscUrlCorrected:
          'https://www.cpsc.gov/Recalls/2026/Weber-Recalls-Over-3-2-Million-Metal-Wire-Bristle-Grill-Brushes-Due-to-Ingestion-Hazard',
        sourceNote:
          'Sourced from CPSC recall listing (updated 2026-12-21); absent from the primary CPSC recall feed. Use cpsc_url_corrected or look up the recall number on cpsc.gov to verify.',
      });
      expect(weber.products).toEqual([
        {
          CategoryID: '',
          Description: '',
          Model: '',
          Name: 'Metal Wire Bristle Grill Brushes',
          NumberOfUnits: 'About 3.2 million',
          Type: '',
        },
      ]);
      expect(weber.description).not.toContain('&nbsp;');

      const shein = result.recalls.find((r) => r.recallNumber === '26760')!;
      // Drupal truncated fragment without '<' stays intact per normalizeText contract.
      expect(shein.hazards[0]).toContain('lang="EN-US">mandatory standard for magnets');

      const homeDepot = result.recalls.find((r) => r.recallNumber === '16039')!;
      expect(homeDepot.remedyOptions).toEqual(['Repair', 'Refund', 'Replace']);
      expect(homeDepot.cpscUrlCorrected).toBe(
        'https://www.cpsc.gov/Recalls/2016/Recalled-Products-Sold-by-Home-Depot-After-Recalls-Were-Announced',
      );

      // Follow-up getWarnings({ includeCrossLinks: true }) reuses the warning-links cached above (only fetches warnings CSV!).
      const warnings = await service.getWarnings(ctx, { includeCrossLinks: true });
      const fetchedUrls = mockFetch.mock.calls.map(([u]) => String(u));
      expect(fetchedUrls).toEqual([RECALLS_LISTING_URL, WARNINGS_LISTING_URL]);
      expect(warnings.warnings.find((w) => w.warningNumber === '25327')?.supersededByRecall).toBe(
        '26792',
      );
    });

    it('handles duplicate surviving CSV rows (first wins), Consumer Action fallback, Custom Field folding without duplicates, comma countries, and desc-only recalls', async () => {
      const syntheticCsv = [
        '\uFEFF"Recall Number","Product Safety Warning Number","Date","Recall Heading","Name of product","Description","Hazard Description","Consumer Action","Remedy Type","Units","Incidents","Remedy","Sold At","Importers","Manufacturers","Distributors","Manufactured In","Custom Label","Custom Field"',
        // First surviving duplicate row with Seller Custom Field + Consumer Action fallback + comma country
        '"26-901","","March 1, 2026","First Surviving Title","Widget A","Desc A","Shock","Stop using via Consumer Action","Refund, UnknownType, Repair","500","None","","Amazon.com","Imp A","Mfg A","Dist A","Wichita, Kansas","Seller:","ThirdParty Seller"',
        // Second duplicate row for same recall number — must be ignored
        '"26-901","","March 1, 2026","Second Duplicate Title","Widget B","Desc B","Burn","","Replace","","","","Other Store","","","","","",""',
        // Custom Field Manufacturer folded without duplicating identical Sold At / Manufacturers text
        '"26-902","","March 2, 2026","Custom Mfg Title","","Desc only without product name","Fire","","Dispose","","","","Same Store","","Same Mfg","","Shenzhen, China","Manufacturer:","New Custom Mfg"',
        // Custom Field Seller identical to Sold At — must NOT duplicate
        '"26-903","","March 3, 2026","Dedup Seller Title","Widget C","","Fire","","","","","","Exact Store","","","","","Retailer:","Exact Store"',
      ].join('\n');

      mockSearch.mockResolvedValueOnce([]);
      mockFetch.mockResolvedValueOnce(csvResponse(syntheticCsv)); // No Last-Modified header

      const result = await service.getMissingRecallsForList(ctx);

      expect(result.listingDate).toBeUndefined();
      expect(result.recalls.map((r) => r.recallNumber)).toEqual(['26903', '26902', '26901']);

      const r901 = result.recalls.find((r) => r.recallNumber === '26901')!;
      expect(r901.title).toBe('First Surviving Title');
      expect(r901.remedySummary).toBe('Stop using via Consumer Action');
      expect(r901.remedyOptions).toEqual(['Refund', 'Repair']);
      expect(r901.retailers).toEqual(['Amazon.com', 'ThirdParty Seller']);
      expect(r901.manufacturerCountries).toEqual(['Wichita, Kansas']);
      expect(r901.sourceNote).toBe(
        'Sourced from CPSC recall listing; absent from the primary CPSC recall feed. Use cpsc_url_corrected or look up the recall number on cpsc.gov to verify.',
      );

      const r902 = result.recalls.find((r) => r.recallNumber === '26902')!;
      expect(r902.products).toEqual([]);
      expect(r902.description).toBe('Desc only without product name');
      expect(r902.manufacturers).toEqual(['Same Mfg', 'New Custom Mfg']);
      expect(r902.manufacturerCountries).toEqual(['Shenzhen, China']);

      const r903 = result.recalls.find((r) => r.recallNumber === '26903')!;
      expect(r903.description).toBeNull();
      expect(r903.retailers).toEqual(['Exact Store']);
    });
  });

  describe('fixture-backed warnings and cross-links', () => {
    it('parses warnings-listing-sample.csv, sorts newest-first, folds Custom Field, preserves commas, attaches cross-links, and makes 0 Recall API calls', async () => {
      mockFetch.mockImplementation((url: string) => {
        if (url === WARNINGS_LISTING_URL) {
          return Promise.resolve(csvResponse(warningsFixtureCsv, WARNINGS_LAST_MODIFIED));
        }
        if (url === RECALLS_LISTING_URL) {
          return Promise.resolve(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED));
        }
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });

      const result = await service.getWarnings(ctx, { includeCrossLinks: true });

      expect(mockSearch).not.toHaveBeenCalled();
      expect(result.crossLinksUnavailable).toBe(false);
      expect(result.listingDate).toBe('2026-12-21');
      expect(result.warnings).toHaveLength(14);

      // Sorted newest-first: date desc, warningNumber desc, title asc (27057 before 27048 on 2026-10-29).
      expect(result.warnings.map((w) => w.warningNumber ?? '(none)')).toEqual([
        '27155',
        '27119',
        '27057',
        '27048',
        '27033',
        '26772',
        '26706',
        '26680',
        '26547',
        '25327',
        '(none)',
        '18033',
        '97041',
        '77098',
      ]);

      const atvs = result.warnings.find((w) => w.warningNumber === '27155')!;
      expect(atvs.warningDate).toBe('2026-12-17');
      expect(atvs.products[0]?.NumberOfUnits).toBe('');
      expect(atvs.description).not.toContain('&nbsp;');
      expect(atvs.cpscUrlCorrected).toBe(
        'https://www.cpsc.gov/Warnings/2027/CPSC-Warns-Consumers-to-Stop-Using-OurFunToys-Youth-All-Terrain-Vehicles-ATVs-Immediately-Due-to-Risk-of-Serious-Injury-or-Death-from-Crash-and-Laceration-Hazards-Violate-Mandatory-Standard-for-ATVs',
      );

      const newdery = result.warnings.find((w) => w.warningNumber === '25327')!;
      expect(newdery.supersededByRecall).toBe('26792');

      const mueller = result.warnings.find((w) => w.warningNumber === undefined)!;
      expect(mueller.warningDate).toBe('2020-05-28');
      expect(mueller.title).toContain('Mueller Austria');
      expect(mueller.cpscUrlCorrected).toBe(
        'https://www.cpsc.gov/Warnings/2020/Consumer-Alert-CPSC-and-Mueller-Austria-Warn-Consumers-to-Stop-Using-Select-Versions-of-Onion-Chopper-Pro-to-Avoid-Injury',
      );

      const khAlert = result.warnings.find((w) => w.warningNumber === '26706')!;
      expect(khAlert.manufacturers).toEqual([
        'Shenzhen Kanghua Shengshi Industrial Co., LTD dba KH Alert of China',
      ]);

      const fanerui = result.warnings.find((w) => w.warningNumber === '26772')!;
      expect(fanerui.retailers).toHaveLength(2);
      expect(fanerui.retailers[0]).toContain('Walmart.com');
      expect(fanerui.retailers[1]).toContain('Fanerui');

      const hairDryer = result.warnings.find((w) => w.warningNumber === '26680')!;
      expect(hairDryer.description).toContain('6931215105713');
      expect(hairDryer.retailers).toEqual(['DEISNGB']);

      const hoverboard = result.warnings.find((w) => w.warningNumber === '18033')!;
      expect(hoverboard.manufacturerCountries).toEqual(['Shenzhen, China']);

      const zipper = result.warnings.find((w) => w.warningNumber === '77098')!;
      expect(zipper.manufacturerCountries).toEqual(['Wichita, Kansas']);

      const noAction = result.warnings.find((w) => w.warningNumber === '27033')!;
      expect(noAction.consumerAction).toBe('');

      // Calling with includeCrossLinks: false keeps cached snapshot clean (no supersededByRecall).
      const withoutLinks = await service.getWarnings(ctx, { includeCrossLinks: false });
      expect(
        withoutLinks.warnings.find((w) => w.warningNumber === '25327')?.supersededByRecall,
      ).toBeUndefined();
    });

    it('degrades cross-links cleanly when recalls listing fails while throwing on warnings listing failure', async () => {
      mockFetch.mockImplementation((url: string) => {
        if (url === WARNINGS_LISTING_URL) {
          return Promise.resolve(csvResponse(warningsFixtureCsv, WARNINGS_LAST_MODIFIED));
        }
        return Promise.resolve(new Response('not found', { status: 404 }));
      });

      const degraded = await service.getWarnings(ctx, { includeCrossLinks: true });
      expect(degraded.warnings).toHaveLength(14);
      expect(degraded.crossLinksUnavailable).toBe(true);
      expect(
        degraded.warnings.find((w) => w.warningNumber === '25327')?.supersededByRecall,
      ).toBeUndefined();

      // Fresh service where warnings listing itself fails -> MUST throw.
      const failingService = new CpscListingService({ recallService });
      mockFetch.mockReset();
      mockFetch.mockResolvedValue(new Response('forbidden', { status: 403 }));
      await expect(failingService.getWarnings(ctx)).rejects.toBeInstanceOf(McpError);
      await failingService.shutdown();

      // Caller abort while cross-links are still pending MUST rethrow (never degrade).
      const abortService = new CpscListingService({ recallService });
      let resolveLinks!: (res: Response) => void;
      mockFetch.mockReset();
      mockFetch.mockImplementation((url: string) => {
        if (url === WARNINGS_LISTING_URL) {
          return Promise.resolve(csvResponse(warningsFixtureCsv, WARNINGS_LAST_MODIFIED));
        }
        return new Promise<Response>((resolve) => {
          resolveLinks = resolve;
        });
      });
      const callerAbort = new AbortController();
      const pendingWarnings = abortService.getWarnings(
        createMockContext({ signal: callerAbort.signal }),
        { includeCrossLinks: true },
      );
      const abortReason = new DOMException('Caller aborted warnings', 'AbortError');
      callerAbort.abort(abortReason);
      await expect(pendingWarnings).rejects.toBe(abortReason);
      resolveLinks(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED));
      await abortService.shutdown();
    });

    it('supports lookupWarningByNumber with hyphenated/compact numbers and skips fetches on invalid numbers', async () => {
      const invalid = await service.lookupWarningByNumber('99003a', ctx);
      expect(invalid).toEqual({ warning: null, crossLinksUnavailable: false });
      expect(mockFetch).not.toHaveBeenCalled();

      mockFetch.mockImplementation((url: string) => {
        if (url === WARNINGS_LISTING_URL) {
          return Promise.resolve(csvResponse(warningsFixtureCsv, WARNINGS_LAST_MODIFIED));
        }
        return Promise.resolve(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED));
      });

      const found = await service.lookupWarningByNumber(' 25-327 ', ctx);
      expect(found.warning?.warningNumber).toBe('25327');
      expect(found.warning?.supersededByRecall).toBe('26792');
      expect(found.listingDate).toBe('2026-12-21');

      const missing = await service.lookupWarningByNumber('99999', ctx);
      expect(missing.warning).toBeNull();
    });
  });

  describe('If-Modified-Since 304 revalidation and stale-while-revalidate', () => {
    it('reuses cached missing recalls on 304 with ZERO Recall API calls after 24 h TTL', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));

      mockFetch.mockResolvedValueOnce(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED));
      const initial = await service.getMissingRecallsForList(ctx);
      expect(initial.recalls).toHaveLength(5);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockSearch).toHaveBeenCalledTimes(1);

      // Still fresh before 24 h: 0 new requests.
      await vi.advanceTimersByTimeAsync(FRESHNESS_TTL_MS - 1);
      const warm = await service.getMissingRecallsForList(ctx);
      expect(warm.recalls).toBe(initial.recalls);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Stale at 24 h: returns stale immediately AND kicks off background If-Modified-Since -> 304.
      mockFetch.mockResolvedValueOnce(notModifiedResponse(RECALLS_LAST_MODIFIED));
      await vi.advanceTimersByTimeAsync(1);
      const staleReturn = await service.getMissingRecallsForList(ctx);
      expect(staleReturn.recalls).toBe(initial.recalls);

      // Flush background 304 revalidation.
      await vi.advanceTimersByTimeAsync(0);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(getHeader(mockFetch.mock.calls[1]?.[1], 'If-Modified-Since')).toBe(
        RECALLS_LAST_MODIFIED,
      );
      // Critical invariant: 304 MUST NOT re-fetch the 28 MB Recall API.
      expect(mockSearch).toHaveBeenCalledTimes(1);

      // Fresh again after 304 bumped refreshedAt: next call makes 0 fetches.
      const after304 = await service.getMissingRecallsForList(ctx);
      expect(after304.recalls).toBe(initial.recalls);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('revalidates stale warnings and warning-links via If-Modified-Since HTTP 304 on getWarnings', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));

      mockFetch.mockImplementation((url: string, init?: RequestInit) => {
        const ims = getHeader(init, 'If-Modified-Since');
        if (url === WARNINGS_LISTING_URL) {
          return Promise.resolve(
            ims === WARNINGS_LAST_MODIFIED
              ? notModifiedResponse(WARNINGS_LAST_MODIFIED)
              : csvResponse(warningsFixtureCsv, WARNINGS_LAST_MODIFIED),
          );
        }
        return Promise.resolve(
          ims === RECALLS_LAST_MODIFIED
            ? notModifiedResponse(RECALLS_LAST_MODIFIED)
            : csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED),
        );
      });

      const first = await service.getWarnings(ctx, { includeCrossLinks: true });
      expect(first.warnings).toHaveLength(14);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(FRESHNESS_TTL_MS);
      const second = await service.getWarnings(ctx, { includeCrossLinks: true });
      expect(second.warnings).toHaveLength(14);
      expect(second.warnings.find((w) => w.warningNumber === '25327')?.supersededByRecall).toBe(
        '26792',
      );
      expect(mockFetch).toHaveBeenCalledTimes(4);
      expect(getHeader(mockFetch.mock.calls[2]?.[1], 'If-Modified-Since')).toBe(
        WARNINGS_LAST_MODIFIED,
      );
      expect(getHeader(mockFetch.mock.calls[3]?.[1], 'If-Modified-Since')).toBe(
        RECALLS_LAST_MODIFIED,
      );
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('revalidates getWarningsForRecallCount via stale-while-revalidate without touching recalls CSV or Recall API', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));

      mockFetch
        .mockResolvedValueOnce(csvResponse(warningsFixtureCsv, WARNINGS_LAST_MODIFIED))
        .mockResolvedValueOnce(notModifiedResponse(WARNINGS_LAST_MODIFIED));

      const first = await service.getWarningsForRecallCount(ctx);
      expect(first.unavailable).toBe(false);
      expect(first.warnings).toHaveLength(14);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(String(mockFetch.mock.calls[0]?.[0])).toBe(WARNINGS_LISTING_URL);

      await vi.advanceTimersByTimeAsync(FRESHNESS_TTL_MS);
      const stale = await service.getWarningsForRecallCount(ctx);
      expect(stale.unavailable).toBe(false);
      expect(stale.warnings).toHaveLength(14);

      await vi.advanceTimersByTimeAsync(0);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(String(mockFetch.mock.calls[1]?.[0])).toBe(WARNINGS_LISTING_URL);
      expect(getHeader(mockFetch.mock.calls[1]?.[1], 'If-Modified-Since')).toBe(
        WARNINGS_LAST_MODIFIED,
      );
      expect(mockSearch).not.toHaveBeenCalled();
    });
  });

  describe('cold wait ceiling, degradation, and caller abort isolation', () => {
    it('degrades getMissingRecallsForList to loading after 5 s while keeping shared load alive for next caller', async () => {
      vi.useFakeTimers();
      let resolveCsv!: (res: Response) => void;
      mockFetch.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveCsv = resolve;
          }),
      );

      const coldPromise = service.getMissingRecallsForList(ctx);
      await vi.advanceTimersByTimeAsync(COLD_DIFF_WAIT_MS);
      const degraded = await coldPromise;

      expect(degraded.recalls).toEqual([]);
      expect(degraded.degradedReason).toBe('loading');
      expect(degraded.degradedDetail).toContain('still loading');

      // Shared background load finishes and warms the cache.
      resolveCsv(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED));
      await vi.advanceTimersByTimeAsync(0);

      const warm = await service.getMissingRecallsForList(ctx);
      expect(warm.degradedReason).toBeUndefined();
      expect(warm.recalls).toHaveLength(5);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('degrades getMissingRecallsForList to unavailable on upstream error', async () => {
      mockFetch.mockResolvedValueOnce(new Response('not found', { status: 404 }));
      const result = await service.getMissingRecallsForList(ctx);
      expect(result.recalls).toEqual([]);
      expect(result.degradedReason).toBe('unavailable');
      expect(result.degradedDetail).toBeTruthy();
    });

    it('rethrows caller abort on getMissingRecallsForList without cancelling shared load for Caller B', async () => {
      let resolveCsv!: (res: Response) => void;
      let loadSignal: AbortSignal | undefined;
      mockFetch.mockImplementationOnce((_url: string, init?: RequestInit) => {
        loadSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveCsv = resolve;
        });
      });

      const controllerA = new AbortController();
      const controllerB = new AbortController();
      const promiseA = service.getMissingRecallsForList(
        createMockContext({ signal: controllerA.signal }),
      );
      const promiseB = service.getMissingRecallsForList(
        createMockContext({ signal: controllerB.signal }),
      );

      const abortReason = new DOMException('Caller A cancelled', 'AbortError');
      controllerA.abort(abortReason);
      await expect(promiseA).rejects.toBe(abortReason);
      expect(loadSignal?.aborted).toBe(false);

      resolveCsv(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED));
      const resultB = await promiseB;
      expect(resultB.recalls).toHaveLength(5);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('degrades getWarningsForRecallCount on cold timeout/error and always rethrows caller abort', async () => {
      vi.useFakeTimers();

      // Pre-aborted signal throws immediately with 0 fetches.
      const preAborted = new AbortController();
      preAborted.abort(new DOMException('Pre-aborted', 'AbortError'));
      await expect(
        service.getWarningsForRecallCount(createMockContext({ signal: preAborted.signal })),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(mockFetch).not.toHaveBeenCalled();

      // Cold timeout degrades cleanly.
      let resolveWarnings!: (res: Response) => void;
      mockFetch.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveWarnings = resolve;
          }),
      );
      const pending = service.getWarningsForRecallCount(ctx);
      await vi.advanceTimersByTimeAsync(COLD_WARNINGS_WAIT_MS);
      const timedOut = await pending;
      expect(timedOut).toMatchObject({ warnings: [], unavailable: true });

      // Caller abort while waiting on same in-flight load rethrows!
      const callerController = new AbortController();
      const abortingCall = service.getWarningsForRecallCount(
        createMockContext({ signal: callerController.signal }),
      );
      const reason = new DOMException('Cancelled by caller', 'AbortError');
      callerController.abort(reason);
      await expect(abortingCall).rejects.toBe(reason);

      resolveWarnings(csvResponse(warningsFixtureCsv, WARNINGS_LAST_MODIFIED));
      await vi.advanceTimersByTimeAsync(0);

      // Cold error degrades cleanly on a fresh instance.
      const errService = new CpscListingService({ recallService });
      mockFetch.mockResolvedValueOnce(new Response('not found', { status: 404 }));
      const errored = await errService.getWarningsForRecallCount(ctx);
      expect(errored).toMatchObject({ warnings: [], unavailable: true });
      await errService.shutdown();
    });
  });

  describe('lookupMissingRecall (cold targeted ±30d vs warm/stale)', () => {
    it('returns static joint-announcement aliases synchronously and rejects invalid numbers with 0 upstream requests', async () => {
      expect(JOINT_ANNOUNCEMENT_RECALLS.get('22048')).toEqual(['22045', '22046', '22047']);
      expect(await service.lookupListingRecall('22-048', ctx)).toEqual({
        kind: 'alias_multiple',
        canonicalNumbers: ['22045', '22046', '22047'],
      });
      expect(await service.lookupListingRecall('22048', ctx)).toEqual({
        kind: 'alias_multiple',
        canonicalNumbers: ['22045', '22046', '22047'],
      });
      expect(await service.lookupListingRecall('not-a-number', ctx)).toEqual({ kind: 'none' });
      expect(await service.lookupMissingRecall('22-048', ctx)).toBeNull();
      expect(await service.lookupMissingRecall('22048', ctx)).toBeNull();
      expect(await service.lookupMissingRecall('not-a-number', ctx)).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('resolves cold missing recall 26-282 via CSV + ONE targeted ±30-day API query (not 1970-01-01)', async () => {
      mockFetch.mockResolvedValueOnce(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED));
      mockSearch.mockResolvedValueOnce([]);

      const found = await service.lookupMissingRecall('26-282', ctx);

      expect(found?.recallNumber).toBe('26282');
      expect(found?.products[0]?.Name).toBe('Metal Wire Bristle Grill Brushes');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockSearch).toHaveBeenCalledTimes(1);
      expect(mockSearch).toHaveBeenCalledWith(
        { RecallDateStart: '2026-01-27', RecallDateEnd: '2026-03-28' },
        ctx,
      );
    });

    it('rejects cold duplicate 25-016 and lettered-family base 00-061 via targeted ±30-day API check', async () => {
      mockFetch.mockImplementation(() =>
        Promise.resolve(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED)),
      );
      mockSearch
        .mockResolvedValueOnce([
          makeRawRecall({
            RecallNumber: '25010',
            RecallDate: '2024-10-10T00:00:00',
            Title:
              'NPW Group Recalls Halloween Projector Flashlights Due to Fire and Burn Hazards; Sold Exclusively at Target',
          }),
        ])
        .mockResolvedValueOnce([
          makeRawRecall({
            RecallNumber: '00061a',
            RecallDate: '2000-02-03T00:00:00',
            Title: 'Other Toy Chest Title',
          }),
        ]);

      expect(await service.lookupMissingRecall('25-016', ctx)).toBeNull();
      expect(mockSearch).toHaveBeenNthCalledWith(
        1,
        { RecallDateStart: '2024-09-10', RecallDateEnd: '2024-11-09' },
        ctx,
      );

      expect(await service.lookupMissingRecall('00-061', ctx)).toBeNull();
      expect(mockSearch).toHaveBeenNthCalledWith(
        2,
        { RecallDateStart: '2000-01-04', RecallDateEnd: '2000-03-04' },
        ctx,
      );
    });

    it('returns null with 0 Recall API calls for cold empty-row 11-315 and absent numbers, and throws on CSV/API failures', async () => {
      mockFetch.mockResolvedValueOnce(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED));
      expect(await service.lookupMissingRecall('11-315', ctx)).toBeNull();
      expect(mockSearch).not.toHaveBeenCalled();

      // CSV failure must throw (never falsely report not_found).
      mockFetch.mockResolvedValueOnce(new Response('not found', { status: 404 }));
      await expect(service.lookupMissingRecall('26-282', ctx)).rejects.toBeInstanceOf(McpError);

      // Targeted API failure must throw.
      mockFetch.mockResolvedValueOnce(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED));
      mockSearch.mockRejectedValueOnce(new Error('API down'));
      await expect(service.lookupMissingRecall('26-282', ctx)).rejects.toThrow(/API down/);

      // Caller abort during cold lookup must rethrow.
      const abortController = new AbortController();
      abortController.abort(new DOMException('Lookup cancelled', 'AbortError'));
      await expect(
        service.lookupMissingRecall(
          '26-282',
          createMockContext({ signal: abortController.signal }),
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('uses fresh cache with 0 requests, returns stale hit immediately, and awaits revalidation on stale miss', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));

      mockFetch.mockResolvedValueOnce(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED));
      await service.getMissingRecallsForList(ctx);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Fresh hit & fresh miss -> 0 upstream requests.
      expect((await service.lookupMissingRecall('26282', ctx))?.recallNumber).toBe('26282');
      expect(await service.lookupMissingRecall('99999', ctx)).toBeNull();
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Stale hit -> returns cached hit immediately and revalidates in background via 304.
      await vi.advanceTimersByTimeAsync(FRESHNESS_TTL_MS);
      mockFetch.mockResolvedValueOnce(notModifiedResponse(RECALLS_LAST_MODIFIED));
      const staleHit = await service.lookupMissingRecall('26-282', ctx);
      expect(staleHit?.recallNumber).toBe('26282');
      await vi.advanceTimersByTimeAsync(0);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // Stale miss -> awaits revalidation (304 -> still null; error -> throws).
      await vi.advanceTimersByTimeAsync(FRESHNESS_TTL_MS);
      mockFetch.mockResolvedValueOnce(notModifiedResponse(RECALLS_LAST_MODIFIED));
      expect(await service.lookupMissingRecall('99999', ctx)).toBeNull();
      expect(mockFetch).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(FRESHNESS_TTL_MS);
      mockFetch.mockResolvedValueOnce(new Response('not found', { status: 404 }));
      await expect(service.lookupMissingRecall('99999', ctx)).rejects.toBeInstanceOf(McpError);
    });

    it('resolves cold 1-to-1 aliases reusing the ±30d RawRecall, handles >1 dynamic aliases, and keeps 25-466 unaliased', async () => {
      const api25010 = makeRawRecall({
        RecallNumber: '25010',
        RecallDate: '2024-10-10T00:00:00',
        Title:
          'NPW Group Recalls Halloween Projector Flashlights Due to Fire and Burn Hazards; Sold Exclusively at Target',
      });
      const api00061b = makeRawRecall({
        RecallNumber: '00061b',
        RecallDate: '2000-02-03T00:00:00',
        Title: "Ladies' Robes Recalled by HANRO USA",
      });
      const api25011 = makeRawRecall({
        RecallNumber: '25011',
        RecallDate: '2024-10-17T00:00:00',
        Title:
          'Anker Power Banks Recalled Due to Fire and Burn Hazards; Manufactured by Anker Innovations',
      });

      mockFetch.mockImplementation(() =>
        Promise.resolve(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED)),
      );
      mockSearch
        .mockResolvedValueOnce([api25010])
        .mockResolvedValueOnce([api00061b])
        .mockResolvedValueOnce([api25011]);

      // Cold 1-to-1 alias 25-016 -> 25010 reuses RawRecall with 1 CSV + 1 targeted API query.
      const res25016 = await service.lookupListingRecall('25-016', ctx);
      expect(res25016).toEqual({
        kind: 'alias_single',
        canonicalNumber: '25010',
        title: api25010.Title,
        rawRecall: api25010,
      });

      // Cold 1-to-1 alias 00-194 -> 00061b (+1 day).
      const res00194 = await service.lookupListingRecall('00-194', ctx);
      expect(res00194).toEqual({
        kind: 'alias_single',
        canonicalNumber: '00061b',
        title: api00061b.Title,
        rawRecall: api00061b,
      });

      // 25-466 (2025-09-18) vs 25011 (2024-10-17, 336 days apart) MUST stay a missing recall, never aliased.
      const res25466 = await service.lookupListingRecall('25-466', ctx);
      expect(res25466.kind).toBe('missing');
      if (res25466.kind === 'missing') {
        expect(res25466.recall.recallNumber).toBe('25466');
      }

      // Dynamic 1-to-many alias (>1 distinct API recalls matching normalized title within ±30d) -> alias_multiple sorted.
      mockSearch.mockResolvedValueOnce([
        makeRawRecall({
          RecallNumber: '25012',
          RecallDate: '2024-10-12T00:00:00',
          Title: api25010.Title,
        }),
        api25010,
      ]);
      const multi = await service.lookupListingRecall('25-016', ctx);
      expect(multi).toEqual({
        kind: 'alias_multiple',
        canonicalNumbers: ['25010', '25012'],
      });

      // Lettered-family base (00-061) and exact API number (26-792) return kind: 'none', never aliased.
      mockSearch
        .mockResolvedValueOnce([
          makeRawRecall({
            RecallNumber: '00061a',
            RecallDate: '2000-02-03T00:00:00',
            Title: 'Toy Chests Recalled by Thornwood Furniture',
          }),
        ])
        .mockResolvedValueOnce([
          makeRawRecall({
            RecallNumber: '26792',
            RecallDate: '2026-09-24T00:00:00',
            Title:
              'NEWDERY Power Banks Recalled Due to Fire and Burn Hazards; Risk of Serious Injury; Sold on Amazon',
          }),
        ]);
      expect(await service.lookupListingRecall('00-061', ctx)).toEqual({ kind: 'none' });
      expect(await service.lookupListingRecall('26-792', ctx)).toEqual({ kind: 'none' });

      // Exact ±30-day boundaries alias (including 00-193 -> 00013a), while +31d stays missing.
      const boundaryCsv = [
        '"Recall Number","Product Safety Warning Number","Date","Recall Heading","Name of product","Description","Hazard Description","Consumer Action","Remedy Type","Units","Incidents","Remedy","Sold At","Importers","Manufacturers","Distributors","Manufactured In","Custom Label","Custom Field"',
        '"00-193","","November 3, 1999","CPSC, Fairlong International Recall Extension Cords","Extension Cords","Desc","Shock","","Refund","100","None","Return for refund.","","","","","","",""',
        '"25-901","","October 10, 2024","Boundary Recall Title","Widget","Desc","Fire","","Refund","100","None","Return for refund.","","","","","","",""',
      ].join('\n');
      const boundaryService = new CpscListingService({ recallService });
      mockFetch.mockImplementation(() =>
        Promise.resolve(csvResponse(boundaryCsv, RECALLS_LAST_MODIFIED)),
      );
      const api00013a = makeRawRecall({
        RecallNumber: '00013a',
        RecallDate: '1999-11-04T00:00:00',
        Title: 'CPSC, Fairlong International Recall Extension Cords',
      });
      const apiBoundaryPlus30 = makeRawRecall({
        RecallNumber: '25910',
        RecallDate: '2024-11-09T00:00:00',
        Title: 'Boundary Recall Title',
      });
      const apiBoundaryMinus30 = makeRawRecall({
        RecallNumber: '25909',
        RecallDate: '2024-09-10T00:00:00',
        Title: 'Boundary Recall Title',
      });
      const apiBoundaryPlus31 = makeRawRecall({
        RecallNumber: '25911',
        RecallDate: '2024-11-10T00:00:00',
        Title: 'Boundary Recall Title',
      });
      mockSearch
        .mockResolvedValueOnce([api00013a])
        .mockResolvedValueOnce([apiBoundaryPlus30])
        .mockResolvedValueOnce([apiBoundaryMinus30])
        .mockResolvedValueOnce([apiBoundaryPlus31]);

      expect(await boundaryService.lookupListingRecall('00-193', ctx)).toEqual({
        kind: 'alias_single',
        canonicalNumber: '00013a',
        title: api00013a.Title,
        rawRecall: api00013a,
      });
      expect(await boundaryService.lookupListingRecall('25-901', ctx)).toEqual({
        kind: 'alias_single',
        canonicalNumber: '25910',
        title: apiBoundaryPlus30.Title,
        rawRecall: apiBoundaryPlus30,
      });
      expect(await boundaryService.lookupListingRecall('25-901', ctx)).toEqual({
        kind: 'alias_single',
        canonicalNumber: '25909',
        title: apiBoundaryMinus30.Title,
        rawRecall: apiBoundaryMinus30,
      });
      const pastWindow = await boundaryService.lookupListingRecall('25-901', ctx);
      expect(pastWindow.kind).toBe('missing');
      await boundaryService.shutdown();
    });

    it('resolves warm and stale alternateNumbers from missing-recalls without blocking or breaking list deduplication', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));

      mockFetch.mockResolvedValueOnce(csvResponse(recallsFixtureCsv, RECALLS_LAST_MODIFIED));
      const listResult = await service.getMissingRecallsForList(ctx);
      expect(listResult.recalls.map((r) => r.recallNumber)).toEqual([
        '26760',
        '26418',
        '26282',
        '25466',
        '16039',
      ]);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Fresh warm cache hits: 0 upstream requests.
      expect(await service.lookupListingRecall('25-016', ctx)).toEqual({
        kind: 'alias_single',
        canonicalNumber: '25010',
        title:
          'NPW Group Recalls Halloween Projector Flashlights Due to Fire and Burn Hazards; Sold Exclusively at Target',
      });
      expect(await service.lookupListingRecall('00-194', ctx)).toEqual({
        kind: 'alias_single',
        canonicalNumber: '00061b',
        title: "Ladies' Robes Recalled by HANRO USA",
      });
      expect((await service.lookupListingRecall('25-466', ctx)).kind).toBe('missing');
      expect(await service.lookupListingRecall('00-061', ctx)).toEqual({ kind: 'none' });
      expect(await service.lookupListingRecall('26-792', ctx)).toEqual({ kind: 'none' });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockSearch).toHaveBeenCalledTimes(1);

      // Stale hit on alias_single returns immediately and triggers background 304 revalidation.
      await vi.advanceTimersByTimeAsync(FRESHNESS_TTL_MS);
      mockFetch.mockResolvedValueOnce(notModifiedResponse(RECALLS_LAST_MODIFIED));
      const staleAlias = await service.lookupListingRecall('25-016', ctx);
      expect(staleAlias).toEqual({
        kind: 'alias_single',
        canonicalNumber: '25010',
        title:
          'NPW Group Recalls Halloween Projector Flashlights Due to Fire and Burn Hazards; Sold Exclusively at Target',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockSearch).toHaveBeenCalledTimes(1);
    });
  });

  describe('withdrawn remedies (No Remedy Available overrides)', () => {
    const overridesCsv = [
      '"Recall Number","Product Safety Warning Number","Date","Recall Heading","Name of product","Description","Hazard Description","Consumer Action","Remedy Type","Units","Incidents","Remedy","Sold At","Importers","Manufacturers","Distributors","Manufactured In","Custom Label","Custom Field"',
      // 24069 BlendJet: date 1 day early (Dec 27 vs Dec 28), Dispose + No Remedy Available
      '"24-069","","December 27, 2023","BlendJet Recalls 4.8 Million BlendJet 2 Portable Blenders Due to Fire and Laceration Hazards","BlendJet 2","Desc","Fire","","Dispose, No Remedy Available","4.8 million","329","The firm is no longer in business and the recall remedy is no longer available. Discard this product. Do not donate or resell.","Costco","","BlendJet","","China","",""',
      // 25157 Triangle Tube: No Remedy Available only
      '"25-157","","February 26, 2025","Triangle Tube Recalls Prestige and Aerco Esteem Gas Boilers Due to Carbon Monoxide (CO) Poisoning Hazard; Two Deaths Reported","Boilers","Desc","CO","","No Remedy Available","60,000","2 deaths","Triangle Tube is no longer in business, and the remedy is no longer available to consumers who have not already registered to receive it.","Distributors","Triangle Tube","Burnsen","","Belgium","",""',
      // 16073 Altar'd State: listing still offers refund while primary already states unavailable
      '"16-073","","January 13, 2016","Altar\'d State Recalls Monogrammed Coffee Mugs Due to Fire Hazard","Mugs","Desc","Fire","","Dispose, No Remedy Available","14,000","1","Consumers should immediately stop using the recalled coffee mugs and contact Altar\'d State for instructions on returning the product for a full refund.","Altar\'d State","Creative Co-Op","","Altar\'d State","China","",""',
      // 15091 Rapala: blank listing remedy text
      '"15-091","","March 5, 2015","Rapala Recalls StrikeMaster Ice Augers Due To Injury Hazard","Ice Augers","Desc","Injury","","No Remedy Available","3,000","None","","Cabela\'s","","Rapala","","United States","",""',
      // 24006: already has No Remedy Available in primary API
      '"24-006","","October 11, 2023","Already Withdrawn Product","Widget","Desc","Hazard","","No Remedy Available","100","None","Firm out of business.","","","","","","",""',
      // 99001: title phrasing mismatch against primary API -> must NOT match
      '"99-001","","January 1, 1999","CPSC, Acme Announce Recall of Lamps","Lamps","Desc","Shock","","No Remedy Available","500","None","Out of business.","","","","","","",""',
      // 26792: non-NRA row with warning link
      '"26-792","25-327","September 24, 2026","NEWDERY Power Banks","Power Banks","Desc","Fire","Old warning action","Refund","21,380","9","Contact NEWDERY for a refund.","","","","","","",""',
    ].join('\n');

    const api24069 = makeRawRecall({
      RecallNumber: '24069',
      RecallDate: '2023-12-28T00:00:00',
      LastPublishDate: '2023-12-28T00:00:00',
      Title:
        'BlendJet Recalls 4.8 Million BlendJet 2 Portable Blenders Due to Fire and Laceration Hazards',
      RemedyOptions: [{ Option: 'Replace' }],
      Remedies: [{ Name: 'Contact BlendJet for a free replacement base.' }],
    });
    const api25157 = makeRawRecall({
      RecallNumber: '25157',
      RecallDate: '2025-02-27T00:00:00',
      LastPublishDate: '2025-02-27T00:00:00',
      Title:
        'Triangle Tube Recalls Prestige and Aerco Esteem Gas Boilers Due to Carbon Monoxide (CO) Poisoning Hazard; Two Deaths Reported',
      RemedyOptions: [{ Option: 'Repair' }],
      Remedies: [{ Name: 'Contact Triangle Tube for a free boiler inspection.' }],
    });
    const api16073 = makeRawRecall({
      RecallNumber: '16073',
      RecallDate: '2016-01-14T00:00:00',
      LastPublishDate: '2016-01-14T00:00:00',
      Title: "Altar'd State Recalls Monogrammed Coffee Mugs Due to Fire Hazard",
      RemedyOptions: [{ Option: 'Dispose' }],
      Remedies: [
        {
          Name: 'The remedy is not available. Destroy and discard this product. The firm does not have the financial resources to fund the recall.',
        },
      ],
    });
    const api15091 = makeRawRecall({
      RecallNumber: '15091',
      RecallDate: '2015-03-06T00:00:00',
      LastPublishDate: '2015-03-06T00:00:00',
      Title: 'Rapala Recalls StrikeMaster Ice Augers Due To Injury Hazard',
      RemedyOptions: [{ Option: 'Refund' }],
      Remedies: [{ Name: 'Return to Rapala for a full refund or $700 credit.' }],
    });
    const api24006 = makeRawRecall({
      RecallNumber: '24006',
      RecallDate: '2023-10-12T00:00:00',
      LastPublishDate: '2023-10-12T00:00:00',
      Title: 'Already Withdrawn Product',
      RemedyOptions: [{ Option: 'No Remedy Available' }],
      Remedies: [{ Name: 'Firm out of business.' }],
    });
    const api99001Mismatch = makeRawRecall({
      RecallNumber: '99001',
      RecallDate: '1999-01-02T00:00:00',
      LastPublishDate: '1999-01-02T00:00:00',
      Title: 'Lamps Recalled by Acme',
      RemedyOptions: [],
    });

    it('skips listing I/O when primary already has No Remedy Available, and loads CSV-only snapshot (0 Recall API calls) with 304 revalidation', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));

      // Primary already carries No Remedy Available -> 0 fetches even when completely cold.
      const skipped = await service.getNoRemedyOverrideForRecall(api24006, ctx);
      expect(skipped).toEqual({ unavailable: false });
      expect(mockFetch).not.toHaveBeenCalled();
      expect(mockSearch).not.toHaveBeenCalled();

      // Cold lookup for 24069 fetches CSV ONLY (0 Recall API calls) and also warms warning-links.
      mockFetch.mockImplementation((url: string, init?: RequestInit) => {
        if (url === RECALLS_LISTING_URL) {
          return Promise.resolve(
            getHeader(init, 'If-Modified-Since') === RECALLS_LAST_MODIFIED
              ? notModifiedResponse(RECALLS_LAST_MODIFIED)
              : csvResponse(overridesCsv, RECALLS_LAST_MODIFIED),
          );
        }
        if (url === WARNINGS_LISTING_URL) {
          return Promise.resolve(csvResponse(warningsFixtureCsv, WARNINGS_LAST_MODIFIED));
        }
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });

      const hit24069 = await service.getNoRemedyOverrideForRecall(api24069, ctx);
      expect(hit24069.unavailable).toBe(false);
      expect(hit24069.override).toEqual({
        recallNumber: '24069',
        normalizedTitle: normalizeNoticeTitleForDedup(api24069.Title),
        remedyOptions: ['Dispose', 'No Remedy Available'],
        remedyText:
          'The firm is no longer in business and the recall remedy is no longer available. Discard this product. Do not donate or resell.',
        listingDate: '2026-12-21',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockSearch).not.toHaveBeenCalled();

      // Warm lookup for 25157, title-mismatched 99001, and getWarnings cross-links reuse cached snapshots.
      const hit25157 = await service.getNoRemedyOverrideForRecall(api25157, ctx);
      expect(hit25157.override?.remedyOptions).toEqual(['No Remedy Available']);
      const missTitle = await service.getNoRemedyOverrideForRecall(api99001Mismatch, ctx);
      expect(missTitle).toEqual({ unavailable: false });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const warnings = await service.getWarnings(ctx, { includeCrossLinks: true });
      expect(warnings.warnings.find((w) => w.warningNumber === '25327')?.supersededByRecall).toBe(
        '26792',
      );
      // Only warnings CSV was fetched; warning-links was already warmed by getNoRemedyOverrideForRecall.
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // Stale hit returns immediately and revalidates in background via If-Modified-Since 304.
      await vi.advanceTimersByTimeAsync(FRESHNESS_TTL_MS);
      const staleHit = await service.getNoRemedyOverrideForRecall(api24069, ctx);
      expect(staleHit.unavailable).toBe(false);
      expect(staleHit.override?.recallNumber).toBe('24069');
      await vi.advanceTimersByTimeAsync(0);
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(getHeader(mockFetch.mock.calls[2]?.[1], 'If-Modified-Since')).toBe(
        RECALLS_LAST_MODIFIED,
      );
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('degrades getNoRemedyOverrideForRecall on cold timeout or CSV failure while always rethrowing caller abort', async () => {
      vi.useFakeTimers();

      // Pre-aborted signal rethrows immediately with 0 fetches.
      const preAborted = new AbortController();
      preAborted.abort(new DOMException('Pre-aborted override', 'AbortError'));
      await expect(
        service.getNoRemedyOverrideForRecall(
          api24069,
          createMockContext({ signal: preAborted.signal }),
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(mockFetch).not.toHaveBeenCalled();

      // Cold timeout degrades cleanly and shared load warms cache for next caller.
      let resolveCsv!: (res: Response) => void;
      mockFetch.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveCsv = resolve;
          }),
      );
      const timedOutPromise = service.getNoRemedyOverrideForRecall(api24069, ctx);
      await vi.advanceTimersByTimeAsync(COLD_DIFF_WAIT_MS);
      expect(await timedOutPromise).toMatchObject({ unavailable: true });

      // Mid-flight caller abort while waiting on same load MUST rethrow!
      const callerAbort = new AbortController();
      const abortingCall = service.getNoRemedyOverrideForRecall(
        api24069,
        createMockContext({ signal: callerAbort.signal }),
      );
      const reason = new DOMException('Caller aborted override wait', 'AbortError');
      callerAbort.abort(reason);
      await expect(abortingCall).rejects.toBe(reason);

      resolveCsv(csvResponse(overridesCsv, RECALLS_LAST_MODIFIED));
      await vi.advanceTimersByTimeAsync(0);

      const warmAfter = await service.getNoRemedyOverrideForRecall(api24069, ctx);
      expect(warmAfter.unavailable).toBe(false);
      expect(warmAfter.override?.recallNumber).toBe('24069');

      // CSV error degrades cleanly on fresh service.
      const errService = new CpscListingService({ recallService });
      mockFetch.mockResolvedValueOnce(new Response('not found', { status: 404 }));
      const errResult = await errService.getNoRemedyOverrideForRecall(api24069, ctx);
      expect(errResult.unavailable).toBe(true);
      expect(errResult.override).toBeUndefined();
      await errService.shutdown();
    });

    it('exposes noRemedyOverrides and overriddenNoRemedyRecalls from getMissingRecallsForList with 0 extra requests and preserves overrides on degraded full diff', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));

      mockFetch.mockResolvedValueOnce(csvResponse(overridesCsv, RECALLS_LAST_MODIFIED));
      mockSearch.mockResolvedValueOnce([
        api24069,
        api25157,
        api16073,
        api15091,
        api24006,
        api99001Mismatch,
      ]);

      const result = await service.getMissingRecallsForList(ctx);
      expect(result.degradedReason).toBeUndefined();
      expect(result.noRemedyOverrides?.size).toBe(6);
      // Only the 4 matching records lacking No Remedy Available in primary API (excludes 24006 and title-mismatched 99001).
      expect(result.overriddenNoRemedyRecalls?.map((r) => r.RecallNumber)).toEqual([
        '24069',
        '25157',
        '16073',
        '15091',
      ]);
      // Stored raw primary records keep original RemedyOptions so applyNoRemedyOverride stays uniform.
      expect(result.overriddenNoRemedyRecalls?.[0]?.RemedyOptions).toEqual([{ Option: 'Replace' }]);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockSearch).toHaveBeenCalledTimes(1);

      // 304 revalidation keeps overriddenNoRemedyRecalls & noRemedyOverrides with 0 Recall API calls.
      await vi.advanceTimersByTimeAsync(FRESHNESS_TTL_MS);
      mockFetch.mockResolvedValueOnce(notModifiedResponse(RECALLS_LAST_MODIFIED));
      const stale = await service.getMissingRecallsForList(ctx);
      expect(stale.overriddenNoRemedyRecalls?.map((r) => r.RecallNumber)).toEqual([
        '24069',
        '25157',
        '16073',
        '15091',
      ]);
      await vi.advanceTimersByTimeAsync(0);
      expect(mockSearch).toHaveBeenCalledTimes(1);

      // Fresh service: when full Recall API diff times out AFTER CSV completed, degraded result still carries noRemedyOverrides!
      const slowApiService = new CpscListingService({ recallService });
      let resolveSlowApi!: (recalls: RawRecall[]) => void;
      mockFetch.mockResolvedValueOnce(csvResponse(overridesCsv, RECALLS_LAST_MODIFIED));
      mockSearch.mockImplementationOnce(
        () =>
          new Promise<RawRecall[]>((resolve) => {
            resolveSlowApi = resolve;
          }),
      );
      const degradedPromise = slowApiService.getMissingRecallsForList(ctx);
      await vi.advanceTimersByTimeAsync(COLD_DIFF_WAIT_MS);
      const degraded = await degradedPromise;
      expect(degraded.degradedReason).toBe('loading');
      expect(degraded.overriddenNoRemedyRecalls).toBeUndefined();
      expect(degraded.noRemedyOverrides?.get('24069')?.remedyOptions).toEqual([
        'Dispose',
        'No Remedy Available',
      ]);
      expect(degraded.listingDate).toBe('2026-12-21');

      resolveSlowApi([api24069]);
      await vi.advanceTimersByTimeAsync(0);
      await slowApiService.shutdown();
    });

    it('warms no-remedy-overrides from getWarnings cross-links and cold lookupListingRecall so follow-up override checks issue 0 CSV fetches', async () => {
      mockFetch.mockImplementation((url: string) => {
        if (url === WARNINGS_LISTING_URL) {
          return Promise.resolve(csvResponse(warningsFixtureCsv, WARNINGS_LAST_MODIFIED));
        }
        if (url === RECALLS_LISTING_URL) {
          return Promise.resolve(csvResponse(overridesCsv, RECALLS_LAST_MODIFIED));
        }
        return Promise.reject(new Error(`unexpected url: ${url}`));
      });

      await service.getWarnings(ctx, { includeCrossLinks: true });
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // getNoRemedyOverrides & getNoRemedyOverrideForRecall reuse the snapshot warmed above (0 fetches).
      const mapResult = await service.getNoRemedyOverrides(ctx);
      expect(mapResult.unavailable).toBe(false);
      expect(mapResult.listingDate).toBe('2026-12-21');
      expect(mapResult.overrides?.get('24069')?.remedyOptions).toEqual([
        'Dispose',
        'No Remedy Available',
      ]);
      const overrideHit = await service.getNoRemedyOverrideForRecall(api25157, ctx);
      expect(overrideHit.override?.remedyOptions).toEqual(['No Remedy Available']);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockSearch).not.toHaveBeenCalled();

      // Fresh service: cold lookupListingRecall also warms no-remedy-overrides from the same CSV download.
      const coldAliasService = new CpscListingService({ recallService });
      mockFetch.mockReset();
      mockFetch.mockResolvedValueOnce(csvResponse(overridesCsv, RECALLS_LAST_MODIFIED));
      mockSearch.mockResolvedValueOnce([api24069]);

      const lookupRes = await coldAliasService.lookupListingRecall('99-999', ctx);
      expect(lookupRes).toEqual({ kind: 'none' });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const postLookupOverride = await coldAliasService.getNoRemedyOverrideForRecall(api24069, ctx);
      expect(postLookupOverride.unavailable).toBe(false);
      expect(postLookupOverride.override?.recallNumber).toBe('24069');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await coldAliasService.shutdown();
    });
  });

  describe('HTTP and CSV validation errors', () => {
    it('retries transient HTML, empty CSV, HTTP 503/429 and recovers; fails fast on 404 and missing header columns', async () => {
      vi.useFakeTimers();

      // Transient sequence: HTML page -> empty CSV -> HTTP 204 -> HTTP 429 with Retry-After -> 200
      mockFetch
        .mockResolvedValueOnce(
          new Response('<!DOCTYPE html><html><body>Busy</body></html>', { status: 200 }),
        )
        .mockResolvedValueOnce(new Response('\uFEFF   \n', { status: 200 }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(csvResponse(warningsFixtureCsv, WARNINGS_LAST_MODIFIED));

      const recoveredPromise = service.getWarnings(ctx, { includeCrossLinks: false });
      await vi.advanceTimersByTimeAsync(10_000);
      const recovered = await recoveredPromise;
      expect(recovered.warnings).toHaveLength(14);
      expect(mockFetch).toHaveBeenCalledTimes(4);

      // HTTP 429 with Retry-After and HTTP 503 also retry and recover.
      const retryService = new CpscListingService({ recallService });
      mockFetch.mockReset();
      mockFetch
        .mockResolvedValueOnce(
          new Response('rate limited', { status: 429, headers: { 'retry-after': '1' } }),
        )
        .mockResolvedValueOnce(new Response('bad gateway', { status: 503 }))
        .mockResolvedValueOnce(csvResponse(warningsFixtureCsv, WARNINGS_LAST_MODIFIED));
      const retryPromise = retryService.getWarnings(ctx, { includeCrossLinks: false });
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await retryPromise).warnings).toHaveLength(14);
      expect(mockFetch).toHaveBeenCalledTimes(3);
      await retryService.shutdown();

      // Missing required header columns -> fails fast (1 call, retryable: false).
      const badHeaderService = new CpscListingService({ recallService });
      mockFetch.mockReset();
      mockFetch.mockResolvedValueOnce(csvResponse('Foo,Bar\n1,2\n'));
      const headerErr = await badHeaderService
        .getWarnings(ctx, { includeCrossLinks: false })
        .catch((e) => e);
      expect(headerErr).toBeInstanceOf(McpError);
      expect(headerErr.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(headerErr.data).toMatchObject({ retryable: false });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await badHeaderService.shutdown();

      // HTTP 404 -> fails fast (1 call).
      const notFoundService = new CpscListingService({ recallService });
      mockFetch.mockReset();
      mockFetch.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
      await expect(
        notFoundService.getWarnings(ctx, { includeCrossLinks: false }),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.NotFound });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await notFoundService.shutdown();
    });

    it('rejects hung fetches under the <50 s bounded deadline', async () => {
      vi.useFakeTimers();
      mockFetch.mockImplementation(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );

      let settledError: unknown;
      const pending = service.getWarnings(ctx, { includeCrossLinks: false }).catch((err) => {
        settledError = err;
      });

      await vi.advanceTimersByTimeAsync(44_999);
      expect(settledError).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(settledError).toBeInstanceOf(McpError);
      expect(settledError).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'retry_deadline_exceeded', deadlineMs: 45_000 },
      });
    });
  });

  describe('shutdown and singleton lifecycle', () => {
    it('aborts pending service-owned loads in shutdown() and settles with zero unhandled rejections', async () => {
      vi.useFakeTimers();
      const observedSignals: AbortSignal[] = [];
      mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
        if (init?.signal) observedSignals.push(init.signal);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      });

      // Trigger background load via cold wait timeout so load runs without active caller.
      const degradedPromise = service.getMissingRecallsForList(ctx);
      await vi.advanceTimersByTimeAsync(COLD_DIFF_WAIT_MS);
      const degraded = await degradedPromise;
      expect(degraded.degradedReason).toBe('loading');
      expect(observedSignals).toHaveLength(1);
      expect(observedSignals[0]?.aborted).toBe(false);

      await service.shutdown();
      expect(observedSignals[0]?.aborted).toBe(true);
    });

    it('initializes, returns, and shuts down the singleton safely', async () => {
      vi.resetModules();
      const mod = await import('@/services/cpsc-recall/cpsc-listing-service.js');

      // Shutdown before init is a safe no-op.
      await expect(mod.shutdownCpscListingService()).resolves.toBeUndefined();
      expect(() => mod.getCpscListingService()).toThrow(/CpscListingService not initialized/);

      mod.initCpscListingService({ recallService });
      expect(mod.getCpscListingService()).toBeInstanceOf(mod.CpscListingService);
      await expect(mod.shutdownCpscListingService()).resolves.toBeUndefined();
    });
  });
});
