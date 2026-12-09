import { Component, OnInit, ChangeDetectionStrategy } from '@angular/core';
import {NavigationEnd, NavigationError, Router} from '@angular/router';
import {PAGE_DID_NOT_OPEN} from '../lib/utils/http-failure';
import {Observable, of} from 'rxjs';
import {ToastService} from './services/toast.service';
import {NgbModal} from '@ng-bootstrap/ng-bootstrap';

@Component({
    selector: 'app-root',
    templateUrl: './app.component.html',
    styleUrls: ['./app.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class AppComponent implements OnInit {
  title = 'fastenhealth';

  public layoutOption: string;
  showHeader = false;
  showFooter = true;

  constructor(
    private router: Router,
    private toastService: ToastService,
    private modalService: NgbModal
  ) {}

  ngOnInit() {

    // navbar backdrop for mobile only
    const navbarBackdrop = document.createElement('div');
    navbarBackdrop.classList.add('az-navbar-backdrop');
    document.querySelector('body').appendChild(navbarBackdrop);

    //determine if we should show the header
    this.router.events.subscribe(event => this.routerEvent(event));
  }

  routerEvent(event) {
    // A navigation that fails (a page that could not load, say after an update or a dropped
    // connection) used to leave the click doing nothing (#782).
    if (event instanceof NavigationError) {
      this.toastService.showError(PAGE_DID_NOT_OPEN)
    }
    if (event instanceof NavigationEnd) {
      //modify header
      if (event.url?.startsWith('/auth') || event.url?.startsWith('/desktop') || event.url?.startsWith('/encryption-key')) {
        this.showHeader = false;
      } else {
        this.showHeader = true;
      }

      // close all open modals when route change
      this.modalService.dismissAll();
    }
  }
}
