/**
 * Synthetic document fixtures (yourphr#737), built in code. No real file, no real person: a few bytes
 * with the right signature, and a DICOM header carrying only invented study fields.
 */

/** A minimal PDF: the header, an empty page tree and the trailer. Enough for a signature check. */
export const syntheticPdf = (): Buffer => Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1');

export const syntheticPng = (): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)]);
export const syntheticJpeg = (): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(24, 2), Buffer.from([0xff, 0xd9])]);
export const syntheticGif = (): Buffer => Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(16, 3)]);
export const syntheticWebp = (): Buffer => Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([20, 0, 0, 0]), Buffer.from('WEBPVP8 ', 'latin1'), Buffer.alloc(12, 4)]);

const pad = (value: string, padByte = ' '): Buffer => Buffer.from(value.length % 2 === 0 ? value : value + padByte, 'latin1');

/** One explicit-VR little-endian element. */
function explicit(group: number, element: number, vr: string, value: Buffer, undefinedLength = false): Buffer {
  const long = ['OB', 'OW', 'SQ', 'UN', 'UT'].includes(vr);
  const head = Buffer.alloc(long ? 12 : 8);
  head.writeUInt16LE(group, 0);
  head.writeUInt16LE(element, 2);
  head.write(vr, 4, 'latin1');
  if (long) head.writeUInt32LE(undefinedLength ? 0xffffffff : value.length, 8);
  else head.writeUInt16LE(value.length, 6);
  return Buffer.concat([head, value]);
}

/** One implicit-VR little-endian element. */
function implicit(group: number, element: number, value: Buffer, undefinedLength = false): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt16LE(group, 0);
  head.writeUInt16LE(element, 2);
  head.writeUInt32LE(undefinedLength ? 0xffffffff : value.length, 4);
  return Buffer.concat([head, value]);
}

function delimiter(element: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeUInt16LE(0xfffe, 0);
  b.writeUInt16LE(element, 2);
  return b;
}

export interface DicomFixtureOptions {
  implicitVr?: boolean;
  /** Put an undefined-length sequence (with an undefined-length item) before the wanted fields. */
  withSequence?: boolean;
  transferSyntax?: string;
}

/**
 * A synthetic DICOM Part 10 file: preamble, "DICM", file meta, then a few study-level fields and a
 * patient name that must NEVER be read. Pixel data is a handful of zero bytes.
 */
export function syntheticDicom(opts: DicomFixtureOptions = {}): Buffer {
  const ts = opts.transferSyntax ?? (opts.implicitVr ? '1.2.840.10008.1.2' : '1.2.840.10008.1.2.1');
  const metaBody = Buffer.concat([
    explicit(0x0002, 0x0001, 'OB', Buffer.from([0, 1])),
    explicit(0x0002, 0x0010, 'UI', pad(ts, '\0')),
  ]);
  const groupLength = explicit(0x0002, 0x0000, 'UL', (() => { const b = Buffer.alloc(4); b.writeUInt32LE(metaBody.length, 0); return b; })());
  const el = (g: number, e: number, vr: string, v: string): Buffer => opts.implicitVr ? implicit(g, e, pad(v)) : explicit(g, e, vr, pad(v));
  const sequence = (): Buffer => {
    const inner = el(0x0008, 0x0100, 'SH', 'SYN123');
    const item = Buffer.concat([delimiter(0xe000).fill(0xff, 4, 8), inner, delimiter(0xe00d)]);
    return opts.implicitVr
      ? Buffer.concat([implicit(0x0008, 0x1032, item, true), delimiter(0xe0dd)])
      : Buffer.concat([explicit(0x0008, 0x1032, 'SQ', item, true), delimiter(0xe0dd)]);
  };
  const data = Buffer.concat([
    el(0x0008, 0x0020, 'DA', '20200102'),
    el(0x0008, 0x0060, 'CS', 'MR'),
    el(0x0008, 0x1030, 'LO', 'SYNTHETIC KNEE STUDY'),
    ...(opts.withSequence ? [sequence()] : []),
    el(0x0008, 0x103e, 'LO', 'SAG T1'),
    el(0x0010, 0x0010, 'PN', 'Doe^Synthetic'),
    el(0x0018, 0x0015, 'CS', 'KNEE'),
    el(0x0020, 0x000d, 'UI', '1.2.826.0.1.3680043.99999.1'),
    opts.implicitVr ? implicit(0x7fe0, 0x0010, Buffer.alloc(8)) : explicit(0x7fe0, 0x0010, 'OW', Buffer.alloc(8)),
  ]);
  return Buffer.concat([Buffer.alloc(128), Buffer.from('DICM', 'latin1'), groupLength, metaBody, data]);
}
