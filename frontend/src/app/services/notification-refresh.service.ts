import {Injectable} from '@angular/core';
import {Subject} from 'rxjs';

/**
 * A page that knows a walk-away job just ended (a sync, an import — #916) asks the notification
 * banner to look again, so the notice the server posts about it shows now and not at the next
 * navigation up to a minute later. Deliberately not the event stream: the banner is on every page,
 * and an open stream on every page would keep each one from ever going network-idle.
 */
@Injectable({providedIn: 'root'})
export class NotificationRefreshService {
  readonly requests = new Subject<void>();

  /** Ask the banner to refresh. */
  request(): void {
    this.requests.next();
  }
}
