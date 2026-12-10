import {Injectable} from '@angular/core';
import {ToastNotification, ToastType} from '../models/fasten/toast';

@Injectable({
  providedIn: 'root'
})
export class ToastService {

  toasts: ToastNotification[] = [];
  // When each plain error message last appeared, so a dead server does not stack the same toast
  // once per failed request.
  private lastShown = new Map<string, number>();
  constructor() { }

  // Say something went wrong, in plain words. The same message is shown once per `quietMs`, because
  // one outage fails many requests at once and ten identical toasts say no more than one.
  // The toast stays until dismissed: a message that fades after five seconds is one the person who
  // pressed the button can easily never see (#782).
  showError(message: string, quietMs = 15000) {
    const now = Date.now()
    const last = this.lastShown.get(message)
    if (last !== undefined && now - last < quietMs) {
      return
    }
    this.lastShown.set(message, now)
    const toast = new ToastNotification()
    toast.type = ToastType.Error
    toast.message = message
    toast.autohide = false
    this.show(toast)
  }

  show(toastNotification: ToastNotification) {
    if(!toastNotification.title){
      if(toastNotification.type == ToastType.Error){
        toastNotification.title = "Error"
      }else if(toastNotification.type == ToastType.Success){
        toastNotification.title = "Success"
      }else{
        toastNotification.title = "Notification"
      }
    }

    if(toastNotification.type == ToastType.Error){
      toastNotification.displayClass += ' bg-danger text-light'
    } else if(toastNotification.type == ToastType.Success){
      toastNotification.displayClass += ' bg-indigo text-light'
    }

    this.toasts.push(toastNotification);
  }

  remove(toast) {
    this.toasts = this.toasts.filter(t => t !== toast);
  }

  clear() {
    this.toasts.splice(0, this.toasts.length);
  }
}
