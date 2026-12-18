
/**
 * DICOM imaging-CD handling and filename normalization (yourphr#1171).
 *
 * Hospital imaging CDs typically arrive as a zip full of Windows viewer
 * executables, OS archive metadata, a DICOMDIR index file, and nested folders
 * of extensionless or UID-named DICOM Part 10 slices (often with colliding
 * basenames such as `SERIES1/IM00001` and `SERIES2/IM00001`).
 *
 * ngdpbase's import engine (ICE) owns the zip: it unpacks each member and
 * hands it to phr's shims and receiver on its own, named
 * `archive.zip/inner/path`, with the archive view (`item.archive`, #2118).
 * phr keeps no zip reader of its own.
 *
 * Clutter is split by owner:
 *   - OS / archiver noise (`__MACOSX/`, `._*`, `.DS_Store`, `Thumbs.db`,
 *     `desktop.ini`) is dropped by the engine before any shim sees it
 *     (configuration `ngdpbase.import.engine.noise`). phr does not repeat it.
 *   - Imaging-CD junk the engine's noise list does not cover (Windows viewer
 *     programs and autorun files: `.exe`, `.dll`, `.bat`, `AUTORUN.INF`, ...)
 *     and the `DICOMDIR` index live here, in {`link isCdViewerJunk} and
 *     {`link isDicomDir}, and phr's document shim declines them. The noise
 *     list is a site-wide array that an add-on can only replace, not extend,
 *     so CD-specific junk stays in the add-on unless core adds CD entries to
 *     the engine's default list.
 *
 * Pure, zero-dependency (uses only `node:crypto`). Never echoes file content
 * or clinical text.
 */
import { createHash } from 'node:crypto';

/** Exact basenames (lower-case) of imaging-CD autorun/viewer files. */
const CD_JUNK_BASENAMES = new Set([
  'autorun.inf'
]);

/** Lower-case file extensions of Windows imaging-CD viewer programs and settings. */
const CD_JUNK_EXTENSIONS = new Set([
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
 * True when a path is imaging-CD viewer junk the engine's noise list does not
 * cover: `AUTORUN.INF`, or a Windows viewer program or settings file (`.exe`,
 * `.dll`, `.bat`, `.ini`, ...). OS noise is the engine's
 * (`ngdpbase.import.engine.noise`) and is not matched here.
 */
export function isCdViewerJunk(rawPath: string): boolean {
  const segments = pathSegments(rawPath);
  if (segments.length === 0) return false;
  const base = segments[segments.length - 1]!.toLowerCase();
  if (CD_JUNK_BASENAMES.has(base)) return true;
  const dot = base.lastIndexOf('.');
  return dot > 0 && CD_JUNK_EXTENSIONS.has(base.slice(dot));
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

/** The archive a file was unpacked from, as the engine hands it over (`IceItem.archive`, ngdpbase#2118). */
export interface ArchiveView {
  /** The archive's name, as the file's `name` begins: `imaging-cd.zip`. */
  name: string;
  /** This file's path within the archive. */
  path: string;
  /** Every member's path, in the archive's order. */
  paths: readonly string[];
}

/** A file as the engine hands it to a shim or to `keepOriginal`: its name, and its archive when it came from one. */
export interface NamedFile {
  name: string;
  archive?: ArchiveView;
}

function hasDicomExtension(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.dcm') || lower.endsWith('.dicom');
}

function sanitizeSegment(seg: string): string {
  const cleaned = seg.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'file';
}

/** The name with a `.dcm` extension unless it already has `.dcm` or `.dicom`. */
function withDcm(base: string): string {
  const safe = sanitizeSegment(base);
  return hasDicomExtension(safe) ? safe : safe + '.dcm';
}

/**
 * Normalize a DICOM filename so extensionless or UID-only names (e.g.
 * `IM00001`, `1.2.840.10008.5.1.4.1.1.2.1`) receive a `.dcm` extension, and so
 * slices from different folders of one archive whose basenames collide (such
 * as `SERIES1/IM00001` and `SERIES2/IM00001`) get distinct names.
 *
 * The engine hands each file on its own, so the name is decided from this
 * file and its archive view alone, never from the order files arrive in:
 *   - not from an archive, or the only member with its basename: the
 *     basename, with `.dcm` (`IM00001.dcm`);
 *   - another member of the same archive has the same basename
 *     (case-insensitive, after adding `.dcm`): the member's own folder path
 *     is put in front, joined with `__`
 *     (`DICOM/SERIES2/IM00001` -> `DICOM__SERIES2__IM00001.dcm`).
 * Two members never share a path, so folder-qualified names differ unless
 * sanitizing makes two different folders equal; then a short hash of the
 * member's path is added. The same file always gets the same name, on
 * `keepOriginal` (the vault name) and on `receive` (the DocumentReference
 * title), because both see the same name and archive view.
 */
export function dicomFilename(file: NamedFile): string {
  const archive = file.archive;
  const inner = archive ? archive.path : file.name;
  const segments = pathSegments(inner);
  const rawBase = segments.length > 0 ? segments[segments.length - 1]! : 'image';
  const plain = withDcm(rawBase);
  if (!archive || segments.length < 2) return plain;

  const key = plain.toLowerCase();
  const sameBase = archive.paths.filter((p) => {
    const segs = pathSegments(p);
    return segs.length > 0 && withDcm(segs[segs.length - 1]!).toLowerCase() === key;
  });
  // Only this member (or the list does not name it): no collision.
  const me = segments.join('/');
  const others = sameBase.filter((p) => pathSegments(p).join('/') !== me);
  if (others.length === 0) return plain;

  const qualified = (p: string): string => {
    const segs = pathSegments(p);
    const parents = segs.slice(0, -1).map(sanitizeSegment);
    return parents.join('__') + '__' + withDcm(segs[segs.length - 1]!);
  };
  const mine = qualified(inner);
  const clash = others.some((p) => qualified(p).toLowerCase() === mine.toLowerCase());
  if (!clash) return mine;
  const tag = createHash('sha256').update(me).digest('hex').slice(0, 8);
  const dot = mine.lastIndexOf('.');
  return mine.slice(0, dot) + '-' + tag + mine.slice(dot);
}

/**
 * Normalize a DICOM filename that has no archive view: the basename with
 * `.dcm`. Callers on the import path use {`link dicomFilename} with the
 * engine's item instead, so folders of an archive can tell slices apart.
 */
export function normalizeDicomFilename(rawPath: string): string {
  const segments = pathSegments(rawPath);
  const rawBase = segments.length > 0 ? segments[segments.length - 1]! : 'image';
  return withDcm(rawBase);
}

