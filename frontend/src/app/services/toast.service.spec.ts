import { TestBed } from '@angular/core/testing';

import { ToastService } from './toast.service';
import { ToastType } from '../models/fasten/toast';

describe('ToastService', () => {
  let service: ToastService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(ToastService);
  });

  it('should be created', () => {
    expect(service).toBeTruthy();
  });

  it('shows an error until dismissed, and the same one only once per quiet period (#782)', () => {
    service.showError('The server is down');
    service.showError('The server is down');
    expect(service.toasts.length).toBe(1);
    expect(service.toasts[0].autohide).toBeFalse();
    expect(service.toasts[0].type).toBe(ToastType.Error);

    service.showError('Something else broke');
    expect(service.toasts.length).toBe(2);
  });

  it('shows the same error again once the quiet period has passed', () => {
    service.showError('The server is down', 0);
    service.showError('The server is down', 0);
    expect(service.toasts.length).toBe(2);
  });
});
