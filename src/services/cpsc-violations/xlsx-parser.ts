/**
 * @fileoverview Zero-dependency `node:zlib` ZIP reader and linear-time OOXML parser for
 * CPSC Notices of Violation (`.xlsx`) workbooks with strict zip-bomb bounds.
 * @module services/cpsc-violations/xlsx-parser
 */

import { inflateRawSync } from 'node:zlib';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { normalizeRequestedAction, type ViolationRecord } from './types.js';

/** Maximum accepted `.xlsx` archive byte size (16 MiB). */
export const MAX_XLSX_BYTES = 16 * 1024 * 1024;

/** Maximum accepted number of ZIP central-directory entries. */
export const MAX_ZIP_ENTRIES = 200;

/** Maximum uncompressed byte size permitted for any single inflated ZIP member (32 MiB). */
export const MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

/** Maximum cumulative uncompressed bytes inflated across all members read from one workbook (64 MiB). */
export const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

const EOCD_SIGNATURE = 0x06054b50;
const CD_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const EOCD_MIN_SIZE = 22;
const MAX_ZIP_COMMENT_BYTES = 65_535;
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;

const TARGET_SHEET_NAME = 'NOV Data';
const WORKBOOK_PATH = 'xl/workbook.xml';
const WORKBOOK_RELS_PATH = 'xl/_rels/workbook.xml.rels';
const DEFAULT_SHARED_STRINGS_PATH = 'xl/sharedStrings.xml';
const SHARED_STRINGS_REL_SUFFIX = '/sharedStrings';

const REQUIRED_HEADERS = [
  'NOV Date',
  'PRODUCT NAME',
  'MODEL NO',
  'VIO 1 DESC',
  'VIO 1 CITATION',
  'ACTION REQUESTED',
  'FIRM NAME',
  'COUNTRY',
] as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const EXCEL_1900_EPOCH_PRE_LEAP_MS = Date.UTC(1899, 11, 31);
const EXCEL_1900_EPOCH_POST_LEAP_MS = Date.UTC(1899, 11, 30);
const EXCEL_1904_EPOCH_MS = Date.UTC(1904, 0, 1);

const MONTH_YEAR_PATTERN = /^([A-Za-z]+)[.,]?\s+(\d{4})$/;
const ISO_MONTH_PATTERN = /^(\d{4})-(\d{2})$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const US_DATE_PATTERN = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const INTEGER_DIGITS_PATTERN = /^-?\d+$/;
const YEAR_MONTH_PREFIX_PATTERN = /^\d{4}-\d{2}/;

/** Prototype-safe English month names (full and common abbreviations) for deterministic date parsing. */
const MONTHS_BY_NAME = new Map<string, number>([
  ['january', 1],
  ['jan', 1],
  ['february', 2],
  ['feb', 2],
  ['march', 3],
  ['mar', 3],
  ['april', 4],
  ['apr', 4],
  ['may', 5],
  ['june', 6],
  ['jun', 6],
  ['july', 7],
  ['jul', 7],
  ['august', 8],
  ['aug', 8],
  ['september', 9],
  ['sep', 9],
  ['sept', 9],
  ['october', 10],
  ['oct', 10],
  ['november', 11],
  ['nov', 11],
  ['december', 12],
  ['dec', 12],
]);

/** Named XML entities decoded during OOXML attribute and element parsing. */
const XML_NAMED_ENTITIES = new Map<string, string>([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
]);

/** Output returned by {@link parseViolationsXlsx} and {@link parseWorksheetXml}. */
export interface ParsedViolationsWorkbook {
  readonly dataThrough: string;
  readonly violations: ViolationRecord[];
}

interface ZipEntry {
  readonly compressedSize: number;
  readonly flags: number;
  readonly localHeaderOffset: number;
  readonly method: number;
  readonly name: string;
  readonly uncompressedSize: number;
}

interface ZipArchive {
  readonly buffer: Buffer;
  readonly cdOffset: number;
  readonly entries: Map<string, ZipEntry>;
  totalInflatedBytes: number;
}

interface WorkbookSheetInfo {
  readonly date1904: boolean;
  readonly rId: string;
}

interface ParsedCell {
  readonly isNumeric: boolean;
  readonly value: string;
}

interface RequiredColumnMap {
  readonly action: number;
  readonly citation: number;
  readonly country: number;
  readonly firm: number;
  readonly model: number;
  readonly novDate: number;
  readonly product: number;
  readonly violation: number;
}

/** Throws a non-retryable `upstream_error` for invalid, oversized, or schema-drifted workbooks. */
function workbookError(message: string, cause?: unknown): never {
  throw serviceUnavailable(
    message,
    { reason: 'upstream_error', retryable: false },
    cause !== undefined ? { cause } : undefined,
  );
}

/** True when `code` is ASCII whitespace (` `, `\t`, `\r`, `\n`). */
function isXmlWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a;
}

/** True when `code` can validly terminate an XML tag name (whitespace, `>`, or `/`). */
function isTagNameBoundary(code: number): boolean {
  return isXmlWhitespace(code) || code === 0x3e /* > */ || code === 0x2f /* / */;
}

