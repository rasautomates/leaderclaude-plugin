// LeaderClaude's live timer: sends this session's timing while the work happens.
//
// Sent, through the LeaderClaude connection the session already has: event name, time, session id, GitHub repo and
// branch, and the task you picked. Never prompts, tool inputs or outputs, file paths or code.
//
// It hears the same six events as scripts/report.mjs, and also keeps time while a shell command runs. The server counts a
// session once however many times it hears of it. This module never sees a token: Claude Code makes the call.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { TaskRef, TimerView } from '../types'
import {
  addEvent,
  afterSent,
  duration,
  emptySaved,
  isBeatDue,
  isOwnCall,
  MAX_AGE_MS,
  nextBatch,
  openTasks,
  recordArgs,
  repoSlug,
  type EventName,
  type Place,
  type Saved,
  type Shells,
} from './live/core'

const PANE = 'league-timer'
const PREFIX = 'session:'
const TICK_MS = 15_000
const SEND_EVERY_MS = 60_000
const PLACE_CACHE_MS = 30_000
const MAX_WAIT_MS = 15 * 60_000
const NOT_LIVE_WAIT_MS = 30 * 60_000
/** A session this quiet may have ended without sending everything, so another one sends the rest. */
const LEFT_BEHIND_MS = 10 * 60_000
const SWEEP_EVERY_MS = 30 * 60_000

const timer = atom({ plugin: 'leaderclaude', key: 'timer' } as const, null, { shape: 'timer-1' })
const taskList = atom({ plugin: 'leaderclaude', key: 'tasks' } as const, null, { shape: 'tasks-1' })

type Engine = EngineInterface
type HookBase = { session_id: string; cwd: string }

const isSaved = (v: unknown): v is Saved => typeof v === 'object' && v !== null && Array.isArray((v as Saved).events)

// This copy of the module's own memory. A reload starts it over; what must last is in $.store.
const places = new Map<string, Place & { at: number }>()
const shells = new Map<string, Shells>()
let isSendDue = false
let isSending = false
let lastSweptAt = 0
let lastSentAt = 0
let failures = 0
let waitUntil = 0

const isOff = async ($: Engine) => (await $.env.get('LEADERCLAUDE_DISABLE')) === '1'

/** Changes a session's record, again if another write got in between. */
async function change($: Engine, sessionId: string, fn: (s: Saved) => Saved): Promise<Saved> {
  const key = PREFIX + sessionId
  for (let i = 0; i < 20; i++) {
    const held = await $.store.get(key, { isVersioned: true })
    const next = fn(isSaved(held.value) ? held.value : emptySaved())
    const { isSet } = await $.store.set(key, next, { ifVersion: held.version })
    if (isSet) return next
  }
  throw new Error('the timer record is busy')
}

async function placeOf($: Engine, cwd: string, now: number): Promise<Place> {
  const known = places.get(cwd)
  if (known && now - known.at < PLACE_CACHE_MS) return known
  try {
    const copy = await $.vcs.detect({ path: cwd })
    const repo = repoSlug(copy?.remote)
    // Only GitHub repos can match a PR. Elsewhere neither the repo nor the branch is sent.
    const place = { repo, branch: repo ? (copy?.branch ?? null) : null, at: now }
    places.set(cwd, place)
    return place
  } catch {
    return known ?? { repo: null, branch: null }
  }
}

/** Redraws the status line and the pane. `place` and `problem` stay as they were when left out. */
async function show($: Engine, sessionId: string, s: Saved, now: { place?: Place; problem?: string | null }) {
  const old = await read($, timer)
  const place = now.place ?? (old?.sessionId === sessionId ? old : { repo: null, branch: null })
  const problem = now.problem === undefined ? (old?.problem ?? null) : now.problem
  const view: TimerView = {
    sessionId,
    activeMs: s.activeMs,
    repo: place.repo,
    branch: place.branch,
    task: s.task,
    waiting: s.events.length,
    problem,
  }
  await update($, timer, () => view)
  const where = view.task?.title ?? view.repo ?? 'no task'
  $.ui.status(`League timer ${duration(view.activeMs)} · ${where}${problem ? ' · not sent yet' : ''}`)
}

