/**
 * Delete and restore documents on My Health Records (yourphr#1168).
 * Core's CSRF check applies to every POST. The owner is always the caller.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Application, Request, Response } from 'express';
import type { ActorContext, AddonHost, IceRunRequest, WikiEngine } from '@jwilleke/ngdpbase-types';
import type { PhrManager } from '../managers/PhrManager.js';
import { StoreError } from '../managers/PhrRecordStore.js';
import { uploadedSha256 } from '../managers/vaultRefs.js';
import { PHR_RECEIVER } from '../importers/shims.js';

interface Imports {
  enqueueUpload(request: IceRunRequest, ctx: ActorContext): Promise<string>;
  getImportRun?(runId: string, ctx: ActorContext): { state: string; files?: { original?: { ref: string } }[] } | null;
}

/** The raw file of a restore request, up to the site's attachment limit. */
async function readFile(req: Request, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += b.length;
    if (size > max) throw new StoreError(413, 'the file is larger than this site allows');
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

export function mountDocuments(app: Application, engine: WikiEngine, host: AddonHost, records: () => PhrManager | null): void {
  const handle = (permission: string, work: (ctx: ReturnType<AddonHost['ApiContext']['from']>, phr: PhrManager, req: Request, res: Response) => Promise<void>) =>
    (req: Request, res: Response): void => {
      void (async () => {
        try {
          const ctx = host.ApiContext.from(req, engine);
          await ctx.requirePermission(permission);
          const phr = records();
          if (!phr) { res.status(503).json({ success: false, error: 'health records are not available' }); return; }
          const id = String(req.params.id ?? '');
          if (!/^[A-Za-z0-9.-]{1,64}$/.test(id)) { res.status(400).json({ success: false, error: 'that document id is not valid' }); return; }
          await work(ctx, phr, req, res);
        } catch (err) {
          if (err instanceof host.ApiError) { host.sendApiError(res, err); return; }
          if (err instanceof StoreError) { res.status(err.status).json({ success: false, error: err.message }); return; }
          host.logger.error(`[phr] documents: ${err instanceof Error ? err.name : 'error'}`);
          res.status(500).json({ success: false, error: 'internal error' });
        }
      })();
    };

  app.post('/api/phr/documents/:id/delete', handle('phr-delete', async (ctx, phr, req, res) => {
    const result = await phr.deleteDocument(ctx, String(req.params.id));
    res.json({ success: true, data: result });
  }));

  // Restore with the original file as application/octet-stream, or with no body for a document that had no vault file.
  app.post('/api/phr/documents/:id/restore', handle('phr-write', async (ctx, phr, req, res) => {
    const id = String(req.params.id);
    const doc = await phr.deletedDocument(ctx, id);
    const expected = uploadedSha256(doc.resource);
    if (!expected) {
      await phr.restoreUnlinkedDocument(ctx, id);
      res.json({ success: true, data: { restored: true } });
      return;
    }
    const imports = engine.getManager<Imports>('ImportManager');
    if (!imports || !ctx.subject) { res.status(503).json({ success: false, error: 'imports are not available' }); return; }
    const config = engine.getManager<{ getProperty(k: string, d?: unknown): unknown }>('ConfigurationManager');
    const configured = Number(config?.getProperty('ngdpbase.attachment.maxsize', 10485760));
    const max = Number.isFinite(configured) && configured > 0 ? configured : 10485760;
    const bytes = await readFile(req, max);
    if (createHash('sha256').update(bytes).digest('base64url') !== expected) {
      throw new StoreError(400, 'this is not the same file as the document you deleted');
    }
    const content = (Array.isArray(doc.resource.content) ? doc.resource.content[0] : undefined) as { attachment?: { title?: unknown; contentType?: unknown } } | undefined;
    const title = typeof content?.attachment?.title === 'string' && content.attachment.title ? content.attachment.title : 'document';
    const mediaType = typeof content?.attachment?.contentType === 'string' ? content.attachment.contentType : undefined;
    await phr.beginRestore(ctx, id);
    try {
      // A fresh import scope: the engine then keeps the file again, during this request, with core's allowance.
      const runId = await imports.enqueueUpload({
        source: { type: 'upload', files: [{ name: title, bytes, ...(mediaType ? { mediaType } : {}) }] },
        receiver: PHR_RECEIVER,
        original: 'keep',
        scope: `phr-restore-${randomUUID()}`,
        options: { phrRestoreDocument: id }
      }, ctx.subject as unknown as ActorContext);
      const subject = ctx.subject as unknown as ActorContext;
      await phr.watchRestore(ctx, id, () => {
        const run = imports.getImportRun?.(runId, subject);
        return !run ? !!imports.getImportRun : run.state === 'done' || run.state === 'failed';
      });
      res.status(202).json({ success: true, data: { runId } });
    } catch (err) {
      await phr.endRestore(ctx, id);
      throw err;
    }
  }));
}
