/**
 * The text of a kept PDF, shown on its record's page and found by the
 * dashboard search (yourphr#1186, step b).
 *
 * phr reads no PDF itself. ngdpbase reads a PDF's text layer when the file is
 * kept (ngdpbase#2767) and keeps it on the file's own entry in the user's
 * vault; the add-on that kept the file reads it back with
 * AttachmentManager.getStoreFileText (ngdpbase#2814, ngdpbase 5.55.3 or
 * later). That call applies the file's own read rules: only the stores the
 * requester may read, and a sealed vault only while it is unlocked.
 *
 * The text is read when a page asks for it and never copied anywhere else:
 * not into phr.db, not into an index, not into a log. So it stays inside the
 * same boundary as the document, and it goes when the document goes.
 *
 * Turning the text into records (doctor, charge codes, dates) is not done
 * here: that is yourphr#937 and yourphr#1177.
 */
import type { ActorContext } from '@jwilleke/ngdpbase-types';

/** The part of core's AttachmentManager this uses. */
export interface KeptPdfText {
  getStoreFileText(attachmentId: string, ctx: ActorContext): Promise<{ text: string; needsOcr: number[] } | null>;
}

export interface PdfText {
  /** The text as read, pages joined by a form feed in core. */
  text: string;
  /** Pages with too little text to read (a scan), numbered from 1. */
  needsOcr: number[];
}

/** Long texts are cut for display; the search still reads the whole text. */
export const PDF_TEXT_DISPLAY_MAX = 200_000;

/**
 * The text of one kept PDF for this viewer, or null when core has none for
 * them: the file was kept before core read PDF text, is not a PDF, was over
 * core's limit, or is not theirs to read. A failure is null too, never an
 * error on the page, and never logged (a message could carry the text).
 */
export async function readPdfText(source: KeptPdfText | null, fileId: string, viewer: unknown): Promise<PdfText | null> {
  if (!source || !viewer || typeof source.getStoreFileText !== 'function') return null;
  let id: string;
  try { id = decodeURIComponent(fileId); } catch { return null; }
  try {
    const got = await source.getStoreFileText(id, viewer as ActorContext);
    if (!got) return null;
    return { text: typeof got.text === 'string' ? got.text : '', needsOcr: Array.isArray(got.needsOcr) ? got.needsOcr.filter((n) => Number.isInteger(n) && n > 0) : [] };
  } catch {
    return null;
  }
}

/** Pages as core joins them (form feed), shown as a blank line between pages; other control characters dropped. */
export function readableText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\n*\f\n*/g, '\n\n')
    .replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const words = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 0);

/**
 * Does this text match a search, the way phr's own text search does: every
 * word of the query is in the text, and the last word may be only the start
 * of a word. At most 12 query words, as the text search takes.
 */
export function pdfTextMatches(text: string, query: string): boolean {
  const terms = words(query).slice(0, 12);
  if (terms.length === 0 || text === '') return false;
  const have = words(text);
  const set = new Set(have);
  return terms.every((t, i) => (i === terms.length - 1 ? have.some((w) => w.startsWith(t)) : set.has(t)));
}

/** "2", "2 and 5", "2, 4 and 5". */
export function pageList(pages: readonly number[]): string {
  const p = [...new Set(pages)].sort((a, b) => a - b).map(String);
  if (p.length <= 1) return p.join('');
  return p.slice(0, -1).join(', ') + ' and ' + p[p.length - 1];
}
