import type {
  EngineInterface,
  On,
  RenderNode,
  SessionContextUsage,
  SessionCost,
  SessionPanePr,
  SessionPaneSection,
  SessionPaneShell,
  SessionPaneTokens,
  SessionPaneTurnRecord,
  SessionPaneUsage,
  SessionPaneView,
  SessionPaneWait,
  SessionRateLimit,
  ToolCallInput,
  TurnUsage,
} from 'claude-code'
import { atom, read, update } from 'claude-code'
import {
  LIVE_TURN_MS,
  VIEW_VERSION,
  activityOf,
  completeAgent,
  completeShell,
  completeView,
  arrangeRunners,
  clip,
  endTime,
  exitCodeOf,
  formatDuration,
  isRepoFile,
  laneOf,
  logLineOf,
  logLinesOf,
  mergeAgents,
  plainCommand,
  runnersOf,
  timelineRows,
  unacknowledged,
} from './fleet'
import type { Runner } from './fleet'
import {
  CONTINUED,
  GOAL_SYSTEM,
  NO_PROMPT,
  briefOf,
  goalOf,
  goalRecordOf,
  goalReplyOf,
  intentOf,
  isAsk,
  isContinuation,
  isNotice,
  noteOf,
  startOf,
  unframe,
} from './goal'

// Read-only: every hook passes its event on unchanged, and nothing here submits
// a prompt or spawns an agent. The one model call is a small completion that
// names the goal after each new request.

const PANE = 'session-pane'
const PANE_COLUMNS = 48
const LABEL_WIDTH = 9
const MAX_COMMANDS = 5
// More are kept than shown, since a command running in the background shows
// under Fleet instead
const KEPT_COMMANDS = 10
// The branch PR and the PRs opened this session, together
const MAX_PRS = 6
// A longer task list folds its finished tasks into one row
const MAX_TASKS = 8
const PR_POLL_MS = 60_000
const TICK_MS = 1000
const PR_FIELDS = 'number,title,url,state,isDraft,reviewDecision,statusCheckRollup'
const PUSH_OR_PR = /\bgit\s+push\b|\bgh\s+pr\b/
const PR_CREATE = /\bgh\s+pr\s+create\b/
const PR_URL = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/(\d+)/
const FAILED_CHECKS = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'])
const PASSED_CHECKS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
const ENDED_AGENTS = new Set(['completed', 'failed', 'killed'])
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit'])
const GOAL_CLEAR_WORDS = new Set(['clear', 'stop', 'off', 'reset', 'none', 'cancel'])
const MAX_TIMELINE = 50
// The goal is named by a small, fast model, with no tools and no history
const GOAL_MODEL = 'haiku'
const GOAL_MAX_TOKENS = 100
const GOAL_TIMEOUT_MS = 20_000
// The starting request is cut to about three lines of the pane
const START_CHARS = 110
// Prompts are kept long enough to show whole as the goal, and cut shorter in
// the timeline
const MAX_PROMPT = 4000
const TIMELINE_PROMPT = 160
// The timeline shows the latest turns; more are kept for the goal and totals
const TIMELINE_ENTRIES = 5
const MAX_OUTCOME = 200
// Ended background shells stay in the list for a while, the latest few
const MAX_ENDED_SHELLS = 20
// The lines of a shell's output the pane keeps
const TAIL_LINES = 5
const LOG_TAIL_LINES = '60'
// An automatic classifier can answer a permission prompt at once, so the pane
// shows that wait only when it lasts
const PERMISSION_DELAY_MS = 1500
const MAX_FILE_GROUPS = 4
// A runner's second row and its detail line up under its name
const RUNNER_INDENT = 8
// The columns the pane's section rows are indented
const SECTION_INDENT = 2
// A runner's mark and kind columns
const MARK_WIDTH = 1
const KIND_WIDTH = 5
const DETAIL_LABEL = 7
const OUTPUT_POLL_MS = 3000
const OUTPUT_TAIL_BYTES = '4096'
const NOTIFICATION = /<task-notification>[\s\S]*?<\/task-notification>/g
const OUTPUT_FILE = /(\/\S+\/tasks\/[^\s/]+\.output)\b/
const ENDED_SHELLS = new Set(['completed', 'failed', 'killed'])
const SECTIONS: readonly SessionPaneSection[] = ['session', 'usage', 'fleet', 'tasks', 'prs', 'activity', 'timeline']
const FIRST_VIEW: SessionPaneView = {
  version: VIEW_VERSION,
  full: { session: false, usage: false, fleet: false, tasks: true, prs: true, activity: false, timeline: false },
  openRunner: null,
  ackAt: 0,
}
// Colors and escape sequences a command writes to its terminal
const ANSI = /\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b\][^\u0007]*\u0007/g

const ZERO: SessionPaneTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

const usage = atom({ plugin: 'session-pane', key: 'usage' } as const, null)
const tokens = atom({ plugin: 'session-pane', key: 'tokens' } as const, { main: ZERO, subagents: ZERO })
const turn = atom({ plugin: 'session-pane', key: 'turn' } as const, null)
const lastTurn = atom({ plugin: 'session-pane', key: 'lastTurn' } as const, null)
const files = atom({ plugin: 'session-pane', key: 'files' } as const, [])
const commands = atom({ plugin: 'session-pane', key: 'commands' } as const, [])
const agents = atom({ plugin: 'session-pane', key: 'agents' } as const, [])
const pr = atom({ plugin: 'session-pane', key: 'pr' } as const, { kind: 'pending' })
const createdPrs = atom({ plugin: 'session-pane', key: 'createdPrs' } as const, [])
const tasks = atom({ plugin: 'session-pane', key: 'tasks' } as const, [])
const title = atom({ plugin: 'session-pane', key: 'title' } as const, null)
const goal = atom({ plugin: 'session-pane', key: 'goal' } as const, null)
const plan = atom({ plugin: 'session-pane', key: 'plan' } as const, null)
const intent = atom({ plugin: 'session-pane', key: 'intent' } as const, null)
const start = atom({ plugin: 'session-pane', key: 'start' } as const, null)
const named = atom({ plugin: 'session-pane', key: 'named' } as const, null)
const action = atom({ plugin: 'session-pane', key: 'action' } as const, null)
const note = atom({ plugin: 'session-pane', key: 'note' } as const, null)
const planAt = atom({ plugin: 'session-pane', key: 'planAt' } as const, null)
const timeline = atom({ plugin: 'session-pane', key: 'timeline' } as const, [])
const startedAt = atom({ plugin: 'session-pane', key: 'startedAt' } as const, null)
const shells = atom({ plugin: 'session-pane', key: 'shells' } as const, [])
const FIRST_TOTALS = { turns: 0, edits: 0, commands: 0, failed: 0, subagents: 0, runnersDone: 0, runnersFailed: 0 }
const totals = atom({ plugin: 'session-pane', key: 'totals' } as const, FIRST_TOTALS)
const view = atom({ plugin: 'session-pane', key: 'view' } as const, FIRST_VIEW)
const waiting = atom({ plugin: 'session-pane', key: 'waiting' } as const, null)
const lastFailure = atom({ plugin: 'session-pane', key: 'lastFailure' } as const, null)
const liveTurns = atom({ plugin: 'session-pane', key: 'liveTurns' } as const, [])

// A session that was open through an update holds records in the shape of the
// version before. They get the fields they lack one time for each load of the
// module. A draw cannot write state, so the render completes what it reads.
let isUpgraded = false
async function upgradeState($: EngineInterface) {
  await wake($)
  if (isUpgraded) return
  isUpgraded = true
  const now = await $.clock.now()
  await update($, totals, counted => ({ ...FIRST_TOTALS, ...counted }))
  await update($, shells, list => list.map(completeShell))
  await update($, agents, list => list.map(agent => completeAgent(agent, now)))
  await update($, view, kept => completeView(kept, FIRST_VIEW))
}

// Module state that may be lost on reload; session.start rebuilds it.
let cwd = ''
let isPaneOpen = false
let isPrLoading = false
let isOutputLoading = false
const seenAgents = new Set<string>()
// The person's home directory, to read a lane's paths
let home: string | null = null
// What Claude waits on the person for, by tool call: a registry the waiting
// atom is read from, since calls open and close at any time
type Wait = SessionPaneWait & { agentId: string | null }
const waits = new Map<string, Wait>()
// Agents and shells are updated one change at a time, so a runner that ends is
// counted once
const queues = { agents: Promise.resolve(), shells: Promise.resolve() }
// Only the latest goal request counts: a newer one aborts the one before
let goalRun = 0
let goalStop: AbortController | null = null
// A model the engine refuses to call stays refused, so the rules name the goal
let isGoalModelOff = false

type Measured = { context: SessionContextUsage; rateLimits: readonly SessionRateLimit[]; cost?: SessionCost }

function usageOf(measured: Measured): SessionPaneUsage {
  return {
    context: {
      tokens: measured.context.tokens ?? null,
      window: measured.context.window,
      percent: measured.context.percent ?? null,
    },
    rateLimits: measured.rateLimits.map(limit => ({
      kind: limit.kind,
      percentUsed: limit.percentUsed,
      resetsAt: limit.resetsAt ?? null,
    })),
    costUsd: measured.cost?.usd ?? null,
  }
}

function addUsage(total: SessionPaneTokens, used: TurnUsage): SessionPaneTokens {
  return {
    input: total.input + used.input_tokens,
    output: total.output + used.output_tokens,
    cacheRead: total.cacheRead + used.cache_read_input_tokens,
    cacheWrite: total.cacheWrite + used.cache_creation_input_tokens,
  }
}

function relativePath(path: string): string {
  return cwd && path.startsWith(cwd + '/') ? path.slice(cwd.length + 1) : path
}

function firstLine(command: string): string {
  const lines = command.trim().split('\n')
  return lines.length > 1 ? lines[0] + ' …' : (lines[0] ?? '')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function checksOf(rollup: unknown): 'pass' | 'fail' | 'pending' | 'none' {
  if (!Array.isArray(rollup) || rollup.length === 0) return 'none'
  let isPending = false
  for (const check of rollup) {
    if (!isRecord(check)) continue
    // A CheckRun reports status and conclusion; a StatusContext reports state
    const outcome = String(check.conclusion || check.state || '').toUpperCase()
    if (FAILED_CHECKS.has(outcome)) return 'fail'
    if (!PASSED_CHECKS.has(outcome)) isPending = true
  }
  return isPending ? 'pending' : 'pass'
}

function noPrReason(stderr: string): string {
  const text = stderr.trim()
  const branch = /no pull requests found for branch "([^"]+)"/.exec(text)
  if (branch) return 'No PR for branch ' + branch[1]
  if (/gh auth login|not logged in/i.test(text)) return 'gh is not signed in (run gh auth login)'
  if (/not a git repository/i.test(text)) return 'Not a git repository'
  if (/could not determine current branch|detached/i.test(text)) return 'No current branch'
  if (/no git remotes|none of the git remotes/i.test(text)) return 'No GitHub remote'
  return text.split('\n')[0] || 'gh pr view failed'
}