/** True when `code` is a stray non-whitespace control character (`C0` except tab/LF/CR, `DEL`, or `C1`). */
function isStrayControlCode(code: number): boolean {
  return (
    (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
    (code >= 0x7f && code <= 0x9f)
  );
}

/** Parses one ASCII hex digit to `0..15`, or `-1` when not hex. */
function hexDigitValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

/**
 * Decodes XML named and numeric character references in one linear pass without regex
 * backtracking. Unknown or out-of-range references stay literal.
 */
function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;

  const len = raw.length;
  let out = '';
  let last = 0;
  let pos = 0;

  while (pos < len) {
    const amp = raw.indexOf('&', pos);
    if (amp === -1) break;

    // Max valid entity is `&#x10FFFF;` (10 chars) or `&#1114111;` (10 chars).
    const limit = Math.min(len, amp + 12);
    let semi = -1;
    for (let j = amp + 1; j < limit; j++) {
      const code = raw.charCodeAt(j);
      if (code === 0x3b /* ; */) {
        semi = j;
        break;
      }
      if (code === 0x26 /* & */ || code === 0x3c /* < */) break;
    }

    if (semi === -1) {
      pos = amp + 1;
      continue;
    }

    const body = raw.slice(amp + 1, semi);
    let decoded: string | undefined;

    if (body.charCodeAt(0) === 0x23 /* # */) {
      const isHex = body.charCodeAt(1) === 0x78 /* x */ || body.charCodeAt(1) === 0x58 /* X */;
      const digits = isHex ? body.slice(2) : body.slice(1);
      if (digits.length > 0 && (isHex ? /^[0-9a-fA-F]+$/ : /^\d+$/).test(digits)) {
        const cp = Number.parseInt(digits, isHex ? 16 : 10);
        if (cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
          decoded = String.fromCodePoint(cp);
        }
      }
    } else {
      decoded = XML_NAMED_ENTITIES.get(body);
    }

    if (decoded !== undefined) {
      out += raw.slice(last, amp) + decoded;
      last = semi + 1;
      pos = semi + 1;
    } else {
      pos = amp + 1;
    }
  }

  return last === 0 ? raw : out + raw.slice(last);
}

/**
 * Decodes OOXML `_xHHHH_` escapes (single-pass so `_x005F_x001A_` decodes to literal
 * `_x001A_`), normalizes NBSP (`U+00A0`) to ASCII space, and strips stray control
 * characters without leaving double-space gaps around removed control tokens.
 */
function decodeOoxmlText(raw: string): string {
  const len = raw.length;
  let needsSlowPath = raw.includes('_x');
  if (!needsSlowPath) {
    for (let i = 0; i < len; i++) {
      const code = raw.charCodeAt(i);
      if (code === 0x00a0 || isStrayControlCode(code)) {
        needsSlowPath = true;
        break;
      }
    }
  }
  if (!needsSlowPath) return raw;

  let out = '';
  let i = 0;
  while (i < len) {
    const code = raw.charCodeAt(i);

    // Check OOXML `_xHHHH_` escape (exact 7-char sequence).
    if (
      code === 0x5f /* _ */ &&
      i + 6 < len &&
      raw.charCodeAt(i + 1) === 0x78 /* x */ &&
      raw.charCodeAt(i + 6) === 0x5f /* _ */
    ) {
      const h0 = hexDigitValue(raw.charCodeAt(i + 2));
      const h1 = hexDigitValue(raw.charCodeAt(i + 3));
      const h2 = hexDigitValue(raw.charCodeAt(i + 4));
      const h3 = hexDigitValue(raw.charCodeAt(i + 5));
      if (h0 >= 0 && h1 >= 0 && h2 >= 0 && h3 >= 0) {
        const cp = (h0 << 12) | (h1 << 8) | (h2 << 4) | h3;
        i += 7;
        if (cp === 0x00a0) {
          out += ' ';
        } else if (isStrayControlCode(cp) || (cp >= 0xd800 && cp <= 0xdfff)) {
          // Collapse duplicate space when a removed control escape sat between two spaces.
          if (
            out.endsWith(' ') &&
            i < len &&
            (raw.charCodeAt(i) === 0x20 || raw.charCodeAt(i) === 0x00a0)
          ) {
            i++;
          }
        } else {
          out += String.fromCodePoint(cp);
        }
        continue;
      }
    }

    i++;
    if (code === 0x00a0) {
      out += ' ';
    } else if (isStrayControlCode(code)) {
      if (
        out.endsWith(' ') &&
        i < len &&
        (raw.charCodeAt(i) === 0x20 || raw.charCodeAt(i) === 0x00a0)
      ) {
        i++;
      }
    } else {
      out += raw[i - 1];
    }
  }

  return out;
}

/**
 * Reads an XML attribute value from inside an opening tag slice (the substring after the
 * tag name up to `>`). Handles single/double quotes and decodes XML entities linearly.
 */
function readXmlAttribute(attrSlice: string, attrName: string): string | undefined {
  const len = attrSlice.length;
  const nameLen = attrName.length;
  let i = 0;

  while (i < len) {
    while (
      i < len &&
      (isXmlWhitespace(attrSlice.charCodeAt(i)) || attrSlice.charCodeAt(i) === 0x2f)
    ) {
      i++;
    }
    if (i >= len) break;

    const nameStart = i;
    while (i < len) {
      const code = attrSlice.charCodeAt(i);
      if (code === 0x3d /* = */ || isXmlWhitespace(code) || code === 0x2f /* / */) break;
      i++;
    }
    const nameEnd = i;

    while (i < len && isXmlWhitespace(attrSlice.charCodeAt(i))) i++;
    if (i >= len || attrSlice.charCodeAt(i) !== 0x3d /* = */) continue;
    i++; // consume '='
    while (i < len && isXmlWhitespace(attrSlice.charCodeAt(i))) i++;
    if (i >= len) break;

    const quote = attrSlice.charCodeAt(i);
    let valStart: number;
    let valEnd: number;
    if (quote === 0x22 /* " */ || quote === 0x27 /* ' */) {
      valStart = i + 1;
      const close = attrSlice.indexOf(quote === 0x22 ? '"' : "'", valStart);
      if (close === -1) break;
      valEnd = close;
      i = close + 1;
    } else {
      valStart = i;
      while (i < len && !isXmlWhitespace(attrSlice.charCodeAt(i))) i++;
      valEnd = i;
    }

    if (nameEnd - nameStart === nameLen && attrSlice.startsWith(attrName, nameStart)) {
      return decodeXmlEntities(attrSlice.slice(valStart, valEnd));
    }
  }

  return undefined;
}

