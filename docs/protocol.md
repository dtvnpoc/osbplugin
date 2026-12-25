# osbplugin protocol (OpenCode 2.6.7)

How osbplugin talks to [OSB Manager](https://github.com/dtvnpoc/osbmanager).
The manager's [protocol document](https://github.com/dtvnpoc/osbmanager/blob/main/docs/protocol.md)
covers its HTTP API, admin authentication and sandboxes.

```
OpenCode ── osbplugin ──WSS──▶ manager ◀──HTTPS── admin browser
```

The plugin always connects out. It opens no ports, and the manager never
connects back to the OpenCode machine.

## Configuration

| Source                                | Meaning                                             |
| ------------------------------------- | --------------------------------------------------- |
| plugin option `host`                  | Manager origin, for example `https://m.example.com` |
| plugin option `sync` / `--sync`       | Allow settings sync (off by default)                |
| `OSB_SYNC_CONFIG=1`                   | Same as `sync: true`                                |
| `OSB_MANAGER_URL`, `OSB_CLIENT_TOKEN` | Pre-issued enrollment (sandbox containers)          |
| `OSB_TRUST_INTERNAL_HTTP=1`           | Allow plain HTTP to a private manager address       |
| `OSB_ENROLLMENT_DIR`                  | Token directory (default `~/.osbplugin`)            |

Plain `http://` is refused except for `localhost`, `127.0.0.1`, `[::1]`, or
with `OSB_TRUST_INTERNAL_HTTP=1`.

## Enrollment (OAuth 2.0 device authorization, RFC 8628)

1. `POST {host}/oauth/device/code` with `client_id=osbplugin`, `name` (the
   host name) and `location` (the home folder, or `OSB_WORKSPACE`).
2. The TUI shows `verification_uri_complete` and `user_code`. `/osb-auth`
   reopens the dialog.
3. The administrator approves or denies the device in the manager.
4. The plugin polls `POST {host}/oauth/token` (honouring `interval` and
   `slow_down`) until it receives a client token. It stores the token as
   `computer-<sha256(host, data folder)>.json` with owner-only permissions.

Device codes expire after 10 minutes. A revoked token makes the plugin
discard it and ask for authorization again.

From 0.2.111 the plugin enrolls once per computer: one enrollment per manager
and OpenCode data folder (`$XDG_DATA_HOME/opencode`). OpenCode loads the plugin
once for each location in a process, and every one of those instances shares
the same connection. When several OpenCode processes use the same data folder,
only the process holding `connection-<key>.lock` (refreshed every 15 s,
abandoned after 45 s or when its process exits) connects. The others report
`standby`. On first start the plugin adopts one per-location enrollment left
by 0.2.110 and older: the one for the home folder, otherwise the newest. It
retires the rest with `POST {host}/api/client/retire`, sent with each one's
own token.

## WebSocket

`GET {host}/ws/client` with `Authorization: Bearer <client token>`. One socket
per client; a new one replaces the old. Frames are JSON, at most 2 MB.

| Direction        | Message                                                                 |
| ---------------- | ----------------------------------------------------------------------- |
| manager → plugin | `{ type: "settings", revision, patterns, files, credentials, force }`   |
| plugin → manager | `{ type: "settings_applied", revision, error, conflicts }`              |
| manager → plugin | `{ type: "request", id, method, params }`                               |
| plugin → manager | `{ type: "response", id, result }` or `{ type: "response", id, error }` |

The plugin reconnects with exponential backoff from 1 s up to 60 s. Responses
that would exceed the 2 MB limit, measured before compression, are replaced
with a `response_too_large` error.

### Compression

The plugin offers the codecs its runtime supports in a request header, best
first: `x-osb-compression: zstd-stream, zlib-stream`. Node before 22.15 has no
zstd and offers only `zlib-stream`. The manager answers with the best codec
both sides support in the same response header, or omits it to keep the
socket uncompressed. zstd wins because it compresses better and faster.

With a codec, each direction keeps one compression stream for the whole
connection, like Discord's `zlib-stream`. A binary frame is one JSON message
compressed as the next flushed chunk of that stream (`ZSTD_e_flush` for zstd,
`Z_SYNC_FLUSH` for zlib). Later messages reuse the history, so repeated keys
and paths cost little. zstd uses level 3 with a 256 KiB window, and decoders
accept up to 1 MiB.

Text frames are always plain JSON. Both sides send messages under 512 bytes
as text, and everything as text without a codec. A binary frame that fails to
decompress, or expands past 2 MB, closes the socket; the plugin reconnects
with a fresh stream.

## RPC methods

The manager validates the method and the exact parameter keys before
forwarding; the plugin validates them again. Each handler maps to OpenCode's
plugin API (`ctx.session`, `ctx.permission`, `ctx.agent`, `ctx.model`,
`ctx.plugin`, `ctx.rpc`, ...).

| Method              | Params                                         | Result                             |
| ------------------- | ---------------------------------------------- | ---------------------------------- |
| `projects.list`     | `{}`                                           | `[{ id, name, directory }]`        |
| `projects.add` | `{ directory, create?: boolean }` | `{ id, name, directory }` |
| `sessions.search` | `{ query?, directory?, cursor? }` | `{ sessions: SessionSummary[], next: string or null }` |
| `sessions.list`     | `{}`                                           | `[SessionSummary]`                 |
| `sessions.get`      | `{ sessionID }`                                | `SessionInfo`                      |
| `sessions.create`   | `{ title?, directory? }`                                   | `SessionSummary`                   |
| `sessions.delete`   | `{ sessionID }`                                | `{}`                               |
| `sessions.messages` | `{ sessionID }`                                | `[Message]` (last 200)             |
| `sessions.prompt`   | `{ sessionID, text, delivery? }`               | `{ id }`                           |
| `sessions.command`  | `{ sessionID, name, text? }`                   | `{}`                               |
| `sessions.btw`      | `{ sessionID, text }`                          | `{ text, cost }`                   |
| `sessions.compact`  | `{ sessionID }`                                | `{}`                               |
| `sessions.rename`   | `{ sessionID, title? }`                        | `{ title }`                        |
| `sessions.agent`    | `{ sessionID, agent }`                         | `{}`                               |
| `sessions.model`    | `{ sessionID, providerID, modelID, variant? }` | `{}`                               |
| `sessions.move`     | `{ sessionID, directory }`                     | `{}`                               |
| `sessions.export`   | `{ sessionID }`                                | `{ session, messages }`            |
| `sessions.abort`    | `{ sessionID }`                                | `{}`                               |
| `permissions.list`  | `{ sessionID }`                                | `[{ id, action, resources }]`      |
| `permissions.reply` | `{ sessionID, requestID, decision }`           | `{}`                               |
| `forms.list`        | `{ sessionID }`                                | `[{ id, title, fields }]`          |
| `forms.reply`       | `{ sessionID, formID, answer }`                | `{}`                               |
| `forms.cancel`      | `{ sessionID, formID }`                        | `{}`                               |
| `catalog.get`       | `{}`                                           | `Catalog`                          |
| `config.reload`     | `{}`                                           | `{}`                               |
| `plugins.list`      | `{}`                                           | `[PluginSummary]`                  |
| `plugins.gui`       | `{ id }`                                       | `GuiBundle`                        |
| `plugins.rpc`       | `{ rpcID, method, input? }`                    | `{ ok, output }` / `{ ok, error }` |

- `delivery` is `steer` or `queue`. `decision` is `once`, `always` or
  `reject`.
- `sessions.btw` uses `ctx.session.generate`: a one-shot answer from the
  session context that is not added to the transcript.
- `PluginSummary` is `{ id, source, target?, version?, features, status,
error? }` for non-builtin plugins other than osbplugin.
- `GuiBundle` is `{ id, revision, directory, manifest, files }`. The plugin
  finds the `./gui-experimental` export of an active GUI plugin in OpenCode's
  install location (local path or `$XDG_CACHE_HOME/opencode/npm/...`), parses
  `plugin.toml`, and returns the folder's source files. Symlinks are skipped;
  at most 200 files and 2 MB. `revision` is a SHA-256 of the files.
- `plugins.rpc` calls `ctx.rpc` for another plugin. Plugin failures come back
  as `{ ok: false, error }`. Ids match `^[a-z0-9][a-z0-9._-]{0,63}$`, and
  `osbplugin` is refused.

There is no shell, PTY, file access or raw HTTP proxy.

## Settings sync

The socket advertises `x-osb-plugin: 0.2.2`, `x-osb-sync: 1` when file sync is
on, `x-osb-access: 1` with it (the plugin applies access rules) and
`x-osb-sync-auth: 1` with origin-scoped local consent (default for global `--sync`). Without file
sync the manager sends no settings. Each frame includes a SHA-256 manifest,
not raw files. The client downloads and verifies current blobs, backs up
changes, preserves local bridge entries and reports conflicts. Force entries
are bound to the exact local digest the administrator reviewed.

### MCP access

Frames carry `mcp`, the state of every MCP server with a rule for this
computer: `on`, `off` (listed but not started) or `hidden` (not listed, never
started). Servers without a rule keep their config. The rules work by name, so
they also cover servers that are only in this computer's own config.

- The plugin registers an MCP transform during setup that removes `hidden`
  servers and sets `disabled` for the others. Config files are never written.
- Rules are saved to `~/.osbplugin/mcp-<key>.json` and loaded during setup,
  before OpenCode starts any server, so a hidden server stays off after a
  restart even when the manager is unreachable.
- `ctx.mcp.reload()` runs only when the rules change, so turning a server on
  or off by hand lasts until a restart or a rule change.
- A frame without `mcp` (an older manager) keeps the saved rules.

Skills limited to some computers are simply left out of the other computers'
frames. In a sandbox (`OSB_SHARED_CONFIG=1`) the config directory is the
manager's read-only mount, which only holds skills every computer gets; limited
skills are written to `~/.agents/skills`, which OpenCode also loads.

The internal `sync.scan` and `sync.read` requests are scoped to the global
OpenCode config directory. `sync.credentials` requires login sync. These
methods are not part of the public RPC allowlist. See the manager's
[sync specification](https://github.com/dtvnpoc/osbmanager/blob/main/docs/sync.md)
for the full contract and limits.

`projects.add` opens an absolute path on the connected computer through OpenCode `/api/location`. Set `create: true` (osbplugin 0.2.4+) to create the directory and missing parents first. Existing directories are reused without overwriting files. No Git repository is initialized.

### osbplugin 0.2.8

| Method | Params | Result |
| --- | --- | --- |
| `sessions.prompt` | adds optional `files: [{path,start,end}]`, `agents: [{name,start,end}]`, `skills: [{id,start,end}]` (max 20 each) | `{ id }` |
| `sessions.inbox` | `{ sessionID }` | `[{ id, type, delivery, created, text? }]` pending items, oldest first |
| `sessions.inbox.update` | `{ sessionID, inboxID, delivery: "steer" or "queue" }` | `{}` |
| `sessions.inbox.cancel` | `{ sessionID, inboxID }` | `{}` |
| `files.find` | `{ sessionID, query? }` | `[{ path, type }]` relative to the session folder (max 30) |
| `mcp.list` | `{ sessionID }` | `[{ name, title?, status, error? }]` for the session's folder |
| `mcp.connect` / `mcp.disconnect` | `{ sessionID, name }` | `{}`; lasts until OpenCode restarts |
| `plugins.rpc` | adds optional `directory` | runs the RPC in that folder, so GUI plugins follow the viewed session |

`@` mentions: `start`/`end` are UTF-16 offsets of the `@token` in `text`; the token must start with `@`. File paths are relative to the session folder and may not contain `..`. `catalog.get` also returns `subagents: [{ name, description? }]` for `@agent` suggestions.
