# Connected hosts

A saved host belongs to the daemon that stores it. The app's saved connections are a separate list. The user guide is [connected hosts](../public-docs/server/connected-hosts.md).

## Ownership and authority

- Credentials never come back through a read API. Keep `hosts.json` private in diagnostics and backups.
- A routed call gets the caller's grants intersected with the link's current authority.
- A routed API cannot take a second hop. Saving a host grants it no access back.
- A producer that registers through a routed API is namespaced as `route:<link principal>:<origin serverId>:<producer>`. A direct client cannot claim its source key.
- Trusted server plugins keep their runtime's authority. This feature does not sandbox them.

## Delegating agents

- A remote operation never falls back to the local daemon.
- The caller's filesystem defaults apply only on the calling daemon.
- `copy_file` takes a `serverId` for each end, so the calling daemon relays a copy between two destinations without a second hop.
- Remote creation and the local subscription commit separately. A failure can leave the agent created, so inspect before you retry.

## Recovery

- A mutation with no response has an unknown outcome. Never replay it automatically. Only idempotent creation resumes, under its original identity.
- A host's identity is pinned at discovery. A changed destination needs explicit replacement.
- Multiplexing changes only the transport. Permission errors and recovery match a direct client.

## File transfer

`fs.file.put.request` streams a file to a path, using the same `FileBegin`/`FileChunk`/`FileEnd`
frames as uploads, so routed puts cross relays and host links without base64. Gate on
`server_info.features.filePut`. The daemon writes a hidden temporary file beside the target and links
or renames it only after the declared size arrives; without `overwrite`, `link()` makes the existing-file
check atomic. A missing target resolves to its unresolved path, so put targets are scoped by the real path of
their parent directory, checked before `createParents` runs `mkdir`.

`paseo file cp` and MCP `copy_file` hold the whole file in memory on the relaying daemon or CLI and cap it
at 512 MiB by default. Streaming a read directly into a put needs flow control between two routes that
the client does not have yet.
