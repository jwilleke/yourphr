/** Vault file links held by health records (yourphr#1168). Pure. */

const LINK = /(?:^|[/:\s"'<>])(?:attachments|api\/phr\/files)\/([A-Za-z0-9%._~-]+)/g;

/** Every vault file id a resource names, wherever in the resource the link is. */
export function vaultFileIds(resource: unknown): Set<string> {
  const ids = new Set<string>();
  const add = (text: string): void => {
    if (!text.includes('attachments/') && !text.includes('/api/phr/files/')) return;
    for (const m of text.matchAll(LINK)) {
      const raw = m[1]!;
      ids.add(raw);
      try { ids.add(decodeURIComponent(raw)); } catch { /* keep the raw id */ }
    }
  };
  const visit = (node: unknown): void => {
    if (typeof node === 'string') { add(node); return; }
    if (Array.isArray(node)) { for (const n of node) visit(n); return; }
    if (node && typeof node === 'object') { for (const n of Object.values(node)) visit(n); }
  };
  visit(resource);
  return ids;
}

/** The SHA-256 (base64url) of a document uploaded as a file, when the record is one. */
export function uploadedSha256(resource: Record<string, unknown>): string | undefined {
  if (resource.resourceType !== 'DocumentReference' || !Array.isArray(resource.identifier)) return undefined;
  for (const i of resource.identifier as Array<{ system?: unknown; value?: unknown }>) {
    if (i?.system === 'urn:ietf:rfc:6920' && typeof i.value === 'string' && i.value.startsWith('ni:///sha-256;')) {
      return i.value.slice('ni:///sha-256;'.length);
    }
  }
  return undefined;
}
