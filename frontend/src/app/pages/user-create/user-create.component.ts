import { Component, OnInit, ChangeDetectionStrategy } from '@angular/core';
import { FormBuilder, FormGroup, Validators, ReactiveFormsModule } from '@angular/forms';
import { User } from '../../models/fasten/user';
import { AuthService } from '../../services/auth.service';
import { ToastService } from '../../services/toast.service';
import { ToastNotification, ToastType } from '../../models/fasten/toast';
import { Router } from '@angular/router';

import { AdminBackLinkComponent } from '../../components/admin-back-link/admin-back-link.component';

@Component({
    selector: 'app-user-create',
    templateUrl: './user-create.component.html',
    styleUrls: ['./user-create.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [ReactiveFormsModule, AdminBackLinkComponent]
})
export class UserCreateComponent implements OnInit {
  userForm: FormGroup;
  loading = false;
  errorMessage: string | null = null;

  constructor(
    private fb: FormBuilder,
    private authService: AuthService,
    private toastService: ToastService,
    private router: Router
  ) { }

  ngOnInit(): void {
    this.userForm = this.fb.group({
      full_name: ['', [Validators.required, Validators.minLength(2)]],
      username: ['', [Validators.required, Validators.minLength(4)]],
      email: ['', [Validators.email]],
      password: ['', [Validators.required, Validators.minLength(8)]],
      role: ['user', Validators.required],
      is_test: [false]
    });
  }

  onSubmit() {
    if (this.userForm.valid) {
      this.loading = true;
      this.errorMessage = null;

      const newUser: User = this.userForm.value;
      this.authService.createUser(newUser).subscribe(
        (response) => {
          this.loading = false;
          const toastNotification = new ToastNotification();
          toastNotification.type = ToastType.Success;
          toastNotification.message = 'User created successfully';
          this.toastService.show(toastNotification);
          this.router.navigate(['/admin/users']);
        },
        (error) => {
          this.loading = false;
          this.errorMessage = 'Error creating user: ' + (error?.error?.error || error.message);
        }
      );
    }
  }
}
