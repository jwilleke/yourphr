/**
 * DICOM CD zip handling and normalization (yourphr#1171).
 *
 * Hospital imaging CDs typically arrive as a zip full of Windows viewer
 * executables, macOS archive metadata, a DICOMDIR index file, and nested
 * folders of extensionless or UID-named DICOM Part 10 slices (often with
 * colliding basenames such as `SERIES1/IM00001` and `SERIES2/IM00001`).
 *
 * Pure, zero-dependency (uses only `node:crypto` and `node:zlib`). Never
 * echoes file content or clinical text.
 */
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

const DICOM_MEDIA_TYPE = 'application/dicom';

/** Exact basenames (lower-case) of OS and Windows CD viewer clutter. */
const CLUTTER_BASENAMES = new Set([
  'autorun.inf',
  'thumbs.db',
  'desktop.ini',
  'icon\r'
]);

/** Lower-case file extensions typical of Windows CD viewers and OS metadata. */
const CLUTTER_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.scr',
  '.vbs',
  '.ini',
  '.inf',
  '.lnk'
]);

function pathSegments(rawPath: string): string[] {
  return rawPath
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s !== '' && s !== '.' && s !== '..');
}

/**
 * True when a path is macOS archive metadata (`__MACOSX/`, `._*`, `.DS_Store`,
 * any dotfile/dotdir) or Windows imaging-CD viewer junk (`AUTORUN.INF`,
 * `.exe`, `.dll`, `.bat`, `.ini`, `Thumbs.db`, etc.).
 */
export function isArchiveClutter(rawPath: string): boolean {
  const segments = pathSegments(rawPath);
  if (segments.length === 0) return false;
  for (const seg of segments) {
    if (seg.toLowerCase() === '__macosx') return true;
    if (seg.startsWith('.')) return true;
  }
  const base = segments[segments.length - 1]!.toLowerCase();
  if (CLUTTER_BASENAMES.has(base)) return true;
  const dot = base.lastIndexOf('.');
  if (dot > 0 && CLUTTER_EXTENSIONS.has(base.slice(dot))) return true;
  return false;
}

/**
 * True when a path is a `DICOMDIR` directory index file. A DICOMDIR carries a
 * Part 10 `DICM` preamble like an image slice, but is non-image study index
 * metadata and should not be imported as a standalone imaging document.
 */
export function isDicomDir(rawPath: string): boolean {
  const segments = pathSegments(rawPath);
  if (segments.length === 0) return false;
  return segments[segments.length - 1]!.toLowerCase() === 'dicomdir';
}

function hasDicomExtension(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.dcm') || lower.endsWith('.dicom');
}

function sanitizeSegment(seg: string): string {
  const cleaned = seg.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'file';
}

/**
 * Normalize a DICOM filename so extensionless or UID-only names (e.g.
 * `IM00001`, `1.2.840.10008.5.1.4.1.1.2.1`) receive a `.dcm` extension.
 *
 * When `usedNames` is supplied (e.g. across a DICOM CD zip), colliding
 * basenames from different subdirectories (such as `SERIES1/IM00001` and
 * `SERIES2/IM00001`) are disambiguated using their parent directory segments
 * and, if still colliding, a numeric suffix before the extension.
 */
