/**
 * Agent network tools (manager docs/agent-network.md): an agent here runs a
 * session on another computer. The manager relays every call over this
 * computer's control socket and checks the admin's grant each time; the
 * computers never connect to each other.
 */
import type { Plugin } from '@opencode/plugin'

type Context = Plugin.Context

type Send = (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>

const WAIT_MS = 31 * 60_000
/** Devices named in the system prompt; `osb_devices` lists all. */
const GUIDE_DEVICES = 15

/** Pending `network.request` frames by id, answered by `network.reply`. */
export class NetworkCalls {
  private next = 0
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()

  constructor(private readonly sendFrame: (frame: unknown) => boolean) {}

  call: Send = (method, params, timeoutMs) => {
    const id = `n${++this.next}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('The manager did not answer in time'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      if (!this.sendFrame({ type: 'network.request', id, method, params })) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error('Not connected to OSB Manager'))
      }
    })
  }

  /** A `network.reply` frame. */
  reply(frame: { id?: unknown; result?: unknown; error?: unknown }): void {
    if (typeof frame.id !== 'string') return
    const call = this.pending.get(frame.id)
    if (!call) return
    this.pending.delete(frame.id)
    clearTimeout(call.timer)
    if (typeof frame.error === 'string') call.reject(new Error(frame.error))
    else call.resolve(frame.result)
  }

  /** The socket closed: calls waiting on it fail at once. */
  closed(): void {
    for (const [id, call] of this.pending) {
      clearTimeout(call.timer)
      call.reject(new Error('Lost the connection to OSB Manager; the remote task may still be running, and you get a message here when it ends'))
      this.pending.delete(id)
    }
  }
}

type Device = {
  device: string
  id: string
  online: boolean
  agents: string[]
  edit: boolean
  shell: boolean
  directory: string
  note: string
}

type Task = {
  task: string
  device: string
  agent: string
  status: string
  result?: string | null
  link: string
  /** The manager will post into this session when the task ends. */
  notify?: boolean
  permissions?: { id: string; action: string; resources?: string[]; message?: string }[]
}

export function describeDevices(list: Device[]): string {
  if (!list.length) return 'No other devices are linked to this computer. An admin links them in OSB Manager → Integrations → Agent network.'
  return list
    .map((d) => {
      const rights = [d.edit ? 'can edit files' : 'read-only files', d.shell ? 'can run commands' : 'no commands']
      const agents = d.agents.length ? `agents: ${d.agents.join(', ')}` : 'agent: device default'
      return [
        `- ${d.device} (id ${d.id}) ${d.online ? 'online' : 'OFFLINE'}`,
        `  ${agents}; ${rights.join(', ')}${d.directory ? `; folder ${d.directory}` : ''}`,
        d.note ? `  ${d.note}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    })
    .join('\n')
}

export function describeTask(task: Task): string {
  const head = `Task ${task.task} on ${task.device}${task.agent ? ` (${task.agent})` : ''}: ${task.status}`
  const body = task.result ? `\n\n${task.result}` : ''
  const requests = (task.permissions ?? []).map((r) =>
    [
      `\n\nWaiting for your permission (request ${r.id}): ${r.action}`,
      ...(r.resources ?? []).map((resource) => `  ${resource}`),
      ...(r.message ? [r.message] : []),
    ].join('\n'),
  )
  if (requests.length) {
    requests.push(
      '\n\nAnswer with osb_remote_permission: allow it once only if the task you gave needs it, otherwise reject it and say why.',
    )
  }
  const next =
    task.status !== 'running'
      ? ''
      : task.notify
        ? '\n\nStill running. You get a message here when it ends or needs a permission; do not poll.'
        : '\n\nStill running. Check with osb_remote_status.'
  return `${head}\nSession: ${task.link}${body}${requests.join('')}${next}`
}

/**
 * The system prompt part: what the tools are for and how a task runs. Online
 * state is left out, since a prompt that changes loses the provider's cache.
 */