function prOf(stdout: string): SessionPanePr {
  const view: unknown = JSON.parse(stdout)
  if (!isRecord(view)) return { kind: 'none', reason: 'gh pr view returned no PR' }
  return {
    kind: 'pr',
    number: Number(view.number),
    title: String(view.title ?? ''),
    url: String(view.url ?? ''),
    state: String(view.state ?? ''),
    isDraft: view.isDraft === true,
    reviewDecision: String(view.reviewDecision ?? ''),
    checks: checksOf(view.statusCheckRollup),
  }
}

// The repository a PR URL points into, as `owner/name`, on any host
function repoOf(url: string): string {
  const match = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\//.exec(url)
  return match ? match[1] + '/' + match[2] : url
}

function createdPrOf(command: string, record: unknown, text: string | undefined): { number: number; url: string } | null {
  const operation = isRecord(record) && isRecord(record.gitOperation) ? record.gitOperation.pr : null
  if (isRecord(operation) && operation.action === 'created' && typeof operation.url === 'string') {
    return { number: Number(operation.number), url: operation.url }
  }
  if (!PR_CREATE.test(command)) return null
  const match = PR_URL.exec(text ?? '')
  return match ? { number: Number(match[1]), url: match[0] } : null
}

async function loadUsage($: EngineInterface) {
  const measured = await $.session.usage()
  await update($, usage, () => usageOf(measured))
  await update($, startedAt, () => measured.startedAt)
}

async function loadPr($: EngineInterface): Promise<SessionPanePr> {
  if (!(await $.session.repo())) return { kind: 'none', reason: 'Not a git repository' }
  let run
  try {
    run = await $.process.run(['gh', 'pr', 'view', '--json', PR_FIELDS], { timeoutMs: 20_000 })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { kind: 'none', reason: /ENOENT|not found|no such file/i.test(message) ? 'gh is not installed' : 'gh did not answer' }
  }
  if (run.exitCode !== 0) return { kind: 'none', reason: noPrReason(run.stderr) }
  try {
    return prOf(run.stdout)
  } catch {
    return { kind: 'none', reason: 'Could not read gh pr view output' }
  }
}

// Runs in the background, so it reports its own failures in the pane
async function refreshPr($: EngineInterface) {
  if (isPrLoading) return
  isPrLoading = true
  try {
    const next = await loadPr($).catch(
      (error: unknown): SessionPanePr => ({ kind: 'none', reason: 'PR check failed: ' + String(error) }),
    )
    await update($, pr, () => next)
  } catch {
    // The state write failed; the next refresh tries again
  } finally {
    isPrLoading = false
  }
}

// Runs one change after another, so two overlapping refreshes cannot count a
// runner twice
function queued(queue: 'agents' | 'shells', work: () => Promise<void>): Promise<void> {
  queues[queue] = queues[queue].then(work, work)
  return queues[queue]
}

// Counts runners that ended, or that came back, once each
async function countRunners($: EngineInterface, change: { done: number; failed: number }) {
  if (change.done === 0 && change.failed === 0) return
  await update($, totals, counted => ({
    ...counted,
    runnersDone: Math.max(0, counted.runnersDone + change.done),
    runnersFailed: Math.max(0, counted.runnersFailed + change.failed),
  }))
}

// Runs in the background; a failed read leaves the last list in place. The
// engine drops a finished agent soon, so the pane keeps its own record.
function refreshAgents($: EngineInterface): Promise<void> {
  return queued('agents', async () => {
    try {
      const list = await $.agent.list()
      for (const agent of list) seenAgents.add(agent.id)
      const at = await $.clock.now()
      const merged = mergeAgents(await read($, agents), list, at)
      await update($, agents, () => merged.agents)
      await countRunners($, merged.runners)
    } catch {
      // The next subagent event refreshes it again
    }
  })
}

// Keeps what a stopped agent said last, for its row in the Fleet
function noteAgentStop($: EngineInterface, id: string, message: string | undefined): Promise<void> {
  const lastText = message ? outcomeOf(message) : null
  return queued('agents', async () => {
    if (!lastText) return
    await update($, agents, list => list.map(agent => (agent.id === id ? { ...agent, lastText } : agent))).catch(() => {})
  })
}

// Asks a small model for the goal the session works toward, from a record of
// its requests, plan and tasks. Runs in the background; on any failure the
// last named goal, or the rules in goal.ts, stay in place.
async function nameGoal($: EngineInterface) {
  if (isGoalModelOff) return
  const known = await read($, named)
  const record = goalRecordOf({
    title: await read($, title),
    start: (await read($, start))?.text,
    intent: await read($, intent),
    plan: await read($, plan),
    previous: known?.text,
    tasks: await read($, tasks),
    turns: await read($, timeline),
  })
  if (!record) return
  goalStop?.abort()
  const stop = new AbortController()
  goalStop = stop
  const run = ++goalRun
  try {
    const reply = await $.model.complete(
      { model: GOAL_MODEL, system: GOAL_SYSTEM, prompt: record, effort: 'low', maxTokens: GOAL_MAX_TOKENS, timeoutMs: GOAL_TIMEOUT_MS },
      { signal: stop.signal },
    )
    const text = reply.isAnswered ? goalReplyOf(reply.text) : null
    if (run !== goalRun || !text) return
    const at = await $.clock.now()
    await update($, named, () => ({ text, at }))
  } catch {
    // Only a request the engine refuses to send rejects, as for a blocked model
    isGoalModelOff = true
  }
}

// Adds a background shell, or replaces the one with the same id; ended ones
// past the latest few are dropped
async function addShell($: EngineInterface, shell: SessionPaneShell) {
  await update($, shells, list => keepShells([...list.filter(known => known.id !== shell.id), shell]))
}

function keepShells(list: readonly SessionPaneShell[]): SessionPaneShell[] {
  const ended = list.filter(shell => shell.status !== 'running').slice(-MAX_ENDED_SHELLS)
  return list.filter(shell => shell.status === 'running' || ended.includes(shell))
}

// A shell the pane starts to follow; what it learns later fills the rest
function newShell(shell: Pick<SessionPaneShell, 'id' | 'kind' | 'label' | 'command' | 'toolUseId' | 'outputFile' | 'startedAt'>, fullCommand: string | null): SessionPaneShell {
  return {
    ...shell,
    endedAt: null,
    status: 'running',
    lastLine: null,
    exitCode: null,
    tail: [],
    lane: fullCommand ? laneOf(fullCommand, cwd, home) : null,
  }
}

function endClassOf(status: SessionPaneShell['status']): 'done' | 'failed' | null {
  return status === 'running' ? null : status === 'failed' ? 'failed' : 'done'
}

// Marks a background shell ended, and its command in Recent commands with it.
// A notice that comes after the turn-end list ended the shell as completed
// still corrects its status and exit code. A killed shell stays killed.
function endShell($: EngineInterface, id: string, status: 'completed' | 'failed' | 'killed', at: number, exitCode: number | null = null) {
  return queued('shells', async () => {
    const known = (await read($, shells)).find(shell => shell.id === id)
    if (!known) return
    const isEnded = known.status !== 'running'
    if (isEnded && status === 'completed' && exitCode === null) return
    const next = isEnded && known.status === 'killed' ? 'killed' : status
    const code = exitCode ?? known.exitCode
    if (isEnded && next === known.status && code === known.exitCode) return
    await update($, shells, list =>
      keepShells(list.map(shell => (shell.id === id ? { ...shell, status: next, exitCode: code, endedAt: endTime(shell, next, at) } : shell))),
    )
    const was = endClassOf(known.status)
    const is = endClassOf(next)
    if (was !== is) await countRunners($, { done: (is === 'done' ? 1 : 0) - (was === 'done' ? 1 : 0), failed: (is === 'failed' ? 1 : 0) - (was === 'failed' ? 1 : 0) })
    if (known.toolUseId) {
      const done = next === 'completed' ? ('ok' as const) : ('failed' as const)
      await update($, commands, list => list.map(entry => (entry.id === known.toolUseId ? { ...entry, status: done } : entry)))
    }
    if (next === 'failed' && known.status !== 'failed') await update($, lastFailure, () => ({ text: known.label, at }))
  })
}

// Each task a notification text reports ended, by id, with the exit code its
// summary names
function endedTasksOf(text: string): Map<string, { status: 'completed' | 'failed' | 'killed'; exitCode: number | null }> {
  const ended = new Map<string, { status: 'completed' | 'failed' | 'killed'; exitCode: number | null }>()
  for (const block of text.match(NOTIFICATION) ?? []) {
    const id = /<task-id>([^<]+)<\/task-id>/.exec(block)?.[1]?.trim()
    const status = /<status>([^<]+)<\/status>/.exec(block)?.[1]?.trim()
    const summary = /<summary>([\s\S]*?)<\/summary>/.exec(block)?.[1] ?? ''
    const code = exitCodeOf(summary)
    if (id && (status === 'completed' || status === 'failed' || status === 'killed')) {
      ended.set(id, { status, exitCode: code })
    }
  }
  return ended
}

// Finds the background shells still running after a reload, which the pane did
// not see start: each background call in the transcript that no notification
// has ended, and whose output file is still there
async function loadShells($: EngineInterface) {
  if ((await read($, shells)).length > 0) return
  const rows = await $.session.messages()
  const ended = new Set<string>()
  for (const row of rows) if (row.role === 'user') for (const id of endedTasksOf(row.text).keys()) ended.add(id)
  const found: SessionPaneShell[] = []
  for (const row of rows) {
    for (const use of row.toolUses) {
      const record: unknown = use.result
      if (!isRecord(record)) continue
      const id = use.tool === 'Bash' ? record.backgroundTaskId : use.tool === 'Monitor' ? record.taskId : null
      if (typeof id !== 'string' || ended.has(id)) continue
      const outputFile = OUTPUT_FILE.exec(use.text ?? '')?.[1] ?? null
      if (outputFile && !(await $.fs.stat(outputFile).then(() => true, () => false))) continue
      const input = use.input
      const full = typeof input.command === 'string' ? input.command : null
      const command = full === null ? null : firstLine(full)
      const plain = full === null ? null : firstLine(plainCommand(full))
      const described = typeof input.description === 'string' && input.description ? clip(input.description, 120) : null
      found.push(
        newShell(
          {
            id,
            kind: use.tool === 'Monitor' ? 'monitor' : 'shell',
            label: described ?? plain ?? id,
            command,
            toolUseId: use.tool_use_id,
            outputFile,
            startedAt: null,
          },
          use.tool === 'Bash' ? full : null,
        ),
      )
    }
  }
  if (found.length > 0) await update($, shells, list => keepShells([...list, ...found]))
}

