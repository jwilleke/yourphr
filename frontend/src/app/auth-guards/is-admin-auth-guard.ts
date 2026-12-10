import { Injectable } from '@angular/core';
import { Router } from '@angular/router';
import { AuthService } from '../services/auth.service';
import { ToastService } from '../services/toast.service';
import { SERVER_NOT_ANSWERING } from '../../lib/utils/http-failure';

@Injectable({
  providedIn: 'root'
})
export class IsAdminAuthGuard  {
  constructor(private authService: AuthService, private router: Router, private toastService: ToastService) {}

  async canActivate(): Promise<boolean> {
    const session = await this.authService.CheckSession()
    if (session.state === 'ok' && session.user.role === 'admin') {
      return true;
    }
    if (session.state === 'unreachable') {
      // "Could not ask" is not "not allowed" (#782): say so, and do not redirect as if the person
      // lacked permission.
      this.toastService.showError(SERVER_NOT_ANSWERING)
      return false;
    }
    this.router.navigate(['/dashboard']);
    return false;
  }
}
