# osbplugin

OpenCode V2 plugin that connects an OpenCode location to
[OSB Manager](https://github.com/dtvnpoc/osbmanager) through an outbound,
authenticated WebSocket. The manager can then sync settings to it and view and
drive its sessions from a browser. The manager never connects back to the
OpenCode machine.

Built for OpenCode 2.6.7 (`@opencode/plugin` 2.6.7).

## Install

The standalone installer requires Node.js 20 or newer and has no npm dependencies:

```sh
npx --yes @thedtvn/osb-setup@latest --host https://manager.example.com --sync
```

It writes `github:dtvnpoc/osbplugin#main`, so the manager's Plugin updates (or OpenCode's own plugin update) keep it current. For GitHub installation without the npm registry:

```sh
npx --yes --package=https://github.com/dtvnpoc/osbplugin/releases/download/v0.2.125/thedtvn-osb-setup-0.2.125.tgz -- setup-osb --host https://manager.example.com --sync
```

The existing `npx github:dtvnpoc/osbplugin install --host ... --sync` command also works. For a direct script download (no npm dependency install):

```sh
curl -fsSL https://raw.githubusercontent.com/dtvnpoc/osbplugin/main/bin/install.mjs -o osb-install.mjs
node osb-install.mjs install --host https://manager.example.com --sync
```

On Windows PowerShell use `curl.exe`. OpenCode still installs the plugin dependencies on first load.

The command adds this entry to the global OpenCode config. It keeps one backup
of the previous file in `~/.osbplugin/backups/` (not in the config folder):

```jsonc
{
  "plugins": [
    {
      "package": "github:dtvnpoc/osbplugin#main",
      "options": {
        "host": "https://manager.example.com",
        "sync": true,
      },
    },
  ],
}
```

| Flag          | Effect                                                                |
| ------------- | --------------------------------------------------------------------- |
| `--sync`      | Allow managed files, GitHub skills and configuration pulls            |
| `--no-sync-auth` | Keep provider and MCP logins local (global `--sync` otherwise shares them) |
| `--project`   | Write the current project's `.opencode` config instead     |
| `--package`   | Plugin spec to write, for example a local path while developing       |
| `--code`      | One-time 6-digit setup code from the manager's Connect page: the computer connects with no approval step |

## Authorization

The Connect page in OSB Manager gives a command with a one-time setup code
(`--code 123456`, valid 10 minutes, one computer). With it, the plugin connects
on its own the first time OpenCode loads it; nothing has to be approved.

Without a code, in Desktop enable the OSB Manager GUI extension and choose
**Connect to OSB Manager** in the command palette (`/osb-auth`). In TUI, the
plugin asks whether to connect. Choosing **Authorize** opens the manager's
sign-in page (`/auth/device/<code>`), like an OAuth consent screen: sign in,
check that the code matches, and choose **Allow**. Run `/osb-auth` to reopen
the dialog.

The device flow needs only HTTPS access from both the browser and OpenCode to
the manager, so it works through Cloudflare Tunnel or another public HTTPS
reverse proxy.

Each computer is authorized once per manager. Every OpenCode window, project
folder and OpenCode process that shares one data folder
(`~/.local/share/opencode`) appears as a single client, and only one of those
processes holds the connection at a time. The rest show **standby** and take
over when it exits. Tokens are stored under `~/.osbplugin` (override with
`OSB_ENROLLMENT_DIR`) with owner-only permissions where the OS supports them.
On upgrade from 0.2.110 or older, the plugin keeps one of the per-folder
clients and removes the others from the manager. Sandbox containers enroll
from `OSB_MANAGER_URL` and `OSB_CLIENT_TOKEN` instead.

## Managed settings

Use **Settings** in OSB Manager 0.2 or later. Add custom paths like
`oh-my-opencode-slim.jsonc` in Overview, or paste a GitHub `npx skills add`
command under Skills. The plugin receives a manifest on connect and after each
commit. It downloads and verifies the selected files, preserves the local
bridge entry and asks for review before overwriting local edits. Removing a
tracked file can remove its unchanged local copy. Each overwritten file keeps
only its latest backup in `~/.osbplugin/backups/`, and older `*.osb-backup-*`
copies next to the config are deleted. Deselecting
a group just stops managing it. New skills are registered with OpenCode;
their own permissions and manual-invocation settings still apply.

The manager stores only strict `opencode.json`; local clients retain their existing JSON or JSONC filename. Update to 0.2.3 before syncing the new format.

The manager can also set MCP servers on, off or hidden per computer, and
limit skills to some computers. Hidden servers are removed from OpenCode's
list without touching your config files, including servers only in this
computer's own config. The rules are kept locally, so they apply as soon as
OpenCode starts.

Only enable sync for an administrator you trust: plugins and MCP commands
can run code. With global `--sync`, the administrator can also import
saved API keys, OAuth access and refresh tokens, and external account metadata.
This consent is stored locally per manager origin, outside synced files.
To withdraw it, rerun the global install with `--sync --no-sync-auth`, then restart OpenCode. This does not revoke a login already
shared with another machine. Revoke it at the provider if needed.
OpenCode's database and service password are never uploaded. Shared refresh
tokens can cause sign-outs; remote MCP servers need matching names and URLs.

## Auto-approve on the computer

A session whose root has `osbAutoApprove: true` in its metadata gets every
permission OpenCode would ask about allowed by the plugin, for the session and
all its subagents, with no browser or editor open. Rules that deny still deny.
The manager and the sandbox VS Code chat set and clear the flag
(`sessions.autoApprove`). Requests from subagents are listed and answered under
the session that opened them (`permissions.list`, `permissions.reply`).

## Session export, import and move

A whole OpenCode session export travels in pieces of at most 768 KiB, so any
size fits through the socket (up to 256 MiB per session):
- `transfer.export` runs OpenCode's own exporter;
- `transfer.read` returns it piece by piece;
- `transfer.write` collects an upload;
- `transfer.import` hands the upload to OpenCode's own importer with the target
  folder.

The manager uses these for Export, Import, and moving a session to another
computer (an export followed by an import). An unfinished transfer is dropped
after 10 minutes, and at most 4 are kept at once.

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

To regenerate the dependency-free installer after editing the CLI, run `npm run build:installer`; commit `bin/install.mjs` and the generated files in `setup-osb/` alongside the source. Run `npm pack ./setup-osb` to create the release tarball.

Pushing a `v*` tag runs `.github/workflows/npm.yml`, which publishes `setup-osb` to npm as `@thedtvn/osb-setup`. The tag must match the version in `setup-osb/package.json`, and a version already on npm is skipped. The workflow uses npm trusted publishing: in the package settings on npmjs.com, add a GitHub Actions trusted publisher for `dtvnpoc/osbplugin` with the workflow `npm.yml`. An `NPM_TOKEN` repository secret also works.