// The last lines a command wrote, as a terminal would show them: a progress bar
// redrawn with carriage returns reads as its latest state
function tailOf(output: string): string[] {
  return output
    .replace(ANSI, '')
    .split('\n')
    .map(part => (part.split('\r').filter(piece => piece.trim()).pop() ?? '').trim())
    .filter(Boolean)
    .slice(-TAIL_LINES)
    .map(line => clip(line, 200))
}

// Reads the end of a file; a failed read gives null
async function readTail($: EngineInterface, argv: string[]): Promise<string | null> {
  const run = await $.process.run(argv, { timeoutMs: 5000 }).catch(() => null)
  return run && run.exitCode === 0 ? run.stdout : null
}

// Reads the tail of each running shell's output. A Codex lane writes to its
// own log, so that is read instead, and its output file only when the log
// cannot be read. Runs in the background; a failed read leaves the last line
// in place.
async function refreshOutput($: EngineInterface) {
  if (isOutputLoading) return
  isOutputLoading = true
  try {
    for (const shell of await read($, shells)) {
      if (shell.status !== 'running') continue
      const log = shell.lane?.logFile ?? null
      const logText = log ? await readTail($, ['tail', '-n', LOG_TAIL_LINES, log]) : null
      const outputText = logText === null && shell.outputFile ? await readTail($, ['tail', '-c', OUTPUT_TAIL_BYTES, shell.outputFile]) : null
      const lines = logText !== null ? logLinesOf(logText).slice(-TAIL_LINES) : outputText !== null ? tailOf(outputText) : []
      const latest = logText !== null ? logLineOf(logText) : (lines[lines.length - 1] ?? null)
      if (!latest || (latest === shell.lastLine && lines.join('\n') === shell.tail.join('\n'))) continue
      await update($, shells, list => list.map(known => (known.id === shell.id ? { ...known, lastLine: latest, tail: lines } : known)))
    }
  } catch {
    // The next poll tries again
  } finally {
    isOutputLoading = false
  }
}

// The folder a changed file is summed under: its first two folders inside the
// working directory, or its own folder outside it. A file at the top stands alone.
function folderOf(path: string): string | null {
  const parts = path.split('/')
  if (parts.length === 1) return null
  if (path.startsWith('/')) return '…/' + parts[parts.length - 2] + '/'
  return parts.slice(0, Math.min(2, parts.length - 1)).join('/') + '/'
}

// Changed files summed by folder, most edited first; a folder with one changed
// file is named by that file
function fileGroupsOf(list: readonly { path: string; edits: number }[]) {
  const groups = new Map<string, { key: string; name: string; files: number; edits: number }>()
  for (const file of list) {
    const key = folderOf(file.path) ?? file.path
    const group = groups.get(key)
    if (group) groups.set(key, { key, name: key, files: group.files + 1, edits: group.edits + file.edits })
    else groups.set(key, { key, name: file.path, files: 1, edits: file.edits })
  }
  return [...groups.values()].sort((a, b) => b.edits - a.edits || a.name.localeCompare(b.name))
}

function formatCount(n: number): string {
  if (n < 1000) return String(n)
  const [value, unit] = n < 1_000_000 ? [n / 1000, 'k'] : [n / 1_000_000, 'M']
  return (value < 10 ? value.toFixed(1) : value.toFixed(0)).replace(/\.0$/, '') + unit
}

// How long ago something happened, in the largest fitting unit
function formatAge(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return seconds + 's'
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? minutes + 'm' : formatDuration(ms)
}

function formatReset(iso: string, now: number): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const isToday = at.toDateString() === new Date(now).toDateString()
  return isToday ? time : at.toLocaleDateString([], { weekday: 'short' }) + ' ' + time
}

function limitName(kind: string): string {
  if (kind === 'five_hour') return '5-hour'
  if (kind === 'seven_day') return '7-day'
  if (kind === 'spend_limit') return 'Spend'
  // A model limit, such as seven_day_opus, is named by its model so it fits the label column
  const name = kind.replace(/^(seven_day|five_hour)_/, '').replace(/_/g, ' ')
  return name.length < LABEL_WIDTH ? name : name.slice(0, LABEL_WIDTH - 2) + '…'
}

function levelColor(percent: number): 'error' | 'warning' | 'success' {
  if (percent > 80) return 'error'
  if (percent >= 50) return 'warning'
  return 'success'
}

function reviewName(decision: string): string {
  if (decision === 'APPROVED') return 'approved'
  if (decision === 'CHANGES_REQUESTED') return 'changes requested'
  if (decision === 'REVIEW_REQUIRED') return 'review required'
  return 'no review'
}

function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function plural(count: number, word: string, tail = ''): string | null {
  return count === 0 ? null : count + ' ' + word + (count === 1 ? '' : 's') + tail
}

// A prompt as the user typed it: tagged blocks Claude Code adds are dropped,
// and a slash command reads as `/name args`
function promptOf(raw: string): string {
  const text = unframe(raw)
  if (isContinuation(text)) return CONTINUED
  const command = /<command-name>([^<]*)<\/command-name>/.exec(text)
  if (command) {
    const args = /<command-args>([^<]*)<\/command-args>/.exec(text)
    return clip((command[1] ?? '') + (args?.[1] ? ' ' + args[1] : ''), MAX_PROMPT)
  }
  return clip(text.replace(/<([a-z-]+)>[\s\S]*?<\/\1>/g, ''), MAX_PROMPT)
}

