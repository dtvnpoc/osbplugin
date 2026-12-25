import plugin from '@opencode/plugin'

type Prompt = { verificationUri: string; userCode: string; expiresAt: number }
type Status = Partial<Prompt> & { state: string; host?: string; message?: string }

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService('Server')
  const App = ctx.GetService('App')
  const Dialog = ctx.GetService('Dialog')
  const System = ctx.GetService('System')
  const Toast = ctx.GetService('Toast')
  let prompting = false

  async function authorize() {
    if (prompting) return
    prompting = true
    const route = App.Route()
    const scope = { server: route.server, directory: route.directory, timeout: 15 }
    async function rpc<T>(method: string): Promise<T> {
      const response = await Server.RpcAsync<T | { output: T }>('osbplugin', method, {}, scope)
      if (!response.ok || !response.json)
        throw Error(response.error || 'OSB Manager did not answer')
      const value = response.json
      return (
        typeof value === 'object' && value !== null && 'output' in value ? value.output : value
      ) as T
    }
    try {
      const status = await rpc<Status>('status')
      if (status.state === 'connected') {
        Toast.Success('OSB Manager', 'Connected')
        return
      }
      if (status.state === 'unconfigured') {
        await Dialog.AlertAsync({
          title: 'OSB Manager',
          body: 'Configure the manager URL with the osbplugin installer first.',
        })
        return
      }
      if (status.state === 'connecting') {
        Toast.Info('OSB Manager', 'Connecting…')
        return
      }
      if (status.state === 'standby') {
        Toast.Info('OSB Manager', 'Connected through another OpenCode window on this computer')
        return
      }
      if (
        status.state !== 'pending' &&
        !(await Dialog.ConfirmAsync({
          title: 'Connect to OSB Manager',
          body: `Authorize this computer with ${status.host ?? 'your manager'}?`,
          confirmLabel: 'Authorize',
        }))
      )
        return
      const prompt =
        status.state === 'pending' &&
        status.verificationUri &&
        status.userCode &&
        (status.expiresAt ?? 0) > Date.now()
          ? (status as Prompt)
          : await rpc<Prompt>('authorize')
      const open = await Dialog.ConfirmAsync({
        title: 'Authorize OpenCode',
        body: `Code: ${prompt.userCode}\n\n${prompt.verificationUri}\n\nApprove the matching code in OSB Manager.`,
        confirmLabel: 'Open browser',
        cancelLabel: 'Later',
      })
      if (open) {
        System.CopyText(prompt.userCode)
        System.OpenExternal(prompt.verificationUri)
        Toast.Info('OSB Manager', 'Code copied. Approve the device in your browser.')
      }
    } catch (error) {
      Toast.Error('OSB Manager', error instanceof Error ? error.message : 'Authorization failed')
    } finally {
      prompting = false
    }
  }

  ctx.AddCommand({
    id: 'authorize',
    title: 'Connect to OSB Manager',
    group: 'OSB Manager',
    slash: { name: 'osb-auth' },
    run: authorize,
  })
})
