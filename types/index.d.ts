export type TaskRef = { id: string; title: string }

/** What the status line and the /league-timer pane draw. */
export type TimerView = {
  sessionId: string
  activeMs: number
  repo: string | null
  branch: string | null
  task: TaskRef | null
  /** Events measured but not on the server yet. */
  waiting: number
  /** Why the last send failed, in words for the player. Null when it worked. */
  problem: string | null
}

export type TaskList = { tasks: TaskRef[]; problem: string | null }

declare module 'claude-code' {
  interface PluginState {
    leaderclaude: { timer: Shaped<TimerView | null>; tasks: Shaped<TaskList | null> }
  }
}
