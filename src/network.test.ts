import assert from 'node:assert/strict'
import test from 'node:test'
import { NetworkCalls, describeDevices, describeTask, taskInput, GuideCache, networkGuide, permissionInput } from './network.js'

test('requests are answered by id, and fail when the socket closes', async () => {
  const sent: any[] = []
  let open = true
  const calls = new NetworkCalls((frame) => (open ? (sent.push(frame), true) : false))
  const one = calls.call('network.devices', {}, 1000)
  assert.equal(sent[0].type, 'network.request')
  calls.reply({ id: sent[0].id, result: [{ device: 'srv' }] })
  assert.deepEqual(await one, [{ device: 'srv' }])

  const two = calls.call('network.task', { prompt: 'x' }, 1000)
  calls.reply({ id: sent[1].id, error: 'This computer has no access to that device' })
  await assert.rejects(two, /no access/)

  const three = calls.call('network.task', { prompt: 'x' }, 1000)
  calls.closed()
  await assert.rejects(three, /Lost the connection/)

  open = false
  await assert.rejects(calls.call('network.devices', {}, 1000), /Not connected/)
})

test('tool input keeps known fields only', () => {
  assert.deepEqual(taskInput({ prompt: 'deploy', device: 'srv', background: true, evil: 1 }), {
    prompt: 'deploy', device: 'srv', agent: undefined, task: undefined, background: true,
  })
  assert.throws(() => taskInput({ prompt: '  ' }), /Write the prompt/)
  assert.throws(() => taskInput({ prompt: 'x', device: 5 }), /Invalid device/)
})

test('descriptions read well for the model', () => {
  const list = describeDevices([
    { device: 'prod', id: 'c2', online: true, agents: ['fixer'], edit: false, shell: true, directory: '/srv/shop', note: 'Shop server' },
  ])
  assert.match(list, /prod \(id c2\) online/)
  assert.match(list, /agents: fixer; read-only files, can run commands; folder \/srv\/shop/)
  assert.match(describeDevices([]), /No other devices/)
  assert.match(describeTask({ task: 'rt_1', device: 'prod', agent: '', status: 'running', link: 'https://m/c/c2/s/s' }), /Still running/)
})

test('a running task says how the agent hears back', () => {
  const task = { task: 'rt_1', device: 'prod', agent: '', status: 'running', link: 'https://m/c/c2/s/s' }
  assert.match(describeTask(task), /osb_remote_status/)
  assert.match(describeTask({ ...task, notify: true }), /You get a message here/)
  const asking = describeTask({ ...task, notify: true, permissions: [{ id: 'per_1', action: 'shell', resources: ['ls'] }] })
  assert.match(asking, /request per_1\): shell\n {2}ls/)
  assert.match(asking, /osb_remote_permission/)
})

test('a permission answer is once or reject', () => {
  assert.deepEqual(permissionInput({ task: 'rt_1', request: 'per_1', decision: 'once' }), {
    task: 'rt_1', request: 'per_1', decision: 'once', message: undefined,
  })
  assert.throws(() => permissionInput({ task: 'rt_1', request: 'per_1', decision: 'always' }), /once or reject/)
})

const device = (id: string, over = {}) => ({
  device: id, id, online: true, agents: [], edit: false, shell: false, directory: '', note: '', ...over,
})

test('the guide names linked devices, and is empty without any', () => {
  assert.equal(networkGuide([]), '')
  const guide = networkGuide([device('prod', { shell: true, note: 'Shop server' }), device('nas')])
  assert.match(guide, /- prod \(id prod\): run commands; Shop server\n- nas \(id nas\): read only/)
  assert.equal(guide, networkGuide([device('prod', { shell: true, note: 'Shop server', online: false }), device('nas')]))
  assert.match(networkGuide(Array.from({ length: 20 }, (_, i) => device(`d${i}`))), /and 5 more/)
})

test('the guide is cached, survives failures and never blocks for long', async () => {
  let calls = 0
  let fail = false
  const cache = new GuideCache(async () => {
    calls++
    if (fail) throw new Error('offline')
    return [device('prod')]
  }, 20)
  assert.match(await cache.get(), /prod/)
  await cache.get()
  assert.equal(calls, 1)
  fail = true
  await new Promise((r) => setTimeout(r, 30))
  await cache.get()
  await new Promise((r) => setTimeout(r, 5))
  assert.match(await cache.get(), /prod/)
  assert.equal(calls, 2)
  assert.equal(await new GuideCache(() => new Promise(() => undefined), 20, 10).get(), '')
})
