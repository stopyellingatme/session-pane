// Pure functions for the pane's Fleet and Activity sections: Codex lane
// recognition, lane log reading, the repository file filter, and the order of
// the runners. They hold no state, so tests can run them on their own.

import type { SessionPaneAgent, SessionPaneLane, SessionPaneLiveTurn, SessionPaneShell, SessionPaneTurnRecord, SessionPaneView } from 'claude-code'
import { NO_PROMPT, isNotice, unframe } from './goal'

const SCRIPT = 'dispatch-codex.sh'
const WRAPPERS = new Set(['nice', 'nohup', 'env', 'time', 'exec', 'command', 'sudo', 'bash', 'zsh', 'sh'])
const SHELLS = new Set(['bash', 'zsh', 'sh'])
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const ORCH_DISPATCH = /\borch\.sh\s+dispatch\s+(\S+)/
const MAX_NESTING = 3
const ENDED = new Set(['completed', 'failed', 'killed'])
const MAX_ENDED_AGENTS = 20
const MAX_FAILED_SHOWN = 3
const MAX_FINISHED_SHOWN = 8
// Colors and escape sequences a command writes to its terminal
const ANSI = /\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b\][^\u0007]*\u0007/g

// Collapses whitespace and cuts long text to a few lines of the pane
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1).trimEnd() + '…' : flat
}

// A length of time in its two largest units, in six characters or fewer up to
// a day: `45s`, `5m 2s`, `3h 10m`, `1d 23h`
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return seconds + 's'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return minutes + 'm ' + (seconds % 60) + 's'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + 'h ' + (minutes % 60) + 'm'
  return Math.floor(hours / 24) + 'd ' + (hours % 24) + 'h'
}

const CD_PREFIX = /^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;|\n)\s*/
const EXIT_PHRASE = /\bexit(?:ed)?(?:\s+with)?\s+(?:status|code)\s*[:=]?\s*(\d+)/i
const EXIT_ONLY = /^[[(]?\s*(?:process\s+)?exit(?:ed)?(?:\s+with)?\s+(?:status|code)\s*[:=]?\s*\d+\s*[\])]?\.?$/i

// A command without the `cd <path> &&` that Claude puts in front of it. A
// command that holds nothing else stays whole.
export function plainCommand(command: string): string {
  let rest = command
  for (let i = 0; i < 4; i++) {
    const next = rest.replace(CD_PREFIX, '')
    if (next === rest) break
    rest = next
  }
  return rest.trim() ? rest.trim() : command.trim()
}

// The exit code that a text names, as in `failed with exit code 2` or
// `[exited with code 144]`
export function exitCodeOf(text: string): number | null {
  const code = EXIT_PHRASE.exec(text)?.[1]
  return code === undefined ? null : Number(code)
}

// The part of a failed runner's last lines that the pane shows: the exit code
// they name, and the last line that says more than the exit code
export function failureOf(lines: readonly string[]): { exitCode: number | null; note: string | null } {
  const exitCode = [...lines].reverse().map(exitCodeOf).find(code => code !== null) ?? null
  const note = [...lines].reverse().find(line => line.trim() && !EXIT_ONLY.test(line.trim())) ?? null
  return { exitCode, note }
}

