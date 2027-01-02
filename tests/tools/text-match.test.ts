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
import { timeAcrossSizes } from '../linear-time.js';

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

  it('matches qualifying hyphenated words against literal, spaced, and joined forms at word boundaries', () => {
    // bed-rail and Unicode dash variants match literal, spaced, and joined, not separated or across fields.
    for (const query of ['bed-rail', 'bed–rail', 'bed—rail', '"bed-rail"']) {
      const words = tokenizeSearchQuery(query);
      expect(matchesNormalizedWords(['Portable Bed-Rail'], words), `${query} literal`).toBe(true);
      expect(matchesNormalizedWords(['Portable Bed Rail'], words), `${query} spaced`).toBe(true);
      expect(matchesNormalizedWords(['Bed rail for toddlers'], words), `${query} start`).toBe(true);
      expect(matchesNormalizedWords(['Toddler Bedrail'], words), `${query} joined`).toBe(true);
      expect(matchesNormalizedWords(['Bedrail'], words), `${query} joined start`).toBe(true);
      expect(matchesNormalizedWords(['Portable Bed Safety Rail'], words), `${query} sep`).toBe(
        false,
      );
      expect(matchesNormalizedWords(['My Bed', 'Safety Rail'], words), `${query} newline`).toBe(
        false,
      );
      expect(matchesNormalizedWords(['Bed', 'Rail'], words), `${query} adjacent fields`).toBe(
        false,
      );
      expect(matchesNormalizedWords(['Flatbed Rail'], words), `${query} mid-word spaced`).toBe(
        false,
      );
      expect(matchesNormalizedWords(['Flatbedrail'], words), `${query} mid-word joined`).toBe(
        false,
      );
    }

    // t-shirt matches literal, spaced, joined (including plurals) and excludes sweatshirt.
    const tshirt = tokenizeSearchQuery('t-shirt');
    expect(matchesNormalizedWords(['Cotton T-Shirt'], tshirt)).toBe(true);
    expect(matchesNormalizedWords(['Cotton T Shirt'], tshirt)).toBe(true);
    expect(matchesNormalizedWords(['Cotton TShirt'], tshirt)).toBe(true);
    expect(matchesNormalizedWords(['Cotton TShirts'], tshirt)).toBe(true);
    expect(matchesNormalizedWords(['Cotton Sweatshirt'], tshirt)).toBe(false);
    expect(matchesNormalizedWords(['Sweatshirt and TShirt'], tshirt)).toBe(true);
    expect(matchesNormalizedWords(['Sweatshirt', 'TShirt'], tshirt)).toBe(true);

    // wi-fi matches literal, spaced, and joined at word boundaries (not mid-word or split).
    const wifi = tokenizeSearchQuery('wi-fi');
    expect(matchesNormalizedWords(['WiOn Indoor In-wall Wi-Fi Switches'], wifi)).toBe(true);
    expect(matchesNormalizedWords(['Smart Wi Fi Switch'], wifi)).toBe(true);
    expect(matchesNormalizedWords(['Emerson Branded Sensi WiFi thermostats'], wifi)).toBe(true);
    expect(matchesNormalizedWords(['Wifi/Wifi0306 Magnetic Games'], wifi)).toBe(true);
    expect(matchesNormalizedWords(['Emerson branded SensiWiFi thermostats'], wifi)).toBe(false);
    expect(matchesNormalizedWords(['Toy with a smooth finish'], wifi)).toBe(false);

    // Mixed letter/digit and multi-dash compounds.
    expect(matchesNormalizedWords(['3 in 1 High Chair'], tokenizeSearchQuery('3-in-1'))).toBe(true);
    expect(matchesNormalizedWords(['3in1 High Chair'], tokenizeSearchQuery('3-in-1'))).toBe(true);
    expect(matchesNormalizedWords(['13in1 Tool'], tokenizeSearchQuery('3-in-1'))).toBe(false);
    expect(matchesNormalizedWords(['23 in 1 Tool'], tokenizeSearchQuery('3-in-1'))).toBe(false);
    expect(matchesNormalizedWords(['10 Inch Fan'], tokenizeSearchQuery('10-inch'))).toBe(true);
    expect(matchesNormalizedWords(['10inch Fan'], tokenizeSearchQuery('10-inch'))).toBe(true);
    expect(matchesNormalizedWords(['110 inch Fan'], tokenizeSearchQuery('10-inch'))).toBe(false);
    expect(matchesNormalizedWords(['Lectric eBikes'], tokenizeSearchQuery('e-bike'))).toBe(true);
    expect(matchesNormalizedWords(['Electric (ebikes)'], tokenizeSearchQuery('e-bike'))).toBe(true);
    expect(matchesNormalizedWords(['E Bike Charger'], tokenizeSearchQuery('e-bike'))).toBe(true);
    expect(matchesNormalizedWords(['Somebike'], tokenizeSearchQuery('e-bike'))).toBe(false);
    expect(matchesNormalizedWords(['Plug In Heater'], tokenizeSearchQuery('plug-in'))).toBe(true);
    expect(matchesNormalizedWords(['Plugin Heater'], tokenizeSearchQuery('plug-in'))).toBe(true);
    expect(matchesNormalizedWords(['All In One Printer'], tokenizeSearchQuery('all-in-one'))).toBe(
      true,
    );
    expect(matchesNormalizedWords(['Allinone Printer'], tokenizeSearchQuery('all-in-one'))).toBe(
      true,
    );
    expect(
      matchesNormalizedWords(
        ['Portable Air Conditioners'],
        tokenizeSearchQuery('air-conditioners'),
      ),
    ).toBe(true);
    expect(
      matchesNormalizedWords(['General Electric'], tokenizeSearchQuery('General-Electric')),
    ).toBe(true);

    // Consecutive 1-character segments, mixed qualifying + digit-digit dashes, and combined folding.
    expect(matchesNormalizedWords(['a a a'], tokenizeSearchQuery('a-a-a'))).toBe(true);
    expect(matchesNormalizedWords(['aaa'], tokenizeSearchQuery('a-a-a'))).toBe(true);
    expect(matchesNormalizedWords(['10-20 inch saw'], tokenizeSearchQuery('10-20-inch'))).toBe(
      true,
    );
    expect(matchesNormalizedWords(['10 20 inch saw'], tokenizeSearchQuery('10-20-inch'))).toBe(
      false,
    );
    expect(
      matchesNormalizedWords(
        ["Kohl's® Tylö Sauna & 10” Fan"],
        tokenizeSearchQuery('"Kohl\'s" Tylö–sauna & 10"'),
      ),
    ).toBe(true);
    expect(matchesNormalizedWords(["Children's Toy"], tokenizeSearchQuery("children's-toy"))).toBe(
      true,
    );
    expect(matchesNormalizedWords(['Sensi WiFi'], tokenizeSearchQuery('Wi-Fi®'))).toBe(true);

    // Astral Unicode code points (UTF-16 surrogate pairs) at dashes and word boundaries.
    expect(matchesNormalizedWords(['𝐀tshirt'], tshirt)).toBe(false);
    expect(matchesNormalizedWords(['😀tshirt'], tshirt)).toBe(true);
    expect(matchesNormalizedWords(['𝐀 𝐛'], tokenizeSearchQuery('𝐀-𝐛'))).toBe(true);
    expect(matchesNormalizedWords(['𝐀𝐛'], tokenizeSearchQuery('𝐀-𝐛'))).toBe(true);
    expect(matchesNormalizedWords(['𝐜𝐀𝐛'], tokenizeSearchQuery('𝐀-𝐛'))).toBe(false);
  });

  it('keeps digit-digit, edge, doubled, standalone, and inch-mark dashes literal and leaves spaced queries unchanged', () => {
    // Digit-digit stays literal.
    expect(matchesNormalizedWords(['Model 10-20'], tokenizeSearchQuery('10-20'))).toBe(true);
    expect(matchesNormalizedWords(['Model 10 20'], tokenizeSearchQuery('10-20'))).toBe(false);
    expect(matchesNormalizedWords(['Model 1020'], tokenizeSearchQuery('10-20'))).toBe(false);
    expect(matchesNormalizedWords(['Notice 25-036'], tokenizeSearchQuery('25-036'))).toBe(true);
    expect(matchesNormalizedWords(['Notice 25 036'], tokenizeSearchQuery('25-036'))).toBe(false);
    expect(matchesNormalizedWords(['Notice 25036'], tokenizeSearchQuery('25-036'))).toBe(false);

    // Leading, trailing, doubled, standalone, and punctuation-adjacent dashes stay literal.
    expect(matchesNormalizedWords(['bed-rail'], tokenizeSearchQuery('-rail'))).toBe(true);
    expect(matchesNormalizedWords(['bed rail'], tokenizeSearchQuery('-rail'))).toBe(false);
    expect(matchesNormalizedWords(['bedrail'], tokenizeSearchQuery('-rail'))).toBe(false);
    expect(matchesNormalizedWords(['bed-rail'], tokenizeSearchQuery('bed-'))).toBe(true);
    expect(matchesNormalizedWords(['bed rail'], tokenizeSearchQuery('bed-'))).toBe(false);
    expect(matchesNormalizedWords(['bed--rail'], tokenizeSearchQuery('bed--rail'))).toBe(true);
    expect(matchesNormalizedWords(['bed rail'], tokenizeSearchQuery('bed--rail'))).toBe(false);
    expect(matchesNormalizedWords(['bedrail'], tokenizeSearchQuery('bed--rail'))).toBe(false);
    expect(matchesNormalizedWords(['bed-rail'], tokenizeSearchQuery('-'))).toBe(true);
    expect(matchesNormalizedWords(['bed rail'], tokenizeSearchQuery('-'))).toBe(false);
    expect(matchesNormalizedWords(['10" fan'], tokenizeSearchQuery('10"'))).toBe(true);
    expect(matchesNormalizedWords(['10"-fan'], tokenizeSearchQuery('10"-fan'))).toBe(true);
    expect(matchesNormalizedWords(['10" fan'], tokenizeSearchQuery('10"-fan'))).toBe(false);
    expect(matchesNormalizedWords(['10"fan'], tokenizeSearchQuery('10"-fan'))).toBe(false);

    // Spaced and non-hyphenated queries stay unchanged.
    expect(matchesNormalizedWords(['bed-rail'], tokenizeSearchQuery('bed rail'))).toBe(true);
    expect(matchesNormalizedWords(['bedrail'], tokenizeSearchQuery('bed rail'))).toBe(true);
    expect(matchesNormalizedWords(['bed safety rail'], tokenizeSearchQuery('bed rail'))).toBe(true);
    expect(isBlankOrHasSearchWords('-')).toBe(true);
  });

  it('matches 500-char repeated-hyphen queries in linear time across 5k and 80k haystacks', {
    timeout: 0,
  }, () => {
    const repeatedDash = tokenizeSearchQuery(`${'a-'.repeat(249)}a`);
    const repeatedDashMiss = tokenizeSearchQuery(`${'a-'.repeat(249)}z`);
    const overlappingSpaced = tokenizeSearchQuery(`${'b-ab'.repeat(124)}-b`);
    const cases: Array<[words: readonly string[], make: (n: number) => string, expected: boolean]> =
      [
        [repeatedDash, (n) => `b${'a'.repeat(n)}`, false],
        [overlappingSpaced, (n) => 'ab '.repeat(Math.floor(n / 3)), false],
        [repeatedDashMiss, (n) => `${'a '.repeat(Math.floor(n / 2))}\ny`, false],
        [repeatedDash, (n) => '  \r\n'.repeat(Math.floor(n / 4)), false],
        [repeatedDash, (n) => `${'a-'.repeat(Math.floor(n / 2))}\ny`, true],
      ];
    for (const [words, make, expected] of cases) {
      const { ms80k, ratio } = timeAcrossSizes(make, (haystack) => {
        const matched = matchesNormalizedWords([haystack], words);
        if (matched !== expected) {
          throw new Error(
            `Unexpected match result ${String(matched)} (expected ${String(expected)})`,
          );
        }
      });
      expect(ratio).toBeLessThan(64);
      expect(ms80k).toBeLessThan(100);
    }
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
    // Hyphenated queries split on \p{Pd} and minus into dash-free SQL Server patterns.
    expect(buildUpstreamWord('bed-rail', 200)).toBe('r[aàáâãäå][iìíîïıİ][lł]');
    expect(buildUpstreamWord('bed–rail', 200)).toBe('r[aàáâãäå][iìíîïıİ][lł]');
    expect(buildUpstreamWord('General-Electric', 200)).toBe(
      '[eèéêë][lł][eèéêë][cç]tr[iìíîïıİ][cç]',
    );
    expect(buildUpstreamWord('air-conditioners', 200)).toBe(
      '[cç][oòóôõöø][nñ][dđ][iìíîïıİ]t[iìíîïıİ]',
    );
    expect(buildUpstreamWord('t-shirt', 200)).toBe('[sšş]h[iìíîïıİ]rt');
    expect(buildUpstreamWord('wi-fi', 200)).toBe('w[iìíîïıİ]');
    expect(buildUpstreamWord('3-in-1', 200)).toBe('[iìíîïıİ][nñ]');
    expect(buildUpstreamWord('10-inch', 200)).toBe('[iìíîïıİ][nñ][cç]h');
    expect(buildUpstreamWord('10-20', 200)).toBe('10');
    expect(buildUpstreamWord('25-036', 200)).toBe('036');
    expect(buildUpstreamWord('-rail', 200)).toBe('r[aàáâãäå][iìíîïıİ][lł]');
    expect(buildUpstreamWord('bed-', 200)).toBe('b[eèéêë][dđ]');
    expect(buildUpstreamWord('bed--rail', 200)).toBe('r[aàáâãäå][iìíîïıİ][lł]');
    expect(buildUpstreamWord('-', 200)).toBeUndefined();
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
