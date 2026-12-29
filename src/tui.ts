import { Plugin } from '@opencode/plugin/tui'
import { ManagerConnection, type AuthorizationPrompt, type ConnectionStatus } from './rpc.js'
import { copyToClipboard, openInBrowser } from './open-url.js'

function formatPrompt(prompt: AuthorizationPrompt): string {
  const minutes = Math.max(1, Math.ceil((prompt.expiresAt - Date.now()) / 60_000))
  return [
    `Open: ${prompt.verificationUri}`,
    `Code: ${prompt.userCode}`,
    '',
    'Sign in there and choose Allow if it shows the same code.',
    `The code expires in about ${minutes} minute${minutes === 1 ? '' : 's'}.`,
  ].join('\n')
}

export default Plugin.define({
  id: 'osbplugin.tui',
  async setup(context) {
    const manager = context.client.rpc(ManagerConnection)
    let prompting = false

    async function showAuthorization(): Promise<void> {
      if (prompting) {
        return
      }
      prompting = true

      try {
        const status = (await manager.status({})) as ConnectionStatus
        if (status.state === 'connected') {
          context.ui.toast.show({ title: 'OSB Manager', message: 'Connected', variant: 'success' })
          return
        }

        if (status.state === 'standby' || status.state === 'connecting') {
          context.ui.toast.show({
            title: 'OSB Manager',
            message:
              status.state === 'standby'
                ? 'Connected through another OpenCode window on this computer'
                : 'Connecting…',
            variant: 'info',
          })
          return
        }

        if (status.state === 'unconfigured') {
          await context.ui.dialog.alert({
            title: 'OSB Manager',
            message: 'Run `npx osbplugin install --host https://your-manager` and reload OpenCode.',
          })
          return
        }

        const shouldConnect = await context.ui.dialog.confirm({
          title: 'Connect to OSB Manager',
          message: `Authorize this computer with ${status.host ?? 'the configured manager'}?`,
          label: { confirm: 'Authorize', cancel: 'Later' },
        })
        if (!shouldConnect) {
          return
        }

        const prompt =
          status.state === 'pending' &&
          status.verificationUri &&
          status.userCode &&
          status.expiresAt
            ? {
                verificationUri: status.verificationUri,
                userCode: status.userCode,
                expiresAt: status.expiresAt,
              }
            : ((await manager.authorize({})) as AuthorizationPrompt)

        await showPrompt(prompt)
      } catch (error) {
        context.ui.toast.show({
          title: 'OSB Manager',
          message: error instanceof Error ? error.message : 'Authorization failed',
          variant: 'error',
        })
      } finally {
        prompting = false
      }
    }

    /** The link and code, with buttons to open the link in a browser or copy it. */
    async function showPrompt(prompt: AuthorizationPrompt): Promise<void> {
      const minutes = Math.max(1, Math.ceil((prompt.expiresAt - Date.now()) / 60_000))
      for (;;) {
        const choice = await context.ui.dialog.select<'open' | 'copy' | 'done'>({
          title: `Authorize OpenCode · code ${prompt.userCode}`,
          options: [
            { title: 'Open in browser', value: 'open', description: prompt.verificationUri },
            { title: 'Copy link', value: 'copy', description: 'For a browser on another device' },
            {
              title: 'Done',
              value: 'done',
              description: `Choose Allow if the page shows ${prompt.userCode}. Expires in about ${minutes} min.`,
            },
          ],
        })
        if (choice === 'open') {
          const opened = await openInBrowser(prompt.verificationUri)
          context.ui.toast.show({
            title: 'OSB Manager',
            message: opened
              ? `Opened in your browser. Choose Allow if it shows ${prompt.userCode}.`
              : 'No browser on this machine (SSH?). Use Copy link.',
            variant: opened ? 'info' : 'warning',
          })
          if (opened) return
        } else if (choice === 'copy') {
          const copied = copyToClipboard(prompt.verificationUri)
          context.ui.toast.show({
            title: 'OSB Manager',
            message: copied ? 'Link copied' : prompt.verificationUri,
            variant: copied ? 'success' : 'info',
          })
          if (copied) return
        } else {
          // Escape or Done: the link stays in a plain dialog for manual copying.
          if (choice === undefined) await context.ui.dialog.alert({ title: 'Authorize OpenCode', message: formatPrompt(prompt) })
          return
        }
      }
    }

    context.keymap.layer(() => ({
      mode: 'global',
      commands: [
        {
          id: 'osbplugin.authorize',
          title: 'Connect to OSB Manager',
          group: 'OSB Manager',
          palette: true,
          slash: { name: 'osb-auth' },
          run: () => showAuthorization(),
        },
      ],
    }))

    const unsubscribe = manager.events.on('changed', async () => {
      const status = (await manager.status({})) as ConnectionStatus
      if (status.state === 'connected') {
        context.ui.toast.show({ title: 'OSB Manager', message: 'Connected', variant: 'success' })
      }
    })

    const initial = (await manager.status({}).catch(() => null)) as ConnectionStatus | null
    if (initial?.state === 'unauthenticated' || initial?.state === 'pending') {
      void showAuthorization()
    }

    return unsubscribe
  },
})
