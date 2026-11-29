import {Injectable} from '@angular/core';
import {Observable, of} from 'rxjs';
import {catchError, map, shareReplay} from 'rxjs/operators';
import {FastenApiService} from './fasten-api.service';
import {AuthService} from './auth.service';
import {formatHumanName} from '../../lib/models/datatypes/human-name-model';

/**
 * A person's name from a FHIR Patient resource: the official HumanName (else the first), formatted
 * the way every other name list formats it (formatHumanName — structured given + family, `text` only
 * when the parts are absent). Returns "" when the record carries no name. Never invents one.
 */
export function patientNameFromResource(raw: any): string {
  if (typeof raw === 'string') { try { raw = JSON.parse(raw) } catch { return '' } }
  if (!raw || raw.resourceType !== 'Patient') { return '' }
  const names = Array.isArray(raw.name) ? raw.name : []
  const name = names.find((n: any) => n?.use === 'official') || names[0]
  return name ? formatHumanName(name) : ''
}

/**
 * Resolves a card's `Patient/<id>` reference to the person's name, from the Patient resource stored
 * in the SAME source (sources such as FollowMyHealth send `subject` as a bare reference with no
 * display, so the card had only the FHIR id to show).
 *
 * Read-only and best-effort: a missing or unreadable Patient resolves to "" and the caller keeps its
 * fallback label. Lookups are shared per source+reference so a page of visit cards makes one request,
 * and the cache is dropped on sign-out so one person's names never outlive their session.
 */
@Injectable({
  providedIn: 'root'
})
export class PatientNameService {
  private cache = new Map<string, Observable<string>>()

  constructor(private fastenApi: FastenApiService, authService: AuthService) {
    authService.IsAuthenticatedSubject.subscribe((authenticated) => {
      if (!authenticated) { this.cache.clear() }
    })
  }

  /** Only a relative `Patient/<id>` reference is looked up; anything else resolves to "". */
  nameFor(sourceId: string | undefined, reference: string | undefined): Observable<string> {
    if (!sourceId || !reference || !/^Patient\/[^/#]+$/.test(reference)) { return of('') }
    const key = `${sourceId}|${reference}`
    let cached = this.cache.get(key)
    if (!cached) {
      cached = this.fastenApi.getResourceBySourceId(sourceId, reference).pipe(
        map((resource) => patientNameFromResource(resource?.resource_raw)),
        catchError(() => {
          this.cache.delete(key) // a transient failure shouldn't stick; the next card may retry
          return of('')
        }),
        shareReplay(1),
      )
      this.cache.set(key, cached)
    }
    return cached
  }
}