async function note($: Engine, event: EventName, e: HookBase, isBeat = false) {
  try {
    if (await isOff($)) return
    const now = await $.clock.now()
    if (!isBeat) shellsOf(e.session_id, e.cwd).lastStep = now
    const place = await placeOf($, e.cwd, now)
    const s = await change($, e.session_id, old => addEvent(old, event, now, place))
    if (event !== 'SessionEnd') await show($, e.session_id, s, { place })
    if (event === 'SessionStart') isSendDue = true
  } catch (err) {
    $.ui.log(`League timer: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function shellsOf(sessionId: string, cwd: string): Shells {
  const known = shells.get(sessionId) ?? { cwd, running: 0, hasBackground: false, lastStep: 0, lastBeat: 0 }
  shells.set(sessionId, known)
  return known
}

/** Keeps a session live while its shell commands run: nothing else happens until they end. */
async function beat($: Engine) {
  const now = await $.clock.now()
  for (const [sessionId, s] of shells) {
    if (!isBeatDue(s, now)) continue
    s.lastBeat = now
    await note($, 'PreToolUse', { session_id: sessionId, cwd: s.cwd }, true)
  }
}

/** The plugin's own server, or the LeaderClaude connector added on claude.ai. */
async function serverName($: Engine): Promise<string> {
  const own = await $.mcp.connect('leaderclaude')
  if (own.isConnected) return own.server
  const connector = await $.mcp.connect('claude.ai LeaderClaude')
  if (connector.isConnected) return connector.server
  throw new Error('LeaderClaude isn’t connected in this session.')
}

async function ask($: Engine, tool: 'record_activity' | 'list_todo', args: Record<string, unknown>): Promise<unknown> {
  const r = await $.mcp.call(await serverName($), tool, args)
  const text = r.content.map(b => b.text ?? '').join('')
  if (r.isError) throw new Error(text || 'LeaderClaude refused the call.')
  return JSON.parse(text)
}

/** Sends all a session has waiting. Throws at the first call that fails; what was sent stays sent. */
async function sendSession($: Engine, sessionId: string): Promise<Saved | null> {
  const key = PREFIX + sessionId
  for (;;) {
    const held = await $.store.get(key)
    if (!isSaved(held)) return null
    const batch = nextBatch(held)
    if (!batch) return held
    const answer = (await ask($, 'record_activity', recordArgs(sessionId, batch))) as { task_id?: string | null }
    const isRefused = batch.taskId !== null && answer.task_id !== batch.taskId
    await change($, sessionId, s => {
      const sent = afterSent(s, batch)
      return isRefused && sent.task?.id === batch.taskId ? { ...sent, task: null, isClaimDue: false } : sent
    })
    if (isRefused) $.ui.toast('That task can’t take time any more, so this session isn’t on a task now.')
  }
}

/**
 * Sends what quiet sessions still have waiting. A quiet session may only be paused in another terminal, or resumed later,
 * so its record (the picked task, the time so far) stays until it's too old for the server to take.
 */
async function sweep($: Engine, current: string | null, now: number) {
  for (const key of await $.store.keys()) {
    if (!key.startsWith(PREFIX) || key === PREFIX + current) continue
    const held = await $.store.get(key, { isVersioned: true })
    if (!isSaved(held.value) || now - held.value.lastTs < LEFT_BEHIND_MS) continue
    if (now - held.value.lastTs < MAX_AGE_MS) await sendSession($, key.slice(PREFIX.length))
    else await $.store.delete(key, { ifVersion: held.version })
  }
}

function failed(err: unknown, now: number): string {
  const why = err instanceof Error ? err.message : String(err)
  failures += 1
  if (/record_activity/.test(why) && /not found|unknown/i.test(why)) {
    waitUntil = now + NOT_LIVE_WAIT_MS
    return 'The LeaderClaude site doesn’t take live time yet.'
  }
  waitUntil = now + Math.min(SEND_EVERY_MS * 2 ** (failures - 1), MAX_WAIT_MS)
  return why.slice(0, 200)
}

async function tick($: Engine, isForced = false) {
  if (isSending || (await isOff($))) return
  const now = await $.clock.now()
  if (!isForced && now < waitUntil) return
  const current = (await read($, timer))?.sessionId ?? null
  const isSweepDue = now - lastSweptAt >= SWEEP_EVERY_MS
  if (!isForced && !isSendDue && !isSweepDue && now - lastSentAt < SEND_EVERY_MS) return
  isSending = true
  try {
    isSendDue = false
    const s = current ? await sendSession($, current) : null
    if (isSweepDue) {
      await sweep($, current, now)
      lastSweptAt = now
    }
    lastSentAt = now
    failures = 0
    waitUntil = 0
    if (current && s) await show($, current, s, { problem: null })
  } catch (err) {
    isSendDue = true
    const problem = failed(err, now)
    const held = current ? await $.store.get(PREFIX + current) : null
    if (current && isSaved(held)) await show($, current, held, { problem })
  } finally {
    isSending = false
  }
}

async function loadTasks($: Engine) {
  try {
    const tasks = openTasks(await ask($, 'list_todo', {}))
    await update($, taskList, () => ({ tasks, problem: null }))
  } catch (err) {
    const problem = err instanceof Error ? err.message.slice(0, 200) : 'Couldn’t load your tasks.'
    await update($, taskList, old => ({ tasks: old?.tasks ?? [], problem }))
  }
}

async function pick($: Engine, task: TaskRef | null) {
  const sessionId = (await read($, timer))?.sessionId
  if (!sessionId) return
  const s = await change($, sessionId, old => ({ ...old, task, isClaimDue: task !== null }))
  await show($, sessionId, s, {})
  await tick($, true)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: PANE, description: 'See this session’s league time and put it on a task', immediate: true })
    $.clock.every(TICK_MS, () => void beat($).then(() => tick($)))
    return next(e)
  })

  on('classic.SessionStart', async ($, e, next) => {
    await note($, 'SessionStart', e)
    return next(e)
  })
  on('classic.UserPromptSubmit', async ($, e, next) => {
    await note($, 'UserPromptSubmit', e)
    return next(e)
  })
  on('classic.PostToolUse', async ($, e, next) => {
    if (!isOwnCall(e.tool_name)) await note($, 'PostToolUse', e)
    return next(e)
  })
  // Runs once the command is allowed, so waiting at a permission prompt doesn't count. Only that it runs is noted.
  on('tool.run', { tool: ['Bash', 'PowerShell'] }, async ($, e, next) => {
    const session_id = await $.session.id()
    const cwd = await $.session.cwd()
    const s = shellsOf(session_id, cwd)
    await note($, 'PreToolUse', { session_id, cwd })
    s.running += 1
    try {
      return await next(e)
    } finally {
      s.running -= 1
    }
  })
  on('classic.SubagentStop', async ($, e, next) => {
    await note($, 'SubagentStop', e)
    return next(e)
  })
  on('classic.Stop', async ($, e, next) => {
    await note($, 'Stop', e)
    shellsOf(e.session_id, e.cwd).hasBackground = (e.background_tasks ?? []).some(t => t.type === 'shell')
    // Sent now, and a headless run's exit waits for it: by SessionEnd its connections are already closed.
    isSendDue = true
    $.session.waitUntil(tick($), { label: 'LeaderClaude live time' })
    return next(e)
  })
  on('classic.SessionEnd', async ($, e, next) => {
    await note($, 'SessionEnd', e)
    shells.delete(e.session_id)
    // If this doesn't finish in time the record stays on disk and the next session sends it.
    if (!(await isOff($))) await sendSession($, e.session_id).catch(() => null)
    return next(e)
  })

  on('command.run', { command: PANE }, async $ => {
    await loadTasks($)
    await $.ui.open({ id: PANE, title: 'League timer' })
    const v = await read($, timer)
    return { text: v ? `${duration(v.activeMs)} active this session.` : 'Nothing timed yet. It starts with your next message.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const v = await read($, timer)
    const list = await read($, taskList)
    if (!v) return <Text dimColor>Nothing timed yet. It starts with your next message.</Text>

    const place = v.repo ? `${v.repo}${v.branch ? ` · ${v.branch}` : ''}` : 'Not in a GitHub repo'
    const counts = v.task
      ? `Counts on “${v.task.title}”.`
      : v.repo
        ? 'Counts on the task whose PR uses this branch.'
        : 'Doesn’t count until you pick a task.'
    const sent = v.problem
      ? `${v.waiting} waiting to send. ${v.problem}`
      : v.waiting > 0
        ? 'Sends within a minute.'
        : 'Everything is sent.'

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>{duration(v.activeMs)} active this session</Text>
          <Text dimColor>{place}</Text>
          <Text>{counts}</Text>
          <Text color={v.problem ? 'warning' : undefined} dimColor={!v.problem}>
            {sent}
          </Text>
        </Box>
        <Box flexDirection="column">
          <Text bold>Working on</Text>
          {list?.problem && <Text color="warning">{list.problem}</Text>}
          {list && !list.problem && list.tasks.length === 0 && <Text dimColor>You have no open tasks.</Text>}
          {(list?.tasks ?? []).map(t => (
            <Button key={`task-${t.id}`} variant={v.task?.id === t.id ? 'primary' : 'secondary'} label={t.title} onPress={() => pick($, t)} />
          ))}
          {v.task && <Button key="no-task" plain label="Take off this task" onPress={() => pick($, null)} />}
        </Box>
      </Box>
    )
  })
}
