/**
 * @fileoverview Tests for the text the server advertises to callers — tool descriptions,
 * every schema `.describe()`, error `when`/`recovery`, and the server `instructions` —
 * plus the jurisdiction note every tool renders.
 * @module tests/tools/advertised-text.test
 */

import { readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cpscGetRecall,
  createCpscGetRecall,
} from '@/mcp-server/tools/definitions/cpsc-get-recall.tool.js';
import { cpscGetRecent } from '@/mcp-server/tools/definitions/cpsc-get-recent.tool.js';
import { cpscSearchPenalties } from '@/mcp-server/tools/definitions/cpsc-search-penalties.tool.js';
import { cpscSearchRecalls } from '@/mcp-server/tools/definitions/cpsc-search-recalls.tool.js';
import { cpscSearchReports } from '@/mcp-server/tools/definitions/cpsc-search-reports.tool.js';
import { cpscSearchViolations } from '@/mcp-server/tools/definitions/cpsc-search-violations.tool.js';

vi.mock('@/services/cpsc-recall/cpsc-recall-service.js', () => ({
  getCpscRecallService: vi.fn(),
  initCpscRecallService: vi.fn(),
}));

vi.mock('@/services/cpsc-recall/cpsc-listing-service.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/services/cpsc-recall/cpsc-listing-service.js')>();
  return {
    ...actual,
    getCpscListingService: vi.fn(),
    initCpscListingService: vi.fn(),
    shutdownCpscListingService: vi.fn(),
  };
});

vi.mock('@/services/cpsc-penalty/cpsc-penalty-service.js', () => ({
  getCpscPenaltyService: vi.fn(),
  initCpscPenaltyService: vi.fn(),
}));

vi.mock('@/services/cpsc-reports/cpsc-reports-service.js', () => ({
  getCpscReportsService: vi.fn(),
  initCpscReportsService: vi.fn(),
}));

vi.mock('@/services/cpsc-violations/cpsc-violations-service.js', () => ({
  getCpscViolationsService: vi.fn(),
  initCpscViolationsService: vi.fn(),
  shutdownCpscViolationsService: vi.fn(),
}));

import { getCpscPenaltyService } from '@/services/cpsc-penalty/cpsc-penalty-service.js';
import { getCpscListingService } from '@/services/cpsc-recall/cpsc-listing-service.js';
import { getCpscRecallService } from '@/services/cpsc-recall/cpsc-recall-service.js';
import { getCpscReportsService } from '@/services/cpsc-reports/cpsc-reports-service.js';
import { getCpscViolationsService } from '@/services/cpsc-violations/cpsc-violations-service.js';

const tools = [
  cpscSearchRecalls,
  cpscGetRecall,
  cpscGetRecent,
  cpscSearchPenalties,
  cpscSearchReports,
  cpscSearchViolations,
] as const;

const sourceOf = (relative: string) =>
  readFileSync(new URL(`../../src/${relative}`, import.meta.url), 'utf8');

const SOURCE_FILES = [
  'mcp-server/tools/definitions/cpsc-search-recalls.tool.ts',
  'mcp-server/tools/definitions/cpsc-get-recall.tool.ts',
  'mcp-server/tools/definitions/cpsc-get-recent.tool.ts',
  'mcp-server/tools/definitions/cpsc-search-penalties.tool.ts',
  'mcp-server/tools/definitions/cpsc-search-reports.tool.ts',
  'mcp-server/tools/definitions/cpsc-search-violations.tool.ts',
  'index.ts',
];

/** The server `instructions` literal, read from source: importing `index.ts` would start the server. */
function serverInstructions(): string {
  const match = /instructions:\s*'((?:[^'\\\n]|\\.)*)',/.exec(sourceOf('index.ts'));
  if (!match?.[1]) throw new Error('instructions is not a single-line string literal');
  return match[1];
}

/** Every `description` string anywhere in a JSON Schema. */
function schemaDescriptions(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(schemaDescriptions);
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === 'description' && typeof value === 'string' ? [value] : schemaDescriptions(value),
  );
}

