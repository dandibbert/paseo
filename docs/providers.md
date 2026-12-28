# Providers

Write new providers as [plugins](../public-docs/plugins/providers.md). The adapters under `packages/server/src/server/agent/providers/` are existing integrations.

## Core and plugin

- A plugin owns the CLI transport, session state, catalog and capabilities. It needs no core manifest entry, factory or app icon map.
- The daemon owns executable resolution and applies the configured `command` and `env`.
- Keep vendor RPCs and SDK types inside the provider. Callers never learn which adapter they got.
- Pi RPC has no command for resource settings or reload, so `/skills` for Pi (`providers/pi/provider-skills.ts`) scans Pi's skill directories itself and writes the same `+path`/`-path` entries to the `skills` array in `settings.json` that `pi config` writes. Keep discovery locations and pattern matching in step with Pi's `package-manager.ts`. Paseo applies the change through the internal `/paseo_reload` extension command, which calls `ctx.reload()`. Reload invalidates the requesting ctx, so the reloaded extension instance reports the result from `session_start` (reason `reload`). Report the result before any other `session_start` work, because a throwing listener would drop it. Skills from Pi packages, `skills` path entries, or CLI flags are listed from `get_commands` without a toggle.

## Turn lifecycle

- Close every loading timeline row before the turn's terminal event. A vendor can end a turn without completing its own items.
- A provider that accepts steering must discard unread steers on interrupt, or one of them resumes the stopped turn.
- A failed steer has an unknown outcome. Surface the error. Do not interrupt or retry.
- `AgentManager` serializes option, model, thinking and mode changes. Providers add no queue of their own.
- Never dedupe the transcript by text, or invent an ID that the provider owns.

## Cancellation

Some providers cancel a whole session, not one turn. A cancel still in flight then kills the next run. Own the stop boundary inside the provider.

- Track the cancel on the session, and let it outlive the stop that issued it.
- Hold the daemon's new prompts until the cancel settles. Leave permission and question answers outside that gate, or an auto-approve deadlocks the stop.
- If the cancel fails, refuse new runs. Nothing proved that the old one stopped.

## Tool policy

Never refuse an agent because its provider cannot take the tool policy. `AgentManager` answers the permission requests. A native hint to the provider only adds approvals. Narrowing what the provider offers belongs to `providerOptions`.

## Catalog

- A draft metadata lookup must not create a provider session. It shows up as an empty session in import history.
- A catalog failure never erases or replaces the user's saved provider or model.

## Processes

Record every helper process that can outlive a session in the managed-process registry, as soon as you spawn it. Cleanup starts from those records. Never sweep by process name.

## Installation and updates

An update runs the vendor's own command. Paseo adds no release lookup, verification or rollback. An update does exactly what the same command does in a terminal.

Never run a real updater in development, because it replaces your CLI. Use fake executables.

## Fixtures

Capture Pi extension fixtures from the real extension. Record the package, version, source commit, Pi version and capture date.

## CLI update boundary

The daemon owns CLI update plans, installation verification, and execution. Clients send an
expiring confirmation token, never a command. Use `daemon.manage` for execution. The
agent manager's update admission spans the process and verification so another client or a
schedule cannot start work midway through installation. The lock covers all agent work:
unrelated ACP provider IDs can share one executable. Include provider-owned subagents.

Native updaters choose their own release channel. Do not label an npm registry version as
their target: Claude's stable channel and Cursor's date-based releases do not share that
contract. Verify official installer ownership before offering a self-update command. An
exit-zero no-op is valid when the installed version already matches the updater's channel.

After an update, replace provider clients for new sessions, including aliases that can share the binary. Existing sessions retain their
clients: shutting them down to invalidate version caches would interrupt user sessions.
OpenCode selects its protocol adapter once per client, so refreshing the model catalog alone
does not pick up a CLI major-version change.

Supported installation methods and the user workflow live in the
[public provider guide](../public-docs/providers/index.md).
