/**
 * phr's file route: GET /api/phr/files/<id>, the address "Open file" links to
 * (yourphr#1178).
 *
 * Why phr serves its own kept files. Core serves a file an import kept (the
 * original of a PDF or picture) at /attachments/<id> as a download and nothing
 * else (ngdpbase#2061), so a plain link there saves the file instead of opening
 * it. phr's route reads the same bytes from the user's own vault, through core's
 * AttachmentManager, and answers with the headers below.
 *
 * Who may read: only a signed-in user, only a file that one of THEIR OWN
 * DocumentReference records points at (read through phr's door, so the consent
 * gate and the audit trail apply as for any record), and only from their own
 * vault (core's container rule). Anything else is a 404, the same as a file
 * that does not exist.
 *
 * What is shown in the browser: only the types below, and only when the bytes
 * really are that type. Everything else (HTML, SVG, XHTML, unknown) is a
 * download, so a kept file can never run as a page of this site.
 */
import type { Application, Request, Response } from 'express';
import type { ActorContext, AddonHost, WikiEngine } from '@jwilleke/ngdpbase-types';
import type { PhrManager } from '../managers/PhrManager.js';
import { StoreError } from '../managers/PhrRecordStore.js';
import { FILE_ROUTE, uploadedFile } from '../sections.js';

/** The part of core's AttachmentManager this route uses. */
export interface VaultFiles {
  getPrivateStoreAttachment(id: string, ctx: ActorContext): Promise<{ buffer: Buffer; metadata: { name?: unknown; encodingFormat?: unknown } } | null>;
}

/** The types a browser may display, never run as script. */
export const VIEWABLE_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf', 'text/plain'];
/** The viewable types a record page may also show as a picture. */
export const PREVIEW_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

const startsWith = (b: Buffer, bytes: readonly number[], at = 0): boolean => b.length >= at + bytes.length && bytes.every((v, i) => b[at + i] === v);

/** True when the bytes begin like the type says (a file named .jpg that is a web page is not shown as a picture). */
export function bytesMatch(type: string, b: Buffer): boolean {
  switch (type) {
    case 'image/jpeg': return startsWith(b, [0xff, 0xd8, 0xff]);
    case 'image/png': return startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/gif': return startsWith(b, [0x47, 0x49, 0x46, 0x38]);
    case 'image/webp': return startsWith(b, [0x52, 0x49, 0x46, 0x46]) && startsWith(b, [0x57, 0x45, 0x42, 0x50], 8);
    case 'application/pdf': return b.subarray(0, 1024).includes('%PDF-');
    // Plain text has no marker: no NUL bytes in the first 8 KB is the check.
    case 'text/plain': return !b.subarray(0, 8192).includes(0);
    default: return false;
  }
}

/** A file name safe inside a header's quotes: printable ASCII only, no quote, backslash or path separator. */
export function safeFileName(name: string): string {
  const cleaned = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\/]/g, '_').trim();
  return cleaned === '' ? 'file' : cleaned.slice(0, 150);
}

export interface FileAnswer { headers: Record<string, string> }

/**
 * The headers a kept file is served with. `inline` only for a viewable type
 * whose bytes match it and when a download was not asked for; otherwise
 * `attachment` as an opaque download. `nosniff` and `sandbox` always (a PDF is
 * the exception to `sandbox`: browsers will not open one in a sandboxed
 * document, and their viewer does not run in the site's origin).
 */
export function fileHeaders(stated: unknown, name: unknown, bytes: Buffer, download: boolean): FileAnswer {
  const type = (typeof stated === 'string' ? stated : '').split(';')[0]!.trim().toLowerCase();
  const fileName = safeFileName(typeof name === 'string' ? name : '');
  const inline = !download && VIEWABLE_TYPES.includes(type) && bytesMatch(type, bytes);
  const shown = VIEWABLE_TYPES.includes(type) && bytesMatch(type, bytes);
  const contentType = !shown ? 'application/octet-stream' : type === 'text/plain' ? 'text/plain; charset=utf-8' : type;
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${fileName}"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Length': String(bytes.length)
  };
  if (type !== 'application/pdf' || !inline) headers['Content-Security-Policy'] = 'sandbox';
  return { headers };
}

export function mountFiles(app: Application, engine: WikiEngine, host: AddonHost, records: () => PhrManager | null, vault: () => VaultFiles | null): void {
  app.get(`${FILE_ROUTE}:id`, (req: Request, res: Response) => {
    void (async () => {
      try {
        const ctx = host.ApiContext.from(req, engine);
        await ctx.requirePermission('phr-read');
        const phr = records();
        const files = vault();
        if (!phr || !files) { res.status(503).type('text/plain').send('Health records are not available right now.'); return; }
        const id = String(req.params.id ?? '');
        // A file of one of this user's own records, as phr's door lists them (consent and audit apply).
        const linked = (await phr.list(ctx, 'DocumentReference')).some((r) => {
          const f = uploadedFile(r.resource);
          if (!f) return false;
          try { return decodeURIComponent(f.id) === id; } catch { return false; }
        });
        const found = linked && ctx.subject ? await files.getPrivateStoreAttachment(id, ctx.subject as unknown as ActorContext) : null;
        if (!found) { res.status(404).type('text/plain').send('File not found.'); return; }
        const answer = fileHeaders(found.metadata.encodingFormat, found.metadata.name, found.buffer, req.query.download === '1');
        for (const [k, v] of Object.entries(answer.headers)) res.setHeader(k, v);
        res.status(200).send(found.buffer);
      } catch (err) {
        if (err instanceof host.ApiError) { host.sendApiError(res, err); return; }
        if (err instanceof StoreError) { res.status(err.status).type('text/plain').send(err.message); return; }
        host.logger.error(`[phr] file: ${String(err)}`);
        res.status(500).type('text/plain').send('Could not open the file.');
      }
    })();
  });
}
