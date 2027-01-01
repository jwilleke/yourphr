/**
 * Integrity of imported files (yourphr#1300, #1070), shared by YourPHR and the phr add-on:
 * a failed copy is reported to the person so they can copy it again.
 * Pure: reads bytes only, and never writes, deletes or unpacks a nested zip.
 */

export interface DamagedFile {
  filename: string;
  reason: string;
}

/** Linearized PDFs have an early end marker too; a later incomplete revision means the copy stopped early. */
export function isIncompletePdf(bytes: Buffer): boolean {
  const end = bytes.lastIndexOf('%%EOF');
  const tail = end < 0 ? '' : bytes.toString('latin1', end + 5);
  return end < 0 || /(?:^|[\r\n])(?:[0-9]+[ \t]+[0-9]+[ \t]+obj\b|xref[ \t]*[\r\n]|trailer[ \t]*<<|startxref[ \t]*[\r\n])/.test(tail);
}

const LONG_VRS = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV']);
const KNOWN_VRS = new Set(['AE', 'AS', 'AT', 'CS', 'DA', 'DS', 'DT', 'FL', 'FD', 'IS', 'LO', 'LT', 'PN', 'SH', 'SL', 'SS', 'ST', 'TM', 'UI', 'UL', 'US', 'UT', ...LONG_VRS]);
const UNDEFINED = 0xffffffff;

/** Check that each DICOM element has the bytes it declares. Unknown encodings are left alone. */
export function dicomProblem(bytes: Buffer): string | undefined {
  if (bytes.length < 140) return 'the DICOM file has a truncated header';
  let at = 132;
  let meta = true;
  let implicit = false;
  let big = false;
  let syntax = '1.2.840.10008.1.2.1';
  let openSequences = 0;
  const incomplete = 'the DICOM file is incomplete';
  const u16 = (i: number): number => (big ? bytes.readUInt16BE(i) : bytes.readUInt16LE(i));
  const u32 = (i: number): number => (big ? bytes.readUInt32BE(i) : bytes.readUInt32LE(i));

  while (at < bytes.length) {
    if (bytes.length - at < 8) return incomplete;
    if (meta && !(bytes[at] === 0x02 && bytes[at + 1] === 0x00)) {
      meta = false;
      // The rest of a deflated DICOM file is compressed.
      if (syntax === '1.2.840.10008.1.2.1.99') return undefined;
      implicit = syntax === '1.2.840.10008.1.2';
      big = syntax === '1.2.840.10008.1.2.2';
    }
    const group = u16(at);
    const element = u16(at + 2);
    let vr = '';
    let length: number;
    let header = 8;
    if (group === 0xfffe) {
      length = u32(at + 4);
      if (element === 0xe0dd || element === 0xe00d) openSequences = Math.max(0, openSequences - 1);
      else if (element === 0xe000 && length === UNDEFINED) openSequences++;
    } else if (implicit) {
      length = u32(at + 4);
      if (length === UNDEFINED) openSequences++;
    } else {
      vr = bytes.toString('latin1', at + 4, at + 6);
      if (!KNOWN_VRS.has(vr)) return undefined;
      if (LONG_VRS.has(vr)) {
        header = 12;
        if (bytes.length - at < 12) return incomplete;
        length = u32(at + 8);
      } else {
        length = u16(at + 6);
      }
      if (length === UNDEFINED) openSequences++;
    }
    const valueAt = at + header;
    if (length === UNDEFINED) {
      // Undefined UN sequences may use implicit encoding inside; do not guess.
      if (vr === 'UN') return undefined;
      at = valueAt;
      continue;
    }
    if (valueAt + length > bytes.length) return incomplete;
    if (meta && group === 0x0002 && element === 0x0010) {
      syntax = bytes.toString('latin1', valueAt, valueAt + length).replace(/[\0 ]+$/, '');
    }
    // A defined-length item holding implicit data inside an undefined explicit sequence is rare;
    // skipping defined lengths keeps the walk at the outer element boundary.
    at = valueAt + length;
  }
  return openSequences > 0 ? incomplete : undefined;
}

function incompleteZip(bytes: Buffer): boolean {
  const stop = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= stop; i--) {
    if (bytes.readUInt32LE(i) !== 0x06054b50) continue;
    const size = bytes.readUInt32LE(i + 12);
    const offset = bytes.readUInt32LE(i + 16);
    const comment = bytes.readUInt16LE(i + 20);
    if (i + 22 + comment > bytes.length) return true;
    // Nested archives are not unpacked; a ZIP64 directory is not judged here.
    if (size === 0xffffffff || offset === 0xffffffff) return false;
    return offset + size > i;
  }
  return true;
}

/** Zero-filled content from a failed copy. DICOM structure is checked separately. */
export function zeroFilledProblem(bytes: Buffer, kind: string | undefined): string | undefined {
  if (bytes.length === 0) return undefined;
  let zeros = 0;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0) zeros++;
  if (zeros === bytes.length) return 'the file contains only zero bytes';
  // A DICOM file starts with a zero preamble, and a dark image can be mostly zero pixels.
  if (kind !== 'application/dicom' && bytes.length >= 1024 && zeros >= bytes.length * 0.99) {
    return 'the file contains almost only zero bytes';
  }
  return undefined;
}

/** Why this file looks damaged, or undefined when these checks find nothing wrong. `kind` is its detected content type. */
export function fileIntegrityProblem(name: string, bytes: Buffer, kind: string | undefined): string | undefined {
  const parts = name.split('\\').join('/').toLowerCase().split('/');
  const base = parts.pop() ?? '';
  const pdf = kind === 'application/pdf' || base.endsWith('.pdf');
  const zip = base.endsWith('.zip') || (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50);
  const imagingFolder = parts.some((p) => ['dicom', 'images', 'imaging'].includes(p));
  const dicom = kind === 'application/dicom' || /\.(dcm|dicom)$/.test(base) || base === 'dicomdir'
    || (imagingFolder && !base.includes('.') && kind === undefined);

  if (bytes.length === 0) {
    return pdf || zip || dicom ? 'the file is empty' : undefined;
  }

  const zero = zeroFilledProblem(bytes, kind);
  if (zero) return zero;

  if (pdf && (kind !== 'application/pdf' || isIncompletePdf(bytes))) return 'the PDF is incomplete or damaged';
  if (zip && ((bytes.length < 4 || (bytes.readUInt32LE(0) !== 0x04034b50 && bytes.readUInt32LE(0) !== 0x06054b50)) || incompleteZip(bytes))) {
    return 'the zip archive is incomplete or damaged';
  }
  if (dicom) {
    if (kind !== 'application/dicom') return 'the imaging file has no valid DICOM header';
    return dicomProblem(bytes);
  }
  return undefined;
}

/** The list of damaged files, with what the person should do about them. */
export function damagedFilesMessage(files: readonly DamagedFile[]): string {
  const list = files.map((f) => {
    const clean = f.filename.replace(/[\u0000-\u001f\u007f]/g, '');
    return clean + ': ' + f.reason;
  });
  return (files.length === 1 ? '1 file in the zip may be damaged. ' : files.length + ' files in the zip may be damaged. ')
    + list.join('; ') + '. Copy or download ' + (files.length === 1 ? 'it' : 'them') + ' again, then upload the file on the Sources page.';
}
