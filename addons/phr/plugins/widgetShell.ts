/**
 * The one way a phr page plugin starts (yourphr#1173, step 3): who is looking,
 * whether they have health records turned on, the caller PhrManager's door
 * checks, and the same calm refusals. Every widget ([{PhrRecords}],
 * [{PhrGlance}], [{PhrNewestRecords}], [{PhrSection}], [{PhrVisitSummary}],
 * [{PhrBodyMap}]) runs through it, so each render is one door call, one audit
 * event, and never shows another user's records or echoes an error's details.
 */
import type { ActorContext, PermissionSubject, PluginContext, PluginParams, SimplePlugin } from '@jwilleke/ngdpbase-types';
import type { PhrCaller, PhrManager } from '../managers/PhrManager.js';
import type { HealthRecordsOn } from '../preferences.js';

export type Esc = (s: string) => string;

interface Viewer { username?: string | null; isAuthenticated?: boolean; ipAddress?: string }

/** The door refused: drawn as "You can't see these health records." */
export class NotAllowed extends Error {}

/** The wiki reads [ ] { } in a plugin's output as its own markup, so record text never carries them raw. */
export const bracketSafe = (s: string): string => s.replace(/\[/g, '&#91;').replace(/\]/g, '&#93;').replace(/\{/g, '&#123;').replace(/\}/g, '&#125;');

/** The page that holds the full dashboard ([{PhrRecords}]): where a widget's record links go. */
export const DASHBOARD_PAGE = '/view/my-health-records';

/** What a widget's render gets. */
export interface WidgetRun {
  phr: PhrManager;
  caller: PhrCaller;
  esc: Esc;
  /** A query-string value from the page's URL, trimmed ('' when absent). */
  param(key: string): string;
  /** A plugin argument from the page's markup ([{PhrSection section='concerns'}]), trimmed ('' when absent). */
  arg(key: string): string;
}

/**
 * A page plugin that draws only for a signed-in user with health records on.
 * Not cached: who is looking decides what shows.
 */
export function phrWidget(name: string, records: () => PhrManager | null, healthRecordsOn: HealthRecordsOn, render: (run: WidgetRun) => Promise<string>): SimplePlugin {
  return {
    name,
    volatile: true,
    async execute(context: PluginContext, params: PluginParams = {}): Promise<string> {
      const esc: Esc = (s) => bracketSafe(context.formatters.escapeHtml(s));
      const who = (context as { userContext?: Viewer }).userContext;
      if (!who?.isAuthenticated || !who.username) return '';
      if (!(await healthRecordsOn(who as unknown as ActorContext))) return '';
      const phr = records();
      if (!phr) return '<p class="phr-note-line">Health records aren\'t available right now.</p>';
      const caller: PhrCaller = {
        subject: who as unknown as PermissionSubject,
        ipAddress: who.ipAddress,
        enforceDeny: async () => { throw new NotAllowed(); }
      };
      const query = (context.query ?? {}) as Record<string, unknown>;
      const param = (k: string): string => (typeof query[k] === 'string' ? (query[k] as string).trim() : '');
      const arg = (k: string): string => {
        const v = (params as Record<string, unknown>)[k];
        return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v).trim() : '';
      };
      try {
        return await render({ phr, caller, esc, param, arg });
      } catch (err) {
        if (err instanceof NotAllowed) return '<p class="phr-note-line">You can\'t see these health records.</p>';
        // Never echo details: they could carry health data.
        return '<p class="phr-note-line">Your health records couldn\'t be shown right now.</p>';
      }
    }
  } as SimplePlugin;
}

/** A whole number argument within bounds; anything else is the default. */
export function intArg(value: string, fallback: number, min: number, max: number): number {
  if (!/^\d{1,4}$/.test(value)) return fallback;
  return Math.min(Math.max(Number.parseInt(value, 10), min), max);
}
