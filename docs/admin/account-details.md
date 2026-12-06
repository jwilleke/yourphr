# Account details: name and email

Each account has a __username__, a __full name__ and an optional __email address__ ([#1109](https://github.com/jwilleke/yourphr/issues/1109)). The username is the account. The other two are labels about the person.

## Who can change what

| Who | Where | What |
|---|---|---|
| Anyone signed in | __Account profile__ (`/account-profile`) → __Edit name and email__ | Their own name and email. There is no way to name another account. |
| An admin (`user-edit`) | __Admin → Users__ (`/admin/users`) → __Edit__ | Any account's name and email. The admin never sees or changes the username. |
| An admin | __Admin → Users → Create New User__ | The name and email are kept from the start. |

Neither field is required. Clearing a field (an empty value) removes it. The public demo account keeps neither, however it is asked: it is shared by every visitor.

## The rules

- A name is at most 100 characters. Runs of spaces and line breaks become one space. Control characters, text-direction overrides and `<` `>` are refused, so a name cannot carry a mail header or pass for an address.
- An email must be one plain address (`name@host.tld`), not `Name <address>` and not a list.
- __One address belongs to one account__, compared without regard to case. Setting an address another account already has is refused with `409`. An account may keep its own. Two accounts that already shared an address before this rule are left alone until one of them changes it.
- A refused change changes nothing: a good name is not saved next to a bad email.

## Email is not how you sign in

Sign-in is by username and password, or by a passkey for that username. Nothing looks an account up by email, so changing it does not end any session, does not change the password and cannot lock anyone out. Neither does changing the name.

The email is only used to reach the person (for example, alerts to admins). That is why an admin may change someone else's address today.

If email ever becomes a way to sign in or to recover an account (a magic link, a reset), changing it becomes a credential change. It must then require the person's own re-authentication and notify the old address, and an admin edit must not silently re-point it. Those changes belong with that feature.

## What the admin sees

The Users list shows each account's name and whether an email exists, never the address. The address is read only when an admin opens __Edit__ on one account (`GET /api/secure/users/:username/profile`, `user-edit`).

## The record

A change to a name or email adds one line, __Account details changed__, to that person's own access log on __Account profile__. The actor is the person, or the admin who made the change. The line never carries the old or new value, and a save that changes nothing adds nothing. The server log notes who changed which field of which account, also without values.

## API

| Request | Who | Body |
|---|---|---|
| `PUT /api/secure/account/profile` | the caller | `{"full_name"?: string, "email"?: string}` — an absent field is left alone, `""` clears it |
| `GET /api/secure/users/:username/profile` | admin | — |
| `PUT /api/secure/users/:username/profile` | admin | same as above |
| `PUT /api/secure/account/email` | the caller | `{"email": string}` — the older, email-only form; the same rules apply |

`GET /api/secure/account/me` returns the caller's `full_name` and `email`. Errors: `400` for a bad value, `401` for a non-admin on the admin routes, `403` for an agent token or the demo account, `404` for an unknown account, `409` for an address another account has.

The name is stored in `auth_users.full_name`. Migration `20261206130000` adds the column, empty for every existing account.
