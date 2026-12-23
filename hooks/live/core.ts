// The timer's rules, with nothing of Claude Code in them.
import type { TaskRef } from '../../types'

/** Same rule as the server: each event keeps the session live for up to 5 minutes. */
export const IDLE_CAP_MS = 5 * 60_000
/** The most record_activity takes in one call. */
export const MAX_BATCH = 200
export const MAX_AGE_MS = 14 * 86_400_000
/** A tool event this soon after the last kept one adds no time, so it isn't kept. */
export const THIN_MS = 30_000

/** While a shell command runs, an event this often keeps the session live. */
export const BEAT_MS = 60_000
/** But only this long after the last step, so a dev server left running doesn't count all night. */
export const SHELL_LIMIT_MS = 30 * 60_000

export type EventName = 'SessionStart' | 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'Stop' | 'SubagentStop' | 'SessionEnd'
export type Place = { repo: string | null; branch: string | null }
export type Kept = Place & { event: EventName; ts: number; task: string | null }

/** One session's record on disk, so a crash or a server that's down loses nothing. */
export type Saved = {
  task: TaskRef | null
  /** Set when a task was just picked: the server is told even with no new events, so it claims the earlier ones. */
  isClaimDue: boolean
  events: Kept[]
  last: Kept | null
  activeMs: number
  lastTs: number
}

export const emptySaved = (): Saved => ({ task: null, isClaimDue: false, events: [], last: null, activeMs: 0, lastTs: 0 })

export function repoSlug(remote: string | null | undefined): string | null {
  const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec((remote ?? '').trim())
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null
}

/**
 * A call the timer itself makes. Claude Code reports it as a tool use like any other, and counting it would keep an idle
 * session live. The server part of the name depends on how LeaderClaude was added, so only the tool's name is read.
 */
export const isOwnCall = (toolName: string) => /^mcp__.+__(record_activity|list_todo)$/.test(toolName)

/** The shell commands a session has running: how many Claude is waiting for, and whether any are left in the background. */
export type Shells = { cwd: string; running: number; hasBackground: boolean; lastStep: number; lastBeat: number }

export const isBeatDue = (s: Shells, now: number) =>
  (s.running > 0 || s.hasBackground) && now - s.lastStep <= SHELL_LIMIT_MS && now - Math.max(s.lastStep, s.lastBeat) >= BEAT_MS

export function addEvent(s: Saved, event: EventName, ts: number, place: Place): Saved {
  const gap = s.lastTs > 0 ? Math.max(0, ts - s.lastTs) : 0
  const one: Kept = { event, ts, repo: place.repo, branch: place.branch, task: s.task?.id ?? null }
  const isRepeat =
    (event === 'PreToolUse' || event === 'PostToolUse' || event === 'SubagentStop') &&
    s.last !== null &&
    ts - s.last.ts < THIN_MS &&
    s.last.repo === one.repo &&
    s.last.branch === one.branch &&
    s.last.task === one.task
  return {
    ...s,
    activeMs: s.activeMs + Math.min(gap, IDLE_CAP_MS),
    lastTs: Math.max(s.lastTs, ts),
    events: isRepeat ? s.events : [...s.events, one],
    last: isRepeat ? s.last : one,
  }
}

export type Batch = { taskId: string | null; events: Kept[]; isClaim: boolean }

/** The next call to make: events from the front that share a task, then a claim if one is due. */
export function nextBatch(s: Saved): Batch | null {
  const first = s.events[0]
  if (first) {
    const end = s.events.findIndex(e => e.task !== first.task)
    const run = end === -1 ? s.events : s.events.slice(0, end)
    return { taskId: first.task, events: run.slice(0, MAX_BATCH), isClaim: false }
  }
  return s.isClaimDue && s.task ? { taskId: s.task.id, events: [], isClaim: true } : null
}

const keyOf = (e: Kept) => `${e.event}:${e.ts}`

export function afterSent(s: Saved, b: Batch): Saved {
  const sent = new Set(b.events.map(keyOf))
  return {
    ...s,
    events: s.events.filter(e => !sent.has(keyOf(e))),
    isClaimDue: b.isClaim && s.task?.id === b.taskId ? false : s.isClaimDue,
  }
}

export const recordArgs = (sessionId: string, b: Batch) => ({
  session_id: sessionId,
  ...(b.taskId ? { task_id: b.taskId } : {}),
  events: b.events.map(({ event, ts, repo, branch }) => ({ event, ts, ...(repo ? { repo } : {}), ...(branch ? { branch } : {}) })),
})

/** The player's tasks that can still take time, from list_todo's answer. */
export function openTasks(answer: unknown): TaskRef[] {
  if (!Array.isArray(answer)) return []
  const out: TaskRef[] = []
  for (const league of answer as { my_open_tasks?: unknown }[]) {
    if (!Array.isArray(league?.my_open_tasks)) continue
    for (const t of league.my_open_tasks as { id?: unknown; title?: unknown; status?: unknown }[]) {
      if (typeof t?.id === 'string' && typeof t.title === 'string' && (t.status === 'committed' || t.status === 'submitted'))
        out.push({ id: t.id, title: t.title })
    }
  }
  return out
}

export function duration(ms: number): string {
  const min = Math.floor(ms / 60_000)
  return min < 60 ? `${min}m` : `${Math.floor(min / 60)}h ${min % 60}m`
}
