/** YourPHR's file integrity checks, using the content type detected from the file (./documents.ts). */
import { sniffDocument } from './documents.js';
import * as shared from './shared-integrity.js';

export { isIncompletePdf, damagedFilesMessage } from './shared-integrity.js';
export type { DamagedFile } from './shared-integrity.js';

export function zeroFilledProblem(bytes: Buffer): string | undefined {
  return shared.zeroFilledProblem(bytes, sniffDocument(bytes)?.contentType);
}

/** Why this file in an archive looks damaged, or undefined when these checks find nothing wrong. */
export function archiveFileProblem(name: string, bytes: Buffer): string | undefined {
  return shared.fileIntegrityProblem(name, bytes, sniffDocument(bytes)?.contentType);
}
