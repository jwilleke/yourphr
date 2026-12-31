/** Removing and restoring documents (yourphr#1168). Server-rendered; phr-dashboard.js sends the requests. */
import type { StoredRecord } from '../managers/PhrRecordStore.js';
import { rowWords } from '../sections.js';
import { uploadedSha256, vaultFileIds } from '../managers/vaultRefs.js';
import type { Esc } from './widgetShell.js';

export function deleteDocumentBlock(r: StoredRecord, title: string, esc: Esc): string {
  if (r.resourceType !== 'DocumentReference') return '';
  const canRestore = uploadedSha256(r.resource) !== undefined || vaultFileIds(r.resource).size === 0;
  const restore = uploadedSha256(r.resource) !== undefined
    ? 'You can restore it later from Deleted documents by uploading the original file.'
    : canRestore
      ? 'You can restore it later from Deleted documents.'
      : 'This document came from imported health data, and you cannot restore it here if its file is deleted.';
  return '<section class="phr-document-actions my-4" id="phr-remove-document">'
    + '<button type="button" class="btn btn-outline-danger" data-phr-delete-open="phr-delete-dialog" hidden>Remove document</button>'
    + '<dialog class="phr-document-dialog" id="phr-delete-dialog" aria-labelledby="phr-delete-title" data-phr-delete-id="' + esc(r.id) + '">'
    + '<h3 class="h5" id="phr-delete-title">Remove this document?</h3>'
    + '<p class="phr-document-name"><strong>' + esc(title) + '</strong></p>'
    + '<p>The document will be removed from your health records. Its file will be deleted from your PHR vault unless another health record or a page still uses it. Files stored outside your PHR vault are not deleted.</p>'
    + '<p>Importing the same file again will not bring it back. ' + restore + '</p>'
    + '<div class="phr-document-buttons">'
    + '<button type="button" class="btn btn-outline-secondary" data-phr-delete-cancel autofocus>Cancel</button>'
    + '<button type="button" class="btn btn-danger" data-phr-delete-confirm>Remove document</button>'
    + '</div>'
    + '<p role="status" aria-live="polite" data-phr-document-status></p>'
    + '</dialog></section>';
}

export function deletedDocumentsBlock(list: readonly StoredRecord[], esc: Esc): string {
  if (list.length === 0) return '<p>You have no deleted documents.</p>';
  return '<ul class="phr-deleted-documents">' + list.map((r) => {
    const w = rowWords(r.resource);
    const title = esc(w.title);
    let action: string;
    if (uploadedSha256(r.resource) !== undefined) {
      const input = esc('phr-restore-' + r.id);
      action = '<form class="phr-restore-form" data-phr-restore-id="' + esc(r.id) + '" data-phr-restore-file>'
        + '<label class="form-label" for="' + input + '">Original file</label>'
        + '<input class="form-control" type="file" id="' + input + '" name="file" accept="application/pdf,image/png,image/jpeg,image/gif,image/webp,.dcm,.dicom" required>'
        + '<button class="btn btn-primary" type="submit">Restore document</button>'
        + '<noscript><p>Turn on JavaScript to restore a document.</p></noscript>'
        + '<p role="status" aria-live="polite" data-phr-document-status></p></form>';
    } else if (vaultFileIds(r.resource).size === 0) {
      action = '<form class="phr-restore-form" data-phr-restore-id="' + esc(r.id) + '">'
        + '<button class="btn btn-primary" type="submit">Restore document</button>'
        + '<p role="status" aria-live="polite" data-phr-document-status></p></form>';
    } else {
      action = '<p class="phr-hint">This document came from imported health data and its vault file may have been deleted, so it cannot be restored here.</p>';
    }
    return '<li><strong class="phr-document-name">' + title + '</strong> '
      + '<span class="phr-hint">Removed ' + esc(r.lastUpdated.slice(0, 10)) + '</span>' + action + '</li>';
  }).join('') + '</ul>';
}