/**
 * Finds the next opening XML tag `<tagName` (bounded by whitespace, `>`, or `/`) at or after
 * `from`, skipping `<!-- ... -->` comments linearly. Returns `-1` when not found.
 */
function findOpenTag(xml: string, tagName: string, from: number, end: number): number {
  const needle = `<${tagName}`;
  const needleLen = needle.length;
  let pos = from;

  while (pos < end) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1 || lt >= end) return -1;

    if (xml.startsWith('<!--', lt)) {
      const commentEnd = xml.indexOf('-->', lt + 4);
      if (commentEnd === -1 || commentEnd >= end) return -1;
      pos = commentEnd + 3;
      continue;
    }

    if (
      lt + needleLen < end &&
      xml.startsWith(needle, lt) &&
      isTagNameBoundary(xml.charCodeAt(lt + needleLen))
    ) {
      return lt;
    }
    pos = lt + 1;
  }

  return -1;
}

/** Indexes ZIP central-directory entries while enforcing size, entry-count, and structural bounds. */
function openZipArchive(input: Uint8Array): ZipArchive {
  if (input.byteLength > MAX_XLSX_BYTES) {
    workbookError(
      `CPSC violations workbook exceeds the ${MAX_XLSX_BYTES}-byte archive limit (${input.byteLength} bytes).`,
    );
  }
  if (input.byteLength < EOCD_MIN_SIZE) {
    workbookError('CPSC violations workbook is not a valid ZIP archive (file too short).');
  }

  const buffer = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const len = buffer.byteLength;
  const minEocdOffset = Math.max(0, len - EOCD_MIN_SIZE - MAX_ZIP_COMMENT_BYTES);

  let eocdOffset = -1;
  for (let pos = len - EOCD_MIN_SIZE; pos >= minEocdOffset; pos--) {
    if (buffer.readUInt32LE(pos) !== EOCD_SIGNATURE) continue;
    const commentLen = buffer.readUInt16LE(pos + 20);
    if (pos + EOCD_MIN_SIZE + commentLen === len) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset === -1) {
    workbookError('CPSC violations workbook is not a valid ZIP archive (missing EOCD record).');
  }

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber !== 0 ||
    cdStartDisk !== 0 ||
    entriesOnDisk !== totalEntries ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    workbookError('CPSC violations workbook uses unsupported multi-disk or ZIP64 structures.');
  }
  if (totalEntries === 0) {
    workbookError('CPSC violations workbook ZIP archive contains no entries.');
  }
  if (totalEntries > MAX_ZIP_ENTRIES) {
    workbookError(
      `CPSC violations workbook exceeds the ${MAX_ZIP_ENTRIES}-entry ZIP limit (${totalEntries} entries).`,
    );
  }
  if (cdOffset + cdSize > eocdOffset) {
    workbookError('CPSC violations workbook ZIP central directory is truncated or out of bounds.');
  }

  const entries = new Map<string, ZipEntry>();
  const cdEnd = cdOffset + cdSize;
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd || buffer.readUInt32LE(pos) !== CD_HEADER_SIGNATURE) {
      workbookError('CPSC violations workbook ZIP central directory entry is malformed.');
    }

    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const uncompressedSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);

    const nameStart = pos + 46;
    const entryEnd = nameStart + nameLen + extraLen + commentLen;
    if (entryEnd > cdEnd) {
      workbookError('CPSC violations workbook ZIP central directory entry extends past directory.');
    }

    const name = buffer.toString('utf8', nameStart, nameStart + nameLen);
    if (entries.has(name)) {
      workbookError(`CPSC violations workbook contains duplicate ZIP member "${name}".`);
    }

    entries.set(name, {
      name,
      flags,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    pos = entryEnd;
  }

  return { buffer, cdOffset, entries, totalInflatedBytes: 0 };
}

