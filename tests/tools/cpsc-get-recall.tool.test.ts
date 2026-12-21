/**
 * @fileoverview Tests for the cpsc_get_recall tool.
 * @module tests/tools/cpsc-get-recall.tool.test
 */

import type { HandlerContext, ReasonOf } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cpscGetRecall,
  createCpscGetRecall,
} from '@/mcp-server/tools/definitions/cpsc-get-recall.tool.js';

const makeRaw = (overrides?: Record<string, unknown>) => ({
  RecallID: 1,
  RecallNumber: '25043',
  RecallDate: '2025-03-15T00:00:00',
  LastPublishDate: '2025-03-20T00:00:00',
  Title: 'ACME Widget Recall',
  Description: 'Fire hazard. Model: ACM-1234.',
  URL: 'https://www.cpsc.gov/Recalls/2025/acme-widget',
  ConsumerContact: 'Call 1-800-555-1234',
  SoldAtLabel: null,
  Products: [
    {
      Name: 'ACME Widget',
      Description: '',
      Model: '',
      Type: '',
      CategoryID: '',
      NumberOfUnits: 'About 5,000',
    },
  ],
  Inconjunctions: [{ URL: 'https://healthcanada.gc.ca/recalls/2025/123' }],
  Images: [{ URL: 'https://example.com/img.jpg', Caption: 'Product photo' }],
  Injuries: [{ Name: 'None reported' }],
  Manufacturers: [{ Name: 'ACME Corp', CompanyID: '' }],
  Retailers: [{ Name: 'Target (Feb 2024 – Mar 2025, $45)', CompanyID: '' }],
  Importers: [],
  Distributors: [],
  ManufacturerCountries: [{ Country: 'China' }],
  ProductUPCs: [{ UPC: '012345678901' }],
  Hazards: [{ Name: 'Fire hazard', HazardType: '', HazardTypeID: '' }],
  Remedies: [
    { Name: 'Consumers should stop using immediately and contact ACME for a full refund.' },
  ],
  RemedyOptions: [{ Option: 'Refund' }],
  ...overrides,
});

/** The service's answer when CPSC holds a recall with exactly the requested number. */
const found = (overrides?: Record<string, unknown>) => ({ recall: makeRaw(overrides) });

/** The service's answer when CPSC returned no rows at all. */
const noneFound = { recall: null, otherNumbers: [] };

/** A full result matching the output schema, for exercising format() directly. */
const makeFormatResult = (overrides?: Record<string, unknown>) => ({
  recall_number: '25043',
  recall_date: '2025-03-15',
  last_updated: '2025-03-20',
  title: 'ACME Widget Recall',
  description: 'Fire hazard. Model: ACM-1234.',
  cpsc_url: 'https://www.cpsc.gov/Recalls/2025/acme-widget',
  consumer_contact: 'Call 1-800-555-1234',
  hazards: [{ description: 'Fire hazard' }],
  remedy_options: ['Refund'],
  remedy_instructions: 'Contact ACME for a full refund.',
  products: [{ name: 'ACME Widget', units_recalled: 'About 5,000' }],
  upcs: ['012345678901'],
  injuries: 'None reported',
  manufacturers: ['ACME Corp'],
  importers: [],
  retailers: ['Target (Feb 2024 – Mar 2025, $45)'],
  distributors: [],
  manufacturer_countries: ['China'],
  images: [{ url: 'https://example.com/img.jpg', caption: 'Product photo' }],
  coordinated_recalls: [],
  data_quality_notes: [],
  cpsc_jurisdiction: 'CPSC covers consumer products.',
  source_note:
    'Recall fields are CPSC record text, with HTML markup and character codes converted to plain text; this server does not otherwise edit or verify them. Check cpsc_url before acting on a recall for a consumer-facing decision.',
  ...overrides,
});

vi.mock('@/services/cpsc-recall/cpsc-recall-service.js', () => ({
  getCpscRecallService: vi.fn(),
  initCpscRecallService: vi.fn(),
}));

const { countNormalization } = vi.hoisted(() => ({ countNormalization: vi.fn() }));
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter: () => ({ add: countNormalization }),
}));

import { getCpscRecallService } from '@/services/cpsc-recall/cpsc-recall-service.js';

