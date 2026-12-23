# osbplugin

OpenCode V2 plugin that connects an OpenCode location to
[OSB Manager](https://github.com/dtvnpoc/osbmanager) through an outbound,
authenticated WebSocket. The manager can then sync settings to it and view and
drive its sessions from a browser. The manager never connects back to the
OpenCode machine.

Built for OpenCode 2.6.7 (`@opencode/plugin` 2.6.7).

## Install

```sh
npx github:dtvnpoc/osbplugin install --host https://manager.example.com
```

The command adds this entry to the global OpenCode config and keeps a backup
of the previous file:

```jsonc
{
  "plugins": [
    {
      "package": "github:dtvnpoc/osbplugin#main",
      "options": {
        "host": "https://manager.example.com",
        "sync": false,
      },
    },
  ],
}
```

| Flag          | Effect                                                                |
| ------------- | --------------------------------------------------------------------- |
| `--sync`      | Allow managed files, GitHub skills and configuration pulls            |
| `--sync-auth` | Also share provider and remote MCP credentials (global `--sync` only) |
| `--project`   | Write `.opencode/opencode.jsonc` in the current directory instead     |
| `--package`   | Plugin spec to write, for example a local path while developing       |

## Authorization

When the plugin is not authorized, the OpenCode TUI asks whether to connect.
Choosing **Authorize** shows a manager URL and an OAuth device code. Open the
URL, compare the code, and approve the device in OSB Manager. Run `/osb-auth`
to reopen the dialog.

The device flow needs only HTTPS access from both the browser and OpenCode to
the manager, so it works through Cloudflare Tunnel or another public HTTPS
reverse proxy.

Tokens are stored per manager and OpenCode location under `~/.osbplugin`
(override with `OSB_ENROLLMENT_DIR`) with owner-only permissions where the OS
supports them. Sandbox containers enroll from `OSB_MANAGER_URL` and
`OSB_CLIENT_TOKEN` instead.

## Managed settings

Use **Settings** in OSB Manager 0.2 or later. Add custom paths like
`oh-my-opencode-slim.jsonc` in Overview, or paste a GitHub `npx skills add`
command under Skills. The plugin receives a manifest on connect and after each
commit. It downloads and verifies the selected files, preserves the local
bridge entry and asks for review before overwriting local edits. Removing a
tracked file can remove its unchanged local copy, with a backup. Deselecting
a group just stops managing it. New skills are registered with OpenCode;
their own permissions and manual-invocation settings still apply.

The manager can also set MCP servers on, off or hidden per computer, and
limit skills to some computers. Hidden servers are removed from OpenCode's
list without touching your config files, including servers only in this
computer's own config. The rules are kept locally, so they apply as soon as
OpenCode starts.

Only enable sync for an administrator you trust: plugins and MCP commands
can run code. With `--sync --sync-auth`, the administrator can also import
saved API keys, OAuth access and refresh tokens, and external account metadata.
This consent is stored locally per manager origin, outside synced files.
To withdraw it, rerun the global install with `--sync` but without
`--sync-auth`, then restart OpenCode. This does not revoke a login already
shared with another machine. Revoke it at the provider if needed.
OpenCode's database and service password are never uploaded. Shared refresh
tokens can cause sign-outs; remote MCP servers need matching names and URLs.

## Remote control and GUI plugins

The plugin answers a fixed allowlist of RPC methods (sessions, prompts,
`/btw`, permissions, forms, catalog, config reload) through OpenCode's plugin
API. It also lets the manager's web UI host other plugins' GUIs:

- `plugins.list` reports installed plugins and their features.
- `plugins.gui` returns the `./gui-experimental` folder of an active GUI
  plugin, read from where OpenCode installed it (no symlinks, at most 200
  files and 2 MB).
- `plugins.rpc` calls another plugin's RPC method. osbplugin itself is not
  reachable this way.

There is no shell, PTY, file browser or raw HTTP proxy. See
[docs/protocol.md](docs/protocol.md) for the wire protocol.

## Development

```sh
npm ci
npm run check
npm test
```

To test against a local manager, point OpenCode at your checkout:

```sh
node bin/osbplugin.js install --host http://127.0.0.1:8080 --package "$PWD"
```