/** Reads and inflates one named ZIP member under per-entry and cumulative byte caps. */
function readZipMemberUtf8(archive: ZipArchive, memberName: string): string {
  const entry = archive.entries.get(memberName);
  if (!entry) {
    workbookError(`CPSC violations workbook is missing required archive member "${memberName}".`);
  }

  if ((entry.flags & 0x0001) !== 0) {
    workbookError(`CPSC violations workbook member "${memberName}" is encrypted.`);
  }
  if (entry.uncompressedSize > MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES) {
    workbookError(
      `CPSC violations workbook member "${memberName}" exceeds the ${MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES}-byte per-entry limit (${entry.uncompressedSize} bytes).`,
    );
  }

  const remainingTotal = MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES - archive.totalInflatedBytes;
  if (entry.uncompressedSize > remainingTotal) {
    workbookError(
      `CPSC violations workbook exceeds the ${MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES}-byte total uncompressed limit.`,
    );
  }

  const { buffer, cdOffset } = archive;
  const lh = entry.localHeaderOffset;
  if (lh + 30 > cdOffset || buffer.readUInt32LE(lh) !== LOCAL_HEADER_SIGNATURE) {
    workbookError(`CPSC violations workbook member "${memberName}" has a malformed local header.`);
  }

  const localNameLen = buffer.readUInt16LE(lh + 26);
  const localExtraLen = buffer.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > cdOffset) {
    workbookError(`CPSC violations workbook member "${memberName}" data is truncated.`);
  }

  const compressedSlice = buffer.subarray(dataStart, dataEnd);
  const maxOutputLength = Math.min(MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES, remainingTotal);

  let inflated: Uint8Array;
  if (entry.method === ZIP_METHOD_STORED) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      workbookError(
        `CPSC violations workbook stored member "${memberName}" size mismatch (compressed ${entry.compressedSize} vs uncompressed ${entry.uncompressedSize}).`,
      );
    }
    inflated = compressedSlice;
  } else if (entry.method === ZIP_METHOD_DEFLATE) {
    try {
      inflated = inflateRawSync(compressedSlice, { maxOutputLength });
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        workbookError(
          `CPSC violations workbook member "${memberName}" exceeds the uncompressed size limit.`,
          err,
        );
      }
      workbookError(
        `CPSC violations workbook member "${memberName}" could not be decompressed.`,
        err,
      );
    }
  } else {
    workbookError(
      `CPSC violations workbook member "${memberName}" uses unsupported ZIP compression method ${entry.method}.`,
    );
  }

  if (inflated.byteLength !== entry.uncompressedSize) {
    workbookError(
      `CPSC violations workbook member "${memberName}" inflated size (${inflated.byteLength}) does not match declared size (${entry.uncompressedSize}).`,
    );
  }

  archive.totalInflatedBytes += inflated.byteLength;
  return Buffer.from(inflated.buffer, inflated.byteOffset, inflated.byteLength).toString('utf8');
}

/** Resolves an OOXML relationship `Target` relative to `xl/` into a normalized ZIP member path. */
function resolveWorkbookRelTarget(target: string): string | undefined {
  const normalized = target.replaceAll('\\', '/').trim();
  if (!normalized) return undefined;

  const rawParts = normalized.startsWith('/')
    ? normalized.slice(1).split('/')
    : ['xl', ...normalized.split('/')];

  const resolved: string[] = [];
  for (const part of rawParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (resolved.length === 0) return undefined;
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return resolved.length > 0 ? resolved.join('/') : undefined;
}

/** Parses `xl/workbook.xml` for `date1904` and the visible `'NOV Data'` sheet relationship ID. */
function parseWorkbookXml(xml: string): WorkbookSheetInfo {
  const len = xml.length;
  let date1904 = false;

  const prStart = findOpenTag(xml, 'workbookPr', 0, len);
  if (prStart !== -1) {
    const prEnd = xml.indexOf('>', prStart + 11);
    if (prEnd !== -1) {
      const attrVal = readXmlAttribute(xml.slice(prStart + 11, prEnd), 'date1904');
      if (attrVal === '1' || attrVal?.toLowerCase() === 'true') {
        date1904 = true;
      }
    }
  }

  let pos = 0;
  while (pos < len) {
    const sheetStart = findOpenTag(xml, 'sheet', pos, len);
    if (sheetStart === -1) break;
    const sheetEnd = xml.indexOf('>', sheetStart + 6);
    if (sheetEnd === -1) break;
    pos = sheetEnd + 1;

    const attrs = xml.slice(sheetStart + 6, sheetEnd);
    const state = readXmlAttribute(attrs, 'state')?.trim().toLowerCase();
    if (state !== undefined && state !== '' && state !== 'visible') continue;

    const name = readXmlAttribute(attrs, 'name');
    if (name === undefined || name.trim() !== TARGET_SHEET_NAME) continue;

    const rId = readXmlAttribute(attrs, 'r:id') ?? readXmlAttribute(attrs, 'id');
    if (!rId) {
      workbookError(
        'CPSC violations workbook visible "NOV Data" sheet is missing its relationship ID.',
      );
    }
    return { date1904, rId };
  }

  workbookError('CPSC violations workbook does not contain a visible "NOV Data" worksheet.');
}

interface WorkbookRelsInfo {
  readonly byId: Map<string, string>;
  readonly sharedStringsPath?: string;
}

/** Parses `xl/_rels/workbook.xml.rels` into `Id -> resolved ZIP path` plus optional shared-strings target. */
function parseWorkbookRelsXml(xml: string): WorkbookRelsInfo {
  const byId = new Map<string, string>();
  let sharedStringsPath: string | undefined;
  const len = xml.length;
  let pos = 0;

  while (pos < len) {
    const start = findOpenTag(xml, 'Relationship', pos, len);
    if (start === -1) break;
    const end = xml.indexOf('>', start + 13);
    if (end === -1) break;
    pos = end + 1;

    const attrs = xml.slice(start + 13, end);
    const id = readXmlAttribute(attrs, 'Id');
    const target = readXmlAttribute(attrs, 'Target');
    if (!id || !target) continue;

    const resolved = resolveWorkbookRelTarget(target);
    if (!resolved) continue;
    byId.set(id, resolved);

    const type = readXmlAttribute(attrs, 'Type');
    if (sharedStringsPath === undefined && type?.endsWith(SHARED_STRINGS_REL_SUFFIX)) {
      sharedStringsPath = resolved;
    }
  }

  return {
    byId,
    ...(sharedStringsPath !== undefined ? { sharedStringsPath } : {}),
  };
}

/**
 * Extracts concatenated `<t>` element text inside `[start, end)` while skipping `<rPh>`
 * phonetic-guide blocks. Runs in linear time.
 */
function extractTextRuns(xml: string, start: number, end: number): string {
  let out = '';
  let pos = start;

  while (pos < end) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1 || lt >= end) break;

    if (xml.startsWith('<!--', lt)) {
      const commentEnd = xml.indexOf('-->', lt + 4);
      if (commentEnd === -1 || commentEnd >= end) break;
      pos = commentEnd + 3;
      continue;
    }

    // Skip phonetic hint blocks (`<rPh ...>...</rPh>`) so ruby annotations never pollute text.
    if (lt + 4 < end && xml.startsWith('<rPh', lt) && isTagNameBoundary(xml.charCodeAt(lt + 4))) {
      const rphOpenEnd = xml.indexOf('>', lt + 4);
      if (rphOpenEnd === -1 || rphOpenEnd >= end) break;
      if (xml.charCodeAt(rphOpenEnd - 1) === 0x2f /* / */) {
        pos = rphOpenEnd + 1;
        continue;
      }
      const rphClose = xml.indexOf('</rPh>', rphOpenEnd + 1);
      if (rphClose === -1 || rphClose >= end) break;
      pos = rphClose + 6;
      continue;
    }

    if (lt + 2 < end && xml.startsWith('<t', lt) && isTagNameBoundary(xml.charCodeAt(lt + 2))) {
      const tOpenEnd = xml.indexOf('>', lt + 2);
      if (tOpenEnd === -1 || tOpenEnd >= end) break;
      if (xml.charCodeAt(tOpenEnd - 1) === 0x2f /* / */) {
        pos = tOpenEnd + 1;
        continue;
      }
      const tClose = xml.indexOf('</t>', tOpenEnd + 1);
      if (tClose === -1 || tClose > end) break;
      out += decodeXmlEntities(xml.slice(tOpenEnd + 1, tClose));
      pos = tClose + 4;
      continue;
    }

    const gt = xml.indexOf('>', lt + 1);
    if (gt === -1 || gt >= end) break;
    pos = gt + 1;
  }

  return out;
}

