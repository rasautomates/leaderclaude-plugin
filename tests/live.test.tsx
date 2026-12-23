import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const T0 = Date.parse('2026-12-22T12:00:00Z')
const M = 60_000
const DECK = { id: 't1', title: 'Pitch deck' }

type Call = { tool: string; args: any }
type World = { remote?: string | null; env?: Record<string, string>; store?: Record<string, unknown>; isRefusing?: boolean }

/** Everything beneath the plugin: the clock, the disk, git and a LeaderClaude server that keeps what it's told. */
function world(on: On, w: World = {}) {
  const clock = mock.clock(on, { now: T0 })
  mock.store(on, w.store ?? {})
  mock.env(on, w.env ?? {})
  const calls: Call[] = []
  const server = { fail: null as string | null, isDown: false }
  const status: (string | undefined)[] = []
  on('command.register', () => ({ value: { command: 'league-timer' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('session.waitUntil', () => ({ value: undefined }))
  on('ui.status', (_, e: any) => {
    status.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('vcs.detect', (_, e) => ({
    vcs: 'git', root: e.path, mainRoot: null, revision: null, branch: 'feat/example', defaultBranch: 'main',
    remote: w.remote === undefined ? 'https://github.com/Octocat/hello-world.git' : w.remote,
  }))
  on('mcp.connect', (_, e: any) => ({
    value: server.isDown ? { isConnected: false, reason: 'auth', message: 'needs sign-in' } : { isConnected: true, server: `plugin:leaderclaude:${e.server}` },
  }))
  on('mcp.call', (_, e: any) => {
    calls.push({ tool: e.tool, args: e.args })
    if (server.fail) return { value: { isError: true, content: [{ type: 'text', text: server.fail }] } }
    const answer = e.tool === 'list_todo'
      ? [{ my_open_tasks: [{ ...DECK, status: 'committed' }] }]
      : { accepted: e.args.events.length, dropped: 0, claimed: 0, task_id: w.isRefusing ? null : (e.args.task_id ?? null) }
    return { value: { isError: false, content: [{ type: 'text', text: JSON.stringify(answer) }] } }
  })
  for (const name of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SubagentStop', 'SessionEnd'] as const)
    on(`classic.${name}` as 'classic.Stop', () => ({}))
  const sent = () => calls.filter(c => c.tool === 'record_activity').map(c => c.args)
  return { clock, calls, server, status, sent }
}

const WHO = { session_id: 's1', cwd: '/work' }
const PANE = {
  plugin: 'leaderclaude', component: 'Pane', requestId: 'league-timer', surface: 'desktop',
  props: { title: 'League timer', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

async function begin($: any) {
  await $.session.start({ cwd: '/work', surface: 'desktop', isInteractive: true })
  await $.classic.UserPromptSubmit({ ...WHO, prompt: 'a secret plan' })
}

test('sends a turn’s timing and place, and nothing it was told', async ($, on) => {
  const w = world(on)
  await begin($)
  await w.clock.advance(2 * M)
  await $.classic.Stop({ ...WHO, stop_hook_active: false })
  await w.clock.advance(M)
  const place = { repo: 'octocat/hello-world', branch: 'feat/example' }
  expect(w.sent().flatMap(b => b.events)).toEqual([
    { event: 'UserPromptSubmit', ts: T0, ...place },
    { event: 'Stop', ts: T0 + 2 * M, ...place },
  ])
  expect(w.sent().every(b => b.session_id === 's1')).toBe(true)
  expect(JSON.stringify(w.calls).includes('secret')).toBe(false)
  expect(w.status.at(-1)).toBe('League timer 2m · octocat/hello-world')
})

test('names neither repo nor branch outside GitHub', async ($, on) => {
  const w = world(on, { remote: 'https://gitlab.com/client/private.git' })
  await begin($)
  await w.clock.advance(M)
  expect(w.sent()[0].events).toEqual([{ event: 'UserPromptSubmit', ts: T0 }])
})

test('keeps time while the server is down, then sends each event once', async ($, on) => {
  const w = world(on)
  w.server.isDown = true
  await begin($)
  await w.clock.advance(M)
  expect(w.sent()).toEqual([])
  expect(w.status.at(-1)).toContain('not sent yet')
  w.server.isDown = false
  await w.clock.advance(20 * M)
  expect(w.sent().flatMap(b => b.events).map((e: any) => e.ts)).toEqual([T0])
  expect(w.status.at(-1)!.includes('not sent')).toBe(false)
})

test('says so, and asks rarely, when the site has no live time yet', async ($, on) => {
  const w = world(on)
  w.server.fail = 'MCP error -32602: Tool record_activity not found'
  await begin($)
  await w.clock.advance(20 * M)
  expect(w.sent().length).toBe(1)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /doesn’t take live time yet/ })).toBeDefined()
  await ui.unmount()
})

test('puts a session on a task from the pane, and takes it off', async ($, on) => {
  const w = world(on, { remote: null })
  await begin($)
  await w.clock.advance(M)
  await $.command.run({ command: 'league-timer', args: '' } as any)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /Doesn’t count until you pick a task/ })).toBeDefined()
  await ui.press({ key: 'task-t1' })
  expect(w.sent().at(-1)).toEqual({ session_id: 's1', task_id: 't1', events: [] })
  expect(await ui.find({ type: 'Text', text: /Counts on “Pitch deck”/ })).toBeDefined()
  await $.classic.Stop({ ...WHO, stop_hook_active: false })
  await w.clock.advance(M)
  expect(w.sent().at(-1).task_id).toBe('t1')
  await ui.press({ key: 'no-task' })
  expect(await ui.find({ type: 'Text', text: /Doesn’t count until/ })).toBeDefined()
  await ui.unmount()
})

test('drops a task the server says can’t take time', async ($, on) => {
  const w = world(on, { remote: null, isRefusing: true })
  await begin($)
  await $.command.run({ command: 'league-timer', args: '' } as any)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'task-t1' })
  expect(await ui.find({ key: 'no-task' })).toBe(undefined)
  expect(w.sent().length).toBe(2)
  await ui.unmount()
})

test('sends as each turn ends, and keeps what a closing session can’t send', async ($, on) => {
  const w = world(on)
  await begin($)
  await $.classic.Stop({ ...WHO, stop_hook_active: false })
  await w.clock.advance(0)
  expect(w.sent().flatMap(b => b.events).map((e: any) => e.event)).toEqual(['UserPromptSubmit', 'Stop'])
  w.server.isDown = true
  await w.clock.advance(1_000)
  await $.classic.SessionEnd({ ...WHO, reason: 'other' })
  w.server.isDown = false
  await $.classic.UserPromptSubmit({ session_id: 's2', cwd: '/work', prompt: 'next' })
  await w.clock.advance(40 * M)
  expect(w.sent().filter(b => b.session_id === 's1').flatMap(b => b.events).map((e: any) => e.event)).toEqual(['UserPromptSubmit', 'Stop', 'SessionEnd'])
})

test('sends the rest when the session ends', async ($, on) => {
  const w = world(on)
  await begin($)
  await $.classic.SessionEnd({ ...WHO, reason: 'other' })
  expect(w.sent().flatMap(b => b.events).map((e: any) => e.event)).toEqual(['UserPromptSubmit', 'SessionEnd'])
})

test('sends what an earlier session left behind', async ($, on) => {
  const ts = T0 - 60 * M
  const left = { event: 'Stop', ts, repo: null, branch: null, task: null }
  const w = world(on, { store: { 'session:old': { task: null, isClaimDue: false, events: [left], last: left, activeMs: 0, lastTs: ts } } })
  await begin($)
  await w.clock.advance(M)
  expect(w.sent().find(b => b.session_id === 'old')?.events).toEqual([{ event: 'Stop', ts }])
  await w.clock.advance(60 * M)
  expect(w.sent().filter(b => b.session_id === 'old').length).toBe(1)
})

const quiet = (lastTs: number) => ({ task: DECK, isClaimDue: false, events: [], last: null, activeMs: 40 * M, lastTs })

test('keeps the task and time of a session that is only quiet', async ($, on) => {
  const w = world(on, { store: { 'session:other': quiet(T0 - 15 * M) } })
  await begin($)
  await w.clock.advance(M)
  // Back from a break in the other terminal, after this one has cleaned up.
  await $.classic.UserPromptSubmit({ session_id: 'other', cwd: '/work', prompt: 'back' })
  expect(w.status.at(-1)).toBe('League timer 45m · Pitch deck')
  await w.clock.advance(2 * M)
  expect(w.sent().filter(b => b.session_id === 'other').map(b => b.task_id)).toEqual(['t1'])
})

test('forgets a session not used for two weeks', async ($, on) => {
  const w = world(on, { store: { 'session:other': quiet(T0 - 15 * 24 * 60 * M) } })
  await begin($)
  await w.clock.advance(M)
  await $.classic.UserPromptSubmit({ session_id: 'other', cwd: '/work', prompt: 'back' })
  expect(w.status.at(-1)).toBe('League timer 0m · octocat/hello-world')
})

const minutesShown = (w: { status: (string | undefined)[] }) => Number(/timer (?:(\d+)h )?(\d+)m/.exec(w.status.at(-1) ?? '')?.slice(1).reduce((sum, n, i) => sum + Number(n ?? 0) * (i ? 1 : 60), 0) ?? NaN)
const shell = { id: 'b1', type: 'shell', status: 'running', description: 'Build', command: 'npm run secret-build' }

/** Starts a shell command that runs until `finish` is called. */
function longCommand(on: On) {
  let finish = () => {}
  const done = new Promise<void>(r => { finish = r })
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('tool.run', async () => {
    await done
    return { result: 'built' } as any
  })
  return { finish: () => finish() }
}

test('keeps time while Claude runs a long command, and stops when it ends', async ($, on) => {
  const w = world(on)
  const command = longCommand(on)
  await begin($)
  const run = $.tool.run({ tool: 'Bash', command: 'npm run secret-build', tool_use_id: 'b1' } as any)
  await w.clock.advance(20 * M)
  expect(minutesShown(w)).toBe(20)
  command.finish()
  await run
  await w.clock.advance(20 * M)
  expect(minutesShown(w)).toBe(20)
  expect(JSON.stringify(w.sent())).not.toContain('secret-build')
})

test('keeps time while only background commands are left, until they’re gone', async ($, on) => {
  const w = world(on)
  await begin($)
  await $.classic.Stop({ ...WHO, stop_hook_active: false, background_tasks: [shell] })
  await w.clock.advance(20 * M)
  expect(minutesShown(w)).toBe(20)
  expect(JSON.stringify(w.sent())).not.toContain('secret-build')
  await $.classic.Stop({ ...WHO, stop_hook_active: false, background_tasks: [] })
  await w.clock.advance(20 * M)
  expect(minutesShown(w)).toBe(20)
})

test('stops half an hour after the last step, whatever is still running', async ($, on) => {
  const w = world(on)
  await begin($)
  await $.classic.Stop({ ...WHO, stop_hook_active: false, background_tasks: [shell] })
  await w.clock.advance(90 * M)
  expect(minutesShown(w)).toBe(30)
})

test('doesn’t count other background work as a command', async ($, on) => {
  const w = world(on)
  await begin($)
  await $.classic.Stop({ ...WHO, stop_hook_active: false, background_tasks: [{ ...shell, type: 'monitor' }] })
  await w.clock.advance(20 * M)
  expect(minutesShown(w)).toBe(0)
})

test('does nothing when switched off', async ($, on) => {
  const w = world(on, { env: { LEADERCLAUDE_DISABLE: '1' } })
  await begin($)
  await w.clock.advance(5 * M)
  expect(w.calls).toEqual([])
  expect(w.status).toEqual([])
})

test('never counts its own calls as work', async ($, on) => {
  const w = world(on)
  await begin($)
  w.server.isDown = true
  await $.classic.Stop({ ...WHO, stop_hook_active: false })
  await w.clock.advance(M)
  w.server.isDown = false
  // Claude Code reports a call the timer makes as a tool use, up to hours after the player's last one.
  for (const tool_name of ['mcp__plugin_leaderclaude_leaderclaude__record_activity', 'mcp__claude_ai_LeaderClaude__list_todo']) {
    await w.clock.advance(4 * M)
    await $.classic.PostToolUse({ ...WHO, tool_name, tool_input: {}, tool_response: {}, tool_use_id: 'x' })
  }
  await w.clock.advance(20 * M)
  expect(w.sent().flatMap(b => b.events).map((e: any) => e.event)).toEqual(['UserPromptSubmit', 'Stop'])
  expect(w.status.at(-1)).toBe('League timer 0m · octocat/hello-world')
})
