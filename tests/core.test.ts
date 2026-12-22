import { describe, expect, test } from 'claude-code/testing'

import { addEvent, afterSent, duration, emptySaved, MAX_BATCH, nextBatch, openTasks, recordArgs, repoSlug } from '../hooks/live/core'

const M = 60_000
const HERE = { repo: 'octocat/hello-world', branch: 'feat/example' }
const NOWHERE = { repo: null, branch: null }

describe('the timer’s rules', () => {
  test('counts gaps up to five minutes, like the server', async () => {
    let s = addEvent(emptySaved(), 'UserPromptSubmit', 10 * M, HERE)
    s = addEvent(s, 'Stop', 13 * M, HERE)
    s = addEvent(s, 'UserPromptSubmit', 60 * M, HERE)
    expect(s.activeMs).toBe(8 * M)
  })

  test('thins tool events that add nothing, but keeps a change of branch and every stop', async () => {
    let s = addEvent(emptySaved(), 'UserPromptSubmit', M, HERE)
    s = addEvent(s, 'PostToolUse', M + 5_000, HERE)
    s = addEvent(s, 'PostToolUse', M + 6_000, { ...HERE, branch: 'main' })
    s = addEvent(s, 'Stop', M + 7_000, { ...HERE, branch: 'main' })
    expect(s.events.map(e => e.event)).toEqual(['UserPromptSubmit', 'PostToolUse', 'Stop'])
    expect(s.activeMs).toBe(7_000)
  })

  test('sends time under the task it was measured on', async () => {
    let s = addEvent(emptySaved(), 'UserPromptSubmit', M, NOWHERE)
    s = { ...s, task: { id: 't1', title: 'Deck' }, isClaimDue: true }
    s = addEvent(s, 'Stop', 2 * M, NOWHERE)
    const first = nextBatch(s)!
    expect(recordArgs('s1', first)).toEqual({ session_id: 's1', events: [{ event: 'UserPromptSubmit', ts: M }] })
    s = afterSent(s, first)
    const second = nextBatch(s)!
    expect(recordArgs('s1', second)).toEqual({ session_id: 's1', task_id: 't1', events: [{ event: 'Stop', ts: 2 * M }] })
    s = afterSent(s, second)
    const claim = nextBatch(s)!
    expect(claim).toEqual({ taskId: 't1', events: [], isClaim: true })
    expect(nextBatch(afterSent(s, claim))).toBe(null)
  })

  test('never sends more than the server takes at once', async () => {
    let s = emptySaved()
    for (let i = 1; i <= MAX_BATCH + 5; i++) s = addEvent(s, 'Stop', i * M, HERE)
    const b = nextBatch(s)!
    expect(b.events.length).toBe(MAX_BATCH)
    expect(nextBatch(afterSent(s, b))!.events.length).toBe(5)
  })

  test('reads GitHub remotes only', async () => {
    expect(repoSlug('git@github.com:Octocat/Hello-World.git')).toBe('octocat/hello-world')
    expect(repoSlug('https://github.com/octocat/hello-world')).toBe('octocat/hello-world')
    expect(repoSlug('https://gitlab.com/a/b.git')).toBe(null)
    expect(repoSlug(null)).toBe(null)
  })

  test('offers only tasks that can take time', async () => {
    const task = (id: string, status: string) => ({ id, title: id, status })
    expect(openTasks([{ my_open_tasks: [task('a', 'committed'), task('b', 'vetoed'), task('c', 'submitted')] }])).toEqual([
      { id: 'a', title: 'a' },
      { id: 'c', title: 'c' },
    ])
    expect(openTasks({ error: 'x' })).toEqual([])
    expect(duration(72 * M)).toBe('1h 12m')
  })
})
