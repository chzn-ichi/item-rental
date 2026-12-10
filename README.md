# UniRent

UniRent is a campus item rental system. Students borrow everyday items (extension cords, board games, sports equipment, lab gowns, and more) from campus **hubs**. Hub **officers** approve requests and check returns, and **admins** oversee everything.

## Features

- **Three roles:** students, hub officers, and admins
- **Hubs:** every item belongs to a hub, and each officer works inside one hub
- **Rental flow:** request, approval with a due date, return request, and officer verification of the item's condition
- **Penalties:** damage fees (set by the officer) and automatic late fees. Settled by marking as paid or waived. An unpaid penalty can block new borrowing (configurable in Settings)
- **Email notifications:** account verification, password reset codes, request approved or rejected, return processed, due soon and overdue reminders, deadline extended, officer invite
- **Dashboards and charts:** items by status, weekly rentals, most borrowed items
- **Item catalog:** categories, automatic item codes (for example `ELE-001`), batch adding, sorting and filtering by hub
- **English and Filipino** interface, plus light and dark themes
- **Dev-only "Test as" switcher** for demos and testing

## Who can do what

| | Student | Officer | Admin |
|---|---|---|---|
| Browse hubs and borrow items | Yes | | |
| Return items, view own rentals and penalties | Yes | | |
| Approve, reject, and extend rentals | | Yes (own hub) | View only |
| Process returns | | Yes (own hub) | View only |
| Mark penalties paid or waived | | Yes (own hub) | View only |
| Add, edit, and delete items | | Yes (own hub) | View only |
| Manage hubs and officers | | | Yes |
| Change system settings | | | Yes |

Admins can view data across all hubs, or filter to one hub with the **Viewing** dropdown.

## Tech stack

- **Runtime:** Node.js
- **Server:** Express with server-side sessions
- **Database:** MongoDB (via Mongoose)
- **Views:** EJS templates
- **Email:** Nodemailer (Gmail SMTP)
- **Passwords:** bcrypt

## Project structure

```
campus-rental/
├── config/          Database connection
├── locales/         Translations (en.json, fil.json)
├── middleware/      Auth and role checks, language handling
├── models/          Hub, Item, Rental, Setting, User
├── public/          CSS, images, and browser scripts (charts)
├── routes/          auth, student, admin, admin-hubs, settings, api, dev
├── utils/           Mailer, reminders, admin alerts, settings, helpers
├── views/           EJS pages: admin/, student/, partials/
├── server.js        App entry point
├── seed-admin.js    Creates the admin account
├── seed-demo.js     Adds demo students, items, and rentals
├── unseed-demo.js   Removes only the demo data
├── reset-db.js      Wipes items and rentals, removes demo students, then re-seeds
└── restore-students.js  Re-creates the team's real student accounts
```

## Getting started

### Requirements

- Node.js (a recent LTS version)
- A MongoDB database (MongoDB Atlas or local)
- A Gmail account with an [app password](https://support.google.com/accounts/answer/185833) for sending email (optional in development)

### Install

```bash
git clone https://github.com/chzn-ichi/item-rental.git
cd item-rental
npm install
```

### Configure

Copy `.env.example` to `.env` and fill in the values:

| Variable | Purpose |
|---|---|
| `MONGODB_URI` | MongoDB connection string |
| `SESSION_SECRET` | Secret used to sign session cookies |
| `JWT_SECRET` | Secret used for tokens |
| `ADMIN_NAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` | The admin account created by `seed-admin.js` |
| `EMAIL_USER`, `EMAIL_PASS` | Gmail address and app password for sending email |
| `EMAIL_FROM_NAME` | Sender name shown in emails (for example `UniRent`) |
| `APP_URL` | Public address of the site, used for links in emails |
| `DNS_SERVERS` | Optional comma-separated DNS servers, if your network blocks MongoDB lookups |
| `ENABLE_REMINDERS` | `true` to send due soon and overdue reminder emails |
| `ENABLE_TEST_AS` | `true` to enable the "Test as" switcher (development only) |
| `EMAIL_PREVIEW_DIR` | Optional. Saves emails as HTML files in this folder instead of sending them |
| `LOG_OTP` | Optional. `true` prints verification codes in the terminal |

Never commit your real `.env` file.

### Create the admin account

```bash
node seed-admin.js
```

### Run

```bash
node server.js
```

Then open `http://localhost:3000`. (If `package.json` defines a start script, `npm start` works too.)

### Where to log in

- **Students:** `/login`
- **Admins and officers:** `/admin/login`

Officers are added by an admin under **Officers**. The officer receives an email, then uses **Forgot password** on the staff login to set a password with a 6-digit code.

## Demo data

Handy for demos and testing. Demo records are tagged so they can be removed without touching real accounts.

```bash
node seed-demo.js     # adds 8 demo students, items, and rentals spread across your active hubs
node unseed-demo.js   # removes only the demo students, items, and rentals
node reset-db.js      # dry run: shows what would be deleted and what is kept
node reset-db.js --yes   # wipes all items and rentals, removes demo students, then re-seeds
```

- Demo students sign in with `@demo.unirent.test` emails. The password is printed by the seed script.
- `seed-demo.js` needs at least one active hub. Create hubs first in **Admin > Hubs**.
- `reset-db.js` keeps admins, officers, real students, hubs, and Settings. It deletes **all** items and rentals, including ones created while testing.
- `restore-students.js` re-creates the team's real student accounts if they are missing. Check the temporary password in that file and change it after first login.

## Testing as another user

When `ENABLE_TEST_AS=true` and `NODE_ENV` is not `production`, a **Test as** button appears. It signs you in as any account without a password, which is useful for trying the student, officer, and admin views.

**Turn this off before deploying.** Set `ENABLE_TEST_AS=false` or remove it.

## Deployment checklist

- [ ] `ENABLE_TEST_AS` is `false` or removed, and `NODE_ENV=production`
- [ ] `APP_URL` is your real `https://` address
- [ ] `EMAIL_FROM_NAME` is set (for example `UniRent`)
- [ ] `SESSION_SECRET` and `JWT_SECRET` are long random values
- [ ] `.env` is not in version control
- [ ] Demo data is removed (`node unseed-demo.js`)

## Email tips

- Use a Gmail app password, not your normal password.
- Emails sent from a Gmail account can land in spam. Ask recipients to mark the first message as **Not spam**. For a lasting fix, send from your own domain with SPF, DKIM, and DMARC set up, or use a provider such as Resend or Brevo.
- To check email layouts without sending anything, set `EMAIL_PREVIEW_DIR` and open the saved HTML files.

## Team

-Abragan, Tristan Lloyd B.\
-Awiten, Chosen Grace S.\
-Casocot, James David A.\
-Gequinto, Mc Khenneth Jhames T.\
-Santiago, Fortunato Martin H.

## Note

This project is for academic-use only.
