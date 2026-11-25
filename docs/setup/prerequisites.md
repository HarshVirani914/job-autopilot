# Prerequisites (issue #3)

The manual setup only Harsh can do before the pipeline runs for real. Work through
the steps in order; `node scripts/check-prereqs.mjs` checks steps 1 to 4 and never
prints a secret.

State on 2026-11-15:

| Step | State |
| --- | --- |
| 1. `application_details` in the Resumes profile | Done (all fields filled) |
| 2. Generic Mailflare address | Done (`jobs@harshvirani.dev`) |
| 3. Mailflare MCP key, read and search only | Done, verified by the check script |
| 4. Keychain: LISA, Mailflare, vault | Done |
| 5. Revoke the exposed LISA key, scrub history | Done (new key stored and tested, history scrubbed) |
| 6. Chrome profile for the autopilot | Sign in once, below |

## 1. `application_details`

File: `Resumes/profile/personal_profile.yml`, block `application_details`.

Already filled: street, postal code, city, country, nationality, salutation (en/de),
salary expectation for `werkstudent`, `internship` and `full_time`, date of birth.
Re-check these values once, because the autopilot types them into forms unchanged:

- Address: as on your Meldebescheinigung (registration certificate).
- Nationality: as on your passport.
- Salary: a single figure per role type, with currency and period. An empty string
  means "leave this job for me".
- Date of birth: `YYYY-MM-DD`. It is entered only when a form requires it.

## 2. Generic address on Mailflare

How Mailflare is set up today (checked on Cloudflare):

- Domain `harshvirani.dev`; Cloudflare Email Routing sends every address,
  including a catch-all rule, to the `mailflare` Worker.
- App: `https://mailflare.harshvirani-91.workers.dev`. MCP endpoint: `/mcp`.
- Existing mailboxes: `harsh@` (CV contact address) and `hello@`.

Mail to a new address already reaches the Worker, but Mailflare stores it only if a
mailbox exists. Create one:

1. Sign in to Mailflare as the admin.
2. Open **Mailboxes** and create a mailbox on `harshvirani.dev`. Suggested local part:
   `jobs`, giving `jobs@harshvirani.dev`. Keep it generic: no name, no "autopilot".
   Mailflare also creates the Email Routing rule for it.
3. Send a test mail to it from another account and check that it arrives.

Do not create the reserve address yet. The spec creates a second one only when the
first is blocked by a portal.

If you choose a different address, pass it to the check:
`node scripts/check-prereqs.mjs --mailbox <address>`.

## 3. Mailflare MCP key (read and search only)

Mail keys are personal keys, so create it from your own settings, not from
**Admin → API keys** (admin keys cannot read mail at all).

1. In Mailflare open **Settings → API keys** and create a key named
   `job-autopilot`.
2. Turn on **Allow MCP access**.
3. Under the MCP permissions, tick only **Read mail** ("List, search, and read
   messages"). Leave these off: **Manage drafts**, **Organize mail**,
   **Request send review**, **Read calendar**, **Manage calendar**.
4. Leave the plain API scopes off too, above all **Send mail**.
5. Under **Allowed mailboxes**, select only `jobs@harshvirani.dev` and
   `harsh@harshvirani.dev` (the forms' contact email, so employer confirmations and
   replies sent there are read too; added 2026-11-24).
6. Create the key. It is shown only once: copy it straight into step 4, do not paste
   it into a terminal command, a note or a chat.

With only **Read mail**, Mailflare allows `list_mailboxes`, `list_emails`,
`get_email`, `get_thread`, `search_emails` and the read-only note and schedule
lookups, and returns "Permission denied" for every drafting, moving, send-review and
calendar tool (`src/lib/mcp/server.ts` in the Mailflare repo). The check script calls
`draft_email`, `mark_email_read`, `request_send` and `get_schedule` to prove that.

## 4. Store the secrets in Keychain

All three live in the login Keychain under the service names the launcher will read.

```bash
bash scripts/keychain-setup.sh mailflare
```

Paste the Mailflare key at the hidden prompt (asked twice).

```bash
brew install age
```

```bash
bash scripts/keychain-setup.sh vault
```

This generates a new `age` identity and stores it directly; you never see it. It
prints the public recipient, which is safe to keep. It refuses to overwrite an
existing vault key, because that would make the vault unreadable.

The LISA entry is replaced in step 5. Then check:

```bash
bash scripts/keychain-setup.sh status
```

## 5. Revoke the exposed LISA key

The first LISA key appeared in shell history during setup. Revoking it is what
makes it safe; removing it from history only stops it being copied again.

1. Sign in to LISA at `https://chat-1.ki-awz.iisys.de`.
2. Open **Settings → Account → API keys** (Open WebUI). If it shows the key, delete
   or regenerate it. Open WebUI keeps one API key per user, so regenerating
   invalidates the old one.
3. Store the new key, replacing the Keychain entry (it may hold the exposed key):

   ```bash
   bash scripts/keychain-setup.sh lisa
   ```

4. Confirm the new key works (the first `lisa-pro` call can take about 2 minutes):

   ```bash
   uv run --no-project python -I scripts/lisa-model-test.py --parallel 2
   ```

5. Close every other terminal, then remove the key from history. The first command
   only counts; the second rewrites the file:

   ```bash
   bash scripts/scrub-history.sh
   ```

   ```bash
   bash scripts/scrub-history.sh --apply
   ```

   Open a new terminal afterwards: zsh writes its in-memory history back on exit.

If the regenerate button is missing, your LISA admin may have API keys managed
centrally: ask them to revoke the old key and issue a new one.

## 6. Chrome profile for the autopilot

Playwright MCP drives the Mac's Google Chrome with a profile of its own,
`runs/browser-profile`, never your normal Chrome profile, so the agent never sees your
personal cookies, saved passwords or extensions.

- No password manager, no sync, no Google account sign-in. Passwords come from the
  vault through `fill_password`, never from Chrome.
- Start it once with `scripts/autopilot.sh up --no-fetch` outside the run window, and in
  the Chrome window it opens sign in by hand only where a session helps: LinkedIn
  (discovery, and Easy Apply for postings with no company page, #71) and job boards that
  need a login. The autopilot never logs in itself. ATS accounts are created by the
  agent later (#23), so do not pre-create them. Then `scripts/autopilot.sh down`.
- To reset: `scripts/autopilot.sh down`, delete `runs/browser-profile`, sign in again.

## 7. Notifications

```bash
brew install terminal-notifier
```

The autopilot pokes you with a macOS notification when a job needs you, when the gate
queues jobs for approval and when a run ends, outside the run window. Clicking one opens
the review UI on that job. Without `terminal-notifier` the notification still shows
(through osascript) but does not open anything; `scripts/autopilot.sh up` warns about it.
Allow notifications for terminal-notifier in System Settings, Notifications.

## 8. On-demand start (optional)

```bash
scripts/autopilot.sh on-demand install
```

After this, a chat in Hermes.app (profile job-autopilot) or opening the review UI starts
everything; it stops itself after an idle hour. Keep both repositories outside
`~/Desktop`, `~/Documents` and `~/Downloads` (here: `~/Code/job-autopilot` and
`~/Code/Resumes`), since macOS does not let launchd jobs read those folders.
`scripts/autopilot.sh on-demand uninstall` undoes it.

## Check

```bash
node scripts/check-prereqs.mjs
```

All checks pass when the three Keychain entries exist, `application_details` has no
empty field, and the Mailflare key sees only the jobs mailbox and is refused for
everything but reading. Close issue #3 once that passes and step 5 is done.