/**
 * Parses `xl/sharedStrings.xml` in one linear O(n) pass.
 *
 * Handles plain `<si><t>`, rich-text `<si><r><t>`, XML entities, phonetic `<rPh>` skips,
 * OOXML `_xHHHH_` escapes, NBSP normalization, and stray control character removal.
 */
export function parseSharedStringsXml(xml: string): string[] {
  const strings: string[] = [];
  const len = xml.length;
  let pos = 0;

  while (pos < len) {
    const siStart = findOpenTag(xml, 'si', pos, len);
    if (siStart === -1) break;
    const siOpenEnd = xml.indexOf('>', siStart + 3);
    if (siOpenEnd === -1) break;

    if (xml.charCodeAt(siOpenEnd - 1) === 0x2f /* / */) {
      strings.push('');
      pos = siOpenEnd + 1;
      continue;
    }

    const siClose = xml.indexOf('</si>', siOpenEnd + 1);
    if (siClose === -1) break;

    const rawText = extractTextRuns(xml, siOpenEnd + 1, siClose);
    strings.push(decodeOoxmlText(rawText));
    pos = siClose + 5;
  }

  return strings;
}

/** Extracts text inside the first `<v>...</v>` element within `[start, end)`, or `undefined`. */
function extractValueElement(xml: string, start: number, end: number): string | undefined {
  const vStart = findOpenTag(xml, 'v', start, end);
  if (vStart === -1) return undefined;
  const vOpenEnd = xml.indexOf('>', vStart + 2);
  if (vOpenEnd === -1 || vOpenEnd >= end) return undefined;
  if (xml.charCodeAt(vOpenEnd - 1) === 0x2f /* / */) return '';
  const vClose = xml.indexOf('</v>', vOpenEnd + 1);
  if (vClose === -1 || vClose > end) return undefined;
  return xml.slice(vOpenEnd + 1, vClose);
}

/** Converts an OOXML cell reference (`"A6"`, `"AA12"`) into a zero-based column index. */
function columnIndexFromCellRef(ref: string): number | undefined {
  let col = 0;
  let sawLetter = false;
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code >= 0x41 && code <= 0x5a) {
      col = col * 26 + (code - 0x40);
      sawLetter = true;
    } else if (code >= 0x61 && code <= 0x7a) {
      col = col * 26 + (code - 0x60);
      sawLetter = true;
    } else {
      break;
    }
  }
  return sawLetter ? col - 1 : undefined;
}