/** The tool's declared error contract types the `ctx` its handler receives. */
type GetRecallContext = HandlerContext<ReasonOf<typeof cpscGetRecall.errors>>;

/** Content blocks are a union; narrow to the text channel before asserting on it. */
const textOf = (blocks: ReadonlyArray<{ type: string; text?: string }>): string =>
  blocks.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('');

/** The text channel `format()` alone produces. */
const formatText = (result: Parameters<NonNullable<typeof cpscGetRecall.format>>[0]): string =>
  textOf(cpscGetRecall.format!(result));

/** The text channel of a full wire result. */
const wireText = (result: { content?: ReadonlyArray<{ type: string; text?: string }> }): string =>
  textOf(result.content ?? []);

describe('cpsc_get_recall', () => {
  let ctx: GetRecallContext;
  const mockGetByNumber = vi.fn();

  beforeEach(() => {
    ctx = createMockContext({ errors: cpscGetRecall.errors });
    vi.mocked(getCpscRecallService).mockReturnValue({ getByNumber: mockGetByNumber } as never);
    mockGetByNumber.mockReset();
    countNormalization.mockClear();
  });

  it('returns full normalized recall', async () => {
    mockGetByNumber.mockResolvedValueOnce(found());
    const input = cpscGetRecall.input.parse({ recall_number: '25043' });
    const result = await cpscGetRecall.handler(input, ctx);

    expect(result.recall_number).toBe('25043');
    expect(result.recall_date).toBe('2025-03-15');
    expect(result.last_updated).toBe('2025-03-20');
    expect(result.title).toBe('ACME Widget Recall');
    expect(result.description).toContain('Fire hazard');
    expect(result.hazards).toEqual([{ description: 'Fire hazard' }]);
    expect(result.remedy_options).toEqual(['Refund']);
    expect(result.remedy_instructions).toContain('refund');
    expect(result.products).toEqual([{ name: 'ACME Widget', units_recalled: 'About 5,000' }]);
    expect(result.upcs).toEqual(['012345678901']);
    expect(result.injuries).toBe('None reported');
    expect(result.manufacturers).toEqual(['ACME Corp']);
    expect(result.coordinated_recalls).toEqual(['https://healthcanada.gc.ca/recalls/2025/123']);
    expect(result.images).toHaveLength(1);
  });

  it('throws not_found when no recall has the requested number', async () => {
    mockGetByNumber.mockResolvedValueOnce(noneFound);
    const input = cpscGetRecall.input.parse({ recall_number: '99999' });
    await expect(cpscGetRecall.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('throws upstream_error on service failure and carries the upstream message', async () => {
    mockGetByNumber.mockRejectedValueOnce(new Error('timeout'));
    const input = cpscGetRecall.input.parse({ recall_number: '25043' });
    await expect(cpscGetRecall.handler(input, ctx)).rejects.toMatchObject({
      message: 'CPSC API request failed: timeout',
      data: { reason: 'upstream_error', retryable: true },
    });
  });

  it('routes a non-retryable service error to upstream_rejected', async () => {
    mockGetByNumber.mockRejectedValueOnce(
      new McpError(
        JsonRpcErrorCode.ServiceUnavailable,
        'CPSC rejected the request: Invalid recall number.',
        { retryable: false },
      ),
    );
    const input = cpscGetRecall.input.parse({ recall_number: '25043' });
    await expect(cpscGetRecall.handler(input, ctx)).rejects.toMatchObject({
      message: 'CPSC rejected the request: Invalid recall number.',
      data: { reason: 'upstream_rejected', retryable: false },
    });
  });

  it('validates historical recall number format (letter suffix)', () => {
    // Historical format e.g. "99003a" — must pass regex
    expect(() => cpscGetRecall.input.parse({ recall_number: '99003a' })).not.toThrow();
    expect(() => cpscGetRecall.input.parse({ recall_number: '01160c' })).not.toThrow();
    // Must reject purely 6-digit numeric (doesn't exist in CPSC data)
    expect(() => cpscGetRecall.input.parse({ recall_number: '990032' })).toThrow();
    // Must reject letters beyond a-d
    expect(() => cpscGetRecall.input.parse({ recall_number: '99003e' })).toThrow();
  });

  it('includes cpsc_jurisdiction in result', async () => {
    mockGetByNumber.mockResolvedValueOnce(found());
    const input = cpscGetRecall.input.parse({ recall_number: '25043' });
    const result = await cpscGetRecall.handler(input, ctx);
    expect(result.cpsc_jurisdiction).toContain('CPSC covers');
    expect(result.cpsc_jurisdiction).toContain('NHTSA');
  });

  it('format renders hazard, remedy, products, images', () => {
    const text = formatText(makeFormatResult());
    expect(text).toContain('⚠️ Hazard');
    expect(text).toContain('Fire hazard');
    expect(text).toContain('✅ Remedy');
    expect(text).toContain('Refund');
    expect(text).toContain('ACME Widget');
    expect(text).toContain('012345678901');
    expect(text).toContain('None reported');
    expect(text).toContain('Product photo');
    expect(text).toContain('CPSC covers');
  });

  it('sparse payload — null consumer_contact surfaced as null', async () => {
    const raw = makeRaw({ ConsumerContact: null, ProductUPCs: [], Inconjunctions: [] });
    mockGetByNumber.mockResolvedValueOnce({ recall: raw });
    const input = cpscGetRecall.input.parse({ recall_number: '25043' });
    const result = await cpscGetRecall.handler(input, ctx);
    expect(result.consumer_contact).toBeNull();
    expect(result.upcs).toEqual([]);
    expect(result.coordinated_recalls).toEqual([]);
  });

  describe('absent upstream description', () => {
    it('returns an otherwise-complete record whose Description is null', async () => {
      mockGetByNumber.mockResolvedValueOnce(found({ RecallNumber: '04084', Description: null }));
      const input = cpscGetRecall.input.parse({ recall_number: '04084' });
      const result = await cpscGetRecall.handler(input, ctx);

      expect(result.description).toBeNull();
      expect(result.title).toBe('ACME Widget Recall');
      // The output schema is what rejected this record before — assert it now validates.
      expect(() => cpscGetRecall.output.parse(result)).not.toThrow();
    });

    it.each([
      { RecallNumber: '04084', Description: null },
      { RecallNumber: '04505', Description: '' },
      { RecallNumber: '25043', Description: '   ' },
    ])('preserves absent description text for $RecallNumber', async (record) => {
      const model = 'Ariens Sno-Throw, Model 924506';
      mockGetByNumber.mockResolvedValueOnce(
        found({
          ...record,
          Products: [{ Name: model }],
          Images: [{ URL: 'https://example.com/img.jpg', Caption: model }],
        }),
      );
      const result = await runToolContract(cpscGetRecall, { recall_number: record.RecallNumber });
      const note =
        'CPSC published no description text for this recall. Check the product names, image captions, and official CPSC recall page for model numbers.';

      expect(result.structuredContent).toMatchObject({
        description: record.Description,
        products: [{ name: model }],
        images: [{ caption: model }],
        data_quality_notes: [note],
      });
      const text = wireText(result);
      expect(text).toContain(note);
      expect(text).toContain(model);
      expect(text).not.toMatch(/(?:are|often appear) in the description below/);
    });

    it('renders a visible placeholder instead of a blank Description section', () => {
      for (const description of [null, '', '   ']) {
        const text = formatText(makeFormatResult({ description }));
        const section = text.slice(text.indexOf('## Description'));

        expect(section).toContain('_Not provided by CPSC._');
      }
    });

    it('renders the description as quoted CPSC source text when present', () => {
      const text = formatText(makeFormatResult({ description: 'Line one.\nLine two.' }));

      expect(text).toContain('## Description (CPSC source text)');
      expect(text).toContain('> Line one.\n> Line two.');
      expect(text).toContain('Model numbers often appear in the description below.');
    });
  });

  describe('manufacturer / importer role attribution', () => {
    /** A real CPSC org name — commas inside the name made the merged list unreadable. */
    const importerWithCommas = 'Baituo Innovation Technology Co. Ltd., dba Romorgniz, of China';

    it('gives each role its own heading when both are populated', () => {
      const text = formatText(
        makeFormatResult({ manufacturers: ['ACME Corp'], importers: [importerWithCommas] }),
      );

      expect(text).toContain('## Manufactured By\n- ACME Corp');
      expect(text).toContain(`## Imported By\n- ${importerWithCommas}`);
      expect(text).not.toContain('## Manufactured By / Imported By');
    });

    it('renders only the manufacturer heading when there is no importer', () => {
      const text = formatText(makeFormatResult({ manufacturers: ['ACME Corp'], importers: [] }));

      expect(text).toContain('## Manufactured By');
      expect(text).not.toContain('## Imported By');
    });

    it('renders only the importer heading when there is no manufacturer', () => {
      const text = formatText(
        makeFormatResult({ manufacturers: [], importers: [importerWithCommas] }),
      );

      expect(text).toContain('## Imported By');
      expect(text).not.toContain('## Manufactured By');
    });

    it('still renders country of origin when neither role is populated', () => {
      const text = formatText(
        makeFormatResult({ manufacturers: [], importers: [], manufacturer_countries: ['China'] }),
      );

      expect(text).toContain('Country of origin: China');
    });
  });

  describe('data quality notes and source caveat', () => {
    it('populates a note per absent upstream field', async () => {
      mockGetByNumber.mockResolvedValueOnce(
        found({ Description: null, Hazards: [], Products: [] }),
      );
      const input = cpscGetRecall.input.parse({ recall_number: '25043' });
      const result = await cpscGetRecall.handler(input, ctx);

      expect(result.data_quality_notes).toHaveLength(3);
      expect(result.data_quality_notes[1]).toBe(
        'CPSC listed no hazard description for this recall.',
      );
      expect(result.data_quality_notes[2]).toBe('CPSC listed no product entries for this recall.');
    });

    it('leaves notes empty for a complete record', async () => {
      mockGetByNumber.mockResolvedValueOnce(found());
      const input = cpscGetRecall.input.parse({ recall_number: '25043' });
      const result = await cpscGetRecall.handler(input, ctx);

      expect(result.data_quality_notes).toEqual([]);
      expect(result.source_note).toContain(
        'Recall fields are CPSC record text, with HTML markup and character codes converted to plain text',
      );
      expect(result.source_note).not.toMatch(/verbatim|unedited/);
    });

    it('renders the notes section only when notes exist, and always the source caveat', () => {
      const withNotes = formatText(
        makeFormatResult({ data_quality_notes: ['CPSC listed no hazard description.'] }),
      );
      const withoutNotes = formatText(makeFormatResult());

      expect(withNotes).toContain('## Data quality (server-assessed)');
      expect(withNotes).toContain('- CPSC listed no hazard description.');
      expect(withoutNotes).not.toContain('## Data quality');
      expect(withoutNotes).toContain('converted to plain text');
      expect(withoutNotes).toContain('cpsc_url');
    });

    it('marks relayed narrative fields as CPSC source text', () => {
      const text = formatText(makeFormatResult());

      expect(text).toContain(
        'Quoted blocks below are CPSC source text, converted to plain text; a backslash before a Markdown character is an escape, not part of the text.',
      );
      expect(text).not.toContain('unedited');
      expect(text).toContain('**⚠️ Hazard (CPSC source text):**\n> Fire hazard');
      expect(text).toContain('## Incidents / Injuries (CPSC source text)\n> None reported');
      expect(text).toContain('**Contact (CPSC source text):**\n> Call 1-800-555-1234');
      // Server-authored guidance stays outside the quoted blocks.
      expect(text).toContain('Model numbers often appear in the description below.');
    });

    it('separates every quoted block from the guidance that follows it', () => {
      const text = formatText(makeFormatResult());
      const lines = text.split('\n');

      /**
       * Markdown lazy continuation folds an unseparated following line into the
       * preceding blockquote, which would render server guidance as CPSC source text.
       */
      for (const [i, line] of lines.entries()) {
        const next = lines[i + 1];
        if (!line.startsWith('>') || next === undefined) continue;
        expect(next.startsWith('>') || next === '').toBe(true);
      }
    });
  });
  /**
   * CPSC text reaches content[] Markdown-escaped, so a renderer shows every character;
   * structuredContent carries it unescaped.
   */
  describe('Markdown escaping in content[]', () => {
    it('escapes quoted blocks, headings, and list lines, and keeps line starts from opening blocks', () => {
      const text = formatText(
        makeFormatResult({
          title: 'Talon Recall #',
          description: 'Serial 1HFVE05**K4000003\nRoss\n- Simply 6\n1. Tee\n# Model\n> Quote',
          remedy_instructions: 'Lids labeled \\"CABINET.\\"',
          products: [{ name: 'Model_X *Pro*', units_recalled: 'About 5,000' }],
          retailers: ['Stoopher & Boots <Main>'],
          manufacturers: ['ACME [US]'],
          images: [{ url: 'https://example.com/a_b*.png', caption: 'EMABF*WS* & LMABF*WS*' }],
        }),
      );

      expect(text).toContain('# [25043] — Talon Recall \\#');
      expect(text).toContain(
        '## Description (CPSC source text)\n> Serial 1HFVE05\\*\\*K4000003\n> Ross\n> \\- Simply 6\n> 1\\. Tee\n> \\# Model\n> \\> Quote',
      );
      expect(text).toContain('> Lids labeled \\\\"CABINET.\\\\"');
      expect(text).toContain('> - Model_X \\*Pro\\* — About 5,000');
      expect(text).toContain('> - Stoopher & Boots \\<Main>');
      expect(text).toContain('## Manufactured By\n- ACME \\[US\\]');
      expect(text).toContain(
        '- ![EMABF\\*WS\\* & LMABF\\*WS\\*](<https://example.com/a_b*.png>)\n> EMABF\\*WS\\* & LMABF\\*WS\\*',
      );
    });

    it('preserves spaces in the recall page link and leaves structuredContent unchanged', async () => {
      const url = 'https://www.cpsc.gov/Recalls/2024/Torquay eTrading Recalls';
      mockGetByNumber.mockResolvedValueOnce(found({ URL: url }));
      const result = await runToolContract(cpscGetRecall, { recall_number: '25043' });

      expect(result.structuredContent).toMatchObject({ cpsc_url: url });
      expect(wireText(result)).toContain(
        '[View official CPSC recall page](<https://www.cpsc.gov/Recalls/2024/Torquay eTrading Recalls>)',
      );
    });

    it('quotes every line of text that breaks lines with carriage returns', () => {
      const text = formatText(makeFormatResult({ description: 'Line one\r- Line two\r\n# Three' }));

      expect(text).toContain('> Line one\n> \\- Line two\n> \\# Three\n');
    });

    it('renders images and coordinated recall links without spaces', async () => {
      mockGetByNumber.mockResolvedValueOnce(found());
      const text = wireText(await runToolContract(cpscGetRecall, { recall_number: '25043' }));

      expect(text).toContain(
        '## Images (1) — captions are CPSC source text\n- ![Product photo](<https://example.com/img.jpg>)\n> Product photo\n',
      );
      expect(text).toContain(
        '## Coordinated Recalls\n- [https://healthcanada.gc.ca/recalls/2025/123](<https://healthcanada.gc.ca/recalls/2025/123>)\n',
      );
    });

    /** Record 24136's image addresses hold spaces; a GFM autolink would end at the first one. */
    it('preserves spaces in image and coordinated recall addresses, and leaves structuredContent unchanged', async () => {
      const image = 'https://www.cpsc.gov/s3fs-public/Recalled Cannondale 26” Dave bicycle.png';
      const coordinated = 'https://recalls-rappels.canada.ca/en/alert-recall/cannondale dave';
      mockGetByNumber.mockResolvedValueOnce(
        found({
          Images: [{ URL: image, Caption: 'Recalled Cannondale 26" Dave bicycle' }],
          Inconjunctions: [{ URL: coordinated }],
        }),
      );
      const result = await runToolContract(cpscGetRecall, { recall_number: '24136' });
      const text = wireText(result);

      expect(result.structuredContent).toMatchObject({
        images: [{ url: image }],
        coordinated_recalls: [coordinated],
      });
      expect(text).toContain(
        '- ![Recalled Cannondale 26" Dave bicycle](<https://www.cpsc.gov/s3fs-public/Recalled Cannondale 26” Dave bicycle.png>)\n> Recalled Cannondale 26" Dave bicycle',
      );
      expect(text).toContain(
        '- [https://recalls-rappels.canada.ca/en/alert-recall/cannondale dave](<https://recalls-rappels.canada.ca/en/alert-recall/cannondale dave>)\n',
      );
    });

    /** Record 26799's image address ends in "."; GFM leaves trailing punctuation out of an autolink. */
    it('preserves trailing punctuation in the image destination', async () => {
      const image = 'https://cpsc.gov/s3fs-public/ABC3.png?VersionId=YznyGDlwDP5iz4.7.f1yb1i.';
      mockGetByNumber.mockResolvedValueOnce(found({ Images: [{ URL: image, Caption: 'Label' }] }));
      const result = await runToolContract(cpscGetRecall, { recall_number: '26799' });

      expect(result.structuredContent).toMatchObject({ images: [{ url: image }] });
      expect(wireText(result)).toContain(
        '- ![Label](<https://cpsc.gov/s3fs-public/ABC3.png?VersionId=YznyGDlwDP5iz4.7.f1yb1i.>)\n> Label',
      );
    });

    /** Record 26796 carries a sentence where its image address belongs. */
    it('renders an image entry that is not a web address as escaped text, not an encoded address', () => {
      const text = formatText(
        makeFormatResult({
          images: [
            { url: 'The recalled mattresses violate the *mandatory* standard.', caption: '' },
          ],
        }),
      );

      expect(text).toContain('- The recalled mattresses violate the \\*mandatory\\* standard.\n');
    });
  });

  /**
   * The wire envelope both client families read: `structuredContent` and the
   * `content[]` text channel must carry the same facts on success, and the same
   * reason plus recovery hint on failure.
   */
  describe('wire contract', () => {
    it.each([
      'https://cpsc.gov.example.org/a',
      'https://cpsc.gov@evil.example/a',
      'https://user@cpsc.gov/a',
      'https://@cpsc.gov/a',
      'https://%63psc.gov/a',
      'https://cpsc.gov:443/a',
      'https://cpsc.gov\\other',
      'https://cpsc.\ngov/a',
      'https://cpsc.gov/a\tb',
      'hhttps:/www.cpsc.gov./a',
      'ftp://cpsc.gov/a',
      '//cpsc.gov/a',
      '',
    ])('flags %j without suggesting a destination', async (URL) => {
      mockGetByNumber.mockResolvedValueOnce(found({ URL }));
      const result = await runToolContract(cpscGetRecall, { recall_number: '25043' });
      expect(result.structuredContent).toMatchObject({
        cpsc_url: URL,
        data_quality_notes: [expect.stringContaining('cpsc_url')],
      });
      expect(result.structuredContent).not.toHaveProperty('cpsc_url_corrected');
      expect(wireText(result)).toContain('cpsc_url');
      expect(wireText(result)).not.toContain('[View official');
    });

    it.each([
      ['hhttps://www.cpsc.gov/a', 'https://www.cpsc.gov/a'],
      ['https:/www.cpsc.gov/b', 'https://www.cpsc.gov/b'],
      ['http://cpsc.gov/c', 'https://cpsc.gov/c'],
      ['hhhttp:///cpsc.gov/D E?q=1#f', 'https://cpsc.gov/D E?q=1#f'],
    ])('repairs only the scheme prefix of %s', async (URL, corrected) => {
      mockGetByNumber.mockResolvedValueOnce(found({ URL }));
      const result = await runToolContract(cpscGetRecall, { recall_number: '25043' });
      expect(result.structuredContent).toMatchObject({
        cpsc_url: URL,
        cpsc_url_corrected: corrected,
        data_quality_notes: [expect.stringContaining('cpsc_url')],
      });
      expect(wireText(result)).toContain(URL);
      expect(wireText(result)).toContain(`[View official CPSC recall page](<${corrected}>)`);
      expect(wireText(result)).toContain('server-derived');
    });

    it('keeps independent classifications with their own products and UPCs with the recall', async () => {
      mockGetByNumber.mockResolvedValueOnce(
        found({
          Products: [
            { Name: '', NumberOfUnits: '', Type: 'Shoes, Sandals & Boots', CategoryID: '2122' },
            { Name: 'A', NumberOfUnits: '12', Type: 'Toy *Figures*', CategoryID: ' ' },
            { Name: 'B', NumberOfUnits: '3', Type: ' ', CategoryID: '001' },
            { Name: 'C', NumberOfUnits: '2' },
          ],
        }),
      );
      const result = await runToolContract(cpscGetRecall, { recall_number: '25043' });
      expect(result.structuredContent).toEqual(
        expect.objectContaining({
          upcs: ['012345678901'],
          products: [
            { name: '', units_recalled: '', type: 'Shoes, Sandals & Boots', category_id: '2122' },
            { name: 'A', units_recalled: '12', type: 'Toy *Figures*' },
            { name: 'B', units_recalled: '3', category_id: '001' },
            { name: 'C', units_recalled: '2' },
          ],
        }),
      );
      expect(wireText(result)).toContain('Type: Shoes, Sandals & Boots · Category ID: 2122');
      expect(wireText(result)).toContain('A — 12 · Type: Toy \\*Figures\\*\n');
      expect(wireText(result)).toContain('B — 3 · Category ID: 001\n');
      expect(wireText(result)).toContain('012345678901');
    });

    it.each(['https://cpsc.gov/Recalls/A B', 'HTTPS://WWW.CPSC.GOV/Recalls/ABC'])(
      'keeps official %s unchanged',
      async (URL) => {
        mockGetByNumber.mockResolvedValueOnce(found({ URL }));
        const result = await runToolContract(cpscGetRecall, { recall_number: '25043' });
        expect(result.structuredContent).toMatchObject({ cpsc_url: URL, data_quality_notes: [] });
        expect(result.structuredContent).not.toHaveProperty('cpsc_url_corrected');
        expect(wireText(result)).toContain(`[View official CPSC recall page](<${URL}>)`);
      },
    );

    it.each([
      ['25-036', '25036'],
      [' 25036 ', '25036'],
      ['25036', '25036'],
      ['99003A', '99003a'],
      ['99-003a', '99003a'],
    ])('looks up %j as %s', async (recall_number, canonical) => {
      mockGetByNumber.mockResolvedValueOnce(found({ RecallNumber: canonical }));
      const result = await runToolContract(cpscGetRecall, { recall_number });

      expect(result.structuredContent).toMatchObject({ recall_number: canonical });
      expect(wireText(result)).toContain(`[${canonical}]`);
      expect(mockGetByNumber).toHaveBeenCalledExactlyOnceWith(canonical, expect.any(Object));
    });

    it.each(['25_036', '25/036', '25- 036', '2503', '250361', '99003e'])(
      'rejects malformed recall number %j before lookup',
      async (recall_number) => {
        const result = await runToolContract(cpscGetRecall, { recall_number });
        const expectedForm = '"25043" or "25-043"';

        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            data: {
              reason: 'invalid_arguments',
              recovery: { hint: expect.stringContaining(expectedForm) },
            },
          },
        });
        expect(wireText(result)).toContain(expectedForm);
        expect(mockGetByNumber).not.toHaveBeenCalled();
        expect(countNormalization).not.toHaveBeenCalled();
      },
    );

    it('normalizes a bare family base once and relays the exact-lookup recovery hint', async () => {
      mockGetByNumber.mockResolvedValueOnce({
        recall: null,
        otherNumbers: ['99003a', '99003b'],
      });
      const result = await runToolContract(cpscGetRecall, { recall_number: '99-003' });
      const hint = '99003a, 99003b are separate recalls';

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'not_found', recovery: { hint: expect.stringContaining(hint) } },
        },
      });
      expect(wireText(result)).toContain(hint);
      expect(mockGetByNumber).toHaveBeenCalledExactlyOnceWith('99003', expect.any(Object));
      expect(countNormalization).toHaveBeenCalledExactlyOnceWith(1);
    });

    it('logs and counts one normalization only when an accepted recall number changes', async () => {
      const log = vi.spyOn(ctx.log, 'info');
      mockGetByNumber.mockResolvedValue(found({ RecallNumber: '99003a' }));

      await cpscGetRecall.handler({ recall_number: ' 99-003A ' }, ctx);
      await cpscGetRecall.handler({ recall_number: '99003a' }, ctx);

      expect(
        log.mock.calls.filter(([message]) => message === 'Normalized CPSC recall number'),
      ).toEqual([['Normalized CPSC recall number', { recall_number: '99003a' }]]);
      expect(countNormalization).toHaveBeenCalledExactlyOnceWith(1);
    });

    it.each(['25-036', ' 25036 ', '99003A'])(
      'rejects %j without a lookup or normalization event when normalization is off',
      async (recall_number) => {
        const result = await runToolContract(createCpscGetRecall(false), { recall_number });

        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            data: { reason: 'invalid_arguments' },
          },
        });
        expect(wireText(result)).toContain('"25043"');
        expect(wireText(result)).not.toContain('"25-043"');
        expect(mockGetByNumber).not.toHaveBeenCalled();
        expect(countNormalization).not.toHaveBeenCalled();
      },
    );

    it('still looks up canonical numbers when normalization is off', async () => {
      mockGetByNumber.mockResolvedValueOnce(found({ RecallNumber: '99003a' }));
      const result = await runToolContract(createCpscGetRecall(false), {
        recall_number: '99003a',
      });

      expect(result.structuredContent).toMatchObject({ recall_number: '99003a' });
      expect(wireText(result)).toContain('[99003a]');
      expect(mockGetByNumber).toHaveBeenCalledExactlyOnceWith('99003a', expect.any(Object));
      expect(countNormalization).not.toHaveBeenCalled();
    });

    it('still coerces an integer recall number before the exact lookup', async () => {
      mockGetByNumber.mockResolvedValueOnce(found({ RecallNumber: '25036' }));
      const result = await runToolContract(cpscGetRecall, { recall_number: 25036 } as never);

      expect(result.structuredContent).toMatchObject({ recall_number: '25036' });
      expect(wireText(result)).toContain('[25036]');
      expect(mockGetByNumber).toHaveBeenCalledExactlyOnceWith('25036', expect.any(Object));
    });

    it('settles as cancelled when the upstream resolves after the caller aborts', async () => {
      const controller = new AbortController();
      mockGetByNumber.mockImplementationOnce(async () => {
        controller.abort();
        return found();
      });
      const result = await runToolContract(
        cpscGetRecall,
        { recall_number: '25043' },
        { context: { signal: controller.signal } },
      );

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: { code: -32011 } });
      expect(result.structuredContent).not.toHaveProperty('recall_number');
    });

    it('carries the record on structuredContent and in the text channel', async () => {
      mockGetByNumber.mockResolvedValueOnce(found());
      const result = await runToolContract(cpscGetRecall, { recall_number: '25043' });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        recall_number: '25043',
        title: 'ACME Widget Recall',
        remedy_options: ['Refund'],
      });
      expect(() => cpscGetRecall.output.parse(result.structuredContent)).not.toThrow();

      const text = wireText(result);
      expect(text).toContain('ACME Widget Recall');
      expect(text).toContain('Fire hazard');
      expect(text).toContain('012345678901');
    });

    it('reports not_found with its recovery hint on both surfaces', async () => {
      mockGetByNumber.mockResolvedValueOnce(noneFound);
      const result = await runToolContract(cpscGetRecall, { recall_number: '99999' });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'not_found', recovery: { hint: expect.stringContaining('25043') } },
        },
      });
      expect(wireText(result)).toContain('cpsc_search_recalls');
    });

    it('reports not_found with a hint naming the other recalls CPSC matched, on both surfaces', async () => {
      mockGetByNumber.mockResolvedValueOnce({
        recall: null,
        otherNumbers: ['01160a', '01160b', '01160c'],
      });
      const result = await runToolContract(cpscGetRecall, { recall_number: '01160' });
      const hint =
        '01160a, 01160b, 01160c are separate recalls, not parts of one recall — call cpsc_get_recall with the number you mean.';

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message:
            'No CPSC recall has the number "01160"; CPSC matched other recalls whose numbers contain it.',
          data: { reason: 'not_found', recovery: { hint } },
        },
      });
      expect(wireText(result)).toContain(hint);
      expect(wireText(result)).not.toContain('Verify the recall number');
    });

    it('rejects an argument key the input schema does not declare', async () => {
      const result = await runToolContract(cpscGetRecall, {
        recall_number: '25043',
        recallNumber: '25043',
      } as never);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining('recallNumber'),
        },
      });
      expect(wireText(result)).toContain('recallNumber');
      expect(mockGetByNumber).not.toHaveBeenCalled();
    });
  });
});
