import {Injectable, Injector, inject} from '@angular/core';
import {Observable, of} from 'rxjs';
import {catchError, map, shareReplay, switchMap} from 'rxjs/operators';
import {FastenApiService} from './fasten-api.service';
import {AuthService} from './auth.service';
import {formatHumanName} from '../../lib/models/datatypes/human-name-model';
import {EncounterModel} from '../../lib/models/resources/encounter-model';
import {fhirVersions} from '../../lib/models/constants';
import {resourceTypeLabel} from '../pipes/resource-type-label.pipe';

// A relative FHIR reference "Type/id" (no URL, no #contained, no version suffix).
const RELATIVE_REFERENCE = /^([A-Z][A-Za-z]+)\/([^/#]+)$/;

// The types whose records say, in their own fields, what a person would call them.
const RESOLVABLE_TYPES = ['Patient', 'Practitioner', 'PractitionerRole', 'RelatedPerson', 'Organization', 'Location', 'Encounter', 'Medication', 'Observation', 'Condition', 'DiagnosticReport', 'Procedure', 'ServiceRequest', 'AllergyIntolerance', 'Immunization', 'Device', 'DocumentReference', 'Goal', 'CarePlan', 'Specimen'];

// Person references show the stored person's name even when the referring record sent an inline
// display, which can be only a role such as "Physician".
const PERSON_TYPES = ['Practitioner', 'PractitionerRole'];

export function isPersonReference(reference: string | undefined): boolean {
  const match = RELATIVE_REFERENCE.exec(reference || '');
  return !!match && PERSON_TYPES.includes(match[1]);
}

/** What a reference resolved to: the label, and the reference that actually opened the record. */
export interface ResolvedReference {
  label: string
  reference: string
}

/**
 * Veradigm/FollowMyHealth writes references as `Type/{patientId}_{resourceId}` but stores the record
 * under the bare `{resourceId}` (docs/EHR-vendors/veradigm/followmyhealth-ehi-mapping.md, #196). The
 * prefix is ALWAYS the patient — never a provider. Returns `Type/{resourceId}` for such a reference,
 * else undefined. Only tried after the literal reference misses, the same way for every type.
 */
export function compoundReferenceFallback(reference: string | undefined): string | undefined {
  const match = RELATIVE_REFERENCE.exec(reference || '');
  if (!match) { return undefined; }
  const underscore = match[2].indexOf('_');
  if (underscore <= 0 || underscore === match[2].length - 1) { return undefined; }
  return `${match[1]}/${match[2].slice(underscore + 1)}`;
}

/** Name from a FHIR HumanName list: the official name (else the first), via formatHumanName. */
function humanNameFrom(names: any): string {
  const list = Array.isArray(names) ? names : (names ? [names] : []);
  const name = list.find((n: any) => n?.use === 'official') || list[0];
  return name ? formatHumanName(name) : '';
}

/** First non-empty text recorded by one or more FHIR concepts, in priority order. */
function firstRecordedText(...concepts: any[]): string {
  for (const concept of concepts) {
    if (typeof concept === 'string') {
      if (concept.trim()) { return concept.trim(); }
      continue;
    }
    if (!concept || typeof concept !== 'object') { continue; }
    const coding = Array.isArray(concept.coding) ? concept.coding : [];
    const candidates = [concept.text, ...coding.map((c: any) => c?.display), ...coding.map((c: any) => c?.code)];
    const found = candidates.find((c: any) => typeof c === 'string' && c.trim());
    if (found) { return found.trim(); }
  }
  return '';
}

/**
 * What a person would call the record a reference points at, read only from that record's own
 * fields — a Patient's or clinician's name, an organization's or place's name, a visit's
 * "Visit · 2026-03-05 · Department of Primary Care". "" when the record states none. Never invents.
 */
export function referenceLabelFromResource(raw: any): string {
  if (typeof raw === 'string') { try { raw = JSON.parse(raw) } catch { return '' } }
  switch (raw?.resourceType) {
    case 'Patient':
    case 'Practitioner':
    case 'RelatedPerson':
      return humanNameFrom(raw.name);
    case 'Medication':
    case 'Observation':
    case 'Condition':
    case 'DiagnosticReport':
    case 'Procedure':
    case 'ServiceRequest':
      return firstRecordedText(raw.code);
    case 'AllergyIntolerance':
      return firstRecordedText(raw.code, raw.substance);
    case 'Immunization':
      return firstRecordedText(raw.vaccineCode);
    case 'Device':
      return firstRecordedText(
        raw.displayName,
        ...(Array.isArray(raw.deviceName) ? raw.deviceName.map((n: any) => n?.name) : []),
        ...(Array.isArray(raw.name) ? raw.name.map((n: any) => n?.value) : []),
        raw.type,
      );
    case 'DocumentReference':
      return firstRecordedText(
        typeof raw.description === 'string' ? raw.description : '',
        ...(Array.isArray(raw.content) ? raw.content.map((c: any) => typeof c?.attachment?.title === 'string' ? c.attachment.title : '') : []),
        raw.type,
      );
    case 'Goal':
      return firstRecordedText(raw.description);
    case 'CarePlan':
      return firstRecordedText(
        typeof raw.title === 'string' ? raw.title : '',
        typeof raw.description === 'string' ? raw.description : '',
        ...(Array.isArray(raw.category) ? raw.category : [raw.category]),
      );
    case 'Specimen':
      return firstRecordedText(raw.type);
    case 'PractitionerRole':
      return typeof raw.practitioner?.display === 'string' ? raw.practitioner.display.trim() : '';
    case 'Organization':
    case 'Location':
      return (raw.name || '').toString().trim();
    case 'Encounter': {
      const model = new EncounterModel(raw, fhirVersions.R4);
      return [model.display, model.period_start, model.location_display]
        .filter(Boolean).join(' · ');
    }
    default:
      return '';
  }
}

/**
 * The plain label a reference link shows when the record it points at can't be read or names
 * nothing: "Patient record", "Visit record", "Practitioner record" (resourceTypeLabel). Never the
 * FHIR id. "" for anything that isn't a relative Type/id reference.
 */
export function referenceFallbackLabel(reference: string | undefined): string {
  const match = RELATIVE_REFERENCE.exec(reference || '');
  return match ? `${resourceTypeLabel(match[1])} record` : '';
}

/**
 * Resolves a card's bare reference (e.g. FollowMyHealth's `Patient/<uuid>` with no display) to what
 * the referenced record in the SAME source calls itself.
 *
 * Read-only and best-effort: a missing or unreadable record resolves to "" and the caller keeps its
 * fallback label. Lookups (hits and misses) are shared per source+reference so a page of cards makes
 * one request, and the cache is dropped on sign-out so one person's names never outlive their session.
 *
 * Its API dependencies are resolved lazily, on first lookup, so a component can inject this anywhere
 * (every card's shared table does) without dragging HTTP into hosts and tests that never look up.
 */
@Injectable({
  providedIn: 'root'
})
export class ReferenceDisplayService {
  private readonly injector = inject(Injector)
  private cache = new Map<string, Observable<ResolvedReference | null>>()
  private fastenApi: FastenApiService | null | undefined

  private api(): FastenApiService | null {
    if (this.fastenApi === undefined) {
      try {
        this.fastenApi = this.injector.get(FastenApiService)
        this.injector.get(AuthService).IsAuthenticatedSubject.subscribe((authenticated) => {
          if (!authenticated) { this.cache.clear() }
        })
      } catch {
        this.fastenApi = null // no API in this host (Storybook, an isolated test): nothing to look up
      }
    }
    return this.fastenApi
  }

  /** Only a relative reference to a resolvable type is looked up; anything else resolves to "". */
  displayFor(sourceId: string | undefined, reference: string | undefined): Observable<string> {
    const match = RELATIVE_REFERENCE.exec(reference || '')
    if (!match || !RESOLVABLE_TYPES.includes(match[1])) { return of('') }
    return this.resolve(sourceId, reference).pipe(map((r) => r?.label || ''))
  }

  /**
   * The label for a reference AND the reference that actually opened the record — the literal one,
   * or for a FollowMyHealth compound `Type/{patientId}_{id}` that misses, the bare `Type/{id}` — so a
   * caller can link to a record that really opens. The label is "" when the stored record states
   * no name. null when no such record can be read.
   */
  resolve(sourceId: string | undefined, reference: string | undefined): Observable<ResolvedReference | null> {
    const match = RELATIVE_REFERENCE.exec(reference || '')
    if (!sourceId || !match) { return of(null) }
    const api = this.api()
    if (!api) { return of(null) }
    const key = `${sourceId}|${reference}`
    let cached = this.cache.get(key)
    if (!cached) {
      const fallback = compoundReferenceFallback(reference)
      cached = this.readLabel(api, sourceId, reference!, match[1]).pipe(
        switchMap((found) => !!(found && (found.label || !RESOLVABLE_TYPES.includes(match[1]))) || !fallback ? of(found) :
          this.readLabel(api, sourceId, fallback, match[1]).pipe(
            map((other) => other?.label ? other : (found || other)),
          )),
        shareReplay(1),
      )
      this.cache.set(key, cached)
    }
    return cached
  }

  /** One read: the record's label and reference if it exists and is the named type; else null. */
  private readLabel(api: FastenApiService, sourceId: string, reference: string, type: string): Observable<ResolvedReference | null> {
    return api.getResourceBySourceId(sourceId, reference).pipe(
      switchMap((resource): Observable<ResolvedReference | null> => {
        const raw: any = resource?.resource_raw
        if (raw?.resourceType !== type) { return of(null) }
        const stated = referenceLabelFromResource(raw)
        const own = {label: stated, reference}
        const practitioner = type === 'PractitionerRole' ? raw.practitioner?.reference : undefined
        if (typeof practitioner === 'string' && practitioner.startsWith('Practitioner/')) {
          return this.resolve(sourceId, practitioner).pipe(
            map((person) => person ? {label: person.label, reference} : own),
          )
        }
        return of(own)
      }),
      catchError(() => of(null)),
    )
  }
}