export function networkGuide(list: Device[]): string {
  if (!list.length) return ''
  const shown = list.slice(0, GUIDE_DEVICES).map((d) => {
    const rights = [d.edit ? 'edit files' : '', d.shell ? 'run commands' : ''].filter(Boolean).join(', ') || 'read only'
    return `- ${d.device} (id ${d.id}): ${rights}${d.note ? `; ${d.note}` : ''}`
  })
  if (list.length > shown.length) shown.push(`- and ${list.length - shown.length} more: call osb_devices`)
  return [
    '# Other computers (OSB Manager)',
    'You can hand work to an agent on these computers:',
    ...shown,
    '',
    'Use them when the work belongs there (its files, services, logs or deployment). Your own file and shell tools only reach this computer.',
    '1. osb_devices: who is online, and the agents, rights and folder you have there.',
    '2. osb_remote_task: start the work. The remote agent sees nothing of this conversation, so give the goal, paths, limits and what to report back. Set background: true for long work or several computers at once.',
    '3. A background task posts its result here when it ends. Go on with other work or end your turn; do not poll. osb_remote_status is for when the user asks.',
    '4. If a task asks for a permission, answer with osb_remote_permission: once if the task needs it, otherwise reject with a reason. Ask the user first when it is destructive and they did not ask for it.',
    '5. For a follow-up, call osb_remote_task with task set to the earlier id; that agent keeps its context.',
  ].join('\n')
}

/**
 * Keeps the guide at hand without slowing model requests: the first one waits
 * briefly for the device list, later ones use the last list while it refreshes.
 */
export class GuideCache {
  private guide = ''
  private at = -Infinity
  private loading: Promise<void> | null = null

  constructor(
    private readonly load: () => Promise<Device[]>,
    private readonly ttl = 60_000,
    private readonly patience = 2_000,
  ) {}

  async get(): Promise<string> {
    const first = this.at === -Infinity
    if (!this.loading && Date.now() - this.at > this.ttl) {
      this.loading = this.load()
        .then((list) => void (this.guide = networkGuide(list)))
        // Offline, or a manager without the agent network: keep what we had.
        .catch(() => undefined)
        .finally(() => {
          this.at = Date.now()
          this.loading = null
        })
    }
    if (first && this.loading) {
      let timer: NodeJS.Timeout | undefined
      await Promise.race([this.loading, new Promise((done) => (timer = setTimeout(done, this.patience)))])
      clearTimeout(timer)
    }
    return this.guide
  }
}

const text = (content: string) => ({ content })

/** Tool input arrives unchecked: only known fields, with their types. */
export function taskInput(raw: unknown) {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const str = (key: string, max: number) => {
    const value = input[key]
    if (value === undefined || value === null || value === '') return undefined
    if (typeof value !== 'string' || value.length > max) throw new Error(`Invalid ${key}`)
    return value
  }
  const prompt = str('prompt', 64 * 1024)
  if (!prompt?.trim()) throw new Error('Write the prompt')
  return {
    prompt,
    device: str('device', 200),
    agent: str('agent', 64),
    task: str('task', 64),
    background: input.background === true,
  }
}

/** `osb_remote_permission` input. */
export function permissionInput(raw: unknown) {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const id = (key: string) => {
    const value = input[key]
    if (typeof value !== 'string' || !value || value.length > 100) throw new Error(`Invalid ${key}`)
    return value
  }
  if (input.decision !== 'once' && input.decision !== 'reject') throw new Error('The decision is once or reject')
  return {
    task: id('task'),
    request: id('request'),
    decision: input.decision,
    message: typeof input.message === 'string' ? input.message.slice(0, 2000) : undefined,
  }
}