/** Validates calendar coordinates and formats them as UTC ISO `"YYYY-MM-DD"`. */
function formatCalendarDate(year: number, month: number, day: number): string | undefined {
  if (year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    return undefined;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Parses a CPSC NOV date cell while preserving source precision.
 *
 * - Numeric Excel serials (integer or fractional) convert to strict UTC `"YYYY-MM-DD"`,
 *   honoring `date1904` and Excel's 1900 Lotus leap-day offset (`serial >= 61`).
 * - Month-year strings (`"March. 2024"`, `"December 2023"`, `"February, 2025 "`) convert
 *   to `"YYYY-MM"` without fabricating a day component.
 */
export function parseNovDate(
  raw: string,
  isNumeric: boolean,
  date1904 = false,
): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (isNumeric) {
    const serial = Number(trimmed);
    if (!Number.isFinite(serial)) return undefined;
    const days = Math.floor(serial);

    let utcMs: number;
    if (date1904) {
      if (days < 0) return undefined;
      utcMs = EXCEL_1904_EPOCH_MS + days * DAY_MS;
    } else {
      if (days < 1 || days === 60) return undefined;
      const epochMs = days >= 61 ? EXCEL_1900_EPOCH_POST_LEAP_MS : EXCEL_1900_EPOCH_PRE_LEAP_MS;
      utcMs = epochMs + days * DAY_MS;
    }

    const utc = new Date(utcMs);
    return formatCalendarDate(utc.getUTCFullYear(), utc.getUTCMonth() + 1, utc.getUTCDate());
  }

  const monthYear = MONTH_YEAR_PATTERN.exec(trimmed);
  if (monthYear?.[1] && monthYear[2]) {
    const month = MONTHS_BY_NAME.get(monthYear[1].toLowerCase());
    const year = Number(monthYear[2]);
    if (month !== undefined && year >= 1900 && year <= 9999) {
      return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
    }
    return undefined;
  }

  const isoMonth = ISO_MONTH_PATTERN.exec(trimmed);
  if (isoMonth?.[1] && isoMonth[2]) {
    const year = Number(isoMonth[1]);
    const month = Number(isoMonth[2]);
    if (year >= 1900 && year <= 9999 && month >= 1 && month <= 12) {
      return `${isoMonth[1]}-${isoMonth[2]}`;
    }
    return undefined;
  }

  const isoDate = ISO_DATE_PATTERN.exec(trimmed);
  if (isoDate?.[1] && isoDate[2] && isoDate[3]) {
    return formatCalendarDate(Number(isoDate[1]), Number(isoDate[2]), Number(isoDate[3]));
  }

  const usDate = US_DATE_PATTERN.exec(trimmed);
  if (usDate?.[1] && usDate[2] && usDate[3]) {
    return formatCalendarDate(Number(usDate[3]), Number(usDate[1]), Number(usDate[2]));
  }

  return undefined;
}

/**
 * Formats a numeric cell as text: preserves integer digit strings (such as 13–15-digit
 * EAN/GTIN barcodes) verbatim and normalizes IEEE-754 decimal artifacts (`80.886300000000006`
 * → `'80.8863'`).
 */
function formatNumericCellText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (INTEGER_DIGITS_PATTERN.test(trimmed)) return trimmed;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? String(parsed) : trimmed;
}

/** Extracts text from one parsed cell, applying numeric formatting when `isNumeric`. */
function cellToCleanString(cell: ParsedCell | undefined): string {
  if (!cell) return '';
  return cell.isNumeric ? formatNumericCellText(cell.value) : cell.value.trim();
}

/** Reads all `<c>` cells in one `<row>` slice, optionally restricting to `wantedCols`. */
function parseRowCells(
  xml: string,
  rowStart: number,
  rowEnd: number,
  sharedStrings: readonly string[],
  wantedCols: ReadonlySet<number> | undefined,
): Map<number, ParsedCell> {
  const cells = new Map<number, ParsedCell>();
  let pos = rowStart;
  let lastCol = -1;

  while (pos < rowEnd) {
    const cStart = findOpenTag(xml, 'c', pos, rowEnd);
    if (cStart === -1) break;
    const cOpenEnd = xml.indexOf('>', cStart + 2);
    if (cOpenEnd === -1 || cOpenEnd >= rowEnd) break;

    const selfClosing = xml.charCodeAt(cOpenEnd - 1) === 0x2f /* / */;
    const cClose = selfClosing ? cOpenEnd : xml.indexOf('</c>', cOpenEnd + 1);
    if (!selfClosing && (cClose === -1 || cClose > rowEnd)) break;
    pos = selfClosing ? cOpenEnd + 1 : cClose + 4;

    const attrs = xml.slice(cStart + 2, selfClosing ? cOpenEnd - 1 : cOpenEnd);
    const ref = readXmlAttribute(attrs, 'r');
    const colIdx = ref !== undefined ? (columnIndexFromCellRef(ref) ?? lastCol + 1) : lastCol + 1;
    lastCol = colIdx;

    if (selfClosing) continue;
    if (wantedCols !== undefined && !wantedCols.has(colIdx)) continue;

    const cellType = readXmlAttribute(attrs, 't');
    if (cellType === 's') {
      const rawIdx = extractValueElement(xml, cOpenEnd + 1, cClose);
      if (rawIdx === undefined || rawIdx.trim() === '') continue;
      const idx = Number(rawIdx.trim());
      if (!Number.isInteger(idx) || idx < 0 || idx >= sharedStrings.length) {
        workbookError(
          `CPSC violations workbook contains out-of-range shared string index "${rawIdx.trim()}".`,
        );
      }
      const value = sharedStrings[idx];
      if (value !== undefined) {
        cells.set(colIdx, { isNumeric: false, value });
      }
    } else if (cellType === 'inlineStr') {
      const rawInline = extractTextRuns(xml, cOpenEnd + 1, cClose);
      cells.set(colIdx, { isNumeric: false, value: decodeOoxmlText(rawInline) });
    } else if (cellType === 'str' || cellType === 'b' || cellType === 'e') {
      const rawVal = extractValueElement(xml, cOpenEnd + 1, cClose);
      if (rawVal === undefined) continue;
      cells.set(colIdx, {
        isNumeric: false,
        value: decodeOoxmlText(decodeXmlEntities(rawVal)),
      });
    } else {
      const rawVal = extractValueElement(xml, cOpenEnd + 1, cClose);
      if (rawVal === undefined) continue;
      const trimmed = rawVal.trim();
      if (trimmed) {
        cells.set(colIdx, { isNumeric: true, value: trimmed });
      }
    }
  }

  return cells;
}