// The bottom line of an answer: the first sentence of its first line of text
function outcomeOf(answer: string): string | null {
  const line = answer
    .split('\n')
    .map(part =>
      part
        .replace(/^\s*(#+|[-*>]|\d+\.)\s+/, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/\*\*|`/g, '')
        .trim(),
    )
    .find(Boolean)
  if (!line) return null
  const sentence = /^.+?[.!?](?=\s|$)/.exec(line)
  return clip(sentence ? sentence[0] : line, MAX_OUTCOME)
}

// What Claude is doing, in plain words, from the tool call it is making
function actionOf(e: ToolCallInput): string | null {
  switch (e.tool) {
    case 'Bash':
      return clip(e.description || firstLine(plainCommand(e.command)), 120)
    case 'Edit':
    case 'Write':
      return 'Editing ' + relativePath(e.file_path)
    case 'NotebookEdit':
      return 'Editing ' + relativePath(e.notebook_path)
    case 'Read':
      return 'Reading ' + relativePath(e.file_path)
    case 'WebFetch':
      return 'Reading ' + clip(e.url, 80)
    case 'WebSearch':
      return 'Searching the web for ' + clip(e.query, 60)
    case 'Agent':
      return 'Running a subagent: ' + clip(e.description, 80)
    case 'Skill':
      return 'Using the ' + e.skill + ' skill'
    case 'TaskCreate':
    case 'TaskUpdate':
    case 'TaskGet':
    case 'TaskList':
    case 'TodoWrite':
      return null
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(e.tool)
  return mcp ? 'Calling ' + mcp[2] + ' on ' + mcp[1] : 'Using ' + e.tool
}

// The first line of an approved plan, which is usually its title
function planTitleOf(text: string): string | null {
  const line = text
    .split('\n')
    .map(part => part.replace(/^\s*#+\s*/, '').trim())
    .find(Boolean)
  return line ? clip(line, 120) : null
}

function bumpLatest(list: readonly SessionPaneTurnRecord[], field: 'edits' | 'commands'): SessionPaneTurnRecord[] {
  const latest = list[list.length - 1]
  return latest ? [...list.slice(0, -1), { ...latest, [field]: latest[field] + 1 }] : [...list]
}

// Fills in the plain-words description of saved commands that lack one, from
// the transcript's record of each Bash call
async function loadDescriptions($: EngineInterface) {
  const saved = await read($, commands)
  if (!saved.some(entry => !entry.description)) return
  const described = new Map<string, string>()
  for (const row of await $.session.messages()) {
    for (const use of row.toolUses) {
      const text = use.tool === 'Bash' ? use.input.description : undefined
      if (typeof text === 'string' && text) described.set(use.tool_use_id, clip(text, 120))
    }
  }
  await update($, commands, list =>
    list.map(entry => (entry.description ? entry : { ...entry, description: described.get(entry.id) ?? null })),
  )
}

// Rebuilds the turn history from the transcript when the pane has none, as
// after a resume, so earlier turns still show
async function loadTimeline($: EngineInterface) {
  const kept = await read($, timeline)
  const needsIntent = (await read($, intent)) === null
  const needsRepair = kept[0]?.prompt.endsWith('…') ?? false
  const needsStart = (await read($, start)) === null
  if (kept.length > 0 && !needsIntent && !needsRepair && !needsStart) return
  const rows = await $.session.messages()
  // After a compaction the first request is gone from the transcript, and the
  // summary's own statement of the request stands in for it
  if (needsIntent) {
    const summary = rows.find(row => row.role === 'user' && isContinuation(row.text))
    const stated = summary ? intentOf(summary.text) : null
    if (stated) await update($, intent, () => stated)
  }
  // The starting request is kept once; the summary's statement outranks the
  // first request left after a compaction
  if (needsStart) {
    const summary = rows.find(row => row.role === 'user' && isContinuation(row.text))
    const first = startOf({
      intent: summary ? intentOf(summary.text) : null,
      prompts: rows.filter(row => row.role === 'user' && !row.toolResults?.length).map(row => ({ text: promptOf(row.text), at: null })),
    })
    if (first) await update($, start, () => first)
  }
  // A first prompt stored cut short is read again whole, since it can stand in
  // for the goal
  if (needsRepair) {
    const firstRow = rows.find(row => row.role === 'user' && !row.toolResults?.length && promptOf(row.text))
    const whole = firstRow ? promptOf(firstRow.text) : null
    if (whole) await update($, timeline, list => list.map((entry, i) => (i === 0 ? { ...entry, prompt: whole } : entry)))
  }
  if (kept.length > 0) return
  const entries: SessionPaneTurnRecord[] = []
  for (const row of rows) {
    const entry = entries[entries.length - 1]
    if (row.role === 'user') {
      if (row.toolResults?.length) continue
      const prompt = promptOf(row.text)
      if (!prompt) continue
      entries.push({
        id: 'transcript-' + entries.length,
        at: null,
        prompt,
        outcome: null,
        durationMs: null,
        edits: 0,
        commands: 0,
        isAborted: false,
      })
    } else if (entry) {
      entry.outcome = outcomeOf(row.text) ?? entry.outcome
      for (const use of row.toolUses) {
        if (EDIT_TOOLS.has(use.tool)) entry.edits += 1
        else if (use.tool === 'Bash') entry.commands += 1
      }
    }
  }
  if (entries.length === 0) return
  await update($, timeline, () => entries.slice(-MAX_TIMELINE))
  await update($, totals, counted => ({
    ...counted,
    turns: counted.turns + entries.length,
    edits: counted.edits + entries.reduce((sum, entry) => sum + entry.edits, 0),
    commands: counted.commands + entries.reduce((sum, entry) => sum + entry.commands, 0),
  }))
}

const WAIT_ORDER = { plan: 0, question: 1, permission: 2 }

// What the pane shows of the open waits: the one that matters most, and of
// two alike the one open longest
function topWait(): SessionPaneWait | null {
  let top: Wait | null = null
  for (const wait of waits.values()) {
    if (!top || WAIT_ORDER[wait.kind] < WAIT_ORDER[top.kind] || (wait.kind === top.kind && wait.since < top.since)) top = wait
  }
  return top ? { kind: top.kind, tool: top.tool, since: top.since } : null
}

async function syncWaiting($: EngineInterface) {
  const next = topWait()
  if (JSON.stringify(await read($, waiting)) !== JSON.stringify(next)) await update($, waiting, () => next)
}

async function openWait($: EngineInterface, key: string, kind: Wait['kind'], tool: string | null, agentId: string | undefined) {
  waits.set(key, { kind, tool, since: await $.clock.now(), agentId: agentId ?? null })
  await syncWaiting($)
}

async function closeWait($: EngineInterface, key: string, kind?: Wait['kind']) {
  const wait = waits.get(key)
  if (wait && (!kind || wait.kind === kind)) waits.delete(key)
  // An unknown key still syncs: after a reload the atom can hold a wait the registry lost
  await syncWaiting($)
}

// Drops the waits a turn, a stop or a new session leaves open
async function clearWaits($: EngineInterface, isMatch: (wait: Wait) => boolean = () => true) {
  for (const [key, wait] of waits) if (isMatch(wait)) waits.delete(key)
  await syncWaiting($)
}

// The person has seen the failed runners up to now
async function acknowledge($: EngineInterface, at: number) {
  await changeView($, shown => ({ ...shown, ackAt: at }))
}

// A change to the view starts from a record of the current shape, since a draw
// can come before the one-time upgrade of the state
function changeView($: EngineInterface, change: (shown: SessionPaneView) => SessionPaneView) {
  return update($, view, shown => change(completeView(shown, FIRST_VIEW)))
}

// A question or a plan to approve is the call itself: it waits while the
// call is open
async function whileWaiting<T>($: EngineInterface, e: ToolCallInput, kind: 'plan' | 'question', run: () => Promise<T>): Promise<T> {
  await openWait($, e.tool_use_id, kind, null, e.agentId)
  try {
    return await run()
  } finally {
    await closeWait($, e.tool_use_id, kind)
  }
}

// The pane's timers. They start one time for each load of the module.
let hasClocks = false
function startClocks($: EngineInterface) {
  if (hasClocks) return
  hasClocks = true
  $.clock.every(PR_POLL_MS, () => {
    if (isPaneOpen) void refreshPr($)
  })
  // Keeps the working and runner timers moving while the pane is open, and
  // shows a wait that lasts
  $.clock.every(TICK_MS, async () => {
    if (!isPaneOpen) return
    const isBusy =
      (await read($, turn)) !== null ||
      (await read($, waiting)) !== null ||
      (await read($, shells)).some(shell => shell.status === 'running') ||
      (await read($, agents)).some(agent => !ENDED_AGENTS.has(agent.status)) ||
      (await read($, liveTurns)).length > 0
    if (isBusy) $.ui.invalidate('ui.render')
  })
  // A subagent's progress is no event, and not each subagent starts with a
  // tool call the pane hears, so the list is read again while the pane is open
  $.clock.every(OUTPUT_POLL_MS, async () => {
    if (!isPaneOpen) return
    void refreshOutput($)
    void refreshAgents($)
    const now = await $.clock.now()
    if ((await read($, liveTurns)).some(live => now - live.at > LIVE_TURN_MS)) {
      await update($, liveTurns, list => list.filter(live => now - live.at <= LIVE_TURN_MS))
    }
  })
}

// A reload of the module can come with no new session.start. The first event
// after it then reads what session.start reads and starts the timers.
let isAwake = false
async function wake($: EngineInterface) {
  if (isAwake) return
  isAwake = true
  cwd = await $.session.cwd().catch(() => cwd)
  home = (await $.env.get('HOME').catch(() => undefined)) ?? null
  isPaneOpen = (await $.ui.panes().catch(() => [])).some(pane => pane.id === PANE)
  startClocks($)
}

export function register(on: On) {
  on('session.start', async ($, e, next) => {
    cwd = await $.session.cwd()
    home = (await $.env.get('HOME').catch(() => undefined)) ?? null
    await upgradeState($)
    await clearWaits($)
    isPaneOpen = (await $.ui.panes()).some(pane => pane.id === PANE)
    await loadUsage($)
    await loadTimeline($).catch(() => {})
    await loadDescriptions($).catch(() => {})
    await loadShells($).catch(() => {})
    if ((await read($, named)) === null) void nameGoal($)
    startClocks($)
    isAwake = true
    await $.command.register({ name: 'session-pane', description: 'Show or hide the session pane', immediate: true })
    return next(e)
  })

  on('classic.SessionStart', async ($, e, next) => {
    const named = e.session_title
    if (named) await update($, title, () => clip(named, MAX_PROMPT))
    // /clear, /resume and /branch reset $.state without a new session.start
    if (e.source === 'compact') {
      await loadTimeline($).catch(() => {})
      void nameGoal($)
    }
    if (e.source === 'resume') await update($, shells, () => [])
    if (e.source === 'clear' || e.source === 'resume' || e.source === 'fork') {
      await clearWaits($)
      // A goal named for the session before must not land in the new state
      goalStop?.abort()
      goalRun += 1
      await loadUsage($)
      await loadTimeline($).catch(() => {})
      if (e.source !== 'clear') void nameGoal($)
      if (isPaneOpen) void refreshPr($)
    }
    return next(e)
  })

  on('classic.UserPromptSubmit', async ($, e, next) => {
    const named = e.session_title
    if (named) await update($, title, () => clip(named, MAX_PROMPT))
    await acknowledge($, await $.clock.now())
    return next(e)
  })

  // Observes /goal as the user types it: a condition sets the goal, and
  // `clear` or one of its aliases removes it
  on('command.run', { command: 'goal' }, async ($, e, next) => {
    const condition = e.args.trim()
    if (GOAL_CLEAR_WORDS.has(condition.toLowerCase())) {
      await update($, goal, () => null)
    } else if (condition) {
      const setAt = await $.clock.now()
      await update($, goal, () => ({ condition: clip(condition, MAX_PROMPT), setAt, via: 'command' as const }))
    }
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    await update($, usage, () => usageOf(e))
    return next(e)
  })

  on('command.run', { command: 'session-pane' }, async $ => {
    await upgradeState($)
    if ((await $.ui.panes()).some(pane => pane.id === PANE)) {
      await $.ui.close({ id: PANE })
      isPaneOpen = false
      return {}
    }
    await $.ui.open({ id: PANE, title: 'Session', columns: PANE_COLUMNS })
    isPaneOpen = true
    void refreshPr($)
    void refreshAgents($)
    void refreshOutput($)
    return {}
  })

  on('ui.close', { id: PANE }, async ($, e, next) => {
    const result = await next(e)
    isPaneOpen = false
    return result
  })

  on('turn.start', async ($, e, next) => {
    await upgradeState($)
    // A subagent's turns are no request of the person, but they are work in flight
    if (e.agentId) {
      const id = e.agentId
      const at = await $.clock.now()
      // A workflow's agents all start with the same frame, so the task text names them
      const text = clip(unframe(e.text).split('\n').find(line => line.trim()) ?? 'Subagent', 120)
      await update($, liveTurns, list => [...list.filter(live => live.id !== id), { id, startedAt: at, at, text }])
      return next(e)
    }
    const at = await $.clock.now()
    const prompt = promptOf(e.text) || NO_PROMPT
    // A notice from the harness is no sign that the person saw the failures
    if (prompt !== NO_PROMPT && !isNotice(prompt)) await acknowledge($, at)
    await update($, turn, () => ({ startedAt: at }))
    await update($, action, () => null)
    await update($, note, () => null)
    await update($, totals, counted => ({ ...counted, turns: counted.turns + 1 }))
    const brief = isAsk(prompt) ? briefOf(prompt) : null
    if (brief) await update($, start, first => first ?? { text: brief, at })
    await update($, timeline, list =>
      [
        ...list,
        { id: e.turnId, at, prompt, outcome: null, durationMs: null, edits: 0, commands: 0, isAborted: false },
      ].slice(-MAX_TIMELINE),
    )
    // A short reply keeps the goal, so only a new request names it again
    if (brief) void nameGoal($)
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId && !seenAgents.has(e.agentId)) {
      seenAgents.add(e.agentId)
      void refreshAgents($)
    }
    if (e.agentId) {
      const id = e.agentId
      const at = await $.clock.now()
      await update($, liveTurns, list => list.map(live => (live.id === id ? { ...live, at } : live)))
    }
    const result = yield* next(e)
    const used = result.usage
    if (used) {
      const side = e.agentId ? 'subagents' : 'main'
      await update($, tokens, total => ({ ...total, [side]: addUsage(total[side], used) }))
    }
    // Text written before tool calls says what Claude is about to do; the
    // turn's final answer goes to the timeline instead
    const said = !e.agentId && result.toolUses.length > 0 ? noteOf(result.answer) : null
    if (said) await update($, note, () => said)
    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId) {
      const id = e.agentId
      await update($, liveTurns, list => list.filter(live => live.id !== id))
      await clearWaits($, wait => wait.agentId === e.agentId)
      void refreshAgents($)
      return next(e)
    }
    await clearWaits($, wait => wait.agentId === null)
    const used = e.usage
    const outcome = outcomeOf(e.answer)
    await loadDescriptions($).catch(() => {})
    await update($, timeline, list =>
      list.map(entry =>
        entry.id === e.turnId ? { ...entry, outcome, durationMs: e.durationMs, isAborted: e.isAborted } : entry,
      ),
    )
    await update($, turn, () => null)
    await update($, action, () => null)
    await update($, lastTurn, () => ({
      durationMs: e.durationMs,
      input: used ? used.input_tokens + used.cache_read_input_tokens + used.cache_creation_input_tokens : 0,
      output: used ? used.output_tokens : 0,
      isAborted: e.isAborted,
    }))
    return next(e)
  })

  // The main conversation's latest tool call, as the pane's "Now" line
  on('tool.call', async ($, e, next) => {
    await upgradeState($)
    const doing = e.agentId ? null : actionOf(e)
    if (doing) await update($, action, () => doing)
    try {
      return await next(e)
    } finally {
      // A call the person denied never reaches tool.run
      await closeWait($, 'permission:' + e.tool_use_id, 'permission')
    }
  })

  // A permission prompt the person must answer: the verdict is an ask, and no
  // tool.run follows until they allow it
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    const hasOwnDialog = e.tool === 'AskUserQuestion' || e.tool === 'ExitPlanMode'
    if (verdict.decision === 'ask' && e.approver === 'person' && e.tool_use_id && !hasOwnDialog) {
      await openWait($, 'permission:' + e.tool_use_id, 'permission', e.tool, e.agentId)
    }
    return verdict
  })

  on('tool.run', async ($, e, next) => {
    await closeWait($, 'permission:' + e.tool_use_id, 'permission')
    return next(e)
  })

  on('tool.call', { tool: 'AskUserQuestion' }, ($, e, next) => whileWaiting($, e, 'question', () => next(e)))

  on('classic.Elicitation', async ($, e, next) => {
    await openWait($, 'elicitation:' + (e.elicitation_id ?? e.mcp_server_name), 'question', null, undefined)
    return next(e)
  })

  on('classic.ElicitationResult', async ($, e, next) => {
    await closeWait($, 'elicitation:' + (e.elicitation_id ?? e.mcp_server_name), 'question')
    return next(e)
  })

  on('session.stop', async ($, e, next) => {
    await clearWaits($)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await clearWaits($)
    return next(e)
  })

  on('classic.SubagentStop', async ($, e, next) => {
    await refreshAgents($)
    await noteAgentStop($, e.agent_id, e.last_assistant_message)
    return next(e)
  })

  on('tool.call', { tool: ['Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny || result.isError) return result
    const path = relativePath(e.tool === 'NotebookEdit' ? e.notebook_path : e.file_path)
    await update($, files, list =>
      list.some(file => file.path === path)
        ? list.map(file => (file.path === path ? { path, edits: file.edits + 1 } : file))
        : [...list, { path, edits: 1 }],
    )
    await update($, timeline, list => bumpLatest(list, 'edits'))
    await update($, totals, counted => ({ ...counted, edits: counted.edits + 1 }))
    return result
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const id = e.tool_use_id
    // The list shows the command without its `cd <path> &&`; a copy button gets it whole
    const command = firstLine(e.command)
    const plain = firstLine(plainCommand(e.command))
    const description = e.description ? clip(e.description, 120) : null
    await update($, commands, list =>
      [...list, { id, command: plain, description, status: 'running' as const }].slice(-KEPT_COMMANDS),
    )
    const result = await next(e)
    const isFailed = Boolean(result.deny || result.isError)
    const record: unknown = result.result
    const taskId = !isFailed && isRecord(record) && typeof record.backgroundTaskId === 'string' ? record.backgroundTaskId : null
    const status = isFailed ? ('failed' as const) : taskId ? ('background' as const) : ('ok' as const)
    await update($, commands, list => list.map(entry => (entry.id === id ? { ...entry, status } : entry)))
    // A subagent's background shell reports to the subagent, so only the main
    // conversation's are followed
    if (taskId && !e.agentId) {
      await addShell(
        $,
        newShell(
          {
            id: taskId,
            kind: 'shell',
            label: description ?? plain,
            command,
            toolUseId: id,
            outputFile: OUTPUT_FILE.exec(result.text ?? '')?.[1] ?? null,
            startedAt: await $.clock.now(),
          },
          e.command,
        ),
      )
    }
    if (result.isError && !result.deny) {
      const at = await $.clock.now()
      await update($, lastFailure, () => ({ text: description ?? plain, at }))
    }
    if (!result.deny) {
      await update($, timeline, list => bumpLatest(list, 'commands'))
      await update($, totals, counted => ({
        ...counted,
        commands: counted.commands + 1,
        failed: counted.failed + (result.isError ? 1 : 0),
      }))
    }
    const created = isFailed ? null : createdPrOf(e.command, result.result, result.text)
    if (created) {
      await update($, createdPrs, list => (list.some(known => known.url === created.url) ? list : [...list, created]))
    }
    if (PUSH_OR_PR.test(e.command)) void refreshPr($)
    return result
  })

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const result = await next(e)
    void refreshAgents($)
    if (!result.deny) await update($, totals, counted => ({ ...counted, subagents: counted.subagents + 1 }))
    return result
  })

  on('tool.call', { tool: 'Monitor' }, async ($, e, next) => {
    const result = await next(e)
    const record: unknown = result.result
    if (result.deny || result.isError || e.agentId || !isRecord(record) || typeof record.taskId !== 'string') return result
    const command = e.command ? firstLine(e.command) : (e.ws?.url ?? null)
    await addShell(
      $,
      newShell(
        {
          id: record.taskId,
          kind: 'monitor',
          label: clip(e.description || command || 'Monitor', 120),
          command,
          toolUseId: e.tool_use_id,
          outputFile: OUTPUT_FILE.exec(result.text ?? '')?.[1] ?? null,
          startedAt: await $.clock.now(),
        },
        null,
      ),
    )
    return result
  })

  // A workflow runs in the background as one task. Its notification ends it,
  // as for a shell. The engine does not type the tool, so the fields are checked.
  on('tool.call', { tool: /^Workflow$/ }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny || result.isError || e.agentId) return result
    const record: unknown = result.result
    const fromRecord = isRecord(record) ? (record.taskId ?? record.task_id ?? record.backgroundTaskId) : null
    const id = typeof fromRecord === 'string' ? fromRecord : (/Task ID: (\S+)/.exec(result.text ?? '')?.[1] ?? null)
    if (!id) return result
    const input: unknown = e
    const script = isRecord(input) && typeof input.script === 'string' ? input.script : ''
    const named = isRecord(input) && typeof input.name === 'string' ? input.name : (/name:\s*['"]([^'"]+)['"]/.exec(script)?.[1] ?? null)
    const summary = /Summary: (.+)/.exec(result.text ?? '')?.[1] ?? null
    await addShell(
      $,
      newShell(
        {
          id,
          kind: 'workflow',
          label: clip(named ?? summary ?? 'Workflow', 120),
          command: summary ? clip(summary, 200) : null,
          toolUseId: e.tool_use_id ?? null,
          outputFile: OUTPUT_FILE.exec(result.text ?? '')?.[1] ?? null,
          startedAt: await $.clock.now(),
        },
        null,
      ),
    )
    return result
  })

  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    const result = await next(e)
    const id = e.task_id ?? e.shell_id
    if (id && !result.deny && !result.isError) await endShell($, id, 'killed', await $.clock.now())
    return result
  })

  // A background task's notification says how it ended
  on('prompt.submit', async ($, e, next) => {
    await upgradeState($)
    if (e.origin.kind === 'task-notification') {
      const at = await $.clock.now()
      for (const [id, ended] of endedTasksOf(e.text)) await endShell($, id, ended.status, at, ended.exitCode)
    }
    return next(e)
  })

  // At each turn's end the engine lists the background work still in flight:
  // a shell no longer on it has ended, and one the pane missed (started before
  // a reload) is added
  on('classic.Stop', async ($, e, next) => {
    const inFlight = e.background_tasks
    if (inFlight) {
      const at = await $.clock.now()
      const ids = new Set(inFlight.map(task => task.id))
      for (const shell of await read($, shells)) {
        if (shell.status === 'running' && !ids.has(shell.id)) await endShell($, shell.id, 'completed', at)
      }
      // Each task in flight that the pane does not follow yet becomes a runner.
      // A subagent in the engine's agent list is followed from there.
      if (inFlight.some(task => task.type === 'subagent')) await refreshAgents($)
      const known = new Set([...(await read($, shells)).map(shell => shell.id), ...(await read($, agents)).map(agent => agent.id)])
      for (const task of inFlight) {
        if (known.has(task.id) || ENDED_SHELLS.has(task.status)) continue
        const kind = task.type === 'monitor' || task.type === 'workflow' || task.type === 'subagent' ? task.type : 'shell'
        await addShell(
          $,
          newShell(
            {
              id: task.id,
              kind,
              label: clip(task.description || task.command || task.name || task.id, 120),
              command: task.command ? firstLine(task.command) : null,
              toolUseId: null,
              outputFile: null,
              startedAt: at,
            },
            task.type === 'shell' ? (task.command ?? null) : null,
          ),
        )
      }
    }
    return next(e)
  })

  // ProposeGoal is a tool of another plugin, so the matcher is a pattern and the
  // input is checked here
  on('tool.call', { tool: /^ProposeGoal$/ }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny || result.isError || !('condition' in e) || typeof e.condition !== 'string') return result
    const condition = clip(e.condition, MAX_PROMPT)
    const setAt = await $.clock.now()
    await update($, goal, () => ({ condition, setAt, via: 'tool' as const }))
    return result
  })

  on('tool.call', { tool: 'ExitPlanMode' }, async ($, e, next) => {
    const result = await whileWaiting($, e, 'plan', () => next(e))
    if (result.deny || result.isError) return result
    const record: unknown = result.result
    const approved = isRecord(record) && typeof record.plan === 'string' ? planTitleOf(record.plan) : null
    if (approved) {
      const at = await $.clock.now()
      await update($, plan, () => approved)
      await update($, planAt, () => at)
      void nameGoal($)
    }
    return result
  })

  on('tool.call', { tool: ['TaskCreate', 'TaskUpdate', 'TodoWrite'] }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny || result.isError) return result
    const record: unknown = result.result
    if (e.tool === 'TaskCreate') {
      const task = isRecord(record) && isRecord(record.task) ? record.task : null
      if (task) {
        const created = {
          id: String(task.id),
          subject: String(task.subject ?? e.subject),
          status: 'pending' as const,
          activeForm: e.activeForm ?? null,
        }
        await update($, tasks, list => [...list.filter(known => known.id !== created.id), created])
      }
    } else if (e.tool === 'TaskUpdate') {
      if (isRecord(record) && record.success === false) return result
      const { taskId, status, subject, activeForm } = e
      await update($, tasks, list =>
        status === 'deleted'
          ? list.filter(task => task.id !== taskId)
          : list.map(task =>
              task.id === taskId
                ? {
                    ...task,
                    subject: subject ?? task.subject,
                    status: status ?? task.status,
                    activeForm: activeForm ?? task.activeForm ?? null,
                  }
                : task,
            ),
      )
    } else if (!e.agentId) {
      // TodoWrite sends the whole list each time; a subagent's list is its own
      const todos = e.todos.map((todo, i) => ({
        id: String(i + 1),
        subject: todo.content,
        status: todo.status,
        activeForm: todo.activeForm,
      }))
      await update($, tasks, () => todos)
    }
    return result
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    const { Box, Text, Link, Button } = $.ui.resolve(e)
    const now = await $.clock.now()
    const width = e.props.bodyColumns

    const measured = await read($, usage)
    const counted = await read($, tokens)
    const current = await read($, turn)
    const last = await read($, lastTurn)
    const changed = await read($, files)
    const recent = await read($, commands)
    const keptAgents = (await read($, agents)).map(agent => completeAgent(agent, now))
    const branchPr = await read($, pr)
    const created = await read($, createdPrs)
    const taskList = await read($, tasks)
    const sessionTitle = await read($, title)
    const currentGoal = await read($, goal)
    const approvedPlan = await read($, plan)
    const approvedAt = await read($, planAt)
    const stated = await read($, intent)
    const namedGoal = await read($, named)
    const first = await read($, start)
    const doing = await read($, action)
    const said = await read($, note)
    const turns = await read($, timeline)
    const since = await read($, startedAt)
    const sums = { ...FIRST_TOTALS, ...(await read($, totals)) }
    const background = (await read($, shells)).map(completeShell)
    const chosen = completeView(await read($, view), FIRST_VIEW)
    const asked = await read($, waiting)
    const failure = await read($, lastFailure)
    const runners = runnersOf(keptAgents, background, await read($, liveTurns), now)
    const apart = activityOf(runners)
    // A permission prompt that an automatic classifier answers at once is no wait
    const wait = asked && (asked.kind !== 'permission' || now - asked.since >= PERMISSION_DELAY_MS) ? asked : null

    type Style = {
      color?: string
      dimColor?: boolean
      bold?: boolean
      wrap?: 'wrap' | 'truncate-end' | 'truncate-start'
      maxLines?: number
    }
    // One section: its header and the rows under it
    type Part = { name: SessionPaneSection; title: string; detail: RenderNode[]; body: RenderNode[] }
    const text = (value: string, style: Style = {}) => {
      // Leave unset styles out of the props instead of passing undefined
      const props = Object.fromEntries(Object.entries(style).filter(([, v]) => v !== undefined && v !== false))
      return Text({ wrap: 'truncate-end', ...props, children: [value] })
    }
    const dim = (value: string) => text(value, { dimColor: true })
    const wrapped = (value: string, style: Style = {}) => text(value, { ...style, wrap: 'wrap' })
    const row = (...children: RenderNode[]) => Box({ flexDirection: 'row', columnGap: 1, children })
    const spacer = () => Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, children: [] })
    // A cell of a row that keeps its width: its text never shrinks or truncates
    const fixed = (child: RenderNode) => Box({ flexShrink: 0, children: [child] })
    // The one cell of a row that gives way: a single line, cut with an ellipsis
    const growing = (child: RenderNode) => Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, height: 1, overflow: 'hidden', children: [child] })
    // The first part of a row at its start, the rest at its end
    const edges = (head: RenderNode, ...tail: RenderNode[]) =>
      Box({
        flexDirection: 'row',
        columnGap: 1,
        children: [Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, children: [head] }), ...tail.map(fixed)],
      })
    // The columns of a section's rows: the pane less the section's own indent
    const inner = width - SECTION_INDENT
    const label = (value: string, labelWidth: number) => text(value.padEnd(labelWidth), { dimColor: true })
    // A label column beside a value that wraps within the space left. A label
    // longer than the column gets a wider one, so it never touches the value.
    const field = (name: string, value: RenderNode, labelWidth = LABEL_WIDTH) =>
      Box({
        flexDirection: 'row',
        children: [
          Box({ width: labelWidth, flexShrink: 0, children: [label(name, labelWidth)] }),
          Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, children: [value] }),
        ],
      })
    // Pieces of one line, each with its own color, that wrap as one text, so a
    // separator never starts or ends a row by itself
    const line = (pieces: (RenderNode | null)[]) => {
      const kept = pieces.filter((piece): piece is RenderNode => piece !== null)
      return Text({ wrap: 'wrap', children: kept.flatMap((piece, i) => (i === 0 ? [piece] : [dim(' · '), piece])) })
    }
    const subhead = (name: string, ...detail: (RenderNode | null)[]) =>
      row(text(name, { bold: true }), ...(detail.some(Boolean) ? [line(detail)] : []))
    // A thin bar, its percent and what the figure counts
    const meter = (percent: number | null, detail: string) => {
      const barWidth = Math.max(6, Math.min(14, width - 36))
      const value = percent ?? 0
      const filled = Math.min(barWidth, Math.round((value / 100) * barWidth))
      const color = percent === null ? undefined : levelColor(value)
      return row(
        fixed(Box({ flexDirection: 'row', children: [text('━'.repeat(filled), { color }), dim('─'.repeat(barWidth - filled))] })),
        fixed(text(percent === null ? '—' : value + '%', { color, bold: true })),
        growing(dim(detail)),
      )
    }
    const fold = (name: SessionPaneSection) => () =>
      changeView($, shown => ({ ...shown, full: { ...shown.full, [name]: !shown.full[name] } }))

    // The rows at the top that need the person, with no title
    const alertRows = (): RenderNode[] => {
      const rows: RenderNode[] = []
      if (wait) {
        const what =
          wait.kind === 'plan' ? 'plan approval' : wait.kind === 'question' ? 'your answer' : 'permission' + (wait.tool ? ' · ' + wait.tool : '')
        // The one statement of the wait, with the time it has lasted
        rows.push(edges(text('▲ Claude waits for ' + what, { bold: true, color: 'warning' }), dim(formatDuration(now - wait.since))))
      }
      const failed = unacknowledged(runners, chosen.ackAt)
      const latest = failed[0]
      if (latest) {
        const ack = async () => acknowledge($, await $.clock.now())
        const button = (key: string, value: string) => Button({ key, plain: true, onPress: ack, children: [text(value, { color: 'error' })] })
        // The name shrinks first, so the exit code stays in sight
        const tail = ' failed' + (latest.exitCode === null ? '' : ' · exit ' + latest.exitCode)
        const row =
          failed.length === 1
            ? Box({
                flexDirection: 'row',
                children: [
                  Box({
                    flexShrink: 1,
                    minWidth: 0,
                    height: 1,
                    overflow: 'hidden',
                    children: [button('ack-failures', clip('✗ ' + latest.kind + ' ' + latest.name, Math.max(8, width - tail.length)))],
                  }),
                  fixed(button('ack-failures-tail', tail)),
                ],
              })
            : Box({
                height: 1,
                overflow: 'hidden',
                children: [button('ack-failures', clip('✗ ' + failed.length + ' runners failed · ' + latest.name, width))],
              })
        rows.push(row)
      }
      if (branchPr.kind === 'pr' && branchPr.state === 'OPEN') {
        const problems = [
          branchPr.checks === 'fail' ? 'checks failed' : null,
          branchPr.reviewDecision === 'CHANGES_REQUESTED' ? 'changes requested' : null,
        ].filter(Boolean)
        if (problems.length > 0) {
          rows.push(Link({ href: branchPr.url, children: [wrapped('✗ PR #' + branchPr.number + ' ' + problems.join(' · '), { color: 'error' })] }))
        }
      }
      return rows
    }

    const sessionPart = (): Part => {
      const isFull = chosen.full.session
      const body: RenderNode[] = []
      const focus = taskList.find(task => task.status === 'in_progress')
      const focusText = focus ? (focus.activeForm ?? focus.subject) : null
      if (wait) {
        // The alert at the top states the wait. Its action and note are stale, so
        // only work apart from the conversation shows here.
        if (apart.count > 0) body.push(field('Now', dim(apart.summary)))
      } else if (current) {
        const elsewhere = apart.count > 0 ? [dim('+' + apart.count + ' background')] : []
        body.push(field('Now', edges(text('● Working', { bold: true, color: 'warning' }), ...elsewhere, dim(formatDuration(now - current.startedAt)))))
      } else if (apart.count > 0) {
        // Work goes on apart from the conversation, so the session is not idle.
        // Monitors alone only watch.
        const state = apart.isWatchOnly ? text('◌ Watching', { bold: true }) : text('◐ Background', { bold: true, color: 'warning' })
        body.push(field('Now', edges(state, ...(apart.since === null ? [] : [dim(formatDuration(now - apart.since))]))))
        body.push(field('', dim(apart.summary)))
      } else {
        body.push(field('Now', dim('○ Idle')))
      }
      if (wait) {
        // Nothing of the turn shows while it waits for the person
      } else if (current && isFull) {
        if (focusText) body.push(field('', wrapped(focusText)))
        if (said) body.push(field('', wrapped(said)))
        body.push(field('', wrapped(doing ?? 'Thinking', { dimColor: true })))
      } else if (current) {
        const headline = focusText ?? said
        if (headline) body.push(field('', text(headline)))
        body.push(field('', dim(doing ?? 'Thinking')))
      } else if (last) {
        const lastText = 'Last turn ' + formatDuration(last.durationMs) + ' · ' + formatCount(last.input) + ' in · ' + formatCount(last.output) + ' out'
        body.push(field('', line([dim(lastText), last.isAborted ? text('interrupted', { color: 'error' }) : null])))
      }
      // The goal follows the session: the /goal condition while one is set, else
      // the goal the small model named, else the rules in goal.ts. The request
      // the session started from shows under it once there is more than one.
      const aim =
        (currentGoal ? null : namedGoal) ??
        goalOf({
          goal: currentGoal?.condition,
          plan: approvedPlan ? { text: approvedPlan, at: approvedAt } : null,
          intent: stated,
          prompts: turns.map(entry => ({ text: entry.prompt, at: entry.at })),
          title: sessionTitle,
        })
      const hasMoved = currentGoal !== null || stated !== null || turns.filter(entry => isAsk(entry.prompt)).length > 1
      if (aim) body.push(field('Goal', wrapped(aim.text, { bold: true, ...(isFull ? {} : { maxLines: 2 }) })))
      if (isFull && aim && first && hasMoved && first.text !== aim.text) {
        body.push(field('Initial', wrapped(clip(first.text, START_CHARS), { dimColor: true })))
      }
      return { name: 'session', title: 'Session', detail: since === null ? [] : [dim(formatDuration(now - since))], body }
    }

    const usagePart = (): Part => {
      const isFull = chosen.full.usage
      const body: RenderNode[] = []
      if (!measured) {
        body.push(dim('No reading yet. It updates after each turn.'))
      } else {
        const { context } = measured
        const tokensText = (context.tokens === null ? '—' : formatCount(context.tokens)) + ' / ' + formatCount(context.window)
        body.push(field('Context', meter(context.percent, tokensText)))
        // The compact form keeps the plan limit closest to its end
        const worst = measured.rateLimits.reduce<(typeof measured.rateLimits)[number] | null>(
          (top, limit) => (top === null || limit.percentUsed > top.percentUsed ? limit : top),
          null,
        )
        for (const limit of isFull ? measured.rateLimits : worst ? [worst] : []) {
          body.push(field(limitName(limit.kind), meter(limit.percentUsed, limit.resetsAt ? formatReset(limit.resetsAt, now) : '')))
        }
      }
      if (isFull) {
        const tokenLine = (side: SessionPaneTokens) =>
          line([
            dim(formatCount(side.input) + ' in'),
            dim(formatCount(side.output) + ' out'),
            dim('cache ' + formatCount(side.cacheRead) + ' r / ' + formatCount(side.cacheWrite) + ' w'),
          ])
        // Each side gets a row once it has spent any tokens
        const hasSpent = (side: SessionPaneTokens) => Object.values(side).some(n => n > 0)
        if (hasSpent(counted.main)) body.push(field('Tokens', tokenLine(counted.main)))
        if (hasSpent(counted.subagents)) body.push(field('Agents', tokenLine(counted.subagents)))
      }
      const cost = measured?.costUsd == null ? [] : [dim('$' + measured.costUsd.toFixed(2))]
      return { name: 'usage', title: 'Usage', detail: cost, body }
    }

    const fleetPart = (): Part | null => {
      if (runners.length === 0) return null
      const isFull = chosen.full.fleet
      const arranged = arrangeRunners(runners, { isFull, ackAt: chosen.ackAt })
      const failedCount = Math.max(arranged.failed, sums.runnersFailed)
      const endedCount = Math.max(arranged.known, sums.runnersDone + sums.runnersFailed)
      const detail =
        arranged.running > 0 || failedCount > 0
          ? [dim(arranged.running + ' running'), ...(failedCount > 0 ? [text(' · ' + failedCount + ' failed', { color: 'error' })] : [])]
          : [dim(endedCount + ' finished')]
      const body = arranged.listed.flatMap(runner => runnerRows(runner))
      // The finished runners fold into one row that a press opens in place. The
      // failed ones nobody acknowledged are above it already.
      const finished = endedCount - arranged.listed.filter(runner => runner.state !== 'running' && runner.state !== 'pending').length
      const spent = keptAgents.reduce((sum, agent) => sum + (agent.costUsd ?? 0), 0)
      if (finished > 0) {
        body.push(
          row(
            fixed(text('✓', { color: 'success' })),
            Button({
              key: 'fold-finished',
              plain: true,
              onPress: fold('fleet'),
              children: [text(finished + ' finished' + (spent > 0 ? ' · $' + spent.toFixed(2) : ''), { dimColor: true })],
            }),
          ),
        )
      }
      body.push(...arranged.finished.flatMap(runner => runnerRows(runner)))
      return { name: 'fleet', title: 'Fleet', detail, body }
    }

    // One runner: its mark, kind, name and numbers, then its progress or last
    // line, and its detail when the person opened it
    const runnerRows = (runner: Runner): RenderNode[] => {
      const marks = {
        running: ['●', 'warning'],
        pending: ['◌', undefined],
        failed: ['✗', 'error'],
        killed: ['■', undefined],
        completed: ['✓', 'success'],
      } as const
      const [mark, color] = marks[runner.state]
      const isEnded = runner.state !== 'running' && runner.state !== 'pending'
      const exit = runner.state === 'failed' && runner.exitCode !== null ? 'exit ' + runner.exitCode : null
      const metric =
        runner.kind === 'agent' ? (runner.state === 'pending' ? runner.status : runner.tokens > 0 ? formatCount(runner.tokens) : null) : exit
      const elapsed = runner.startedAt === null ? null : formatDuration((runner.endedAt ?? now) - runner.startedAt)
      // One line each: the mark, kind and numbers keep their width, and only the
      // name is cut. Its width is worked out here as well, since a Button may
      // wrap its text where a Text would truncate it.
      const right = [metric, elapsed].filter((cell): cell is string => cell !== null)
      const nameColumns = Math.max(4, inner - (MARK_WIDTH + KIND_WIDTH + 2) - right.reduce((sum, cell) => sum + 1 + cell.length, 0))
      const rows: RenderNode[] = [
        row(
          Box({ width: MARK_WIDTH, flexShrink: 0, children: [text(mark, { color, dimColor: color === undefined })] }),
          Box({ width: KIND_WIDTH, flexShrink: 0, children: [dim(runner.kind.padEnd(KIND_WIDTH))] }),
          growing(
            Button({
              key: 'runner-' + runner.id,
              plain: true,
              onPress: () => changeView($, shown => ({ ...shown, openRunner: shown.openRunner === runner.id ? null : runner.id })),
              children: [text(clip(runner.name, nameColumns), { dimColor: isEnded })],
            }),
          ),
          ...(metric ? [fixed(text(metric, { color: exit ? 'error' : undefined, dimColor: !exit }))] : []),
          ...(elapsed ? [fixed(dim(elapsed))] : []),
        ),
      ]
      // The note under a runner is one line too
      if (runner.note) {
        rows.push(Box({ paddingLeft: RUNNER_INDENT, height: 1, overflow: 'hidden', children: [dim(clip(runner.note, Math.max(4, inner - RUNNER_INDENT)))] }))
      }
      if (chosen.openRunner === runner.id) rows.push(runnerDetail(runner))
      return rows
    }

    // What the person opens a runner for: the whole task or command, where and
    // with what it runs, what it wrote, and buttons to copy the command and path
    const runnerDetail = (runner: Runner): RenderNode => {
      const agent = runner.kind === 'agent' ? keptAgents.find(known => known.id === runner.id) : undefined
      const shell = runner.kind === 'agent' ? undefined : background.find(known => known.id === runner.id)
      const item = (name: string, value: RenderNode) =>
        Box({
          flexDirection: 'row',
          columnGap: 1,
          children: [Box({ width: DETAIL_LABEL, flexShrink: 0, children: [dim(name.padEnd(DETAIL_LABEL))] }), Box({ flexGrow: 1, flexShrink: 1, children: [value] })],
        })
      const rows: RenderNode[] = []
      const buttons: RenderNode[] = []
      if (agent) {
        rows.push(item('Task', wrapped(agent.description, { maxLines: 4 })))
        rows.push(item('Type', text([agent.type, agent.model].filter(Boolean).join(' · '))))
        if (agent.cwd) rows.push(item('Dir', text(agent.cwd, { wrap: 'truncate-start' })))
        const spend = [agent.tokens > 0 ? formatCount(agent.tokens) + ' tokens' : null, agent.costUsd === null ? null : '$' + agent.costUsd.toFixed(2)].filter(Boolean)
        if (spend.length > 0) rows.push(item('Spend', text(spend.join(' · '))))
      }
      if (shell) {
        const lane = shell.lane
        rows.push(item('Cmd', wrapped(shell.command ?? shell.label, { maxLines: 4 })))
        const model = lane ? [lane.model, lane.effort].filter(Boolean).join(' · ') : ''
        if (model) rows.push(item('Model', text(model)))
        if (lane?.runDir) rows.push(item('Run', text(lane.runDir, { wrap: 'truncate-start' })))
        shell.tail.forEach((out, i) => rows.push(item(i === 0 ? 'Output' : '', text(out))))
        const command = shell.command
        if (command) {
          buttons.push(
            Button({
              key: 'copy-command-' + runner.id,
              plain: true,
              dimColor: true,
              label: 'copy command',
              onPress: press => $.ui.copy({ text: command, surface: press.surface }),
            }),
          )
        }
        const path = lane?.logFile ?? shell.outputFile
        if (path) {
          buttons.push(
            Button({
              key: 'copy-output-' + runner.id,
              plain: true,
              dimColor: true,
              label: 'copy output path',
              onPress: press => $.ui.copy({ text: path, surface: press.surface }),
            }),
          )
        }
      }
      if (buttons.length > 0) rows.push(Box({ flexDirection: 'row', columnGap: 2, children: buttons }))
      return Box({ flexDirection: 'column', paddingLeft: RUNNER_INDENT, children: rows })
    }

    const tasksPart = (): Part | null => {
      if (taskList.length === 0) return null
      const isFull = chosen.full.tasks
      const done = taskList.filter(task => task.status === 'completed').length
      const taskRow = (task: (typeof taskList)[number]) => {
        const isDone = task.status === 'completed'
        const isActive = task.status === 'in_progress'
        return row(
          text(isDone ? '✓' : isActive ? '◐' : '○', { color: isDone ? 'success' : isActive ? 'warning' : undefined, dimColor: !isDone && !isActive }),
          wrapped(task.subject, { dimColor: isDone, bold: isActive }),
        )
      }
      const body: RenderNode[] = []
      if (!isFull) {
        const shown = taskList.find(task => task.status === 'in_progress') ?? taskList.find(task => task.status === 'pending')
        body.push(shown ? taskRow(shown) : row(text('✓', { color: 'success' }), dim(plural(done, 'task', ' done') ?? '')))
      } else {
        // A long list folds its finished tasks into one row
        const isFolded = taskList.length > MAX_TASKS && done > 0
        if (isFolded) body.push(row(text('✓', { color: 'success' }), dim(plural(done, 'task', ' done') ?? '')))
        for (const task of taskList) if (!(isFolded && task.status === 'completed')) body.push(taskRow(task))
      }
      return { name: 'tasks', title: 'Tasks', detail: [dim(done + '/' + taskList.length)], body }
    }

    const prsPart = (): Part | null => {
      const isFull = chosen.full.prs
      const body: RenderNode[] = []
      const branchUrl = branchPr.kind === 'pr' ? branchPr.url : null
      const branchRows: RenderNode[] = []
      if (branchPr.kind === 'pr') {
        const stateColor = { OPEN: 'success', MERGED: 'merged', CLOSED: 'error' }[branchPr.state]
        const review = reviewName(branchPr.reviewDecision)
        const reviewColor = { approved: 'success', 'changes requested': 'error', 'review required': 'warning' }[review]
        const checksColor = { pass: 'success', fail: 'error', pending: 'warning', none: undefined }[branchPr.checks]
        branchRows.push(Link({ href: branchPr.url, label: '#' + branchPr.number + ' ' + branchPr.title }))
        if (isFull) {
          branchRows.push(
            line([
              text(branchPr.state.toLowerCase(), { color: stateColor, bold: true }),
              branchPr.isDraft ? text('draft', { color: 'inactive' }) : null,
              text(review, { color: reviewColor, dimColor: !reviewColor }),
              text('checks: ' + branchPr.checks, { color: checksColor }),
            ]),
          )
        }
      }
      // The branch PR is often one Claude opened, so it is not listed twice. The
      // latest ones fill what is left of the PR limit.
      const opened = created.filter(made => made.url !== branchUrl)
      const room = Math.max(0, MAX_PRS - (branchUrl ? 1 : 0))
      const shownPrs = room > 0 ? opened.slice(-room) : []
      const openedRows: RenderNode[] = []
      if (shownPrs.length > 0) {
        // PRs in more than one repository are named with their repository, and
        // with its owner too when two repositories share a name
        const repos = new Set([branchUrl, ...shownPrs.map(made => made.url)].flatMap(url => (url ? [repoOf(url)] : [])))
        const names = new Set([...repos].map(repo => repo.split('/').pop()))
        const prLabel = (made: { number: number; url: string }) => {
          const repo = repoOf(made.url)
          const name = names.size < repos.size ? repo : (repo.split('/').pop() ?? repo)
          return (repos.size > 1 ? name : '') + '#' + made.number
        }
        const hidden = opened.length - shownPrs.length
        openedRows.push(
          field(
            'Opened',
            Box({
              flexDirection: 'row',
              flexWrap: 'wrap',
              columnGap: 1,
              children: [
                ...(hidden > 0 ? [dim('+' + hidden + ' earlier')] : []),
                ...shownPrs.map(made => Link({ href: made.url, label: prLabel(made) })),
              ],
            }),
          ),
        )
      }
      if (isFull) body.push(...branchRows, ...openedRows)
      else body.push(...(branchRows.length > 0 ? branchRows.slice(0, 1) : openedRows))
      return body.length > 0 ? { name: 'prs', title: 'PRs', detail: [], body } : null
    }

    const activityPart = (): Part | null => {
      const isFull = chosen.full.activity
      const repoFiles = changed.filter(file => isRepoFile(file.path))
      const edits = repoFiles.reduce((sum, file) => sum + file.edits, 0)
      const body: RenderNode[] = []
      // A summary by folder, most edited first, so a long session stays short
      const groups = fileGroupsOf(repoFiles)
      if (repoFiles.length > 0 && !isFull) {
        const folders = groups.slice(0, 2).map(group => group.key).join(' ')
        const others = groups.length > 2 ? ' +' + (groups.length - 2) : ''
        body.push(field('Files', dim([plural(repoFiles.length, 'file'), plural(edits, 'edit'), folders + others].join(' · '))))
      }
      if (repoFiles.length > 0 && isFull) {
        body.push(subhead('Files changed', dim(plural(repoFiles.length, 'file') + ' · ' + plural(edits, 'edit'))))
        // A "+1 more" row would take the row of the one group it hides
        const shownGroups = groups.length === MAX_FILE_GROUPS + 1 ? groups.length : MAX_FILE_GROUPS
        for (const group of groups.slice(0, shownGroups)) {
          body.push(
            row(
              growing(text('  ' + group.name, { wrap: 'truncate-start' })),
              ...(group.files > 1 ? [fixed(dim(plural(group.files, 'file') ?? ''))] : []),
              fixed(dim('×' + group.edits)),
            ),
          )
        }
        if (groups.length > shownGroups) {
          const rest = groups.slice(shownGroups)
          const restFiles = rest.reduce((sum, group) => sum + group.files, 0)
          body.push(dim('  +' + plural(restFiles, 'more file', ' in ') + plural(rest.length, 'other place')))
        }
        const outside = changed.length - repoFiles.length
        if (outside > 0) body.push(dim('  +' + plural(outside, 'file', ' outside the repository')))
      }
      if (!isFull && sums.commands > 0) {
        body.push(field('Commands', line([dim(sums.commands + ' run'), sums.failed > 0 ? text(sums.failed + ' failed', { color: 'error' }) : null])))
        if (failure) {
          const age = ' · ' + formatAge(now - failure.at) + ' ago'
          body.push(
            field(
              '',
              Box({
                flexDirection: 'row',
                children: [
                  fixed(text('✗ ', { color: 'error' })),
                  growing(text(clip(failure.text, Math.max(4, inner - LABEL_WIDTH - 2 - age.length)))),
                  fixed(dim(age)),
                ],
              }),
            ),
          )
        }
      }
      if (isFull) {
        // A command still running in the background shows under Fleet instead,
        // unless a subagent ran it, since the pane does not follow those
        const followed = new Set(background.map(shell => shell.toolUseId))
        const shownCommands = recent.filter(entry => entry.status !== 'background' || !followed.has(entry.id)).slice(-MAX_COMMANDS)
        if (shownCommands.length > 0) {
          body.push(
            subhead(
              'Recent commands',
              sums.commands > 0 ? dim(sums.commands + ' run') : null,
              sums.failed > 0 ? text(sums.failed + ' failed', { color: 'error' }) : null,
            ),
          )
        }
        for (const entry of [...shownCommands].reverse()) {
          const mark = { ok: '✓', failed: '✗', background: '◐', running: '…' }[entry.status]
          const color = { ok: 'success', failed: 'error', background: 'warning', running: undefined }[entry.status]
          body.push(row(text('  ' + mark, { color, dimColor: color === undefined }), text(entry.description ?? firstLine(plainCommand(entry.command)), { dimColor: entry.status === 'running' })))
        }
      }
      return body.length > 0 ? { name: 'activity', title: 'Activity', detail: [], body } : null
    }

    const timelinePart = (): Part | null => {
      // Notices of the harness are left out, and turns with no prompt merge
      const rows = timelineRows(turns)
      const latest = rows[rows.length - 1]
      if (!latest) return null
      const isFull = chosen.full.timeline
      const detail = [dim(plural(rows.reduce((sum, known) => sum + known.count, 0), 'turn') ?? '')]
      // A turn the pane did not see start has no time of its own, so its time is its neighbor's
      const clock = (known: (typeof rows)[number]) => (known.at === null ? '' : (known.isApproximate ? '~' : '') + formatClock(known.at))
      const promptOf = (known: (typeof rows)[number]) =>
        (isContinuation(known.entry.prompt) ? CONTINUED : clip(known.entry.prompt, TIMELINE_PROMPT)) + (known.count > 1 ? ' ×' + known.count : '')
      // The clock column holds the longest time and one space more
      const labelWidth = Math.max(LABEL_WIDTH, ...rows.map(known => clock(known).length + 1))
      if (!isFull) return { name: 'timeline', title: 'Timeline', detail, body: [field(clock(latest), text(promptOf(latest)), labelWidth)] }
      const body: RenderNode[] = []
      for (const known of rows.slice(-TIMELINE_ENTRIES).reverse()) {
        const entry = known.entry
        const isRunning = entry === turns[turns.length - 1] && current !== null && entry.outcome === null
        const outcome = entry.outcome ?? (isRunning ? 'Working…' : 'No written answer')
        const arrowColor = isRunning ? 'warning' : entry.isAborted ? 'error' : entry.outcome ? 'success' : undefined
        const facts = [
          known.durationMs === null ? null : formatDuration(known.durationMs),
          plural(known.edits, 'edit'),
          plural(known.commands, 'command'),
        ].filter(Boolean)
        body.push(
          Box({
            flexDirection: 'column',
            children: [
              field(clock(known), wrapped(promptOf(known), { bold: true }), labelWidth),
              field(
                '',
                Box({
                  flexDirection: 'row',
                  columnGap: 1,
                  children: [
                    text('→', { color: arrowColor, dimColor: !arrowColor }),
                    Box({
                      flexGrow: 1,
                      flexShrink: 1,
                      children: [wrapped(outcome, { color: isRunning ? 'warning' : undefined, dimColor: !entry.outcome && !isRunning })],
                    }),
                  ],
                }),
                labelWidth,
              ),
              ...(facts.length > 0 || entry.isAborted
                ? [
                    field(
                      '',
                      line([
                        facts.length > 0 ? dim(facts.join(' · ')) : null,
                        entry.isAborted ? text('interrupted', { color: 'error' }) : null,
                      ]),
                      labelWidth,
                    ),
                  ]
                : []),
            ],
          }),
        )
      }
      return { name: 'timeline', title: 'Timeline', detail, body }
    }

    // Sections with nothing to show are left out. What needs the person comes
    // first, then the live ones, so a short pane still shows them.
    const alerts = alertRows()
    const parts = [sessionPart(), usagePart(), fleetPart(), tasksPart(), prsPart(), activityPart(), timelinePart()].filter(
      (part): part is Part => part !== null,
    )
    const hasCompact = parts.some(part => !chosen.full[part.name])
    const names = parts.map(part => part.name)
    const foldAll = () =>
      changeView($, shown => {
        const isFull = names.some(name => !shown.full[name])
        return { ...shown, full: Object.fromEntries(SECTIONS.map(name => [name, isFull])) as SessionPaneView['full'] }
      })
    return Box({
      flexDirection: 'column',
      children: [
        ...alerts,
        ...parts.map((part, i) =>
          Box({
            flexDirection: 'column',
            marginTop: i > 0 || alerts.length > 0 ? 1 : 0,
            children: [
              Box({
                flexDirection: 'row',
                columnGap: 1,
                children: [
                  Button({
                    key: 'fold-' + part.name,
                    plain: true,
                    onPress: fold(part.name),
                    children: [text((chosen.full[part.name] ? '▾ ' : '▸ ') + part.title, { bold: true })],
                  }),
                  spacer(),
                  Box({ flexDirection: 'row', flexShrink: 0, children: part.detail }),
                ],
              }),
              Box({ flexDirection: 'column', paddingLeft: SECTION_INDENT, children: part.body }),
            ],
          }),
        ),
        Box({
          marginTop: 1,
          children: [
            Button({ key: 'fold-all', plain: true, dimColor: true, hotkey: 'e', label: hasCompact ? 'expand all' : 'fold all', onPress: foldAll }),
          ],
        }),
      ],
    })
  })
}
