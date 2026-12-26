# @thedtvn/osb-setup

Dependency-free installer for the [OSB Manager OpenCode plugin](https://github.com/dtvnpoc/osbplugin).
Requires Node.js 20 or newer.

After npm publication:

```sh
npx --yes @thedtvn/osb-setup@latest --host https://manager.example.com --sync
```

Alternatively, without the npm registry, use the GitHub release tarball:

```sh
npx --yes --package=https://github.com/dtvnpoc/osbplugin/releases/download/v0.2.115/thedtvn-osb-setup-0.2.115.tgz -- setup-osb --host https://manager.example.com --sync
```

`install` is optional. Add `--project` to configure the current project's `.opencode` directory rather than the global config. Global `--sync` also enables provider and MCP login sharing; add `--no-sync-auth` to keep logins local. See the [plugin README](https://github.com/dtvnpoc/osbplugin#readme) for details.

Maintainers: run `npm run build:installer` in the repository root before `npm pack ./setup-osb`. The generated bundle is copied from `bin/install.mjs` and includes jsonc-parser; its license is included in the package.