/** Each advertised string, labeled with where it comes from. */
function advertisedStrings(): Array<[string, string]> {
  const strings: Array<[string, string]> = [['instructions', serverInstructions()]];
  for (const def of tools) {
    const output = def.enrichment ? def.output.extend(def.enrichment) : def.output;
    strings.push([`${def.name} description`, def.description]);
    for (const text of schemaDescriptions(z.toJSONSchema(def.input))) {
      strings.push([`${def.name} input`, text]);
    }
    for (const text of schemaDescriptions(z.toJSONSchema(output))) {
      strings.push([`${def.name} output`, text]);
    }
    for (const entry of def.errors ?? []) {
      strings.push([`${def.name} ${entry.reason} when`, entry.when]);
      strings.push([`${def.name} ${entry.reason} recovery`, entry.recovery]);
    }
  }
  return strings;
}

/** How the server routes a request — never what a caller observes. */
const MECHANICS = [
  /client[- ]side/i,
  /applied upstream/i,
  /upstream fetch/i,
  /\bupstream\b/i,
  /the API returns/i,
  /\bAPI\b/,
  /error row/i,
  /Hazard parameter/i,
  /\barray\b/i,
  /in the API/i,
  /9,8\d\d/,
];

describe('advertised text', () => {
  it('collects strings from every tool, schema, error entry, and the instructions', () => {
    const labels = new Set(advertisedStrings().map(([label]) => label.split(' ')[0]));
    expect(labels).toEqual(
      new Set([
        'instructions',
        'cpsc_search_recalls',
        'cpsc_get_recall',
        'cpsc_get_recent',
        'cpsc_search_penalties',
        'cpsc_search_reports',
        'cpsc_search_violations',
      ]),
    );
    expect(advertisedStrings().length).toBeGreaterThan(120);
  });

  it('describes behavior, never routing or provider mechanics', () => {
    const leaks = advertisedStrings().flatMap(([label, text]) =>
      MECHANICS.filter((pattern) => pattern.test(text)).map(
        (pattern) => `${label}: ${pattern} in "${text}"`,
      ),
    );
    expect(leaks).toEqual([]);
  });

  it('writes every string as a single-line literal, with no + joins', () => {
    for (const file of SOURCE_FILES) {
      const joined = sourceOf(file)
        .split('\n')
        .map((line, i) => [i + 1, line] as const)
        .filter(([, line]) => /['"`]\s*\+\s*$/.test(line) || /^\s*\+\s*['"`]/.test(line));
      expect({ file, joined }).toEqual({ file, joined: [] });
    }
  });

  it('keeps the instructions to a few sentences that require a filter and route browsing', () => {
    const instructions = serverInstructions();
    const sentences = instructions.split(/(?<=\.)\s+(?=[A-Z])/);

    expect(sentences.length).toBeGreaterThanOrEqual(2);
    expect(sentences.length).toBeLessThanOrEqual(3);
    expect(instructions).toContain('at least one filter');
    expect(instructions).toContain('cpsc_get_recent');
    expect(instructions).toContain('cpsc_get_recall');
    expect(instructions).toContain('cpsc_search_penalties');
    expect(instructions).toContain('cpsc_search_reports');
    expect(instructions).toContain('cpsc_search_violations');
    expect(instructions).toContain('CPSC jurisdiction');
  });

  describe('cpsc_search_recalls guidance', () => {
    const inputDescriptions = z.toJSONSchema(cpscSearchRecalls.input).properties as Record<
      string,
      { description?: string }
    >;

    /** The recall field(s) each text filter matches, as its description names them. */
    const fieldNamed: Record<string, string[]> = {
      query: ['title', 'product names', 'manufacturer', 'importer', 'retailer', 'distributor'],
      product_name: ['product names'],
      manufacturer: ['manufacturer names'],
      retailer: ['retailer'],
      importer: ['importer names'],
      distributor: ['distributor names'],
      title_search: ['title'],
      description_search: ['description'],
      remedy: ['remedy instructions'],
      injury_search: ['incident and injury narrative'],
      hazard_search: [
        'hazard descriptions',
        'product names',
        'remedy instructions',
        'recall titles',
      ],
    };
    for (const [filter, fields] of Object.entries(fieldNamed)) {
      it(`says which recall fields ${filter} matches, that every word must appear, and how a word matches`, () => {
        const text = inputDescriptions[filter]?.description ?? '';
        for (const field of fields) expect(text).toContain(field);
        expect(text).toContain('every word');
        expect(text).toContain('case-insensitive substring');
        expect(text).toContain('no stemming');
      });
    }

    it('covers the criterion rule, AND combination, word matching, paging, and jurisdiction', () => {
      const text = cpscSearchRecalls.description;
      expect(text).toContain('at least one');
      expect(text).toContain('cpsc_get_recent');
      expect(text).toContain('AND');
      expect(text).toContain('every one of its words, in any order');
      expect(text).toContain('case-insensitive substring');
      expect(text).toContain('no stemming');
      expect(text).toContain('"batter" finds battery and batteries');
      expect(text).toContain('offset');
      expect(text).toContain('has_more');
      expect(text).toContain('a page holds up to 500 recalls');
      expect(text).toContain('CPSC jurisdiction');
    });

    it('states each page cap and when a larger limit produces a notice', () => {
      for (const [def, cap, noun] of [
        [cpscSearchRecalls, 500, 'recalls'],
        [cpscGetRecent, 1_000, 'recalls'],
        [cpscSearchPenalties, 500, 'penalties'],
        [cpscSearchReports, 200, 'reports'],
        [cpscSearchViolations, 500, 'violation rows'],
      ] as const) {
        const limit = (
          z.toJSONSchema(def.input).properties as Record<string, { description: string }>
        ).limit;
        expect(limit?.description).toContain(`A page holds at most ${cap} ${noun}`);
        expect(limit?.description).toContain(`with a notice when more ${noun} remain`);
      }
    });

    /**
     * A capped page returns fewer than limit, so stepping offset by limit skips records;
     * the offset guidance must step by the count the previous page returned.
     */
    it('pages offset by the number returned, never by a fixed limit step', () => {
      for (const [def, noun] of [
        [cpscSearchRecalls, 'recalls'],
        [cpscGetRecent, 'recalls'],
        [cpscSearchPenalties, 'penalties'],
        [cpscSearchReports, 'reports'],
        [cpscSearchViolations, 'violation rows'],
      ] as const) {
        const offset = (
          z.toJSONSchema(def.input).properties as Record<string, { description: string }>
        ).offset;
        expect(offset?.description).toContain(`number of ${noun} the previous page returned`);
        expect(offset?.description).not.toMatch(/offset 0, 20, 40/);
      }
    });

    it('states UPC sparsity and recall-level attribution on both tools that return UPCs', () => {
      for (const def of [cpscSearchRecalls, cpscGetRecall]) {
        const texts = schemaDescriptions(z.toJSONSchema(def.output)).filter((t) =>
          t.startsWith('UPC codes'),
        );
        expect(texts).toHaveLength(1);
        expect(texts[0]).toContain('~4%');
        expect(texts[0]).toContain('not per product');
      }
    });
  });

  describe('jurisdiction note', () => {
    const makeRaw = () => ({
      RecallID: 1,
      RecallNumber: '25043',
      RecallDate: '2025-03-15T00:00:00',
      LastPublishDate: '2025-03-15T00:00:00',
      Title: 'ACME Widget Recall',
      Description: 'Fire hazard.',
      URL: 'https://www.cpsc.gov/Recalls/2025/acme-widget',
      ConsumerContact: null,
      SoldAtLabel: null,
      Products: [],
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
    });

    beforeEach(() => {
      vi.mocked(getCpscRecallService).mockReturnValue({
        search: vi.fn().mockResolvedValue([makeRaw()]),
        getByNumber: vi.fn().mockResolvedValue({ recall: makeRaw() }),
        getRecent: vi.fn().mockResolvedValue([makeRaw()]),
      } as never);
      vi.mocked(getCpscListingService).mockReturnValue({
        getMissingRecallsForList: vi.fn().mockResolvedValue({ recalls: [] }),
        lookupMissingRecall: vi.fn().mockResolvedValue(null),
        lookupListingRecall: vi.fn().mockResolvedValue({ kind: 'none' }),
        getNoRemedyOverrides: vi.fn().mockResolvedValue({ unavailable: false }),
        getNoRemedyOverrideForRecall: vi.fn().mockResolvedValue({ unavailable: false }),
        getWarnings: vi.fn().mockResolvedValue({ warnings: [], crossLinksUnavailable: false }),
        getWarningsForRecallCount: vi.fn().mockResolvedValue({ warnings: [], unavailable: false }),
        lookupWarningByNumber: vi
          .fn()
          .mockResolvedValue({ warning: null, crossLinksUnavailable: false }),
        shutdown: vi.fn().mockResolvedValue(undefined),
      } as never);
      vi.mocked(getCpscPenaltyService).mockReturnValue({
        listPenalties: vi.fn().mockResolvedValue([
          {
            company: 'ACME Corp',
            penalty_type: 'civil',
            penalty_date: '2025-03-15',
            fiscal_year: '2025',
            statute: 'CPSA',
            fine_usd: 1_000_000,
            product_categories: [{ type: 'Toys', category_id: '1300' }],
            release_title: 'ACME Penalty',
            release_url: 'https://www.cpsc.gov/Newsroom/News-Releases/2025/acme',
          },
        ]),
      } as never);
      vi.mocked(getCpscReportsService).mockReturnValue({
        search: vi.fn().mockResolvedValue([
          {
            report_number: '20250315-00001-12345',
            report_date: '2025-03-10',
            publication_date: '2025-03-15',
            submitter_category: 'Consumer',
            product_description: 'ACME Widget',
            product_category: 'Toys',
            product_type: 'Toys (1300)',
            incident_description: 'Widget overheated.',
            severity: 'Incident, No Injury',
          },
        ]),
      } as never);
      vi.mocked(getCpscViolationsService).mockReturnValue({
        getSnapshot: vi.fn().mockResolvedValue({
          violations: [
            {
              nov_date: '2026-07',
              product: 'ATV',
              model: 'CT125-8',
              violation: 'General Certificate of Conformity',
              citation: '16 C.F.R. § 1110.11',
              requested_action: 'Seize',
              requested_action_normalized: 'seize',
              firm: 'RICKY POWER SPORTS LLC',
              country: 'CHINA',
              data_quality_notes: [],
            },
          ],
          sourceUpdated: '2026-12-01',
          dataThrough: '2026-08',
          sourceUrl: 'https://www.cpsc.gov/s3fs-public/CPSC-NOV-DATA-2026-11-25-v2.xlsx',
        }),
        shutdown: vi.fn().mockResolvedValue(undefined),
      } as never);
    });

    const wire = async () => {
      const results = await Promise.all([
        runToolContract(cpscSearchRecalls, { title_search: 'widget' }),
        runToolContract(cpscGetRecall, { recall_number: '25043' }),
        runToolContract(cpscGetRecent, { days: 7 }),
        runToolContract(cpscSearchPenalties, { company: 'ACME' }),
        runToolContract(cpscSearchReports, { query: 'widget' }),
        runToolContract(cpscSearchViolations, { product: 'ATV' }),
      ]);
      return results.map((result) => ({
        jurisdiction: (result.structuredContent as { cpsc_jurisdiction: string }).cpsc_jurisdiction,
        text: (result.content ?? []).map((block) => ('text' in block ? block.text : '')).join(''),
      }));
    };

    it('renders the same "CPSC jurisdiction:" line on every tool, matching structuredContent', async () => {
      const [search, recall, recent, penalties, reports, violations] = await wire();

      for (const surface of [search, recall, recent, penalties, reports, violations]) {
        expect(surface?.text).toContain(`CPSC jurisdiction: ${surface?.jurisdiction}`);
        expect(surface?.text).not.toContain('CPSC covers: CPSC covers');
      }
      expect(recent?.jurisdiction).toBe(recall?.jurisdiction);
      expect(penalties?.jurisdiction).toBe(recall?.jurisdiction);
      expect(reports?.jurisdiction).toBe(recall?.jurisdiction);
      expect(violations?.jurisdiction).toBe(recall?.jurisdiction);
      expect(search?.jurisdiction).toBe(
        `${recall?.jurisdiction} Search here before routing a product near one of those lines to another agency.`,
      );
    });

    /** Products CPSC recalls that sit next to another agency's domain. */
    const EDGE_PRODUCTS = [
      'child-resistant packaging',
      'ATVs',
      'snowmobiles',
      'bicycle tires',
      'gun safes and locks',
    ];
    const AGENCIES = ['(FDA)', '(NHTSA)', '(USCG)', '(EPA)', '(ATF)'];
    /** A blanket exclusion of a category CPSC partly covers. */
    const EXCLUSION = /does not cover|consumer products only|not in this database/i;

    it('names the products CPSC covers next to other agencies, and still names those agencies', async () => {
      for (const { jurisdiction } of await wire()) {
        for (const term of [...EDGE_PRODUCTS, ...AGENCIES]) expect(jurisdiction).toContain(term);
        expect(jurisdiction).not.toMatch(EXCLUSION);
      }
    });

    it('carries the one-sentence form in every description and the instructions', () => {
      const texts = [serverInstructions(), ...tools.map((def) => def.description)];
      for (const text of texts) {
        expect(text).toContain('CPSC jurisdiction: consumer products, including');
        for (const term of [...EDGE_PRODUCTS, ...AGENCIES]) expect(text).toContain(term);
      }
    });

    it('never excludes drugs, tires, vehicles, or firearms outright in advertised text', () => {
      const exclusions = advertisedStrings().filter(([, text]) => EXCLUSION.test(text));
      expect(exclusions).toEqual([]);
    });
  });

  describe('recall-number format', () => {
    it('ties the letter suffix to some 1998–2001 records and the plain form to no era', () => {
      const misstated = advertisedStrings().filter(([, text]) =>
        /\b2002(?:\+|–| onward)|modern records|letter[^.]*for 1998–2001 (?:historical )?records/.test(
          text,
        ),
      );
      expect(misstated).toEqual([]);

      const notFound = cpscGetRecall.errors?.find((entry) => entry.reason === 'not_found');
      for (const text of [
        cpscGetRecall.input.shape.recall_number.description ?? '',
        cpscSearchRecalls.output.shape.recalls.element.shape.recall_number.description ?? '',
        notFound?.recovery ?? '',
      ]) {
        expect(text).toContain('some 1998–2001 records');
        expect(text).toContain('25043');
        expect(text).toContain('99003a');
      }
    });

    it('accepts plain and lettered numbers from any era and rejects other shapes', () => {
      const recallNumber = cpscGetRecall.input.shape.recall_number;
      for (const accepted of ['99003a', '01160c', '99162', '83028']) {
        expect(recallNumber.safeParse(accepted).success).toBe(true);
      }
      for (const rejected of ['990032', '99003e']) {
        expect(recallNumber.safeParse(rejected).success).toBe(false);
      }
    });
  });

  describe('recall_number validation', () => {
    it('rejects a malformed number with -32602 invalid_arguments and advertises the pattern', async () => {
      const result = await runToolContract(cpscGetRecall, { recall_number: '2504' });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      const { properties } = z.toJSONSchema(cpscGetRecall.input);
      expect(properties?.recall_number).toMatchObject({
        pattern: '^\\s*\\d{2}-?\\d{3}[a-dA-D]?\\s*$',
      });
      const { properties: strictProperties } = z.toJSONSchema(createCpscGetRecall(false).input);
      expect(strictProperties?.recall_number).toMatchObject({ pattern: '^\\d{5}([a-d])?$' });
    });

    it('names both accepted forms and the tools that return recall numbers, not the raw regex', async () => {
      const result = await runToolContract(cpscGetRecall, { recall_number: '2504' });
      const text = (result.content ?? [])
        .map((block) => ('text' in block ? block.text : ''))
        .join('');
      const { data } = (
        result.structuredContent as { error: { data: { recovery: { hint: string } } } }
      ).error;

      for (const surface of [text, data.recovery.hint]) {
        expect(surface).toContain('25043');
        expect(surface).toContain('99003a');
        expect(surface).toContain('cpsc_search_recalls');
        expect(surface).toContain('cpsc_get_recent');
        expect(surface).not.toContain('must match pattern');
      }
    });
  });
});