/** Matches a candidate header row against the 8 required CPSC NOV column labels. */
function matchHeaderRow(cells: ReadonlyMap<number, ParsedCell>): {
  readonly columns?: RequiredColumnMap;
  readonly matchedCount: number;
  readonly missing: string[];
} {
  const byHeader = new Map<string, number>();
  for (const [colIdx, cell] of cells) {
    const label = cellToCleanString(cell).toLowerCase();
    if (label && !byHeader.has(label)) {
      byHeader.set(label, colIdx);
    }
  }

  const missing: string[] = [];
  for (const header of REQUIRED_HEADERS) {
    if (!byHeader.has(header.toLowerCase())) {
      missing.push(header);
    }
  }

  const matchedCount = REQUIRED_HEADERS.length - missing.length;
  const novDate = byHeader.get('nov date');
  const product = byHeader.get('product name');
  const model = byHeader.get('model no');
  const violation = byHeader.get('vio 1 desc');
  const citation = byHeader.get('vio 1 citation');
  const action = byHeader.get('action requested');
  const firm = byHeader.get('firm name');
  const country = byHeader.get('country');

  if (
    novDate === undefined ||
    product === undefined ||
    model === undefined ||
    violation === undefined ||
    citation === undefined ||
    action === undefined ||
    firm === undefined ||
    country === undefined
  ) {
    return { matchedCount, missing };
  }

  return {
    matchedCount,
    missing,
    columns: {
      novDate,
      product,
      model,
      violation,
      citation,
      action,
      firm,
      country,
    },
  };
}

/** Compares parsed violation rows newest-first by `YYYY-MM`, then full `nov_date`, then original row order. */
function compareViolationsNewestFirst(
  a: { readonly record: ViolationRecord; readonly rowOrder: number },
  b: { readonly record: ViolationRecord; readonly rowOrder: number },
): number {
  const aDate = a.record.nov_date;
  const bDate = b.record.nov_date;
  const aDated = YEAR_MONTH_PREFIX_PATTERN.test(aDate);
  const bDated = YEAR_MONTH_PREFIX_PATTERN.test(bDate);
  if (aDated !== bDated) return aDated ? -1 : 1;

  if (aDated && bDated) {
    const aMonth = aDate.slice(0, 7);
    const bMonth = bDate.slice(0, 7);
    if (aMonth !== bMonth) return aMonth > bMonth ? -1 : 1;
    if (aDate !== bDate) return aDate > bDate ? -1 : 1;
  }

  return a.rowOrder - b.rowOrder;
}

/**
 * Parses the visible `'NOV Data'` worksheet XML linearly into newest-first
 * {@link ViolationRecord} rows and `dataThrough`.
 *
 * Locates the required 8-column header row dynamically (skipping the row 1–5 banner),
 * ignores `FIRM ADDRESS` and `FIRM CITY`, preserves repeated rows, fixes date-order
 * inversions, and throws a non-retryable `McpError` if any required header is missing.
 */
