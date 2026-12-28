---
title: Antigravity
description: Run Antigravity in Paseo through the official agy CLI over ACP.
nav: Antigravity
order: 120
category: Features
---

# Antigravity

Paseo runs Antigravity through the official Agent Client Protocol (`agy acp`) on your installed `agy` CLI. Paseo drives your local CLI with your existing sign-in instead of calling Google endpoints directly.

## Getting started

Antigravity is built into Paseo, so you do not install a plugin. In this build it is off until you add it, and Paseo runs Antigravity through T3 by default; see [Antigravity via T3](/docs/providers/antigravity-t3).

1. Install the [Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli) (`agy`) version 1.5.1 or later on your daemon host.
2. Run `agy` in a terminal and sign in.
3. In Paseo, add it with **Settings → Providers → Add provider → Antigravity**.
4. Choose **Antigravity** when you start an agent.

If `agy` is outside your daemon PATH, use a [command override](/docs/providers/custom#custom-binary) and keep `acp` in the arguments.

## Updates

Open **Settings → Providers → Antigravity** to check for a newer `agy` CLI release or run `agy update`. Paseo checks the official Antigravity CLI release manifest for your platform and architecture (`linux_amd64`, `linux_arm64`, `darwin_amd64`, `darwin_arm64`, `windows_amd64`, or `windows_arm64`) only when you open provider settings or refresh the check.

If the manifest cannot be reached, times out, returns an unreadable response, or your host architecture has no published manifest, Paseo reports the update status as unknown.

Clicking **Update** runs `agy update` directly and streams its output. Automatic updates require a direct `agy` command with no extra arguments before `acp`; if you configured a wrapper command or extra pre-`acp` flags, update your CLI manually.

### Install or pin the CLI on the host {#managed-cli}

Run `paseo provider install-antigravity` on the daemon host to install the latest official AGY
CLI. Pass `--release <tag>` to pin a release, or supply a native account's provider ID to select a
version for that account. Paseo verifies the release archive's SHA-256 and stores each version in
the host's Paseo data directory. The selection applies to new sessions.

## Accounts and handoff {#accounts-and-handoff}

Open **Settings → Providers → Add Provider → Add Antigravity account**. Name the account and choose its sign-in method. For Google or Gemini Enterprise sign-in, open the Google link in the account details and paste the sign-in code or callback URL into Paseo. Each account has its own login file.

For each account, add a provider entry with `extends: "antigravity"`, its own label, and an
absolute `GEMINI_HOME` directory in `env`. Paseo passes this directory to `agy` and sets
`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`. Sign in to that directory from a terminal:

```sh
AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp --gemini-dir "/absolute/path/to/profile" --login
```

Use the chat's model selector to pick a different account and model. Your next message starts a
session under that account with a handoff from the same Paseo chat. You can also hand off a chat
from **Antigravity (via T3)** to a native account.

### Import accounts from T3 {#import-accounts-from-t3}

Run this on the daemon host:

```sh
paseo provider import-t3-antigravity
```

Use `--t3-state-dir` when `settings.json` lives outside `~/.t3/userdata` or
`$T3CODE_HOME/userdata`. Paseo creates native providers for the T3 instances and copies their
local OAuth token files or T3-managed API keys into separate Paseo profiles. It imports each
sign-in method, Google Cloud settings, binary, custom models, environment, and enablement.
If T3 uses its managed CLI, Paseo can launch that binary directly. Re-running the command preserves
existing Paseo profiles and credentials.

If the import reports that sign-in is required, use the imported provider's `GEMINI_HOME`:

```sh
AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp \
  --gemini-dir "/absolute/path/to/imported/profile" --app-data-dir antigravity-acp --login
```

For an API key stored in an external secret provider, open the imported provider in Settings and
select **Set API key**. Paseo saves the replacement in that account's private profile. Reload a
running session to use the new key.

To bring over resumable history, run the import with `--with-history` while the local Paseo daemon
is running. Paseo reads T3's `statev2.sqlite`, copies the native AGY records into the corresponding
profiles, and loads each session with its original working directory. If only the T3 conversation
is available, Paseo imports its saved messages, readable user attachments, and recent shell, edit,
and dynamic tool records into a new native session. Your first message carries the imported
context and references the copied files. The import limits attachments to 50 MiB per conversation.
Existing native records and imported Paseo chats are preserved on retry. The command reports
unavailable files, profiles, and working directories. For a bridged chat already in Paseo, you can
hand off from **Antigravity (via T3)** in the chat.

In a linked Git worktree, a completed native turn can record a checkpoint for changed files.
Use the latest checkpoint's prompt to rewind files while the worktree still matches the
checkpoint. Paseo leaves the staging area and conversation intact.

### Shared agy and content {#shared-agy-and-content}

Each account is its own `GEMINI_HOME`, so agy reads plugins, skills, rules and MCP servers from
that account only. Paseo keeps accounts in step with the default account (`~/.gemini`, or the
default provider's `GEMINI_HOME`):

- Plugins in `config/plugins`, skills in `config/skills`, `GEMINI.md` and `AGENTS.md`, and MCP
  servers in `antigravity-cli/mcp` are copied into each account when the daemon starts, when
  accounts change, and before each session. Install or update a plugin once in the default
  account.
- Paseo replaces or deletes only the copies it made. An item the account already had under the
  same name stays as it is.
- Open an account in **Settings → Providers** to see each item's state, turn an item off for that
  account, or select **Sync now**. The default Antigravity provider lists every account and has
  **Sync all accounts**.
- An account imported from T3 can run T3's own agy release, which Paseo does not update. The
  account page says so; select **Use shared agy** to run the default account's agy instead.

## Account usage {#account-usage}

Open **Usage** and select **Refresh** for an account or **Refresh all** for the host. Paseo runs
the quota command described in [Usage](#usage) with the selected profile and displays its quota.
Passive reads use the last result for the lifetime of the daemon. When recent native records are
available, the card also shows partial token totals from the past seven days. Paseo lists models
by their recorded name when that information is available. The default account scans the
standard CLI and IDE directories. Isolated accounts scan their profile and any linked T3
records from the import.

## Permissions

Paseo connects to `agy acp` and shows the permission modes that the CLI provides. **Full access** is the default mode.

| Mode         | Effect                                                                                                                  |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Full access  | Paseo approves tool requests that offer a single **Allow once** action. Antigravity still enforces its own tool policy. |
| Default      | Paseo shows approval requests for edits and commands that Antigravity policy requires you to approve.                   |
| Accept edits | Antigravity approves workspace edits automatically and still asks about commands that require approval.                 |
| Auto         | Antigravity can write files outside the workspace without asking for approval.                                          |
| Plan         | Antigravity plans before it acts.                                                                                       |

With `agy` 1.6.4, **Auto** can still ask for approval before running an MCP tool.

Finish or stop the current turn before you switch to or from **Full access**.

## Sign-in and terms

The Antigravity [Terms](https://antigravity.google/terms/) and [FAQ](https://antigravity.google/docs/faq/) permit running the unmodified harness through its supported interfaces. This includes the `agy acp` connection that Paseo uses, and Antigravity agents that another agent starts as subagents.

Personal Google sign-in (`oauth-personal`) uses the quota of your Antigravity plan. Configure API-key authentication (`GEMINI_API_KEY` or `agent-platform`) if you want pay-as-you-go billing, or if your agents reach the limits of your plan.

## Usage

Paseo shows the quota of your Antigravity plan in **Usage**. On `agy` 1.5.22 or later, Paseo runs `agy usage --output-format json`. On earlier versions (or wrappers without the `usage` subcommand), Paseo falls back to `agy -p "/usage" --output-format json --print-timeout 20s`. Both commands start no model turn and use no model quota, but each run refreshes your quota on Google's backend.

Paseo disables the `agy` background auto-updater during usage checks by setting `AGY_CLI_DISABLE_AUTO_UPDATE=true` unless you already set that variable in the provider environment.

Paseo runs the command only when you select **Refresh** on the Antigravity card or **Refresh all**. It never runs the command when the daemon starts, when you open Usage, or on a schedule. Until your first refresh after the daemon starts, the card says that usage is not checked yet. After a refresh, the card keeps the result until you refresh again.

API-key authentication has no subscription quota, so with an API key the Antigravity card shows a message instead of quota. For managed Google Workspace or Gemini Enterprise accounts that return no quota buckets, the card displays the note reported by `agy`.

## Sessions and tools

- Paseo imports CLI history and uses ACP resume for a chat with saved Paseo history when the CLI advertises it. If the CLI reports that a native session has disappeared, Paseo can open a new session and carry over the saved context for the next message.
- Antigravity publishes slash commands and skills, accepts images, and receives the agent's configured MCP servers. When the CLI advertises the corresponding capabilities, Paseo also sends audio, PDF, and text attachments as native ACP content. A question with a free-text answer can include a file uploaded to the host.
- Use **Steer** to send a follow-up during the current turn, or interrupt the turn to change direction. To include additional project roots on CLI versions that support them, set the profile's `options.additionalDirectories` to an array of absolute paths.
- Local Antigravity sessions surface spawned subagents (including nested subagents) in Paseo's **Subagents** track from `agy`'s local transcripts. Wrapped or `--remote-agent` sessions show subagent calls inline. Native child transcripts are also available from the parent chat when profile records identify the launch.

After an upgrade, an older Hub trigger can report that its Antigravity model is unavailable. Open the trigger in Hub and select the model and thinking level again.

Use **/skills** to preview skills discovered in the workspace and the current account. Paseo's own MCP tools support on-demand discovery, and Antigravity connects directly to your custom MCP servers.

To start over from an earlier message, use conversation rewind on that message. Paseo creates a new native session and includes a summary of the retained conversation in your next message. Conversation rewind affects chat history only.

## Troubleshooting

In Paseo, open **Settings → Providers → Antigravity** and choose **Diagnostic report** from the ⋮ menu. The report shows the command that Paseo runs, where the daemon found `agy`, the `agy` version, the number of models, and whether `agy` runs in an SSH session.

### New models are missing

Paseo discovers Antigravity models and thinking levels once on first startup (or after you update the `agy` CLI) and caches the catalog on disk across daemon restarts without background polling. When your account gains new models, open **Settings → Providers → Antigravity** and select **Refresh**.

### Paseo shows different models than `agy models`

`agy` keeps two sign-ins on one machine. In an SSH session, `agy` reads its sign-in from a token file. Outside an SSH session, `agy` reads its sign-in from the keyring of the operating system. If the two sign-ins use different Google accounts, your terminal and Paseo show different models. [Antigravity CLI issue 1336](https://github.com/google-antigravity/antigravity-cli/issues/1336) tracks this behavior.

Paseo runs `agy` with the environment of the daemon. A daemon that you started from an SSH session runs `agy` in an SSH session. A daemon that a desktop session or a service manager started runs `agy` outside one. The `SSH session` row of the diagnostic report shows which one applies.

If the row shows `SSH session: no`, do these steps in a terminal on the daemon host:

1. List the models of the sign-in that Paseo uses:

   ```bash
   env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY agy models
   ```

2. If the list is not the one you expect, start `agy` with the same sign-in:

   ```bash
   env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY agy
   ```

3. Run `/logout`, then sign in with the account that has your plan.
4. In Paseo, open **Settings → Providers → Antigravity** and select **Refresh**.

If the row shows `SSH session: yes`, do the same steps in a terminal that is not an SSH session. Use `SSH_CONNECTION=1 agy models` in step 1 and `SSH_CONNECTION=1 agy` in step 2.

To keep both sign-ins and make Paseo use the one from your SSH terminal, set an SSH variable for the provider in `~/.paseo/config.json`:

```json
{
  "agents": {
    "providers": {
      "antigravity": {
        "env": { "SSH_CONNECTION": "paseo" }
      }
    }
  }
}
```

Run `paseo reload`, then select **Refresh**. The row then shows `SSH session: yes (SSH_CONNECTION)`.

### Keyring errors on headless Linux or SSH hosts

When the OS keyring is locked or unavailable on a headless Linux or SSH host, `agy` can fail to read or save its sign-in. Set `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` to `1` for the provider in `~/.paseo/config.json` so `agy` uses file-based token storage instead:

```json
{
  "agents": {
    "providers": {
      "antigravity": {
        "env": { "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1" }
      }
    }
  }
}
```

Run `paseo reload`, sign in again with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy`, and select **Refresh** in Paseo.
