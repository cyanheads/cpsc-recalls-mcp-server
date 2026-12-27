/**
 * @fileoverview Unit and linear-time tests for normalized search matching, CPSC character-class
 * upstream word generation, and country-of-manufacture matching.
 * @module tests/tools/text-match.test
 */

import { describe, expect, it } from 'vitest';
import {
  buildUpstreamWord,
  isBlankOrHasCountryWords,
  isBlankOrHasSearchWords,
  matchesManufacturerCountry,
  matchesNormalizedWords,
  normalizeCountryLabel,
  normalizeMatchText,
  tokenizeCountryWords,
  tokenizeSearchQuery,
} from '@/mcp-server/tools/text-match.js';

describe('text normalization and word matching', () => {
  it('folds apostrophes, marks, accents, special Latin letters, dashes, quotes, and standalone &', () => {
    expect(
      normalizeMatchText("Kohl's® & Lowe’s™ — Tylö Sløjd STARKİM ROGAŠKA A.Ş. Łódź Đakovo"),
    ).toBe('kohls and lowes - tylo slojd starkim rogaska a.s. lodz dakovo');
    expect(normalizeMatchText('H&M and AT&T')).toBe('h&m and at&t');
    expect(normalizeMatchText('10” fan and 8-« inches ^ `')).toBe('10" fan and 8-« inches ^ `');
  });

  it('strips balanced quotes around digit-ending tokens while preserving inch marks', () => {
    expect(tokenizeSearchQuery('"space heater"')).toEqual(['space', 'heater']);
    expect(tokenizeSearchQuery('“space heater”')).toEqual(['space', 'heater']);
    expect(tokenizeSearchQuery('"2024"')).toEqual(['2024']);
    expect(tokenizeSearchQuery('"CornuFe 90"')).toEqual(['cornufe', '90']);
    expect(tokenizeSearchQuery('"CR2032"')).toEqual(['cr2032']);
    expect(tokenizeSearchQuery('battery "CR2032"')).toEqual(['battery', 'cr2032']);
    expect(tokenizeSearchQuery('"10"')).toEqual(['10']);
    expect(tokenizeSearchQuery('“10”')).toEqual(['10']);
    expect(tokenizeSearchQuery('“CR2032”')).toEqual(['cr2032']);
    expect(tokenizeSearchQuery('("2024")')).toEqual(['(', '2024', ')']);
    expect(tokenizeSearchQuery('"foo" "10"')).toEqual(['foo', '10']);
    expect(tokenizeSearchQuery('10"')).toEqual(['10"']);
    expect(tokenizeSearchQuery('10" saw')).toEqual(['10"', 'saw']);
    expect(tokenizeSearchQuery('10” saw')).toEqual(['10"', 'saw']);
    expect(tokenizeSearchQuery('10" fan')).toEqual(['10"', 'fan']);
    expect(tokenizeSearchQuery('27” monitor')).toEqual(['27"', 'monitor']);
    expect(tokenizeSearchQuery('10" x 12"')).toEqual(['10"', 'x', '12"']);
    expect(tokenizeSearchQuery('"10" saw"')).toEqual(['10"', 'saw']);
    expect(tokenizeSearchQuery('“10" saw”')).toEqual(['10"', 'saw']);
    expect(tokenizeSearchQuery('10" "CR2032"')).toEqual(['10"', 'cr2032']);
    expect(tokenizeSearchQuery('Black & Decker')).toEqual(['black', 'and', 'decker']);
    expect(tokenizeSearchQuery('Black and Decker')).toEqual(['black', 'and', 'decker']);
    expect(tokenizeSearchQuery('Stoopher & Boots')).toEqual(['stoopher', 'and', 'boots']);
    expect(tokenizeSearchQuery('A & B')).toEqual(['a', 'and', 'b']);
    expect(tokenizeSearchQuery('Bed Bath & Beyond')).toEqual(['bed', 'bath', 'and', 'beyond']);
    expect(tokenizeSearchQuery('A&W C&T AT&T B&H')).toEqual(['a&w', 'c&t', 'at&t', 'b&h']);
    expect(tokenizeSearchQuery('&')).toEqual([]);
    expect(tokenizeSearchQuery('& &')).toEqual([]);
    expect(tokenizeSearchQuery('"&"')).toEqual([]);
    expect(tokenizeSearchQuery(' & — ')).toEqual([]);
  });

  it('distinguishes blank inputs from nonblank punctuation-only and standalone-& inputs', () => {
    expect(isBlankOrHasSearchWords('')).toBe(true);
    expect(isBlankOrHasSearchWords('   ')).toBe(true);
    expect(isBlankOrHasSearchWords('-')).toBe(true);
    expect(isBlankOrHasSearchWords('—')).toBe(true);
    expect(isBlankOrHasSearchWords('and')).toBe(true);
    expect(isBlankOrHasSearchWords('Black & Decker')).toBe(true);
    expect(isBlankOrHasSearchWords('A&W')).toBe(true);
    for (const empty of [
      '"',
      '""',
      '“”',
      '"""',
      "'",
      '’',
      '®',
      '™',
      '©',
      ' " ',
      '&',
      '& &',
      '"&"',
      ' & — ',
    ]) {
      expect(isBlankOrHasSearchWords(empty), empty).toBe(false);
    }
  });

  it('matches across normalized record fields regardless of spelling variant', () => {
    expect(matchesNormalizedWords(["Kohl's Department Stores"], tokenizeSearchQuery('Kohls'))).toBe(
      true,
    );
    expect(matchesNormalizedWords(['Kohls'], tokenizeSearchQuery("Kohl's"))).toBe(true);
    expect(matchesNormalizedWords(['Tylö Sauna Heaters'], tokenizeSearchQuery('Tylo sauna'))).toBe(
      true,
    );
    expect(matchesNormalizedWords(['STARKİM A.Ş.'], tokenizeSearchQuery('Starkim A.S.'))).toBe(
      true,
    );
    expect(matchesNormalizedWords(['ROGAŠKA'], tokenizeSearchQuery('Rogaska'))).toBe(true);
  });
});