export function parseWorksheetXml(
  xml: string,
  sharedStrings: readonly string[],
  date1904 = false,
): ParsedViolationsWorkbook {
  const len = xml.length;
  const sheetDataStart = findOpenTag(xml, 'sheetData', 0, len);
  if (sheetDataStart === -1) {
    workbookError('CPSC violations worksheet is missing <sheetData>.');
  }
  const sheetDataOpenEnd = xml.indexOf('>', sheetDataStart + 10);
  if (sheetDataOpenEnd === -1) {
    workbookError('CPSC violations worksheet <sheetData> tag is malformed.');
  }
  if (xml.charCodeAt(sheetDataOpenEnd - 1) === 0x2f /* / */) {
    workbookError(
      `CPSC violations worksheet is missing required header columns: ${REQUIRED_HEADERS.join(', ')}.`,
    );
  }
  const sheetDataEnd = xml.indexOf('</sheetData>', sheetDataOpenEnd + 1);
  if (sheetDataEnd === -1) {
    workbookError('CPSC violations worksheet is missing closing </sheetData> tag.');
  }

  let columns: RequiredColumnMap | undefined;
  let wantedCols: Set<number> | undefined;
  let bestPartialMissing: string[] | undefined;
  let bestPartialCount = 0;

  const indexedRows: Array<{ readonly record: ViolationRecord; readonly rowOrder: number }> = [];
  let rowOrder = 0;
  let dataThrough = '';
  let pos = sheetDataOpenEnd + 1;

  while (pos < sheetDataEnd) {
    const rowStart = findOpenTag(xml, 'row', pos, sheetDataEnd);
    if (rowStart === -1) break;
    const rowOpenEnd = xml.indexOf('>', rowStart + 4);
    if (rowOpenEnd === -1 || rowOpenEnd >= sheetDataEnd) break;

    if (xml.charCodeAt(rowOpenEnd - 1) === 0x2f /* / */) {
      pos = rowOpenEnd + 1;
      continue;
    }

    const rowClose = xml.indexOf('</row>', rowOpenEnd + 1);
    if (rowClose === -1 || rowClose > sheetDataEnd) break;
    pos = rowClose + 6;

    const cells = parseRowCells(xml, rowOpenEnd + 1, rowClose, sharedStrings, wantedCols);
    if (cells.size === 0) continue;

    if (columns === undefined) {
      const headerMatch = matchHeaderRow(cells);
      if (headerMatch.columns) {
        columns = headerMatch.columns;
        wantedCols = new Set([
          columns.novDate,
          columns.product,
          columns.model,
          columns.violation,
          columns.citation,
          columns.action,
          columns.firm,
          columns.country,
        ]);
      } else if (headerMatch.matchedCount > bestPartialCount) {
        bestPartialCount = headerMatch.matchedCount;
        bestPartialMissing = headerMatch.missing;
      }
      continue;
    }

    const dateCell = cells.get(columns.novDate);
    const rawDateText = cellToCleanString(dateCell);
    const product = cellToCleanString(cells.get(columns.product));
    const model = cellToCleanString(cells.get(columns.model));
    const violation = cellToCleanString(cells.get(columns.violation));
    const citation = cellToCleanString(cells.get(columns.citation));
    const requestedAction = cellToCleanString(cells.get(columns.action));
    const firm = cellToCleanString(cells.get(columns.firm));
    const rawCountry = cellToCleanString(cells.get(columns.country));
    const country = rawCountry && rawCountry.toLowerCase() !== 'null' ? rawCountry : '';

    // Skip rows that are completely blank across all 8 parsed columns.
    if (
      !rawDateText &&
      !product &&
      !model &&
      !violation &&
      !citation &&
      !requestedAction &&
      !firm &&
      !country
    ) {
      continue;
    }

    const dataQualityNotes: string[] = [];
    const parsedDate = dateCell
      ? parseNovDate(dateCell.value, dateCell.isNumeric, date1904)
      : undefined;
    const novDate = parsedDate ?? rawDateText;
    if (parsedDate === undefined) {
      dataQualityNotes.push('Unrecognized or missing NOV date in CPSC workbook.');
    } else {
      const month = parsedDate.slice(0, 7);
      if (month > dataThrough) dataThrough = month;
    }

    if (!product) {
      dataQualityNotes.push('Missing product name in CPSC workbook.');
    }
    if (!firm) {
      dataQualityNotes.push('Missing firm name in CPSC workbook.');
    }

    const requestedActionNormalized = normalizeRequestedAction(requestedAction);
    if (requestedActionNormalized === undefined) {
      dataQualityNotes.push(
        requestedAction
          ? 'Unrecognized or column-shifted requested action in CPSC workbook; normalized action omitted.'
          : 'Missing requested action in CPSC workbook.',
      );
    }

    const record: ViolationRecord = {
      nov_date: novDate,
      ...(product ? { product } : {}),
      ...(model ? { model } : {}),
      violation,
      citation,
      requested_action: requestedAction,
      ...(requestedActionNormalized !== undefined
        ? { requested_action_normalized: requestedActionNormalized }
        : {}),
      ...(firm ? { firm } : {}),
      ...(country ? { country } : {}),
      data_quality_notes: dataQualityNotes,
    };

    indexedRows.push({ record, rowOrder });
    rowOrder++;
  }

  if (columns === undefined) {
    const missingList = bestPartialMissing ?? [...REQUIRED_HEADERS];
    workbookError(
      `CPSC violations worksheet is missing required header column(s): ${missingList.join(', ')}.`,
    );
  }

  indexedRows.sort(compareViolationsNewestFirst);
  return {
    violations: indexedRows.map((entry) => entry.record),
    dataThrough,
  };
}

/**
 * Parses a CPSC Notices of Violation `.xlsx` workbook buffer into newest-first
 * {@link ViolationRecord} entries and `dataThrough`.
 *
 * Enforces hard zip-bomb limits (`MAX_XLSX_BYTES`, `MAX_ZIP_ENTRIES`,
 * `MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES`, `MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES`), reads only
 * the visible `'NOV Data'` sheet, excludes `FIRM ADDRESS` and `FIRM CITY`, and throws a
 * non-retryable `McpError` on structural, cap, or header failures.
 */
export function parseViolationsXlsx(buffer: Uint8Array): ParsedViolationsWorkbook {
  const archive = openZipArchive(buffer);

  const workbookXml = readZipMemberUtf8(archive, WORKBOOK_PATH);
  const { date1904, rId } = parseWorkbookXml(workbookXml);

  const relsXml = readZipMemberUtf8(archive, WORKBOOK_RELS_PATH);
  const rels = parseWorkbookRelsXml(relsXml);
  const sheetPath = rels.byId.get(rId);
  if (!sheetPath) {
    workbookError(
      `CPSC violations workbook relationship "${rId}" for visible "NOV Data" sheet was not found.`,
    );
  }

  const sharedStringsPath = rels.sharedStringsPath ?? DEFAULT_SHARED_STRINGS_PATH;
  let sharedStrings: string[] = [];
  if (archive.entries.has(sharedStringsPath)) {
    const sharedStringsXml = readZipMemberUtf8(archive, sharedStringsPath);
    sharedStrings = parseSharedStringsXml(sharedStringsXml);
  }

  const sheetXml = readZipMemberUtf8(archive, sheetPath);
  return parseWorksheetXml(sheetXml, sharedStrings, date1904);
}
