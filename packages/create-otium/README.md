<p align="center">
  <img alt="Otium" src="https://raw.githubusercontent.com/HarshVirani914/otium/main/docs/brand/otium/otium-horizontal-on-light.svg" width="280">
</p>

# create-otium

Set up [Otium](https://github.com/HarshVirani914/otium) with one command.

```sh
npm create otium
```

Otium is an overnight job-application pipeline that runs on your own Mac. It finds relevant jobs, tailors a CV and cover
letter for each from facts you approved, applies one by one through the agent you already use (Hermes, Claude Code, Codex,
Antigravity CLI, OpenCode), and leaves anything it is unsure about for your morning review.

## What this command does

1. Checks that you have Node 26 or newer and git.
2. Clones Otium into `./otium` (or the folder you name).
3. Installs its npm packages and starts the guided setup, `./otium init`, which sets up your data folder, the mailbox, the
   model, the vault and your agent, and checks everything.

```sh
npm create otium my-folder     # pick the folder
```

## Requirements

- macOS (Linux and Windows are not verified yet)
- Node 26 or newer, and git

## Safety

Secrets go to the macOS Keychain, never to a file. Nothing is written about you that you did not approve, and anything
uncertain (a CAPTCHA, a login, a question your facts do not answer) is handed back to you.

## More

- [Documentation](https://github.com/HarshVirani914/otium/blob/main/docs/index.md)
- [Report a problem](https://github.com/HarshVirani914/otium/issues)
- MIT licence