describe('buildUpstreamWord', () => {
  it('splits on apostrophes/brackets/dashes/marks, skips and/&, strips trailing s when len >= 2, and expands classes', () => {
    expect(buildUpstreamWord('Tylo sauna', 200)).toBe('[sšş][aàáâãäå][uùúûü][nñ][aàáâãäå]');
    expect(buildUpstreamWord('Tylo', 200)).toBe('t[yýÿ][lł][oòóôõöø]');
    expect(buildUpstreamWord("O'Neill", 200)).toBe('[nñ][eèéêë][iìíîïıİ][lł][lł]');
    expect(buildUpstreamWord('Kohls', 200)).toBe('k[oòóôõöø]h[lł]');
    expect(buildUpstreamWord("Kohl's", 200)).toBe('k[oòóôõöø]h[lł]');
    expect(buildUpstreamWord('[mm][dd][yy]', 200)).toBe('mm');
    expect(buildUpstreamWord('H and M', 200)).toBe('h');
    expect(buildUpstreamWord('and', 200)).toBeUndefined();
    expect(buildUpstreamWord('&', 200)).toBeUndefined();
    expect(buildUpstreamWord('s', 200)).toBe('[sšş]');
    expect(buildUpstreamWord('H&M', 200)).toBe('h&m');
    expect(buildUpstreamWord('Black & Decker', 200)).toBe('[dđ][eèéêë][cç]k[eèéêë]r');
    expect(buildUpstreamWord('A&W', 200)).toBe('[aàáâãäå]&w');
    expect(buildUpstreamWord('C&T', 200)).toBe('[cç]&t');
  });

  it('caps URL-encoded byte length without cutting inside a character class', () => {
    const word = buildUpstreamWord('internationalization', 200);
    expect(word).toBeDefined();
    const encodedLen = new URLSearchParams({ w: word as string }).toString().length - 2;
    expect(encodedLen).toBeLessThanOrEqual(200);
    const opens = (word as string).match(/\[/g)?.length ?? 0;
    const closes = (word as string).match(/\]/g)?.length ?? 0;
    expect(opens).toBe(closes);
  });
});

