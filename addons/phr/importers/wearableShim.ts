/** phr.wearables: a JSON file in the format the companion apps upload (yourphr#994). */
import type { IceItem, IceShim } from '@jwilleke/ngdpbase-types';
import { PHR_WEARABLE_KIND, prepareWearables } from '../managers/wearables.js';

function textOf(input: IceItem): string {
  return input.text !== undefined ? input.text : new TextDecoder('utf-8', { fatal: false }).decode(input.bytes ?? Buffer.alloc(0));
}

export function looksLikeWearables(input: IceItem): boolean {
  const text = textOf(input).replace(/^\uFEFF/, '').trimStart();
  if (!text.startsWith('{') || !text.includes('"samples"')) return false;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      && (value as Record<string, unknown>).resourceType === undefined
      && Array.isArray((value as Record<string, unknown>).samples);
  } catch {
    return /^\s*\{/.test(text) && /"samples"\s*:\s*\[/.test(text.slice(0, 4096)) && !/"resourceType"\s*:/.test(text.slice(0, 4096));
  }
}

export function wearableShim(): IceShim {
  return {
    name: 'wearables',
    label: 'Wearable readings (yourPHR companion JSON)',
    direction: 'in',
    accepts: { extensions: ['.json'], mediaTypes: ['application/json'], canRead: looksLikeWearables },
    produces: PHR_WEARABLE_KIND,
    receivers: ['phr.health-records'],
    duplicates: 'file',
    async read(input) {
      let value: unknown;
      try {
        value = JSON.parse(textOf(input).replace(/^\uFEFF/, ''));
      } catch {
        throw new Error('not valid JSON');
      }
      const batch = prepareWearables(value);
      if (batch.entries.length === 0 && batch.errors.length > 0) {
        const first = batch.errors[0];
        throw new Error('no wearable reading could be read: reading ' + (first.index + 1) + ': ' + first.reason);
      }
      const note = batch.errors.length > 0
        ? batch.errors.length + ' wearable reading(s) rejected; reading ' + (batch.errors[0].index + 1) + ': ' + batch.errors[0].reason
        : undefined;
      return {
        items: [{ kind: PHR_WEARABLE_KIND, name: input.name, data: value }],
        ...(note ? { partial: note } : {})
      };
    }
  };
}
