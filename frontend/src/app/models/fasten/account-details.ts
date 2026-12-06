// A person's editable account details (yourphr#1109): what /account-profile saves for the signed-in
// user, and what an admin edits for any account on /admin/users. Both are optional; '' = none given.
export interface AccountDetails {
  full_name: string;
  email: string;
}
