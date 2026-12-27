/**
 * @fileoverview Tests for recall-notice provenance schema, notice URL rendering, and
 * fiscal-year CPSC notice URL derivation.
 * @module tests/tools/recall-notice.test
 */

import { readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { describe, expect, it } from 'vitest';
import {
  deriveCpscNoticeUrl,
  noticeSchema,
  recallNotice,
  renderNotice,
  SOURCE_NOTE,
} from '@/mcp-server/tools/recall-notice.js';
import { timeAcrossSizes } from '../linear-time.js';

const BANNED_MECHANICS = [
  /client[- ]side/i,
  /\bupstream\b/i,
  /\bAPI\b/,
  /error row/i,
  /\barray\b/i,
];

describe('recall-notice', () => {
  describe('characterization of existing behavior', () => {
    it('keeps official CPSC URLs intact with no data quality note or corrected URL', () => {
      const notes: string[] = [];
      const official = 'https://www.cpsc.gov/Recalls/2025/acme-widget';
      expect(recallNotice(official, notes)).toEqual({ cpsc_url: official });
      expect(notes).toEqual([]);
      expect(renderNotice('View recall', { cpsc_url: official })).toBe(
        `[View recall](<${official}>)`,
      );
    });

    it('repairs malformed scheme prefixes and keeps source + corrected rendering byte-identical', () => {
      const notes: string[] = [];
      const bad = 'hhttps://www.cpsc.gov/Recalls/2025/acme-widget';
      const repaired = 'https://www.cpsc.gov/Recalls/2025/acme-widget';
      const notice = recallNotice(bad, notes);

      expect(notice).toEqual({ cpsc_url: bad, cpsc_url_corrected: repaired });
      expect(notes).toEqual(['Malformed cpsc_url. Use cpsc_url_corrected for verification.']);
      expect(renderNotice('View recall', notice)).toBe(
        `cpsc_url: \`${bad}\`\ncpsc_url_corrected (server-derived): [View recall](<${repaired}>)`,
      );
    });

    it('renders non-official URLs as code-span lines without creating links', () => {
      const notes: string[] = [];
      const bad = 'https://cpsc.gov.example.org/a\n\n[go](https://example.org)';
      const notice = recallNotice(bad, notes);

      expect(notice).toEqual({ cpsc_url: bad });
      expect(notes).toEqual(['Invalid cpsc_url. Look up the recall number on the CPSC website.']);
      expect(renderNotice('CPSC page', notice)).toBe(
        'cpsc_url: `https://cpsc.gov.example.org/a`\n\n`[go](https://example.org)`',
      );
    });

    it('retains required SOURCE_NOTE provenance phrasing and avoids banned terms', () => {
      expect(SOURCE_NOTE).toContain(
        'Recall fields are CPSC record text, with HTML markup and character codes converted to plain text',
      );
      expect(SOURCE_NOTE).toContain('cpsc_url');
      expect(SOURCE_NOTE).not.toMatch(/verbatim|unedited/);
      for (const pattern of BANNED_MECHANICS) {
        expect(SOURCE_NOTE).not.toMatch(pattern);
      }
    });
  });

  describe('optional cpsc_url and independent renderNotice parity', () => {
    it('allows omitted cpsc_url on noticeSchema with or without cpsc_url_corrected', () => {
      expect(
        noticeSchema.safeParse({
          cpsc_url_corrected: 'https://www.cpsc.gov/Recalls/2026/Weber-Recalls',
        }).success,
      ).toBe(true);
      expect(noticeSchema.safeParse({}).success).toBe(true);
    });

    it('describes both repaired prefixes and server-derived links with no banned terms or + joins', () => {
      const schemaJson = z.toJSONSchema(noticeSchema);
      const props = schemaJson.properties as Record<string, { description?: string }>;
      const urlDesc = props.cpsc_url?.description ?? '';
      const corrDesc = props.cpsc_url_corrected?.description ?? '';

      expect(urlDesc.length).toBeGreaterThan(0);
      expect(corrDesc.length).toBeGreaterThan(0);
      expect(corrDesc).toMatch(/scheme prefix/i);
      expect(corrDesc).toMatch(/omit/i);
      for (const desc of [urlDesc, corrDesc]) {
        for (const pattern of BANNED_MECHANICS) {
          expect(desc).not.toMatch(pattern);
        }
      }

      const source = readFileSync(
        new URL('../../src/mcp-server/tools/recall-notice.ts', import.meta.url),
        'utf8',
      );
      const joined = source
        .split('\n')
        .filter((line) => /['"`]\s*\+\s*$/.test(line) || /^\s*\+\s*['"`]/.test(line));
      expect(joined).toEqual([]);
    });

    it('renders absent cpsc_url with official cpsc_url_corrected as labeled server-derived link', () => {
      const derived =
        'https://www.cpsc.gov/Recalls/2026/Weber-Recalls-Over-3-2-Million-Metal-Wire-Bristle-Grill-Brushes-Due-to-Ingestion-Hazard';
      expect(renderNotice('View recall', { cpsc_url_corrected: derived })).toBe(
        `cpsc_url_corrected (server-derived): [View recall](<${derived}>)`,
      );
    });

    it('renders absent cpsc_url with non-official cpsc_url_corrected safely as code-span lines', () => {
      const unsafe = 'javascript:alert(1)\n\n[click](https://evil.example)';
      expect(renderNotice('View recall', { cpsc_url_corrected: unsafe })).toBe(
        'cpsc_url_corrected (server-derived): `javascript:alert(1)`\n\n`[click](https://evil.example)`',
      );
    });

    it('renders both official cpsc_url and cpsc_url_corrected independently (format-parity)', () => {
      const source = 'https://www.cpsc.gov/Recalls/2025/source';
      const derived = 'https://www.cpsc.gov/Recalls/2025/derived';
      expect(renderNotice('View recall', { cpsc_url: source, cpsc_url_corrected: derived })).toBe(
        `[View recall](<${source}>)\ncpsc_url_corrected (server-derived): [View recall](<${derived}>)`,
      );
    });

    it('renders both non-official synthetic strings independently without creating links', () => {
      const rendered = renderNotice('View recall', {
        cpsc_url: 'synthetic-url-value',
        cpsc_url_corrected: 'synthetic-corrected-value',
      });
      expect(rendered).toBe(
        'cpsc_url: `synthetic-url-value`\ncpsc_url_corrected (server-derived): `synthetic-corrected-value`',
      );
    });

    it('renders explicit fallback when neither cpsc_url nor cpsc_url_corrected is present', () => {
      expect(renderNotice('View recall', {})).toBe('No CPSC notice URL available.');
    });
  });

  describe('deriveCpscNoticeUrl', () => {
    const derive = deriveCpscNoticeUrl;

    it.each([
      [
        '26-760',
        '2026-09-10',
        'SHEIN Distribution Corporation Recalls Bear-Shaped Refrigerator Magnets Due to Risk of Serious Injury or Death from Magnet Ingestion; Violate Mandatory Standard for Magnets',
        'https://www.cpsc.gov/Recalls/2026/SHEIN-Distribution-Corporation-Recalls-Bear-Shaped-Refrigerator-Magnets-Due-to-Risk-of-Serious-Injury-or-Death-from-Magnet-Ingestion-Violate-Mandatory-Standard-for-Magnets',
      ],
      [
        '26-439',
        '2026-04-23',
        'Lil Pick Up Recalls Youth All-Terrain Vehicles (ATVs) Due to Risk of Serious Injury or Death from Crash and Burn Hazards; Violates Mandatory Standard for ATVs; One Death Reported',
        'https://www.cpsc.gov/Recalls/2026/Lil-Pick-Up-Recalls-Youth-All-Terrain-Vehicles-ATVs-Due-to-Risk-of-Serious-Injury-or-Death-from-Crash-and-Burn-Hazards-Violates-Mandatory-Standard-for-ATVs-One-Death-Reported',
      ],
      [
        '26-418',
        '2026-04-16',
        'Casely Reannounces Recall of Wireless Portable Power Banks Due to Risk of Serious Injury or Death from Fire and Burn Hazards; One Fatality Reported After 2025 Recall',
        'https://www.cpsc.gov/Recalls/2026/Casely-Reannounces-Recall-of-Wireless-Portable-Power-Banks-Due-to-Risk-of-Serious-Injury-or-Death-from-Fire-and-Burn-Hazards-One-Fatality-Reported-After-2025-Recall',
      ],
      [
        '26-282',
        '2026-02-26',
        'Weber Recalls Over 3.2 Million Metal Wire Bristle Grill Brushes Due to Ingestion Hazard',
        'https://www.cpsc.gov/Recalls/2026/Weber-Recalls-Over-3-2-Million-Metal-Wire-Bristle-Grill-Brushes-Due-to-Ingestion-Hazard',
      ],
      [
        '25-466',
        '2025-09-18',
        'Anker Power Banks Recalled Due to Fire and Burn Hazards; Manufactured by Anker Innovations',
        'https://www.cpsc.gov/Recalls/2025/Anker-Power-Banks-Recalled-Due-to-Fire-and-Burn-Hazards-Manufactured-by-Anker-Innovations',
      ],
      [
        '25-163',
        '2025-02-27',
        'Allesin Blackout Roller Window Shades Recalled Due to Strangulation and Entanglement Hazards and Risk of Serious Injury or Death; Violation of Federal Regulations for Window Coverings; Sold Exclusively on Amazon.com by Allesin',
        'https://www.cpsc.gov/Recalls/2025/Allesin-Blackout-Roller-Window-Shades-Recalled-Due-to-Strangulation-and-Entanglement-Hazards-and-Risk-of-Serious-Injury-or-Death-Violation-of-Federal-Regulations-for-Window-Coverings-Sold-Exclusively-on-Amazon-com-by-Allesin',
      ],
      [
        '16-039 (Oct-Dec FY boundary)',
        '2015-11-18',
        'Recalled Products Sold by Home Depot After Recalls Were Announced',
        'https://www.cpsc.gov/Recalls/2016/Recalled-Products-Sold-by-Home-Depot-After-Recalls-Were-Announced',
      ],
      [
        '10-073 (Oct-Dec FY boundary)',
        '2009-12-14',
        'Window Covering Safety Council Recalls to Repair All Roman and Roll-Up Blinds Due to Risk of Strangulation',
        'https://www.cpsc.gov/Recalls/2010/Window-Covering-Safety-Council-Recalls-to-Repair-All-Roman-and-Roll-Up-Blinds-Due-to-Risk-of-Strangulation',
      ],
    ])('derives verified recall URL for %s', (_label, date, title, expected) => {
      expect(derive('Recalls', date, title)).toBe(expected);
    });

    it.each([
      [
        '27-155',
        '2026-12-17',
        'CPSC Warns Consumers to Stop Using OurFunToys Youth All-Terrain Vehicles (ATVs) Immediately Due to Risk of Serious Injury or Death from Crash and Laceration Hazards; Violate Mandatory Standard for ATVs',
        'https://www.cpsc.gov/Warnings/2027/CPSC-Warns-Consumers-to-Stop-Using-OurFunToys-Youth-All-Terrain-Vehicles-ATVs-Immediately-Due-to-Risk-of-Serious-Injury-or-Death-from-Crash-and-Laceration-Hazards-Violate-Mandatory-Standard-for-ATVs',
      ],
      [
        '27-119',
        '2026-12-03',
        'CPSC Warns Consumers to Stop Using The Original RestNest Infant Support Cushions Immediately Due to Risk of Serious Injury or Death from Suffocation and Strangulation Hazards; Violate Mandatory Standard for Infant Support Cushions',
        'https://www.cpsc.gov/Warnings/2027/CPSC-Warns-Consumers-to-Stop-Using-The-Original-RestNest-Infant-Support-Cushions-Immediately-Due-to-Risk-of-Serious-Injury-or-Death-from-Suffocation-and-Strangulation-Hazards-Violate-Mandatory-Standard-for-Infant-Support-Cushions',
      ],
      [
        '25-327',
        '2025-06-05',
        'CPSC Warns Consumers to Immediately Stop Using NEWDERY Power Banks Due to Fire and Burn Hazards; Risk of Serious Injury or Death; Sold Exclusively on Amazon.com',
        'https://www.cpsc.gov/Warnings/2025/CPSC-Warns-Consumers-to-Immediately-Stop-Using-NEWDERY-Power-Banks-Due-to-Fire-and-Burn-Hazards-Risk-of-Serious-Injury-or-Death-Sold-Exclusively-on-Amazon-com',
      ],
      [
        'unnumbered Mueller Austria',
        '2020-05-28',
        'Consumer Alert: CPSC and Mueller Austria Warn Consumers to Stop Using Select Versions of Onion Chopper Pro to Avoid Injury',
        'https://www.cpsc.gov/Warnings/2020/Consumer-Alert-CPSC-and-Mueller-Austria-Warn-Consumers-to-Stop-Using-Select-Versions-of-Onion-Chopper-Pro-to-Avoid-Injury',
      ],
      [
        '26-547 (curly quotes)',
        '2026-06-11',
        'CPSC Warns Consumers to Stop Using Darice “Timeless Minis” Miniature Red Wagons, Chairs and Watering Cans Immediately Due to Risk of Injury from Lead Poisoning; Violate Federal Ban for Lead in Paint',
        'https://www.cpsc.gov/Warnings/2026/CPSC-Warns-Consumers-to-Stop-Using-Darice-Timeless-Minis-Miniature-Red-Wagons-Chairs-and-Watering-Cans-Immediately-Due-to-Risk-of-Injury-from-Lead-Poisoning-Violate-Federal-Ban-for-Lead-in-Paint',
      ],
      [
        '27-057 (slash + Oct FY)',
        '2026-10-29',
        'CPSC Warns Consumers to Stop Using GuardianSense/ KLTseanife Combination Smoke and Carbon Monoxide Detectors Immediately Due to Risk of Serious Injury or Death from Fire Hazard',
        'https://www.cpsc.gov/Warnings/2027/CPSC-Warns-Consumers-to-Stop-Using-GuardianSense-KLTseanife-Combination-Smoke-and-Carbon-Monoxide-Detectors-Immediately-Due-to-Risk-of-Serious-Injury-or-Death-from-Fire-Hazard',
      ],
      [
        '27-048 (trailing curly apostrophe + Oct FY)',
        '2026-10-29',
        'CPSC Warns Consumers to Stop Using Magnetic Sensory Fidget Balls Immediately Due to Risk of Serious Injury or Death from Magnet Ingestion; Violate Mandatory Standard for Magnets; Sold by Wnd and Clouds’',
        'https://www.cpsc.gov/Warnings/2027/CPSC-Warns-Consumers-to-Stop-Using-Magnetic-Sensory-Fidget-Balls-Immediately-Due-to-Risk-of-Serious-Injury-or-Death-from-Magnet-Ingestion-Violate-Mandatory-Standard-for-Magnets-Sold-by-Wnd-and-Clouds',
      ],
    ])('derives verified warning URL for %s', (_label, date, title, expected) => {
      expect(derive('Warnings', date, title)).toBe(expected);
    });

    it('handles Sep 30 vs Oct 1 fiscal year boundary and HTML entities in title', () => {
      expect(derive('Recalls', '2026-09-30', 'Briggs &amp; Stratton&nbsp;Recall')).toBe(
        'https://www.cpsc.gov/Recalls/2026/Briggs-Stratton-Recall',
      );
      expect(derive('Recalls', '2026-10-01', "Children's &quot;Smart&quot; Toy")).toBe(
        'https://www.cpsc.gov/Recalls/2027/Childrens-Smart-Toy',
      );
    });

    it('returns undefined for invalid dates or titles that collapse to an empty slug', () => {
      expect(derive('Recalls', '', 'Valid Title')).toBeUndefined();
      expect(derive('Recalls', '2026-02-31', 'Valid Title')).toBeUndefined();
      expect(derive('Recalls', '2026-13-01', 'Valid Title')).toBeUndefined();
      expect(derive('Recalls', 'December 17, 2026', 'Valid Title')).toBeUndefined();
      expect(derive('Recalls', '2026-05-01', '   ')).toBeUndefined();
      expect(derive('Recalls', '2026-05-01', '!!! "" — ‘ ’')).toBeUndefined();
    });

    it('runs in linear time on adversarial punctuation/hyphen runs', () => {
      const { ms80k, ratio } = timeAcrossSizes(
        (length) => `${'-'.repeat(length - 2)}a!`,
        (title) => derive('Recalls', '2026-05-01', title),
      );
      expect(ratio).toBeLessThan(64);
      expect(ms80k).toBeLessThan(50);
    });
  });
});
