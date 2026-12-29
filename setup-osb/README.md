# @thedtvn/osb-setup

Installer for the [OSB Manager OpenCode plugin](https://github.com/dtvnpoc/osbplugin).
It adds the plugin to your OpenCode config so the computer can connect to your
OSB Manager. No dependencies; needs Node.js 20 or newer.

## Connect a computer

Open **Connect a client** in OSB Manager and copy the command shown there. It
looks like this and includes a one-time setup code:

```sh
npx --yes @thedtvn/osb-setup@latest --host https://manager.example.com --sync --code 123456
```

The code is valid for 10 minutes and connects one computer, with no approval
step: once OpenCode loads the plugin, the computer shows up in the manager.

Without `--code`, run **Connect to OSB Manager** in OpenCode (`/osb-auth` in
the TUI). It opens the manager's sign-in page; check that the code matches and
choose **Allow**.

If OpenCode is already open, it picks up the config change by itself (use
`/reload` if it does not).

## Options

| Option           | Meaning                                                                   |
| ---------------- | ------------------------------------------------------------------------- |
| `--host <url>`   | Your OSB Manager address (required)                                       |
| `--code <code>`  | One-time 6-digit setup code from the Connect page                         |
| `--sync`         | Let the manager sync OpenCode settings; global installs also share logins |
| `--no-sync-auth` | With `--sync`, keep provider and MCP logins on this computer              |
| `--project`      | Configure the current project's `.opencode` folder instead of the global config |
| `--package`      | Plugin spec to write, for example a local path while developing           |

`install` before the options is optional.

## Without the npm registry

Each GitHub release has the same installer as a tarball:

```sh
npx --yes --package=https://github.com/dtvnpoc/osbplugin/releases/download/v0.2.125/thedtvn-osb-setup-0.2.125.tgz -- setup-osb --host https://manager.example.com --sync
```

See the [plugin README](https://github.com/dtvnpoc/osbplugin#readme) for
everything else.
