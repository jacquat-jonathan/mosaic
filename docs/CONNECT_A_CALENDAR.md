# Connect a calendar

Mosaic can keep its Calendar in step with a calendar account: events you add or change in
Mosaic go to the account, and changes made there come back. This page is for the person who
uses Mosaic. How it works inside is in [CALENDAR_SYNC.md](CALENDAR_SYNC.md).

**None of this has been tried against a real account yet.** It was built and tested against
calendar servers that run inside Mosaic's own tests, without access to iCloud, Fastmail,
Nextcloud, Google or Microsoft. The steps at Google and in Microsoft Entra in particular were
written without seeing Google's console or Microsoft's portal and may not match them word for
word. Outlook calendars start read-only in Mosaic for that reason: see
[Before Mosaic changes an Outlook calendar](#before-mosaic-changes-an-outlook-calendar). Until someone has gone through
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
- If a sync would delete a large part of a calendar (more than 10 events **and** more than a
  fifth of it, or all of a calendar with at least 3), it stops and asks. Nothing is deleted
  until you confirm; the default is to keep the events. Fewer deletions go without a question:
  up to 10, or up to a fifth of a large calendar (100 of a calendar of 500 events), at each
  sync, and all but one event of a calendar of 3 to 11 (all of a calendar of 1 or 2). See [What AI apps and the command line can change](#what-ai-apps-and-the-command-line-can-change).
- Mosaic syncs shortly after it starts, every 15 minutes while it is open, and a few seconds
  after you change a synced event. After a sync that failed, Mosaic waits before it tries
  again by itself: a minute at first, longer each time, up to six hours. **Sync now** (**Try
  now** on an account that waits for setup) does not wait for that and asks at once, with two
  exceptions. It keeps a wait the server itself asked for; the account then says so, and until
  when. And when the server said it was busy without saying for how long, **Sync now** asks
  again no sooner than a minute after that (clicking before then sends nothing); the account
  says from when.
- Passwords and sign-ins are stored in your macOS Keychain and nowhere else. They are not in
  the vault, so a vault opened on another Mac has its accounts but not their passwords: see
  [On another Mac](#on-another-mac-or-when-the-keychain-entry-is-gone).
- AI apps connected to Mosaic, and the `mosaic` command, can't connect or remove accounts,
  can't ask for a sync and can't confirm deletions. **They can still change your calendar
  account through its events:** see
  [What AI apps and the command line can change](#what-ai-apps-and-the-command-line-can-change).

## iCloud

1. At [account.apple.com](https://account.apple.com), under **Sign-In and Security**, choose
   **App-Specific Passwords** and make one for Mosaic. This needs two-factor authentication,
   which Apple accounts normally have. **Never enter your Apple Account password in Mosaic.**
2. In Mosaic: **Settings › Calendar accounts › Add account… › CalDAV**, service **iCloud**.
   The server address is filled in.
3. User name: your Apple Account e-mail address. App password: the one you just made.
4. **Connect**, look at what each calendar would bring in, tick the calendars to sync, and
   choose the button that says how many: **Sync 1 calendar**, **Sync 2 calendars** and so on.

If Apple later revokes the app-specific password (it does when you change your Apple Account
password), the account shows **Needs your password**: make a new one and choose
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
2. Under **APIs & Services › Library**, enable **both** the **CalDAV API** and the **Google
   Calendar API**. It has not been verified which of the two Google requires for what Mosaic
   does; enabling both costs nothing.
3. Set up the **OAuth consent screen**: user type **External**, an app name such as
   "Mosaic", and your own address.
4. Under **Data access**, choose **Add or remove scopes** and add
   `https://www.googleapis.com/auth/calendar`. If the list doesn't offer it, paste it into
   the box under **Manually add scopes**.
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

If the account later says **Waiting for setup** with "Enable the CalDAV API and the Google
Calendar API in your Google Cloud project", do step 2 for both, then choose **Try now**
(Mosaic also tries again by itself, but after several failed tries that can be hours away).
If it says **Needs you to sign in again**, choose **Reconnect**.

To end Mosaic's access, remove the account in Mosaic. If Mosaic says that Google didn't
confirm it, open your Google account, **Security**, and remove Mosaic from the third-party
apps with access.

## Outlook and Microsoft 365

Outlook.com and Microsoft 365 calendars are signed in through your browser too. Mosaic does not
ship a Microsoft app: you register one, once, in Microsoft Entra, and give Mosaic its
**Application (client) ID**. The registration has **no secret**, and Mosaic keeps nothing of it
in your Keychain.

1. At [entra.microsoft.com](https://entra.microsoft.com), open **App registrations › New
   registration**. Give it a name such as "Mosaic". For **Supported account types**, choose
   accounts in any organizational directory and personal Microsoft accounts; or, if only your
   organisation's accounts should sign in, accounts in this organizational directory only.
2. Under **Authentication**, choose **Add a platform › Mobile and desktop applications** and
   add the custom redirect URI `http://127.0.0.1`. If the portal refuses it, add it in the
   **Manifest**. If a sign-in later says that a client secret is needed, turn on **Allow public
   client flows** there. **Don't make a client secret.**
3. Under **API permissions**, add Microsoft Graph's **delegated** permissions
   `Calendars.ReadWrite`, `User.Read` and `offline_access`.
4. In Mosaic: **Settings › Calendar accounts › Add account… › Outlook / Microsoft 365**. Paste
   the **Application (client) ID** from the registration's **Overview**, and choose who can
   sign in: work, school and personal accounts; work or school accounts; personal accounts; or
   **One organisation**, with the **Directory (tenant) ID** from the same page (or a domain of
   your organisation).
5. Choose **Sign in with Microsoft**. Your browser opens Microsoft's page; choose your account
   and allow access to your calendars. Mosaic learns the account's address from Microsoft.
6. Back in Mosaic, look at what each calendar would bring in and choose the calendars to sync.
   They start **read-only in Mosaic**: see the next section.

**At work or school**, your organisation may not let you register apps, or may require an
administrator to approve the permissions. If Microsoft shows **Need admin approval**, Mosaic
can't get past that page: press **Cancel sign-in** and ask your administrator to grant admin
consent for the registration (or to register it for you). When Microsoft comes back to Mosaic
with a refusal, Mosaic shows Microsoft's number (`AADSTS…`), which your administrator needs.

Calendars shared with you by someone else are read-only in Mosaic. Microsoft's US government
and China clouds, and Exchange servers of your own, are not supported.

To sign in again (**Needs you to sign in again**), choose **Reconnect**: Mosaic refuses a
different Microsoft account than the one connected.

### Before Mosaic changes an Outlook calendar

Mosaic's Outlook support has not yet been checked against a real Microsoft account. So every
Outlook calendar you switch on starts with **Read-only in Mosaic** on: its events come in,
and nothing you change in Mosaic is sent. Leave it on until these checks have passed, on a
throwaway calendar that you switch writable for the purpose (they are step 8 of
[Outlook: first run additions](CALENDAR_SYNC.md#outlook-first-run-additions)):

1. After a sync, no calendar of the account says "Last sync failed: … Outlook answered in a way
   Mosaic doesn't recognise" under its name, and **Recent sync activity** (**Show recent
   activity**) lists no failed **Calendar** entry with that sentence.
2. Delete an event in Outlook and sync: it is in Mosaic's Trash.
3. Move an event, and then a repeating event, to another synced calendar in Outlook and sync:
   each is in one calendar only in Mosaic.
4. Delete an event in Outlook, then, before syncing, edit it in Mosaic and sync: it is created
   again in the calendar, not changed in **Deleted Items**.
5. Look at **Deleted Items** in Outlook: Mosaic wrote nothing there.

Only then switch **Read-only in Mosaic** off for a calendar that matters.

## What AI apps and the command line can change

An AI app connected to Mosaic, or the `mosaic` command, works on events through the planner,
and a synced event is an event like any other there. So:

- When one of them **edits** a synced event or **moves it to the Trash**, that change is sent
  to the calendar account like a change of your own: a few seconds later while Mosaic is
  open, otherwise the next time it runs. Nobody is asked first.
- They can't put a new event, or one of Mosaic's own, into an account: only the **Calendar**
  field of the event editor does that. Read-only events (with guests, or organized by
  someone else) refuse their changes as they refuse yours.
- They are not told which events are synced.

A change you make to an event from a note window or quick capture is a change of your own like
one made in the main window: it is sent the same way, a few seconds later, and a read-only
event refuses it there too.

What the stop-and-ask for deletions does here: it counts the deletions that are waiting to be
sent for one calendar at one sync, yours and theirs together. When they are more than 10
events **and** more than a fifth of the calendar, or every event of a calendar that has at
least 3, they are held back, all of them, until you confirm in Settings; edits made at the
same time are still sent.

What it does not do: it does not stop fewer deletions than that. At each sync, up to 10 events
of a calendar, or up to a fifth of the calendar if that is more, can be deleted from the
account without a question. In a calendar of 500 events that is up to 100 at one sync, then up
to 80 of the 400 left at the next sync, and so on; a calendar of 3 to 11 events can lose all
but one, and a calendar of 1 or 2 events can lose everything, without a question. Each sync is counted on its own. It never stops edits, however many. Events deleted
this way are still in Mosaic's Trash.

If that is more than you want an AI app to be able to do, make the calendar **Read-only in
Mosaic** (its events then can't be changed or deleted in Mosaic by anyone, you included), or
pause the account while the app works: what was changed meanwhile is sent when you resume.

## Removing an account

**More › Remove account…** asks what happens to the account's events in Mosaic: keep them as
events of this vault only (the default), or move them to Mosaic's Trash. Nothing changes in
the calendars on the server either way.

Removing an account deletes what Mosaic kept for it in your Keychain, and no more than that:

- **CalDAV** (iCloud, Fastmail, Nextcloud): the app password is deleted from the Keychain,
  but it stays valid at the provider, because Mosaic has no way to revoke it. Revoke it where
  you made it: for iCloud at [account.apple.com](https://account.apple.com) under **Sign-In
  and Security › App-Specific Passwords**, for Fastmail under **Privacy & Security**, for
  Nextcloud under **Personal settings › Security**.
- **Google**: Mosaic asks Google to end its access and deletes the sign-in from the Keychain.
  If Mosaic says that Google didn't confirm it, remove Mosaic yourself in your Google
  account, under **Security**, in the list of third-party apps with access. The sign-in
  client you made is kept for the next Google account, and its secret stays in your Keychain
  until you choose **Settings › Calendar accounts › Google sign-in client › Forget this
  client**, which Mosaic allows once no Google account of the open vault uses it. The client
  in your Google Cloud project is yours to delete there.
- **Outlook / Microsoft 365**: Mosaic deletes the sign-in from the Keychain, and says that
  Microsoft has no way for an app to end its own access. Microsoft keeps Mosaic's permission
  until you remove it: for a personal account on your Microsoft account's privacy page (most
  likely [account.live.com/consent/Manage](https://account.live.com/consent/Manage)), for a work
  or school account in My Apps ([myapps.microsoft.com](https://myapps.microsoft.com)). Neither
  page was checked from where Mosaic was built. The app registration stays in Settings until
  you choose **Forget this registration**, which Mosaic allows once no Outlook account of the
  open vault uses it; the registration itself is yours to delete in Microsoft Entra.

## A copied or restored vault

A vault that was copied, or restored from a backup, lists the accounts of the original but
syncs nothing, so that two copies can't both send their changes. Choose **Sync from this
copy** in Settings › Calendar accounts when this copy is the one to keep in step, and enter
the password or sign in again if this Mac doesn't have it.

This holds even when you restore a backup to the folder where the vault was, on the same Mac
(after moving the damaged vault away: a restore never writes over a folder). Until you choose
**Sync from this copy**, Mosaic sends nothing to your calendars and deletes nothing there. Once
you do, it catches up: what changed in your calendars since the backup comes in, and a change
from the backup that your calendar changed again since is kept under **Versions that sync
replaced** rather than sent.

## On another Mac, or when the Keychain entry is gone

The vault holds the accounts, their calendars and which events belong to them. It does not
hold a password, a Google or Microsoft sign-in or the secret of your Google sign-in client: those are in
the Keychain of the Mac where you entered them. When Mosaic finds none for an account (the
vault was opened on another Mac, the Mac was set up again, or the entry was deleted in
Keychain Access), it asks nothing of the calendar server and shows the account as waiting for
you. Nothing is sent, counted as a failure or deleted meanwhile; changes you make in Mosaic
wait. Mosaic looks in the Keychain again every 15 minutes (it asks no server for that): if the
entry comes back, from a restored Keychain say, the account syncs again by itself.

- A **CalDAV** account (iCloud, Fastmail, Nextcloud) shows **Needs your password** with "This
  calendar account's password is not in this Mac's Keychain; enter it again." Choose
  **Reconnect** and enter an app password: the one you used, or a new one made as above.
- A **Google** account shows **Needs you to sign in again**. If the secret of your sign-in
  client is missing too, **Reconnect** first asks for the client's file again (the JSON file
  you downloaded; if you no longer have it, make a new **Desktop app** client in the same
  Google Cloud project), then opens the browser to sign in. On a Mac where the client was set
  up before, **Settings › Calendar accounts › Google sign-in client › Set up the client
  again…** also does the first half on its own; on a Mac that has never had the client, that
  group is not shown and Reconnect is the way.
- An **Outlook** account shows **Needs you to sign in again**. **Reconnect** opens the browser;
  it signs in with the app registration the account was connected with, even when Settings
  now holds another one.

Reconnecting keeps the account as it is: the same calendars are switched on, the events that
were synced stay the same events, and nothing is imported a second time. A vault that was
copied rather than moved also has to be chosen first: see
[A copied or restored vault](#a-copied-or-restored-vault).

A Keychain that is locked, or a Keychain question you answered with **Deny** or **Cancel**, is
not a missing entry: the sync fails with "The account's sign-in couldn't be read from or saved
in the Keychain" and Mosaic tries again at its next scheduled sync, about 15 minutes later, as
after any failed sync.
Unlock the Keychain (or answer **Allow**) and choose **Sync now**; you don't need to enter
anything again.

## When something looks wrong

- **Settings › Calendar accounts › Recent sync activity** lists what sync sent, changed and
  held back.
- **Pause syncing** (under **More**) stops everything for an account without removing it.
- A calendar can be made **Read-only in Mosaic**: its events still come in, and nothing made
  in Mosaic is sent.
