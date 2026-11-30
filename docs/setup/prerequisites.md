# Prerequisites

The setup only you can do before the pipeline runs for real. `./otium init` walks
through all of it and checks each part as it goes; this page is the same setup by hand.
`otium doctor` checks it either way, never prints a secret, and names the fix for
each problem.

| Step | What |
| --- | --- |
| 1. User data directory | Your profile, library and answers, made from `examples/user-data` |
| 2. Account mailbox | An address for portal accounts the pipeline can read: a plus address over IMAP ([mail.md](mail.md)), or a dedicated Mailflare address |
| 3. Mailflare MCP key | Mailflare only: read and search, limited to that mailbox (and your own address) |
| 4. Keychain | The model key, the IMAP password or the Mailflare key, and the vault key |
| 5. Model endpoint | An OpenAI-compatible endpoint the agent's model calls go to |
| 6. Chrome profile | The autopilot's own browser profile, signed in where a session helps |

## 1. User data directory

Copy the example and point `AUTOPILOT_DATA` at it (default `./user`, which git ignores):

```bash
cp -R examples/user-data user
```

Then replace the example person with yourself, above all `profile/personal_profile.yml`.
Its `application_details` block holds the values the autopilot types into forms
unchanged, so check each one:

- Address: as on your official registration.
- Nationality: as on your passport.
- Salary: a single figure per role type, with currency and period. An empty string
  means "leave this job for me".
- Date of birth: `YYYY-MM-DD`. It is entered only when a form requires it.

`examples/user-data/README.md` explains the other files: stories, the approved library,
the selection config, `answers.yml`, `documents.yml` with `documents/`, and
`pipeline.yml` (its values, and those of `search.yml`, are imported into the settings at the first start).

## 2. Account mailbox on Mailflare

With an IMAP mailbox (Gmail, Outlook, iCloud and others) follow [mail.md](mail.md)
instead and skip step 3.

The agent creates company portal accounts (Workday, SuccessFactors and similar) with a
dedicated address, never with your own, and reads their verification mails through
Mailflare's MCP server. Mailflare stores mail for a domain routed
to it by Cloudflare Email Routing.

1. Sign in to Mailflare as the admin.
2. Open **Mailboxes** and create a mailbox on your domain, for example
   `jobs@example.com`. Keep the local part generic: no name, no "autopilot".
3. Send a test mail to it from another account and check that it arrives.
4. Put the address in Settings, Mailbox (`pipeline.accounts.address`).

Do not create the reserve address yet: a second one is made only when a portal blocks
the first.

## 3. Mailflare MCP key (read and search only)

Mail keys are personal keys, so create it from your own settings, not from
**Admin → API keys** (admin keys cannot read mail at all).