// The end time of a record. It is set once, when the record ends, except that a
// record corrected from finished to failed takes the time of the correction,
// so the failure counts as new for the alert.
export function endTime(before: { status: string; endedAt: number | null } | undefined, status: string, now: number): number | null {
  if (!ENDED.has(status)) return null
  const isKept = before !== undefined && ENDED.has(before.status) && (status !== 'failed' || before.status === 'failed')
  return isKept ? (before.endedAt ?? now) : now
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

// Splits a command into simple commands, each a list of words with the quotes
// removed. An operator, a redirection or a new line ends a simple command.
function wordsOf(command: string): string[][] {
  const commands: string[][] = []
  let words: string[] = []
  let word = ''
  let hasWord = false
  let quote: '"' | "'" | null = null
  const endWord = () => {
    if (hasWord) words.push(word)
    word = ''
    hasWord = false
  }
  const endCommand = () => {
    endWord()
    if (words.length > 0) commands.push(words)
    words = []
  }
  for (let i = 0; i < command.length; i++) {
    const char = command[i] ?? ''
    const following = command[i + 1] ?? ''
    if (quote === "'") {
      if (char === "'") quote = null
      else word += char
    } else if (quote === '"') {
      if (char === '"') quote = null
      else if (char === '\\' && '"\\`'.includes(following) && following) word += command[++i]
      else word += char
    } else if (char === "'" || char === '"') {
      quote = char
      hasWord = true
    } else if (char === '\\') {
      // A backslash before a new line joins the lines
      if (following === '\n') i++
      else if (following) {
        word += command[++i]
        hasWord = true
      }
    } else if (char === ' ' || char === '\t') {
      endWord()
    } else if ('\n;&|<>'.includes(char)) {
      endCommand()
    } else {
      word += char
      hasWord = true
    }
  }
  endCommand()
  return commands
}

// Expands `~`, `$HOME` and `${HOME}`. A word that still holds a variable or a
// command substitution cannot be read from the text, so it gives null.
function expand(word: string, home: string | null): string | null {
  const expanded = home
    ? word.replace(/^~(?=\/|$)/, home).replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home)
    : word
  return /[$`]|^~/.test(expanded) ? null : expanded
}

// An absolute path with `.` and `..` folded away; a relative path starts from
// `dir`, and has no answer when `dir` is unknown
function resolvePath(path: string, dir: string): string | null {
  const full = path.startsWith('/') ? path : dir ? dir + '/' + path : null
  if (full === null) return null
  const parts: string[] = []
  for (const part of full.split('/')) {
    if (part === '..') parts.pop()
    else if (part !== '' && part !== '.') parts.push(part)
  }
  return '/' + parts.join('/')
}

// A word that may stand in front of the script: a variable assignment, a
// wrapper command or one of its flags and numbers
function isWrapperWord(word: string): boolean {
  return ASSIGNMENT.test(word) || word.startsWith('-') || /^\d+$/.test(word) || WRAPPERS.has(basename(word))
}

function laneOfWords(args: string[], dir: string, home: string | null): SessionPaneLane | null {
  const [run, unit, model, effort, base] = args
  if (!run || !unit) return null
  const runPath = expand(run, home)
  const runDir = runPath === null ? null : resolvePath(runPath, dir)
  const isRerun = base === '--rerun'
  const logName = unit.includes('$') ? null : unit + (isRerun ? '-rerun' : '') + '.log'
  return {
    unit,
    model: model === undefined ? null : expand(model, home),
    effort: effort === undefined || effort.includes('$') ? null : effort,
    runDir,
    logFile: runDir !== null && logName !== null ? runDir + '/logs/' + logName : null,
  }
}

function laneIn(command: string, cwd: string, home: string | null, depth: number): SessionPaneLane | null {
  let dir = cwd
  for (const words of wordsOf(command)) {
    if (words[0] === 'cd' && words[1]) {
      const target = expand(words[1], home)
      const moved = target === null ? null : resolvePath(target, dir)
      if (moved !== null) dir = moved
      continue
    }
    const at = words.findIndex(word => basename(word) === SCRIPT)
    if (at >= 0 && words.slice(0, at).every(isWrapperWord)) return laneOfWords(words.slice(at + 1), dir, home)
    // A shell started with -c carries the whole command in one word
    if (depth >= MAX_NESTING) continue
    for (let i = 0; i + 2 < words.length; i++) {
      if (!SHELLS.has(basename(words[i] ?? '')) || !/^-[a-z]*c[a-z]*$/.test(words[i + 1] ?? '')) continue
      const inner = laneIn(words[i + 2] ?? '', dir, home, depth + 1)
      if (inner) return inner
    }
  }
  return null
}

// The Codex lane a command starts, read from the whole command text: the
// orchestrate skill's dispatch-codex.sh with its run directory, unit, model,
// effort and base, or the project wrapper `orch.sh dispatch <unit>`. Gives
// null for any other command.
export function laneOf(command: string, cwd: string, home: string | null): SessionPaneLane | null {
  const lane = laneIn(command, cwd, home, 0)
  if (lane) return lane
  const unit = ORCH_DISPATCH.exec(command)?.[1]?.replace(/^['"]|['"]$/g, '')
  return unit ? { unit, model: null, effort: null, runDir: null, logFile: null } : null
}

// The last part of a model slug: `gpt-6.1-sol` reads `sol`
export function shortModel(model: string): string {
  return model.split('-').pop() || model
}

// The name a lane goes by in the pane: its unit and short model
export function laneName(lane: SessionPaneLane): string {
  return lane.model ? lane.unit + ' ' + shortModel(lane.model) : lane.unit
}

const CODEX_NOISE = new Set(['exec', 'codex'])
const SHELL_LINE = /^(?:\/\S*\/)?(?:zsh|bash|sh)\s+-\w*c\s+/
const QUOTED = /^(['"])([\s\S]*)\1(?:\s+in\s+.*)?$/

// A line of a Codex lane log as a progress line: a shell command the lane runs
// reads as the command alone
function progressOf(line: string): string {
  const call = SHELL_LINE.exec(line)
  if (!call) return line
  const quoted = QUOTED.exec(line.slice(call[0].length))
  return quoted?.[2]?.trim() || line
}

// The lines of a lane log worth showing, oldest first: empty lines, rules,
// timestamped ERROR lines and the bare `exec` and `codex` markers are left out
export function logLinesOf(text: string): string[] {
  const lines: string[] = []
  for (const raw of text.replace(ANSI, '').split('\n')) {
    const line = raw.trim()
    if (!line || /^[-=]+$/.test(line) || CODEX_NOISE.has(line)) continue
    if (/^\d{4}-\d\d-\d\dT\S* ERROR /.test(line)) continue
    lines.push(clip(progressOf(line), 200))
  }
  return lines
}

// The last meaningful line of a lane log, which says what the lane does now
export function logLineOf(text: string): string | null {
  return logLinesOf(text).pop() ?? null
}

// Whether a changed file lies in the repository. The path is stored relative to
// the session directory, so an absolute one lies outside it, and so do the
// worktrees, scratchpads and installed packages that lie within.
export function isRepoFile(path: string): boolean {
  if (path.startsWith('/') || path.startsWith('..') || path.startsWith('.claude/worktrees/')) return false
  return !path.split('/').some(part => part === 'scratchpad' || part === 'node_modules')
}

// The part of an agent the engine lists that the pane keeps
export type AgentSnapshot = {
  id: string
  type: string
  description: string
  status: string
  name?: string
  label: string
  startTime: number
  cwd: string
  model?: string
  tokenCount: number
  cost?: { usd: number }
  parentId?: string
}

function endClass(status: string): 'done' | 'failed' | null {
  if (status === 'failed') return 'failed'
  return ENDED.has(status) ? 'done' : null
}

// Folds the engine's agent list into the records the pane keeps. A listed agent
// updates its record, and gets an end time once, when it ends. A kept agent the
// engine no longer lists has finished. The latest few ended records stay.
// `runners` says how the ended counts change, once for each runner.
export function mergeAgents(
  kept: readonly SessionPaneAgent[],
  list: readonly AgentSnapshot[],
  now: number,
): { agents: SessionPaneAgent[]; runners: { done: number; failed: number } } {
  const listed = new Map(list.map(info => [info.id, info]))
  const known = new Set(kept.map(agent => agent.id))
  const merged: SessionPaneAgent[] = []
  for (const before of kept) {
    const info = listed.get(before.id)
    if (info) merged.push(recordOf(info, before, now))
    else if (ENDED.has(before.status)) merged.push(before)
    else merged.push({ ...before, status: 'completed', endedAt: now })
  }
  for (const info of list) if (!known.has(info.id)) merged.push(recordOf(info, undefined, now))
  const runners = { done: 0, failed: 0 }
  const before = new Map(kept.map(agent => [agent.id, endClass(agent.status)]))
  for (const agent of merged) {
    const was = before.get(agent.id) ?? null
    const is = endClass(agent.status)
    if (was !== is) {
      if (was) runners[was] -= 1
      if (is) runners[is] += 1
    }
  }
  const latest = merged
    .filter(agent => ENDED.has(agent.status))
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
    .slice(0, MAX_ENDED_AGENTS)
  return { agents: merged.filter(agent => !ENDED.has(agent.status) || latest.includes(agent)), runners }
}

function recordOf(info: AgentSnapshot, before: SessionPaneAgent | undefined, now: number): SessionPaneAgent {
  const label = info.label.trim()
  return {
    id: info.id,
    type: info.type,
    description: info.description,
    name: info.name ?? before?.name ?? null,
    label: label && label !== info.description.trim() ? clip(label, 200) : null,
    status: info.status,
    startedAt: info.startTime,
    endedAt: endTime(before, info.status, now),
    model: info.model ?? before?.model ?? null,
    tokens: info.tokenCount || before?.tokens || 0,
    costUsd: info.cost?.usd ?? before?.costUsd ?? null,
    cwd: info.cwd || before?.cwd || null,
    parentId: info.parentId ?? before?.parentId ?? null,
    lastText: before?.lastText ?? null,
  }
}

export type RunnerKind = 'agent' | 'codex' | 'shell' | 'watch' | 'flow'
export type RunnerState = 'running' | 'pending' | 'failed' | 'killed' | 'completed'

// A subagent, background shell, monitor or Codex lane, as the Fleet lists it
export type Runner = {
  id: string
  kind: RunnerKind
  name: string
  state: RunnerState
  // The engine's word for a runner that is not running yet
  status: string
  startedAt: number | null
  endedAt: number | null
  tokens: number
  exitCode: number | null
  // Progress while it runs; the last line of a failed runner
  note: string | null
}

function agentState(status: string): RunnerState {
  if (status === 'running') return 'running'
  if (status === 'completed' || status === 'failed' || status === 'killed') return status
  return 'pending'
}

// A subagent turn with no sign of life for this long has ended unseen
export const LIVE_TURN_MS = 15 * 60_000

export function runnersOf(
  agents: readonly SessionPaneAgent[],
  shells: readonly SessionPaneShell[],
  liveTurns: readonly SessionPaneLiveTurn[] = [],
  now = 0,
): Runner[] {
  const runners: Runner[] = []
  // An agent the engine does not list (one of a workflow) is known by its turn
  const listed = new Set([...agents.map(agent => agent.id), ...shells.map(shell => shell.id)])
  for (const live of liveTurns) {
    if (listed.has(live.id) || now - live.at > LIVE_TURN_MS) continue
    runners.push({
      id: live.id,
      kind: 'agent',
      name: unframe(live.text).split('\n').find(line => line.trim()) ?? live.text,
      state: 'running',
      status: 'running',
      startedAt: live.startedAt,
      endedAt: null,
      tokens: 0,
      exitCode: null,
      note: null,
    })
  }
  for (const agent of agents) {
    const state = agentState(agent.status)
    runners.push({
      id: agent.id,
      kind: 'agent',
      name: agent.name ?? (unframe(agent.description).split('\n').find(line => line.trim()) || agent.description),
      state,
      status: agent.status,
      startedAt: agent.startedAt,
      endedAt: agent.endedAt,
      tokens: agent.tokens,
      exitCode: null,
      note: state === 'failed' ? agent.lastText : state === 'running' || state === 'pending' ? agent.label : null,
    })
  }
  for (const shell of shells) {
    const state = shell.status
    // A failed shell may name its exit code in its last line only
    const failure = state === 'failed' ? failureOf(shell.tail.length > 0 ? shell.tail : shell.lastLine ? [shell.lastLine] : []) : null
    runners.push({
      id: shell.id,
      kind: shell.lane ? 'codex' : shell.kind === 'monitor' ? 'watch' : shell.kind === 'workflow' ? 'flow' : shell.kind === 'subagent' ? 'agent' : 'shell',
      name: shell.lane ? laneName(shell.lane) : shell.label,
      state,
      status: shell.status,
      startedAt: shell.startedAt,
      endedAt: shell.endedAt,
      tokens: 0,
      exitCode: shell.exitCode ?? failure?.exitCode ?? null,
      note: failure ? failure.note : state === 'running' ? shell.lastLine : null,
    })
  }
  return runners
}

// A runner that does work now. An agent that waits on its own background work
// or has not started yet counts. A teammate between turns ('idle') does not.
export const isActive = (runner: Runner) => runner.state === 'running' || (runner.state === 'pending' && runner.status !== 'idle')

const KIND_WORDS: Record<RunnerKind, [string, string]> = {
  agent: ['agent', 'agents'],
  codex: ['lane', 'lanes'],
  flow: ['workflow', 'workflows'],
  shell: ['shell', 'shells'],
  watch: ['monitor', 'monitors'],
}

// What runs apart from the main conversation: how many runners, what kinds,
// and since when. A monitor only watches, so a session with monitors alone
// does no background work.
export function activityOf(runners: readonly Runner[]): { count: number; isWatchOnly: boolean; since: number | null; summary: string } {
  const active = runners.filter(isActive)
  const times = active.flatMap(runner => (runner.startedAt === null ? [] : [runner.startedAt]))
  const kinds: RunnerKind[] = ['agent', 'codex', 'flow', 'shell', 'watch']
  const summary = kinds
    .map(kind => [kind, active.filter(runner => runner.kind === kind).length] as const)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => count + ' ' + KIND_WORDS[kind][count === 1 ? 0 : 1])
    .join(' · ')
  return {
    count: active.length,
    isWatchOnly: active.length > 0 && active.every(runner => runner.kind === 'watch'),
    since: times.length > 0 ? Math.min(...times) : null,
    summary,
  }
}

const isEnded = (runner: Runner) => runner.state !== 'running' && runner.state !== 'pending'
const byLatestEnd = (a: Runner, b: Runner) => (b.endedAt ?? 0) - (a.endedAt ?? 0)

// The runners the Fleet draws, in order: failed ones, then those still going
// (oldest first), then finished ones. `listed` holds the failed runners nobody
// acknowledged and the running ones. The finished ones fold into one row, and
// only an open (full) Fleet lists the latest of them in `finished`. `ended`
// counts the ended runners drawn.
export function arrangeRunners(
  runners: readonly Runner[],
  view: { isFull: boolean; ackAt: number },
): { listed: Runner[]; finished: Runner[]; ended: number; failed: number; running: number; known: number } {
  const failed = runners.filter(runner => runner.state === 'failed').sort(byLatestEnd)
  const active = runners
    .filter(runner => !isEnded(runner))
    .sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity))
  const alerting = failed.filter(runner => (runner.endedAt ?? 0) > view.ackAt).slice(0, MAX_FAILED_SHOWN)
  // Failed runners nobody needs to hear about are listed with the finished ones
  const finished = [
    ...failed.filter(runner => !alerting.includes(runner)),
    ...runners.filter(runner => isEnded(runner) && runner.state !== 'failed'),
  ].sort(byLatestEnd)
  const listed = [...alerting, ...active]
  const shown = view.isFull ? finished.slice(0, MAX_FINISHED_SHOWN) : []
  return {
    listed,
    finished: shown,
    ended: listed.filter(isEnded).length + shown.length,
    failed: failed.length,
    running: runners.filter(isActive).length,
    known: runners.filter(isEnded).length,
  }
}

// The failed runners nobody has acknowledged, latest first
export function unacknowledged(runners: readonly Runner[], ackAt: number): Runner[] {
  return runners
    .filter(runner => runner.state === 'failed' && (runner.endedAt ?? 0) > ackAt)
    .sort(byLatestEnd)
}

// A record that a version before wrote lacks the newer fields. These give
// each one its empty value, so an open session can draw after an update.
export function completeShell(shell: SessionPaneShell): SessionPaneShell {
  const old: Partial<SessionPaneShell> = shell
  return { ...shell, exitCode: old.exitCode ?? null, tail: old.tail ?? (shell.lastLine ? [shell.lastLine] : []), lane: old.lane ?? null }
}

export function completeAgent(agent: SessionPaneAgent, now: number): SessionPaneAgent {
  const old: Partial<SessionPaneAgent> = agent
  return {
    ...agent,
    name: old.name ?? null,
    label: old.label ?? null,
    startedAt: old.startedAt ?? now,
    endedAt: old.endedAt ?? null,
    model: old.model ?? null,
    tokens: old.tokens ?? 0,
    costUsd: old.costUsd ?? null,
    cwd: old.cwd ?? null,
    parentId: old.parentId ?? null,
    lastText: old.lastText ?? null,
  }
}

// The version of the view record's shape. A record of an older version came
// from a build whose defaults and meaning of the fold flags are not known, so
// it cannot be told from a real choice. It gives way to the compact defaults
// once, and keeps only what the person acknowledged.
export const VIEW_VERSION = 2

export function completeView(view: SessionPaneView | null | undefined, first: SessionPaneView): SessionPaneView {
  if (!view || view.version !== first.version) return { ...first, ackAt: view?.ackAt ?? first.ackAt }
  return { ...first, ...view, full: { ...first.full, ...view.full } }
}

// One row of the Timeline: the turns that read the same, merged
export type TimelineRow = {
  // The latest turn of the row
  entry: SessionPaneTurnRecord
  // The turn's time. A turn with no time of its own borrows its neighbor's.
  at: number | null
  isApproximate: boolean
  count: number
  durationMs: number | null
  edits: number
  commands: number
}

// The rows the Timeline draws, oldest first. A notice the harness wrote is
// left out. Turns in a row with no prompt of their own merge into one row.
export function timelineRows(turns: readonly SessionPaneTurnRecord[]): TimelineRow[] {
  const shown = turns.filter(entry => !isNotice(entry.prompt))
  const known = shown.filter(entry => entry.at !== null)
  const rows: TimelineRow[] = []
  shown.forEach((entry, i) => {
    // The turn before it, else the one after it, gives the time of a turn that has none
    const near = entry.at !== null ? null : (shown.slice(0, i).reverse().find(other => other.at !== null) ?? known[0] ?? null)
    const row: TimelineRow = {
      entry,
      at: entry.at ?? near?.at ?? null,
      isApproximate: entry.at === null && near !== null,
      count: 1,
      durationMs: entry.durationMs,
      edits: entry.edits,
      commands: entry.commands,
    }
    const before = rows[rows.length - 1]
    if (before && before.entry.prompt === NO_PROMPT && entry.prompt === NO_PROMPT) {
      rows[rows.length - 1] = {
        ...row,
        count: before.count + 1,
        durationMs: before.durationMs === null && row.durationMs === null ? null : (before.durationMs ?? 0) + (row.durationMs ?? 0),
        edits: before.edits + row.edits,
        commands: before.commands + row.commands,
      }
    } else {
      rows.push(row)
    }
  })
  return rows
}