/** Registers the tools and their system prompt part; they answer through `send`. */
export async function registerNetworkTools(ctx: Context, send: () => Send | null) {
  const call = async <T>(method: string, params: Record<string, unknown>, timeoutMs = 30_000) => {
    const fn = send()
    if (!fn) throw new Error('Not connected to OSB Manager')
    return (await fn(method, params, timeoutMs)) as T
  }
  const guide = new GuideCache(() => call<Device[]>('network.devices', {}, 10_000))
  const prompt = await ctx.session.hook('context', async (input) => {
    // Agents that may not use the tools don't read about them.
    if (!input.tools.osb_remote_task) return
    const part = await guide.get()
    if (part) input.system.push({ type: 'text', text: part })
  })
  const tools = await ctx.tool.transform((tools) => {
    tools.add({
      name: 'osb_devices',
      options: { codemode: false },
      description:
        'List the other computers (servers, laptops, sandboxes) this OpenCode may hand work to through OSB Manager, ' +
        'with the agents allowed there and whether they can edit files or run commands. Call it before osb_remote_task.',
      input: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => text(describeDevices(await call<Device[]>('network.devices', {}))),
    })
    tools.add({
      name: 'osb_remote_task',
      options: { codemode: false },
      description:
        'Run a task on another computer (e.g. the server a project is deployed on) as a session there: its own files, ' +
        'tools and agents, with the rights an admin granted. Give a complete, self-contained prompt; the remote agent ' +
        'sees nothing of this conversation. Waits for the final reply (up to 30 min) unless background is true, which ' +
        'returns a task id at once; you get a message here when that task ends, so do not poll. If the remote agent needs ' +
        'a permission, you are asked and answer with osb_remote_permission. Pass task to send a follow-up in the same remote session. ' +
        'Start several background tasks to work on several devices at once.',
      input: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device name or id from osb_devices (not needed with task)' },
          prompt: { type: 'string', description: 'What the remote agent should do, with all the context it needs' },
          agent: { type: 'string', description: 'One of the agents osb_devices lists for that device' },
          background: { type: 'boolean', description: 'Return at once with a task id instead of waiting' },
          task: { type: 'string', description: 'A task id from earlier: continue that remote session' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      execute: async (raw, context) => {
        const input = taskInput(raw)
        if (!input.task && !input.device) throw new Error('Name the device (see osb_devices), or pass task to continue one')
        const result = await call<Task>('network.task', {
          ...input,
          // Nobody hears a later message in an automation's run.
          session: context.automation ? undefined : context.sessionID,
        }, input.background ? 60_000 : WAIT_MS)
        return text(describeTask(result))
      },
    })
    tools.add({
      name: 'osb_remote_status',
      options: { codemode: false },
      description: 'State of a task started with osb_remote_task, and its final reply once done.',
      input: {
        type: 'object',
        properties: { task: { type: 'string', description: 'The task id' } },
        required: ['task'],
        additionalProperties: false,
      },
      execute: async (raw) => {
        const task = (raw as { task?: unknown } | null)?.task
        if (typeof task !== 'string' || !task || task.length > 64) throw new Error('Invalid task')
        return text(describeTask(await call<Task>('network.status', { task }, 60_000)))
      },
    })
    tools.add({
      name: 'osb_remote_permission',
      options: { codemode: false },
      description:
        'Answer a permission request from a task you started with osb_remote_task. Allow only what that task needs; ' +
        'ask the user first when the action is destructive and they did not ask for it.',
      input: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'The task id' },
          request: { type: 'string', description: 'The permission request id' },
          decision: { type: 'string', enum: ['once', 'reject'] },
          message: { type: 'string', description: 'With reject: why, and what the remote agent should do instead' },
        },
        required: ['task', 'request', 'decision'],
        additionalProperties: false,
      },
      execute: async (raw) => {
        const input = permissionInput(raw)
        const task = await call<Task>('network.permission', input, 60_000)
        return text(`${input.decision === 'once' ? 'Allowed once' : 'Rejected'}.\n${describeTask(task)}`)
      },
    })
  })
  return {
    async dispose() {
      await prompt.dispose()
      await tools.dispose()
    },
  }
}