describe('country normalization and matching', () => {
  it('normalizes country labels by stripping notes, leading The, trailing periods, and folding US aliases', () => {
    expect(normalizeCountryLabel('China (batteries)')).toBe('China');
    expect(normalizeCountryLabel('Vietnam (MMA008)')).toBe('Vietnam');
    expect(normalizeCountryLabel('United States (parts)')).toBe('United States');
    expect(normalizeCountryLabel('Netherlands')).toBe('Netherlands');
    expect(normalizeCountryLabel('The Netherlands')).toBe('Netherlands');
    expect(normalizeCountryLabel('The United States and Taiwan.')).toBe('United States and Taiwan');
    expect(normalizeCountryLabel('The Bahamas')).toBe('Bahamas');
    for (const alias of [
      'US',
      'U.S',
      'U.S.',
      'U.S.A',
      'U.S.A.',
      'USA',
      'The United States',
      'The U.S.',
      'United State',
      'United Stateso',
    ]) {
      expect(normalizeCountryLabel(alias), alias).toBe('United States');
    }
    expect(normalizeCountryLabel(' (note only) ')).toBeUndefined();
    expect(normalizeCountryLabel('...')).toBeUndefined();
    expect(normalizeCountryLabel('Austria')).toBe('Austria');
  });

  it('matches whole words per entry with US aliases including U.S without false-matching Austria, Australia, Cyprus, or Belarus', () => {
    for (const alias of ['US', 'U.S', 'U.S.', 'U.S.A', 'U.S.A.', 'USA', 'United States']) {
      const usWords = tokenizeCountryWords(alias);
      expect(usWords, alias).toEqual(['united', 'states']);
      expect(matchesManufacturerCountry(['United States'], usWords), alias).toBe(true);
      expect(matchesManufacturerCountry(['The United States and Taiwan.'], usWords), alias).toBe(
        true,
      );
      expect(matchesManufacturerCountry(['United State'], usWords), alias).toBe(true);
      expect(matchesManufacturerCountry(['United Stateso'], usWords), alias).toBe(true);
      expect(matchesManufacturerCountry(['U.S.'], usWords), alias).toBe(true);
      expect(matchesManufacturerCountry(['USA'], usWords), alias).toBe(true);
      expect(matchesManufacturerCountry(['Austria'], usWords), alias).toBe(false);
      expect(matchesManufacturerCountry(['Australia'], usWords), alias).toBe(false);
      expect(matchesManufacturerCountry(['Cyprus'], usWords), alias).toBe(false);
      expect(matchesManufacturerCountry(['Belarus'], usWords), alias).toBe(false);
      expect(
        matchesManufacturerCountry(['United Kingdom', 'Federated States'], usWords),
        alias,
      ).toBe(false);
    }
    expect(matchesManufacturerCountry(['Vietnam (MMA008)'], tokenizeCountryWords('Vietnam'))).toBe(
      true,
    );
    expect(matchesManufacturerCountry(['South Korea'], tokenizeCountryWords('Korea'))).toBe(true);
    expect(isBlankOrHasCountryWords('')).toBe(true);
    expect(isBlankOrHasCountryWords('...')).toBe(false);
  });

  it('stays linear on large inputs including line breaks and repeated quotes/digits', {
    timeout: 0,
  }, () => {
    const timePerCall = (fn: (s: string) => unknown, input: string): number => {
      const calls = Math.max(1, Math.ceil(320_000 / input.length));
      const start = process.threadCpuUsage();
      for (let i = 0; i < calls; i++) fn(input);
      const elapsed = process.threadCpuUsage(start);
      return (elapsed.user + elapsed.system) / 1_000 / calls;
    };
    const cases: Array<[fn: (s: string) => unknown, make: (n: number) => string]> = [
      [normalizeMatchText, (n: number) => `${'a & b '.repeat(Math.floor(n / 6))}\ny`],
      [normalizeMatchText, (n: number) => '  \r\n'.repeat(Math.floor(n / 4))],
      [normalizeMatchText, (n: number) => '('.repeat(n)],
      [tokenizeSearchQuery, (n: number) => '"10" '.repeat(Math.floor(n / 5))],
      [tokenizeSearchQuery, (n: number) => '"'.repeat(n)],
      [tokenizeSearchQuery, (n: number) => '1"'.repeat(Math.floor(n / 2))],
    ];
    for (const [fn, make] of cases) {
      const small = make(5_000);
      const large = make(320_000);
      timePerCall(fn, small);
      timePerCall(fn, large);
      let minRatio = Number.POSITIVE_INFINITY;
      for (let trial = 0; trial < 3; trial++) {
        const tSmall = timePerCall(fn, small);
        const tLarge = timePerCall(fn, large);
        minRatio = Math.min(minRatio, tLarge / Math.max(tSmall, 0.001));
        expect(tLarge).toBeLessThan(1_000);
      }
      expect(minRatio).toBeLessThan(256);
    }
  });
});