export function normalizeDicomFilename(rawPath: string, usedNames?: Set<string>): string {
  const segments = pathSegments(rawPath);
  const rawBase = segments.length > 0 ? segments[segments.length - 1]! : 'image';
  const safeBase = sanitizeSegment(rawBase);
  const withExt = hasDicomExtension(safeBase) ? safeBase : `${safeBase}.dcm`;

  if (!usedNames) return withExt;
  if (!usedNames.has(withExt.toLowerCase())) {
    usedNames.add(withExt.toLowerCase());
    return withExt;
  }

  // Try prefixing with parent directory segments from innermost outward.
  const parents = segments.slice(0, -1).map(sanitizeSegment);
  for (let depth = 1; depth <= parents.length; depth++) {
    const prefix = parents.slice(parents.length - depth).join('__');
    const candidate = `${prefix}__${withExt}`;
    if (!usedNames.has(candidate.toLowerCase())) {
      usedNames.add(candidate.toLowerCase());
      return candidate;
    }
  }

  // Final fallback: numeric suffix before extension.
  const dot = withExt.lastIndexOf('.');
  const stem = dot > 0 ? withExt.slice(0, dot) : withExt;
  const ext = dot > 0 ? withExt.slice(dot) : '.dcm';
  const baseWithParent = parents.length > 0 ? `${parents[parents.length - 1]}__${stem}` : stem;
  let n = 2;
  while (usedNames.has(`${baseWithParent}-${n}${ext}`.toLowerCase())) n++;
  const finalName = `${baseWithParent}-${n}${ext}`;
  usedNames.add(finalName.toLowerCase());
  return finalName;
}

/** True when bytes start with a ZIP local file header or empty-archive EOCD signature. */
export function isZip(bytes: Buffer | undefined): boolean {
  if (!bytes || bytes.length < 4) return false;
  return bytes[0] === 0x50 && bytes[1] === 0x4b && (
    (bytes[2] === 0x03 && bytes[3] === 0x04) ||
    (bytes[2] === 0x05 && bytes[3] === 0x06)
  );
}

function isDicomPart10(bytes: Buffer): boolean {
  return bytes.length >= 132 && bytes.toString('latin1', 128, 132) === 'DICM';
}

export interface ZipEntry {
  path: string;
  bytes: Buffer;
}

export interface ZipReadOptions {
  /** Maximum number of entries to unpack (default 10,000). */
  maxEntries?: number;
  /** Maximum total uncompressed bytes across the archive (default 512 MiB). */
  maxTotalBytes?: number;
}

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

/**
 * Pure, minimal ZIP reader supporting stored (method 0) and deflated (method 8)
 * entries. Reads via the End of Central Directory record so data-descriptor
 * entries work reliably, and enforces entry-count and total-byte caps.
 */
export function readZipEntries(zipBytes: Buffer, options?: ZipReadOptions): ZipEntry[] {
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  if (!isZip(zipBytes) || zipBytes.length < 22) {
    throw new Error('not a valid ZIP archive');
  }

  // Locate End of Central Directory (0x06054b50) within the last 65,557 bytes.
  const minEocd = Math.max(0, zipBytes.length - 65_557);
  let eocdOffset = -1;
  for (let i = zipBytes.length - 22; i >= minEocd; i--) {
    if (zipBytes.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('ZIP archive is missing its central directory');

  const entryCount = zipBytes.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  if (entryCount > maxEntries) throw new Error(`ZIP archive exceeds maximum entry limit (${maxEntries})`);
  if (cdOffset + cdSize > zipBytes.length) throw new Error('ZIP central directory is truncated');

  const entries: ZipEntry[] = [];
  let cursor = cdOffset;
  let totalBytes = 0;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdOffset + cdSize || zipBytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('ZIP central directory entry is corrupted');
    }
    const method = zipBytes.readUInt16LE(cursor + 10);
    const compressedSize = zipBytes.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBytes.readUInt32LE(cursor + 24);
    const nameLen = zipBytes.readUInt16LE(cursor + 28);
    const extraLen = zipBytes.readUInt16LE(cursor + 30);
    const commentLen = zipBytes.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBytes.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const rawName = zipBytes.toString('utf8', nameStart, nameStart + nameLen);
    cursor = nameStart + nameLen + extraLen + commentLen;

    // Skip directory entries.
    if (rawName.endsWith('/')) continue;

    if (totalBytes + uncompressedSize > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`);
    }
    if (localHeaderOffset + 30 > zipBytes.length || zipBytes.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('ZIP local file header is corrupted');
    }
    const localNameLen = zipBytes.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBytes.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBytes.length) throw new Error('ZIP entry data is truncated');

    const compressed = zipBytes.subarray(dataStart, dataEnd);
    let bytes: Buffer;
    if (method === 0) {
      bytes = Buffer.from(compressed);
    } else if (method === 8) {
      bytes = inflateRawSync(compressed, { maxOutputLength: maxTotalBytes - totalBytes });
    } else {
      // Unsupported compression method: skip cleanly without throwing on viewer junk.
      continue;
    }

    totalBytes += bytes.length;
    if (totalBytes > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`);
    }
    entries.push({ path: rawName, bytes });
  }

  return entries;
}

