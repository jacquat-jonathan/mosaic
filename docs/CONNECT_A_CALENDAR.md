# Connect a calendar

Mosaic can keep its Calendar in step with a calendar account: events you add or change in
Mosaic go to the account, and changes made there come back. This page is for the person who
uses Mosaic. How it works inside is in [CALENDAR_SYNC.md](CALENDAR_SYNC.md).

**None of this has been tried against a real account yet.** It was built and tested against
calendar servers that run inside Mosaic's own tests, without access to iCloud, Fastmail,
Nextcloud or Google. The steps at Google in particular were written without seeing Google's
console and may not match it word for word. Until someone has gone through
[the first-run list](CALENDAR_SYNC.md#first-run-against-a-real-account), start with a
throwaway calendar, and keep a calendar that matters **read-only in Mosaic** for a few days.

## What to expect

- Accounts belong to the vault that is open when you connect them.
- Connecting imports nothing. You first see, per calendar, what a first sync would bring in,
  and you choose which calendars sync.
- The first sync of a calendar only brings its events into Mosaic. Mosaic's own events are
  never uploaded by themselves: an event goes to an account when you choose a synced calendar
  for it in the event editor.
- Events with guests, and events someone else organizes, are read-only in Mosaic, so that
  Mosaic can never send e-mail to other people. The event says why when you open it.
- When the same event was changed in Mosaic and in the account, the account's version is
  shown and yours is kept under **Versions that sync replaced** in the settings, to restore.
- If a sync would delete a large part of a calendar (more than 10 events and more than a
  fifth of it, or all of a calendar with at least 3), it stops and asks. Nothing is deleted
  until you confirm; the default is to keep the events.
- Mosaic syncs shortly after it starts, every 15 minutes while it is open, and a few seconds
  after you change a synced event. **Sync now** asks at once, unless the server asked Mosaic
  to wait.
- Passwords and sign-ins are stored in your macOS Keychain and nowhere else. They are not in
  the vault, so another Mac needs to be connected again.
- AI apps connected to Mosaic can't connect, remove or sync accounts, and can't confirm
  deletions.

## iCloud

1. At [account.apple.com](https://account.apple.com), under **Sign-In and Security**, choose
   **App-Specific Passwords** and make one for Mosaic. This needs two-factor authentication,
   which Apple accounts normally have. **Never enter your Apple Account password in Mosaic.**
2. In Mosaic: **Settings › Calendar accounts › Add account… › CalDAV**, service **iCloud**.
   The server address is filled in.
3. User name: your Apple Account e-mail address. App password: the one you just made.
4. **Connect**, look at what each calendar would bring in, tick the calendars to sync, and
   choose **Sync**.

If Apple later revokes the app-specific password (it does when you change your Apple Account
password), the account shows **Needs a new password**: make a new one and choose
**Reconnect**.

## Fastmail, Nextcloud and other CalDAV servers

The same form, with another service:

- **Fastmail**: make an app password in Fastmail's settings under **Privacy & Security**,
  with access to calendars. User name: your Fastmail address.
- **Nextcloud**: make an app password under **Personal settings › Security**. The server
  address is the **Primary CalDAV address** shown in the Calendar app's settings.
- **Other server**: the address your provider gives for CalDAV, over `https://`, and an app
  password if the provider offers one. Servers on your local network and servers without
  HTTPS are refused.

## Google Calendar

Google does not take app passwords for calendars. Mosaic signs in through your browser
instead, and for that it needs an "OAuth client", which Mosaic does not ship: you make one,
once, in a Google Cloud project of your own. It costs nothing.

1. At [console.cloud.google.com](https://console.cloud.google.com), make a project (or pick
   one).
2. Under **APIs & Services › Library**, enable the **CalDAV API**. (It is not the "Google
   Calendar API".)
3. Set up the **OAuth consent screen**: user type **External**, an app name such as
   "Mosaic", and your own address.
4. Under **Data access**, add the scope `https://www.googleapis.com/auth/calendar`.
5. Under **Clients**, create a client of type **Desktop app** and **download its JSON file
   straight away**: the secret in it is shown only then. If you missed it, make another
   client.
6. Under **Audience**, set the publishing status to **In production**. If you leave it in
   **Testing**, add your own address as a test user and expect to sign in again every 7 days.
7. In Mosaic: **Settings › Calendar accounts › Add account… › Google**. Choose the downloaded
   file (or paste its contents, or type the client id and secret). Mosaic puts the secret in
   your Keychain; you can delete the file afterwards.
8. Enter your Google address and choose **Sign in with Google**. Your browser opens Google's
   page. Because the client is your own and not verified by Google, Google is expected to
   show an **unverified app** page first: choose **Advanced**, then continue, and allow
   access to your calendars.
9. Back in Mosaic, look at what each calendar would bring in and choose the calendars to
   sync.

If the browser shows a page that says the app is **blocked** or not allowed (an administrator
of a Google Workspace can do that), Google does not tell Mosaic, and Mosaic would wait for
five minutes: press **Cancel sign-in**. Nothing is connected.

If the account later says **Waiting for setup** with "Enable the CalDAV API in your Google
Cloud project", do step 2; Mosaic tries again by itself. If it says **Needs you to sign in
again**, choose **Reconnect**.

To end Mosaic's access, remove the account in Mosaic. If Mosaic says that Google didn't
confirm it, open your Google account, **Security**, and remove Mosaic from the third-party
apps with access.

## Removing an account

**More › Remove account…** asks what happens to the account's events in Mosaic: keep them as
events of this vault only (the default), or move them to Mosaic's Trash. Nothing changes in
the calendars on the server either way.

## A copied or restored vault

A vault that was copied, or restored from a backup, lists the accounts of the original but
syncs nothing, so that two copies can't both send their changes. Choose **Sync from this
copy** in Settings › Calendar accounts when this copy is the one to keep in step, and enter
the password or sign in again if this Mac doesn't have it.

## When something looks wrong

- **Settings › Calendar accounts › Recent sync activity** lists what sync sent, changed and
  held back.
- **Pause syncing** (under **More**) stops everything for an account without removing it.
- A calendar can be made **Read-only in Mosaic**: its events still come in, and nothing made
  in Mosaic is sent.
