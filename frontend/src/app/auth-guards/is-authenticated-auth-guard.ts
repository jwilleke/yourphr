import { Injectable } from '@angular/core';
import { ActivatedRouteSnapshot, RouterStateSnapshot, Router } from '@angular/router';
import {AuthService} from '../services/auth.service';
import {ToastService} from '../services/toast.service';
import {SERVER_NOT_ANSWERING} from '../../lib/utils/http-failure';

@Injectable()
export class IsAuthenticatedAuthGuard  {
  constructor(private authService: AuthService, private router: Router, private toastService: ToastService) {

  }

  async canActivate(route: ActivatedRouteSnapshot, state: RouterStateSnapshot): Promise <boolean> {
    const session = await this.authService.CheckSession()
    if (session.state === 'denied') {
      // the server answered and nobody is signed in: back to login
      return await this.router.navigate(['/auth/signin']);
    }
    if (session.state === 'unreachable') {
      // The server did not answer. Sending the person to the sign-in page would be wrong (they may
      // be signed in) and silent (#782): stay where they are and say what happened.
      this.toastService.showError(SERVER_NOT_ANSWERING)
      return false
    }
    // continue as normal
    return true
  }
}