1. In Mailflare open **Settings → API keys** and create a key named `otium`.
2. Turn on **Allow MCP access**.
3. Under the MCP permissions, tick only **Read mail** ("List, search, and read
   messages"). Leave these off: **Manage drafts**, **Organize mail**,
   **Request send review**, **Read calendar**, **Manage calendar**.
4. Leave the plain API scopes off too, above all **Send mail**.
5. Under **Allowed mailboxes**, select only the account mailbox and, if you want
   employer confirmations and replies read too, the contact email on your CV.
6. Create the key. It is shown only once: copy it straight into step 4, do not paste it
   into a terminal command, a note or a chat.

With only **Read mail**, Mailflare allows `list_mailboxes`, `list_emails`, `get_email`,
`get_thread`, `search_emails` and the read-only lookups, and returns "Permission denied"
for every drafting, moving, send-review and calendar tool. The check script calls
`draft_email`, `mark_email_read`, `request_send` and `get_schedule` to prove that.

Set the server's MCP URL in the dashboard (Settings, Mailbox) or with
`otium settings set mail.mailflare_url …`, or in the environment:

```
MAILFLARE_MCP_URL=https://mailflare.example.workers.dev/mcp
```

Without it the stack still runs, but no portal accounts are made and replies are not
read.

## 4. Store the secrets in Keychain

All three live in the login Keychain under the service names the launcher reads.

```bash
bash scripts/keychain-setup.sh model
```

```bash
bash scripts/keychain-setup.sh mailflare
```

Paste each key at the hidden prompt (asked twice).

```bash
brew install age
```

```bash
bash scripts/keychain-setup.sh vault
```

This generates a new `age` identity and stores it directly; you never see it. It prints
the public recipient, which is safe to keep. It refuses to overwrite an existing vault
key, because that would make the vault unreadable.

```bash
bash scripts/keychain-setup.sh status
```

If a key ever lands in your shell history, revoke it at the provider first; then
`bash scripts/scrub-history.sh` counts and `bash scripts/scrub-history.sh --apply`
removes it (close other terminals first, open a new one afterwards).

## 5. Model endpoint

The pipeline server proxies the agent's model calls to an OpenAI-compatible endpoint and
watches it (the code calls it the model proxy). There is no built-in
endpoint or model: `otium init model` asks for yours, or set it in Settings, Model, or with
`otium settings set model.api …` and `model.models …` (`doctor` fails until you do):

```
AUTOPILOT_MODEL_API=https://llm.example.com/api
AUTOPILOT_MODEL_MODELS=main-model,fast-model
AUTOPILOT_MODEL_VISION_MODELS=vision-model
```

The earlier names `AUTOPILOT_LISA_API`, `AUTOPILOT_LISA_MODELS` and
`AUTOPILOT_LISA_VISION_MODELS` still work.

The key is the `model` Keychain entry from step 4. Check it works:

```bash
uv run --no-project python -I scripts/model-test.py --parallel 2
```

## 6. Chrome profile for the autopilot

Playwright MCP drives the Mac's Google Chrome with a profile of its own,
`runs/browser-profile`, never your normal Chrome profile, so the agent never sees your
personal cookies, saved passwords or extensions.

- No password manager, no sync, no Google account sign-in. Passwords come from the
  vault through `fill_password`, never from Chrome.
- Sign in to the job boards (LinkedIn for discovery and Easy Apply, XING, StepStone,
  Indeed) with `otium login`, with the services stopped. It opens the agent's
  Chrome profile in a visible window, opens each board's account page, and for a board
  that is signed out waits up to five minutes while you sign in by hand (Enter skips the
  board). The autopilot never logs in itself. Each board's result is stored in
  `runs/board-sessions.json`: `otium doctor` and Tonight show it, and when a run
  starts, a board that was signed out (or at a security check) when last checked, within
  the last two days, is stopped for the night, so the agent does not open it just to meet
  a login wall. Run it again after a session expires. `login --check` only looks.
  Company portal accounts are created by the agent later, so do not pre-create them.
- To reset: `scripts/otium.sh down`, delete `runs/browser-profile`, sign in again.

## 7. Notifications

```bash
brew install terminal-notifier
```

The autopilot pokes you with a macOS notification when a job needs you, when the gate
queues jobs for approval and when a run ends (unless silent mode is on). Clicking one opens
the review UI on that job. Without `terminal-notifier` the notification still shows
(through osascript) but does not open anything; `scripts/otium.sh up` warns about it.
Allow notifications for terminal-notifier in System Settings, Notifications.

## 8. On-demand start (optional)

```bash
scripts/otium.sh on-demand install
```

After this, a chat in Hermes.app (profile otium) or opening the review UI starts
everything; it stops itself after an idle hour. Keep the repository and the user data
directory outside `~/Desktop`, `~/Documents` and `~/Downloads` (for example under
`~/Code`), since macOS does not let launchd jobs read those folders.
`scripts/otium.sh on-demand uninstall` undoes it.

## Check

```bash
otium doctor
```

It checks the tools, that the profile is no longer the example person, the Keychain
entries, the account address in the settings, a sign-in to the mailbox (no mail is
opened), that a Mailflare key sees only the account mailbox (and the profile's own
address) and is refused for everything but reading, and one call to the first model.
`--offline` skips the sign-in and the model call. Empty `application_details` fields are
listed as a warning: the agent leaves those form fields for you.