export interface DicomCdSlice {
  originalPath: string;
  normalizedName: string;
  sha256: string;
  bytes: Buffer;
  mediaType: typeof DICOM_MEDIA_TYPE;
}

export interface DicomCdInspection {
  isDicomCd: boolean;
  slices: DicomCdSlice[];
  duplicates: number;
  skippedClutter: number;
  skippedDicomDir: number;
  otherFiles: string[];
  summary: string;
}

/**
 * Inspect a list of unpacked archive entries as a potential DICOM imaging CD:
 * filters OS/viewer clutter and DICOMDIR metadata, detects Part 10 DICOM
 * slices even when nested and extensionless, deduplicates identical slices by
 * SHA-256, and normalizes filenames to `.dcm` without collisions.
 */
export function inspectDicomCdEntries(entries: readonly ZipEntry[]): DicomCdInspection {
  const slices: DicomCdSlice[] = [];
  const seenSha = new Set<string>();
  const usedNames = new Set<string>();
  const otherFiles: string[] = [];
  let duplicates = 0;
  let skippedClutter = 0;
  let skippedDicomDir = 0;

  for (const entry of entries) {
    if (isArchiveClutter(entry.path)) {
      skippedClutter++;
      continue;
    }
    if (isDicomDir(entry.path)) {
      skippedDicomDir++;
      continue;
    }
    if (isDicomPart10(entry.bytes)) {
      const sha256 = createHash('sha256').update(entry.bytes).digest('hex');
      if (seenSha.has(sha256)) {
        duplicates++;
        continue;
      }
      seenSha.add(sha256);
      const normalizedName = normalizeDicomFilename(entry.path, usedNames);
      slices.push({
        originalPath: entry.path,
        normalizedName,
        sha256,
        bytes: entry.bytes,
        mediaType: DICOM_MEDIA_TYPE
      });
      continue;
    }
    otherFiles.push(entry.path);
  }

  const isDicomCd = slices.length > 0;
  const details: string[] = [];
  if (duplicates > 0) details.push(`${duplicates} duplicate ${duplicates === 1 ? 'slice' : 'slices'} skipped`);
  if (skippedDicomDir > 0) details.push(`${skippedDicomDir} DICOMDIR ${skippedDicomDir === 1 ? 'index' : 'indices'} skipped`);
  if (skippedClutter > 0) details.push(`${skippedClutter} viewer/OS ${skippedClutter === 1 ? 'file' : 'files'} skipped`);
  if (otherFiles.length > 0) details.push(`${otherFiles.length} other non-DICOM ${otherFiles.length === 1 ? 'file' : 'files'} ignored`);

  const summary = isDicomCd
    ? `DICOM CD archive: ${slices.length} imaging ${slices.length === 1 ? 'slice' : 'slices'}${details.length > 0 ? ` (${details.join(', ')})` : ''}`
    : 'Not a DICOM CD archive (0 imaging slices found)';

  return { isDicomCd, slices, duplicates, skippedClutter, skippedDicomDir, otherFiles, summary };
}

/** Unpack and inspect a ZIP buffer as a potential DICOM imaging CD. */
export function inspectDicomCdZip(zipBytes: Buffer, options?: ZipReadOptions): DicomCdInspection {
  return inspectDicomCdEntries(readZipEntries(zipBytes, options));
}

