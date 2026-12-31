/**
 * Patient identifiers that name a login (yourphr#923). They stay in the stored record exactly as the
 * provider sent them, and are left out of everything that leaves the instance.
 */
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const loginWord = /login|log[-_ ]?in|logon|log[-_ ]on|user[-_ ]?name|user[-_ ]?id|sign[-_ ]?in/i;

export function identifierLabels(identifier: unknown): string[] {
  if (!isObj(identifier)) return [];
  const labels: string[] = [];
  const add = (v: unknown): void => {
    if (typeof v === 'string' && v.trim() !== '') labels.push(v.trim());
  };
  add(identifier['label']); // DSTU2
  const type = identifier['type'];
  if (isObj(type)) {
    add(type['text']);
    if (Array.isArray(type['coding'])) {
      for (const coding of type['coding']) {
        if (isObj(coding)) {
          add(coding['code']);
          add(coding['display']);
        }
      }
    }
  } else {
    add(type);
  }
  return labels;
}

export function isLoginIdentifier(identifier: unknown): boolean {
  if (!isObj(identifier)) return false;
  if (typeof identifier['system'] === 'string' && loginWord.test(identifier['system'])) return true;
  return identifierLabels(identifier).some((label) => loginWord.test(label));
}

function loginExtensions(v: Obj): boolean {
  return typeof v['url'] === 'string' && loginWord.test(v['url']);
}

/** A copy without login identifiers, including nested and contained resources. Never changes the input. */
function withoutStructuredLogins<T>(input: T): T {
  const removed = new Set<string>();

  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      let changed = false;
      const next = v.map((item) => {
        const result = walk(item);
        if (result !== item) changed = true;
        return result;
      });
      return changed ? next : v;
    }
    if (!isObj(v)) return v;

    let changed = false;
    const next: Obj = {};
    const record = (identifier: unknown): void => {
      if (isObj(identifier) && typeof identifier['value'] === 'string' && identifier['value'] !== '') removed.add(identifier['value']);
    };
    for (const [key, item] of Object.entries(v)) {
      let result: unknown;
      if (key === 'identifier' && Array.isArray(item)) {
        const kept = item.filter((identifier) => {
          if (!isLoginIdentifier(identifier)) return true;
          record(identifier);
          changed = true;
          return false;
        });
        result = walk(kept);
        if (kept.length === 0 && item.length > 0) continue;
      } else if ((key === 'identifier' || key === 'valueIdentifier') && isLoginIdentifier(item)) {
        record(item);
        changed = true;
        continue;
      } else if ((key === 'extension' || key === 'modifierExtension') && v['resourceType'] === 'Patient' && Array.isArray(item)) {
        const kept = item.filter((ext) => {
          if (!isObj(ext) || !loginExtensions(ext)) return true;
          record({ value: ext['valueString'] });
          changed = true;
          return false;
        });
        result = walk(kept);
        if (kept.length === 0 && item.length > 0) continue;
      } else {
        result = walk(item);
      }
      if (result !== item) changed = true;
      if (key === '__proto__') {
        Object.defineProperty(next, key, { value: result, enumerable: true, writable: true, configurable: true });
      } else {
        next[key] = result;
      }
    }
    return changed ? next : v;
  };

  const cleaned = walk(input);
  if (removed.size === 0) return cleaned as T;

  // Provider-written narratives can repeat the identifiers they describe.
  const secrets = [...removed].sort((a, b) => b.length - a.length);
  const entities = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const redact = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      const next = v.map(redact);
      return next.some((item, i) => item !== v[i]) ? next : v;
    }
    if (!isObj(v)) return v;
    let changed = false;
    const next: Obj = { ...v };
    for (const [key, item] of Object.entries(v)) {
      let result = item;
      if (key === 'text' && isObj(item) && typeof item['div'] === 'string') {
        let div = item['div'];
        for (const secret of secrets) {
          div = div.split(entities(secret)).join('[hidden]').split(secret).join('[hidden]');
        }
        if (div !== item['div']) result = { ...item, div };
      } else {
        result = redact(item);
      }
      if (result !== item) {
        if (key === '__proto__') Object.defineProperty(next, key, { value: result, enumerable: true, writable: true, configurable: true });
        else next[key] = result;
        changed = true;
      }
    }
    return changed ? next : v;
  };
  return redact(cleaned) as T;
}

/** Also removes login identifiers from embedded FHIR JSON attachments. Other original documents stay as sent. */
export function withoutLoginIdentifiers<T>(input: T): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      const next = v.map(walk);
      return next.some((item, i) => item !== v[i]) ? next : v;
    }
    if (!isObj(v)) return v;
    let changed = false;
    let next: Obj = v;
    for (const [key, item] of Object.entries(v)) {
      let result = walk(item);
      if (key === 'data' && typeof item === 'string' && typeof v['contentType'] === 'string'
          && /^(application\/(fhir\+)?json)\b/i.test(v['contentType'])) {
        try {
          const binary = atob(item);
          const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
          const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
          const cleaned = withoutLoginIdentifiers(parsed);
          if (cleaned !== parsed) {
            const encoded = new TextEncoder().encode(JSON.stringify(cleaned));
            let text = '';
            for (let i = 0; i < encoded.length; i += 8192) {
              text += String.fromCharCode(...encoded.subarray(i, i + 8192));
            }
            result = btoa(text);
          }
        } catch {
          // Not readable JSON: leave the original document bytes alone.
        }
      }
      if (result !== item) {
        if (!changed) next = { ...v };
        changed = true;
        Object.defineProperty(next, key, { value: result, enumerable: true, writable: true, configurable: true });
        if (key === 'data') {
          // These described the original attachment bytes and no longer match.
          delete next['hash'];
          delete next['size'];
        }
      }
    }
    return next;
  };
  return walk(withoutStructuredLogins(input)) as T;
}
