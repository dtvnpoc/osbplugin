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

| Flag        | Effect                                                                    |
| ----------- | ------------------------------------------------------------------------- |
| `--sync`    | Let the manager replace managed OpenCode JSON files and provider API keys |
| `--project` | Write `.opencode/opencode.jsonc` in the current directory instead         |
| `--package` | Plugin spec to write, for example a local path while developing           |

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

The manager sends complete settings snapshots. The plugin writes only safe
relative `.json` and `.jsonc` paths below the OpenCode config directory,
creates a backup before replacing an existing file, and refuses symlinks, hard
links, `auth.json`, and plugin-owned files. Removing a file from the manager
does not delete it locally. The osbplugin entry in `opencode.json(c)` is
always kept, so a snapshot cannot disconnect the client.

Provider credentials are applied through OpenCode's integration API.
OpenCode's credential database and OAuth refresh tokens are not copied.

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
