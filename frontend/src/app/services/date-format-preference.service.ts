import {Injectable, Injector, inject} from '@angular/core';
import {BehaviorSubject} from 'rxjs';
import {FastenApiService} from './fasten-api.service';
import {AuthService} from './auth.service';
import {effectiveDateFormat, formatSourceDate} from '../../lib/utils/source-date-format';

/**
 * The signed-in person's Date Format preference (kept on their account — PUT /secure/account/preferences,
 * read from GET /secure/account/me), applied to the dates cards show. Unset = ISO yyyy-MM-dd, so a
 * value shows exactly as the source sent it until the person chooses otherwise.
 *
 * Loaded lazily, once, the first time a card asks — the same lazy Injector lookup the reference
 * service uses, so hosts without HTTP (Storybook, isolated tests) simply keep the ISO default.
 * Reset on sign-out so one person's choice never carries over to the next.
 */
@Injectable({providedIn: 'root'})
export class DateFormatPreferenceService {
  private readonly injector = inject(Injector);
  private loaded = false;
  readonly format$ = new BehaviorSubject<string>('');

  /** The preference as stored ('' = never chosen). */
  get current(): string { return this.format$.value; }

  /** A source date/dateTime/instant shown in the person's format, at the precision it was sent. */
  format(value: unknown): any {
    this.ensureLoaded();
    return formatSourceDate(value, this.current);
  }

  /** After a save: the account's stored value. */
  set(format: string): void {
    this.loaded = true;
    this.format$.next(format || '');
  }

  /** The pattern actually applied (the ISO default when unset). */
  get effective(): string { return effectiveDateFormat(this.current); }

  ensureLoaded(): void {
    if (this.loaded) { return; }
    this.loaded = true;
    let api: FastenApiService;
    try {
      api = this.injector.get(FastenApiService);
      this.injector.get(AuthService).IsAuthenticatedSubject.subscribe((authenticated) => {
        if (!authenticated) { this.loaded = false; this.format$.next(''); }
      });
    } catch {
      return; // no API in this host: the ISO default stands
    }
    api.getCurrentUser().subscribe({
      next: (u) => this.format$.next(u?.preferences?.date_format || ''),
      error: () => undefined, // keep the ISO default
    });
  }
}
