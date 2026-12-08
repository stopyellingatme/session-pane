import type { AgentInfo, On, SessionMessage } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, mock, test } from 'claude-code/testing'
import type { Runner } from './fleet'
import {
  VIEW_VERSION,
  activityOf,
  arrangeRunners,
  completeAgent,
  completeShell,
  completeView,
  endTime,
  exitCodeOf,
  failureOf,
  formatDuration,
  isRepoFile,
  laneOf,
  logLineOf,
  plainCommand,
  runnersOf,
  timelineRows,
} from './fleet'
import { briefOf, goalOf as sessionGoalOf, goalRecordOf, goalReplyOf, intentOf, isAsk, isNotice, unframe } from './goal'

// What Claude Code passes to a ui.render hook for this pane
const PANE = {
  plugin: 'session-pane',
  component: 'Pane',
  requestId: 'session-pane',
  viewport: { columns: 160, rows: 40 },
  props: {
    title: 'Session',
    isFocused: false,
    bodyColumns: 48,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

type Section = 'session' | 'usage' | 'fleet' | 'tasks' | 'prs' | 'activity' | 'timeline'
const SECTIONS: readonly string[] = ['session', 'usage', 'fleet', 'tasks', 'prs', 'activity', 'timeline']

const NOW = Date.parse('2026-10-09T18:00:00Z')

// /goal as the user types it, before its arguments
const GOAL = {
  command: 'goal',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 160 },
} as const

// /session-pane as the user types it in a fullscreen terminal
const TOGGLE = {
  command: 'session-pane',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 160 },
} as const

const USAGE = {
  startedAt: NOW,
  context: { tokens: 170_000, window: 200_000, percent: 85 },
  rateLimits: [
    { kind: 'five_hour', percentUsed: 23, resetsAt: '2026-10-09T20:00:00Z' },
    { kind: 'seven_day', percentUsed: 61, resetsAt: '2026-10-12T14:00:00Z' },
  ],
  cost: { usd: 1.234 },
}

const STEP_USAGE = {
  input_tokens: 1000,
  output_tokens: 500,
  cache_read_input_tokens: 40_000,
  cache_creation_input_tokens: 2000,
  model: 'claude-test',
}

const OPEN_PR = JSON.stringify({
  number: 42,
  title: 'Add the session pane',
  url: 'https://github.com/acme/app/pull/42',
  state: 'OPEN',
  isDraft: true,
  reviewDecision: 'REVIEW_REQUIRED',
  statusCheckRollup: [
    { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' },
    { __typename: 'StatusContext', state: 'PENDING' },
  ],
})

// Answers what the mod asks Claude Code for when the session starts
function stubSession(on: On) {
  const clock = mock.clock(on, { now: NOW })
  on('session.start', () => ({ cwd: '/work' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.usage', () => ({ value: USAGE }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  return clock
}

// Answers the pane commands, keeping track of whether the pane is open
function stubPane(on: On) {
  const pane = { isOpen: false }
  on('ui.panes', () => ({
    value: pane.isOpen ? [{ id: 'session-pane', title: 'Session', isShown: true, isFocused: false, isPlaced: true }] : [],
  }))
  on('ui.open', () => {
    pane.isOpen = true
    return { value: { isPlaced: true } }
  })
  on('ui.close', () => {
    pane.isOpen = false
    return { value: undefined }
  })
  return pane
}

async function start($: Engine) {
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
}

// Sends one model request through the mod's turn.step hook
async function step($: Engine, agentId?: string) {
  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'claude-test', messageCount: 1, ...(agentId ? { agentId } : {}) })
  let next = await stream.next()
  while (next.done !== true) next = await stream.next()
}

// The text drawn in the Goal row, just after its label
function goalOf(lines: string[]) {
  return lines[lines.indexOf('Goal'.padEnd(9)) + 1]
}

const keyOf = (name: string) => (SECTIONS.includes(name) ? 'fold-' + name : name)

// Draws the pane once and returns every line of text and link label in it.
// The sections named in `open` are in their full form: the test presses their
// fold buttons first, as the person would.
async function draw($: Engine, open: readonly (Section | `${'runner' | 'copy' | 'ack'}-${string}`)[] = []) {
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  for (const name of open) await ui.press({ key: keyOf(name) })
  const texts = await ui.findAll({ type: 'Text' })
  const links = await ui.findAll({ type: 'Link' })
  // Each press toggles state the pane keeps, so press again to leave it as it was
  for (const name of [...open].reverse()) await ui.press({ key: keyOf(name) })
  await ui.unmount()
  return { texts, lines: [...texts, ...links].map(element => element.text) }
}

// Draws until the PR check the command started in the background has landed
// The PR check runs in the background, so this draws until `until` holds,
// or gives it 20 draws to settle when there is nothing to wait for
async function drawAfterPrCheck($: Engine, until: (lines: string[]) => boolean = () => false, open: readonly Section[] = []) {
  let drawn = await draw($, open)
  for (let attempt = 0; attempt < 20 && !until(drawn.lines); attempt++) drawn = await draw($, open)
  return drawn
}

test('/session-pane opens the pane, and runs again to close it', async ($, on) => {
  stubSession(on)
  const pane = stubPane(on)
  on('session.repo', () => ({ value: null }))
  on('agent.list', () => ({ value: [] }))

  await start($)
  expect(await $.command.run(TOGGLE)).toEqual({})
  expect(pane.isOpen).toBe(true)
  expect(await $.command.run(TOGGLE)).toEqual({})
  expect(pane.isOpen).toBe(false)
})

test('Usage shows context, plan limits and cost, and splits tokens by agent', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('session.measure', ($, e) => ({ changed: e.changed }))
  on('agent.list', () => ({ value: [] }))
  on('turn.step', async function* ($, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: STEP_USAGE }
  })

  await start($)
  await $.session.measure({ ...USAGE, changed: ['context', 'rateLimits', 'cost'] })
  await step($)
  await step($)
  await step($, 'agent-1')

  const compact = await draw($)
  // Session leads, then Usage, each under a plain bold fold header
  const titleAt = (name: string) => compact.texts.findIndex(element => element.text === '▸ ' + name && element.props.bold === true)
  const order = ['Session', 'Usage'].map(titleAt)
  expect(order.every(at => at >= 0)).toBe(true)
  expect([...order].sort((a, b) => a - b)).toEqual(order)
  expect(compact.texts[order[0] ?? -1]?.props.color).toBeUndefined()
  // Sections with nothing to show yet are left out
  for (const name of ['Fleet', 'Tasks', 'PRs', 'Activity', 'Timeline']) expect(titleAt(name)).toBe(-1)
  const context = compact.texts.find(element => element.text === '85%')
  expect(context?.props.color).toBe('error')
  expect(context?.props.bold).toBe(true)
  expect(compact.lines).toContain('170k / 200k')
  // The compact form keeps the plan limit closest to its end
  expect(compact.lines).toContain('7-day'.padEnd(9))
  expect(compact.lines).not.toContain('5-hour'.padEnd(9))
  expect(compact.texts.find(element => element.text === '61%')?.props.color).toBe('warning')
  expect(compact.lines.some(line => /^resets /.test(line))).toBe(false)
  // The session length and the cost sit in the header rows
  expect(compact.lines[compact.lines.indexOf('▸ Session') + 1]).toBe('0s')
  expect(compact.lines[compact.lines.indexOf('▸ Usage') + 1]).toBe('$1.23')
  expect(compact.lines).not.toContain('Tokens'.padEnd(9))

  const { texts, lines } = await draw($, ['usage'])
  expect(lines).toContain('▾ Usage')
  expect(lines).toContain('5-hour'.padEnd(9))
  expect(texts.find(element => element.text === '23%')?.props.color).toBe('success')
  expect(lines.some(line => /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)? ?\d{1,2}:\d{2}/.test(line))).toBe(true)
  // Tokens for the main conversation, then for subagents, one row each
  const tokens = lines.indexOf('Tokens'.padEnd(9))
  expect(lines[tokens + 1]).toBe('2k in · 1k out · cache 80k r / 4k w')
  const agents = lines.indexOf('Agents'.padEnd(9))
  expect(lines[agents + 1]).toBe('1k in · 500 out · cache 40k r / 2k w')
})

test('Activity shows the turn, changed files and recent commands', async ($, on) => {
  const clock = stubSession(on)
  stubPane(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', ($, e) => {
    if (e.tool === 'Edit' && e.file_path.endsWith('denied.ts')) return { deny: 'The user declined this edit.' }
    if (e.tool === 'Bash' && e.command === 'npm test') return { result: 'Exit code 1', text: 'Exit code 1', isError: true }
    return { result: 'ok' }
  })

  await start($)
  await $.turn.start({ text: 'fix the build', turnId: 't1' })
  await $.tool.call({ tool: 'Edit', file_path: '/work/src/app.ts', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Edit', file_path: '/work/src/app.ts', old_string: 'b', new_string: 'c' })
  await $.tool.call({ tool: 'Write', file_path: '/work/README.md', content: '# App' })
  await $.tool.call({ tool: 'Edit', file_path: '/work/src/denied.ts', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'git status' })
  await $.tool.call({ tool: 'Bash', command: 'npm test' })
  await clock.advance(72_000)

  // The compact form sums the files and the commands in two rows
  const compact = await draw($)
  expect(compact.lines).toContain('● Working')
  expect(compact.lines).toContain('1m 12s')
  expect(compact.lines.some(line => line.startsWith('2 files · 3 edits'))).toBe(true)
  expect(compact.lines).toContain('Commands '.padEnd(9))
  expect(compact.lines).toContain('2 run · 1 failed')
  expect(compact.lines).not.toContain('Files changed')

  const working = await draw($, ['activity'])
  expect(working.lines).toContain('Files changed')
  expect(working.lines).toContain('2 files · 3 edits')
  expect(working.lines).toContain('  src/app.ts')
  expect(working.lines).toContain('×2')
  expect(working.lines).toContain('  README.md')
  expect(working.lines.some(line => line.includes('denied.ts'))).toBe(false)
  expect(working.lines).toContain('git status')
  expect(working.texts.find(element => element.text === '  ✗')?.props.color).toBe('error')
  // The full form has no last-failure row, since the command list shows it
  expect(working.lines.some(line => line.startsWith('✗ '))).toBe(false)

  await $.turn.complete({ turnId: 't1', answer: 'Done', durationMs: 42_000, isAborted: false, reason: 'answer', usage: STEP_USAGE })
  const idle = await draw($)
  expect(idle.lines).toContain('○ Idle')
  expect(idle.lines).toContain('Last turn 42s · 43k in · 500 out')
})

test('PRs shows the branch PR with its checks, and PRs created this session', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('agent.list', () => ({ value: [] }))
  on('session.repo', () => ({ value: { root: '/work', remote: 'git@github.com:acme/app.git', internal: false, name: null } }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: OPEN_PR, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('tool.call', () => ({
    result: {
      stdout: 'https://github.com/acme/app/pull/43\n',
      stderr: '',
      interrupted: false,
      gitOperation: { pr: { number: 43, url: 'https://github.com/acme/app/pull/43', action: 'created' } },
    },
    text: 'https://github.com/acme/app/pull/43',
  }))

  await start($)
  await $.command.run(TOGGLE)
  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })

  const { texts, lines } = await drawAfterPrCheck($, lines => lines.includes('#42 Add the session pane'))
  expect(lines).toContain('#42 Add the session pane')
  expect(texts.find(element => element.text === 'open')?.props.color).toBe('success')
  expect(lines).toContain('draft')
  expect(texts.find(element => element.text === 'review required')?.props.color).toBe('warning')
  expect(texts.find(element => element.text === 'checks: fail')?.props.color).toBe('error')
  expect(lines).toContain('Opened'.padEnd(9))
  expect(lines).toContain('#43')
})

test('PRs is left out when the branch has no PR', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('agent.list', () => ({ value: [] }))
  on('session.repo', () => ({ value: { root: '/work', remote: null, internal: false, name: null } }))
  on('process.run', () => ({
    value: {
      exitCode: 1,
      stdout: '',
      stderr: 'no pull requests found for branch "feat/pane"\n',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))

  await start($)
  await $.command.run(TOGGLE)

  const { texts } = await drawAfterPrCheck($)
  expect(texts.some(element => element.text === 'PRs')).toBe(false)
})

test('Tasks mirrors TaskCreate and TaskUpdate', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('tool.call', ($, e) => {
    if (e.tool === 'TaskCreate') return { result: { task: { id: e.subject === 'Write tests' ? '1' : '2', subject: e.subject } } }
    return { result: { success: true, taskId: '1', updatedFields: ['status'] } }
  })

  await start($)
  await $.tool.call({ tool: 'TaskCreate', subject: 'Write tests', description: 'Cover each section' })
  await $.tool.call({ tool: 'TaskCreate', subject: 'Ship it', description: 'Open a PR' })
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'completed' })
  await $.tool.call({ tool: 'TaskUpdate', taskId: '2', status: 'in_progress' })

  const { texts, lines } = await draw($)
  expect(lines).toContain('1/2')
  expect(texts.find(element => element.text === '✓')?.props.color).toBe('success')
  expect(texts.find(element => element.text === 'Write tests')?.props.dimColor).toBe(true)
  expect(texts.find(element => element.text === '◐')?.props.color).toBe('warning')
  expect(lines).toContain('Ship it')
})

test('Tasks takes the whole list from TodoWrite', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('tool.call', () => ({ result: { oldTodos: [], newTodos: [] } }))

  await start($)
  await $.tool.call({
    tool: 'TodoWrite',
    todos: [
      { content: 'Read the spec', status: 'completed', activeForm: 'Reading the spec' },
      { content: 'Write the mod', status: 'in_progress', activeForm: 'Writing the mod' },
      { content: 'Test it', status: 'pending', activeForm: 'Testing it' },
    ],
  })

  const { lines } = await draw($)
  expect(lines).toContain('1/3')
  expect(lines).toContain('○')
  expect(lines).toContain('Test it')
})

test('Session shows an overview, the goal and what Claude is doing', async ($, on) => {
  const clock = stubSession(on)
  stubPane(on)
  on('command.run', () => ({}))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('tool.call', ($, e) => {
    if (e.tool === 'TaskCreate') return { result: { task: { id: '1', subject: e.subject } } }
    if (e.tool === 'TaskUpdate') return { result: { success: true, taskId: e.taskId, updatedFields: ['status'] } }
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })

  await start($)
  await $.command.run({ ...GOAL, args: 'all tests in test/auth pass' })
  await $.turn.start({ text: 'make the auth tests pass', turnId: 't1' })
  await $.tool.call({
    tool: 'TaskCreate',
    subject: 'Fix the auth tests',
    description: 'Get test/auth green',
    activeForm: 'Fixing the auth tests',
  })
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'in_progress' })
  await $.tool.call({ tool: 'Bash', command: 'npm test -- test/auth', description: 'Run the auth tests' })
  await clock.advance(5 * 60_000)

  const working = await draw($)
  for (const piece of ['5m 0s', '$1.23', '1 run', '0/1', '1 turn']) expect(working.lines).toContain(piece)
  expect(working.lines).toContain('all tests in test/auth pass')
  // The compact Session leaves out the first request
  expect(working.lines).not.toContain('Initial'.padEnd(9))
  // The first request shows under the /goal condition, dimmed, as Initial
  const full = await draw($, ['session'])
  expect(full.lines).toContain('Initial'.padEnd(9))
  expect(full.lines.filter(line => line === 'make the auth tests pass').length).toBeGreaterThan(0)
  expect(working.lines).toContain('Fixing the auth tests')
  expect(working.lines).toContain('Run the auth tests')

  expect(working.lines).not.toContain('Asked'.padEnd(9))

  // Without a goal, the first prompt stands in for it, with no line naming the source
  await $.command.run({ ...GOAL, args: 'clear' })
  const cleared = await draw($, ['session'])
  expect(cleared.lines).not.toContain('all tests in test/auth pass')
  expect(goalOf(cleared.lines)).toBe('make the auth tests pass')
  // Initial and current goal are the same, so there is one row
  expect(cleared.lines).not.toContain('Initial'.padEnd(9))
})

test('Session shows a long goal whole, and the timeline shortens it', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  const prompt = 'Build the session pane so it shows usage, what Claude has done and the current goal, '.repeat(3).trim()

  await start($)
  await $.turn.start({ text: prompt, turnId: 't1' })

  const { lines } = await draw($, ['session', 'timeline'])
  expect(goalOf(lines)).toBe(prompt)
  expect(lines.some(line => line.length < prompt.length && line.endsWith('…'))).toBe(true)
})

test('A first prompt stored cut short is shown whole after a reload', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  const prompt = 'Build the session pane so it shows usage, what Claude has done and the current goal, '.repeat(3).trim()
  const transcript: SessionMessage[] = [{ role: 'user', text: prompt, toolUses: [] }]
  on('session.messages', () => ({ value: transcript }))

  await $.turn.start({ text: prompt.slice(0, 100) + '…', turnId: 't1' })
  await start($)

  const { lines } = await draw($)
  expect(goalOf(lines)).toBe(prompt)
})

test('Activity keeps the five most recent commands', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } }))

  await start($)
  for (let i = 1; i <= 7; i++) await $.tool.call({ tool: 'Bash', command: 'echo ' + i })

  const { lines } = await draw($, ['activity'])
  expect(lines.filter(line => line === '  ✓')).toHaveLength(5)
  expect(lines).toContain('echo 7')
  expect(lines).toContain('echo 3')
  expect(lines).not.toContain('echo 2')
})

test('Timeline lists each turn with its outcome, time taken and work done', async ($, on) => {
  const clock = stubSession(on)
  stubPane(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', () => ({ result: 'ok' }))

  await start($)
  await $.turn.start({ text: 'fix the login bug', turnId: 't1' })
  await $.tool.call({ tool: 'Edit', file_path: '/work/src/login.ts', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'npm test' })
  await $.turn.complete({
    turnId: 't1',
    answer: '**Fixed the login bug.** The token check now runs first.\n\n## Details\nMore here.',
    durationMs: 42_000,
    isAborted: false,
    reason: 'answer',
    usage: STEP_USAGE,
  })
  await clock.advance(60_000)
  await $.turn.start({ text: 'now open a PR', turnId: 't2' })

  const { lines } = await draw($, ['timeline'])
  expect(lines).toContain('2 turns')
  expect(lines.some(line => /^\d{1,2}:\d{2}\s?[AP]M\s*$/.test(line))).toBe(true)
  expect(lines).toContain('Fixed the login bug.')
  expect(lines).toContain('42s · 1 edit · 1 command')
  expect(lines).toContain('Working…')
  // The timeline is the last section, and its newest turn comes first
  const newest = lines.lastIndexOf('now open a PR')
  const oldest = lines.lastIndexOf('fix the login bug')
  expect(newest).toBeGreaterThan(lines.indexOf('▾ Timeline'))
  expect(newest).toBeLessThan(oldest)
})

test('Timeline is rebuilt from the transcript after /resume', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('classic.SessionStart', () => ({}))
  const transcript: SessionMessage[] = [
      { role: 'user', text: 'add a dark mode toggle', toolUses: [] },
      {
        role: 'assistant',
        text: 'I will read the theme code first.',
        toolUses: [{ tool_use_id: 'r1', tool: 'Read', input: { file_path: '/work/src/theme.ts' } }],
      },
      {
        role: 'user',
        text: '',
        toolUses: [],
        toolResults: [{ tool_use_id: 'r1', text: 'export const theme = {}', isError: false }],
      },
      {
        role: 'assistant',
        text: 'Added the toggle. It remembers the choice.',
        toolUses: [
          { tool_use_id: 'e1', tool: 'Edit', input: { file_path: '/work/src/theme.ts' } },
          { tool_use_id: 'b1', tool: 'Bash', input: { command: 'npm test' } },
        ],
      },
      { role: 'user', text: '<command-name>/review</command-name>\n<command-args>src/theme.ts</command-args>', toolUses: [] },
  ]
  on('session.messages', () => ({ value: transcript }))

  await $.classic.SessionStart({ source: 'resume', session_title: 'Dark mode toggle' })

  const { lines } = await draw($, ['timeline'])
  // The first request says more than the short session title
  expect(goalOf(lines)).toBe('add a dark mode toggle')
  expect(lines).toContain('2 turns')
  expect(lines).toContain('add a dark mode toggle')
  expect(lines).toContain('Added the toggle.')
  expect(lines).toContain('1 edit · 1 command')
  expect(lines).toContain('/review src/theme.ts')
  expect(lines).toContain('No written answer')
})

test('Goal skips a compaction summary and keeps to three sentences', async ($, on) => {
  stubSession(on)
  stubPane(on)
  const transcript: SessionMessage[] = [
    { role: 'user', text: 'This session is being continued from a previous conversation. Summary: 1. Primary request…', toolUses: [] },
    { role: 'user', text: '<command-name>/effort</command-name>', toolUses: [] },
    {
      role: 'user',
      text: 'Build a session pane. It shows usage. It shows PRs. It also shows tasks and much more detail.',
      toolUses: [],
    },
  ]
  on('session.messages', () => ({ value: transcript }))

  await start($)

  const { lines } = await draw($, ['timeline'])
  expect(goalOf(lines)).toBe('Build a session pane. It shows usage. It shows PRs.')
  expect(lines).toContain('Continued from an earlier conversation')
})

test('Goal reads a compaction summary\'s stated request', async ($, on) => {
  stubSession(on)
  stubPane(on)
  const summary = [
    'This session is being continued from a previous conversation that ran out of context.',
    '',
    'Summary:',
    '1. **Primary request and intent**',
    '   - The user wants to build their own Claude Code mod: a side pane that tracks the session\'s work, PRs and tasks.',
    '   - They asked for a short spec session before building.',
    '2. **Key technical concepts**',
    '   - Mods are plugins.',
  ].join('\n')
  const transcript: SessionMessage[] = [
    { role: 'user', text: summary, toolUses: [] },
    { role: 'user', text: 'continue', toolUses: [] },
  ]
  on('session.messages', () => ({ value: transcript }))

  await start($)

  const { lines } = await draw($)
  expect(goalOf(lines)).toBe(
    "The user wants to build their own Claude Code mod: a side pane that tracks the session's work, PRs and tasks. They asked for a short spec session before building.",
  )
})

test('Goal sentences stay whole around file names, parentheses and quotes', () => {
  expect(briefOf('Lets implement the spec found here: ~/code/app/SPEC.md')).toBe(
    'Lets implement the spec found here: ~/code/app/SPEC.md',
  )
  expect(briefOf('Finish it before the demo (in 4 days). Do not do any work. Just analyze it. Then report back.')).toBe(
    'Finish it before the demo (in 4 days). Do not do any work. Just analyze it.',
  )
  expect(intentOf('1. Primary Request and Intent:\n   - Initial request (verbatim): "Fix the build. Make it GREEN."\n2. Next')).toBe(
    'Fix the build. Make it GREEN.',
  )
  const asked = (...texts: string[]) => texts.map((text, i) => ({ text, at: NOW + i }))
  expect(sessionGoalOf({ prompts: asked('/effort', '<command-name>/clear</command-name>', 'Add a dark mode toggle to settings') })?.text).toBe(
    'Add a dark mode toggle to settings',
  )
})

test('Goal follows the latest request, and short replies keep it', () => {
  const asked = (...texts: string[]) => texts.map((text, i) => ({ text, at: NOW + i * 60_000 }))
  const prompts = asked(
    'Build the session pane from the spec',
    'Make the files changed area a summary, it is getting long',
    'yes go ahead',
    'ok, sounds good to me',
    'Continued without a new prompt',
  )
  expect(sessionGoalOf({ prompts })).toEqual({
    text: 'Make the files changed area a summary, it is getting long',
    source: 'ask',
    at: NOW + 60_000,
  })
  // A plan approved after the request is newer, and a request after the plan is newer again
  expect(sessionGoalOf({ prompts, plan: { text: 'Plan: summary by folder', at: NOW + 120_000 } })?.source).toBe('plan')
  expect(sessionGoalOf({ prompts, plan: { text: 'Plan: summary by folder', at: NOW - 1 } })?.source).toBe('ask')
  // A /goal condition holds while it is set
  expect(sessionGoalOf({ prompts, goal: 'All tests pass' })?.text).toBe('All tests pass')
  // With no request yet, a compaction summary's stated request stands in
  expect(sessionGoalOf({ prompts: asked('yes', '/clear'), intent: 'Ship the pane.' })?.source).toBe('intent')
})

test('Now shows what Claude says it is doing, and Goal keeps the starting request', async ($, on) => {
  const clock = stubSession(on)
  stubPane(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('turn.step', async function* () {
    return {
      turnId: 't1',
      index: 0,
      answer: 'I found the engine data I need. Next, I will write the code. Then I will run the tests.',
      toolUses: [{ name: 'Bash', input: { command: 'ls' } }],
      stopReason: 'tool_use' as const,
      usage: null,
    }
  })

  await start($)
  await $.turn.start({ text: 'Build the session pane from the spec', turnId: 't0' })
  await $.turn.complete({ turnId: 't0', answer: 'Done', durationMs: 1000, isAborted: false, reason: 'answer', usage: STEP_USAGE })
  await clock.advance(60_000)
  await $.turn.start({ text: 'Make the goal section keep up with the current goal', turnId: 't1' })
  await step($)

  const working = await draw($, ['session'])
  expect(goalOf(working.lines)).toBe('Make the goal section keep up with the current goal')
  expect(working.lines).toContain('Initial'.padEnd(9))
  expect(working.lines.some(line => line.startsWith('Build the session pane from the spec'))).toBe(true)
  expect(working.lines).toContain('I found the engine data I need. Next, I will write the code.')

  // A short reply keeps the goal, and a new turn clears the old note
  await $.turn.complete({ turnId: 't1', answer: 'Done', durationMs: 1000, isAborted: false, reason: 'answer', usage: STEP_USAGE })
  await $.turn.start({ text: 'yes do it', turnId: 't2' })
  const replied = await draw($)
  expect(goalOf(replied.lines)).toBe('Make the goal section keep up with the current goal')
  expect(replied.lines).not.toContain('I found the engine data I need. Next, I will write the code.')
})

test('Timeline shows the five latest turns', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))

  await start($)
  for (let i = 1; i <= 7; i++) await $.turn.start({ text: 'request number ' + i, turnId: 't' + i })

  const { lines } = await draw($, ['timeline'])
  expect(lines).toContain('request number 7')
  expect(lines).toContain('request number 3')
  expect(lines).not.toContain('request number 2')
})

test('Recent commands show Claude\'s plain-words description, with the run and failed counts', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('tool.call', ($, e) =>
    e.tool === 'Bash' && e.command === 'false'
      ? { result: 'Exit code 1', text: 'Exit code 1', isError: true }
      : { result: { stdout: '', stderr: '', interrupted: false } },
  )

  await start($)
  await $.tool.call({ tool: 'Bash', command: 'npm test -- --runInBand test/auth', description: 'Run the auth tests' })
  await $.tool.call({ tool: 'Bash', command: 'git status' })
  await $.tool.call({ tool: 'Bash', command: 'false' })

  const { texts, lines } = await draw($, ['activity'])
  expect(lines).toContain('Run the auth tests')
  expect(lines).not.toContain('npm test -- --runInBand test/auth')
  expect(lines).toContain('git status')
  const heading = lines.indexOf('Recent commands')
  expect(lines[heading + 1]).toBe('3 run · 1 failed')
  expect(texts.find(element => element.text === '1 failed')?.props.color).toBe('error')
})

test('Recent commands saved without a description get one from the transcript', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } }))
  const transcript: SessionMessage[] = [
    {
      role: 'assistant',
      text: '',
      toolUses: [{ tool_use_id: 'call-1', tool: 'Bash', input: { command: 'git status', description: 'Show working tree status' } }],
    },
  ]
  on('session.messages', () => ({ value: transcript }))

  await start($)
  await $.turn.start({ text: 'check the repo', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'git status', tool_use_id: 'call-1' })
  await $.turn.complete({ turnId: 't1', answer: 'Clean.', durationMs: 1000, isAborted: false, reason: 'answer', usage: STEP_USAGE })

  const { lines } = await draw($, ['activity'])
  expect(lines).toContain('Show working tree status')
  expect(lines).not.toContain('git status')
})

const SHELL_OUTPUT = '/tmp/claude/work/session/tasks/b1.output'

// Answers a background Bash call as the engine does, and the tail of its output
function stubBackground(on: On) {
  on('session.repo', () => ({ value: null }))
  on('agent.list', () => ({ value: [] }))
  on('prompt.submit', ($, e) => ({ text: e.text }))
  on('classic.Stop', () => ({}))
  on('process.run', ($, e) => ({
    value: {
      exitCode: 0,
      stdout: e.argv[0] === 'tail' ? '\u001b[32mready\u001b[0m\nbuilding 10%\rbuilding 60%\n' : '',
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))
  let started = 0
  on('tool.call', ($, e) => {
    if (e.tool === 'Bash' && e.run_in_background) {
      started += 1
      const id = 'b' + started
      return {
        result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: id },
        text: 'Command running in background with ID: ' + id + '. Output is being written to: ' + SHELL_OUTPUT.replace('b1', id) + '. You will be notified when it completes.',
      }
    }
    if (e.tool === 'Monitor') return { result: { taskId: 'm1', timeoutMs: 300_000 } }
    if ((e.tool as string) === 'Workflow') return { result: {}, text: 'Workflow launched in background. Task ID: wf1\nSummary: Review the changed files' }
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
}

test('Session is not idle while background shells run, and Fleet shows what they write', async ($, on) => {
  const clock = stubSession(on)
  stubPane(on)
  stubBackground(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))

  await start($)
  await $.command.run(TOGGLE)
  await $.turn.start({ text: 'start the dev server', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', description: 'Start the dev server', run_in_background: true, tool_use_id: 'call-1' })
  await $.tool.call({ tool: 'Monitor', command: 'tail -f log', description: 'Watch the log', timeout_ms: 300_000, tool_use_id: 'call-2' })

  const working = await draw($)
  expect(working.lines).toContain('▸ Fleet')
  expect(working.lines).toContain('2 running')
  // A command still running in the background shows under Fleet only
  expect(working.lines).not.toContain('Recent commands')
  expect(working.lines).not.toContain('▾ Activity')

  await $.turn.complete({ turnId: 't1', answer: 'Started', durationMs: 4_000, isAborted: false, reason: 'answer', usage: STEP_USAGE })
  await clock.advance(90_000)
  const waiting = await drawAfterPrCheck($, lines => lines.includes('building 60%'))
  expect(waiting.lines).not.toContain('○ Idle')
  expect(waiting.lines).toContain('◐ Background')
  expect(waiting.lines).toContain('2 running')
  expect(waiting.lines).toContain('1m 30s')
  // Each one is listed once, with its kind, and the last line it wrote under it
  expect(waiting.lines.filter(line => line === 'Start the dev server')).toHaveLength(1)
  expect(waiting.lines).toContain('shell')
  expect(waiting.lines).toContain('watch')
  expect(waiting.lines).toContain('Watch the log')
  expect(waiting.lines).toContain('building 60%')
  expect(waiting.lines).toContain('Last turn 4s · 43k in · 500 out')
  expect(waiting.texts.filter(element => element.text === '●').every(element => element.props.color === 'warning')).toBe(true)

  // The shell's notification ends it with its exit code, and the monitor still runs
  await $.prompt.submit({
    text: '<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>call-1</tool-use-id>\n<status>failed</status>\n<summary>Background command failed (exit code 1)</summary>\n</task-notification>',
    origin: { kind: 'task-notification' },
    wait: false,
  })
  const oneLeft = await draw($)
  expect(oneLeft.lines).toContain('1 running')
  expect(oneLeft.lines).toContain(' · 1 failed')
  expect(oneLeft.texts.find(element => element.text === '✗')?.props.color).toBe('error')
  // The failed runner shows at the top, and its exit code beside it
  expect(oneLeft.lines).toContain('✗ shell Start the dev server')
  expect(oneLeft.lines).toContain(' failed · exit 1')
  expect(oneLeft.lines).toContain('exit 1')

  // TaskStop ends the monitor, and the session reads as idle again
  await $.tool.call({ tool: 'TaskStop', task_id: 'm1' })
  const idle = await draw($)
  expect(idle.lines).toContain('○ Idle')
  expect(idle.lines).toContain('0 running')
  const finished = await draw($, ['fleet'])
  expect(finished.lines).toContain('Watch the log')
  expect(finished.texts.find(element => element.text === '■')).toBeDefined()
})

test('The turn-end list of background work ends shells it no longer names and adds ones the pane missed', async ($, on) => {
  stubSession(on)
  stubPane(on)
  stubBackground(on)

  await start($)
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', run_in_background: true })
  await $.classic.Stop({
    stop_hook_active: false,
    background_tasks: [{ id: 'b9', type: 'shell', status: 'running', description: 'Run the test watcher', command: 'npm test -- --watch' }],
  })

  const { lines } = await draw($, ['fleet', 'runner-b9'])
  expect(lines).toContain('1 running')
  expect(lines).toContain('Run the test watcher')
  // The open runner shows its whole command
  expect(lines).toContain('npm test -- --watch')
  expect(lines).toContain('✓')
})

test('After a reload, background shells still running are found in the transcript', async ($, on) => {
  stubSession(on)
  stubPane(on)
  stubBackground(on)
  const started = (id: string, description: string) => ({
    tool_use_id: 'call-' + id,
    tool: 'Bash',
    input: { command: 'npm run ' + id, description, run_in_background: true },
    result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: id },
    text: 'Command running in background with ID: ' + id + '. Output is being written to: /tmp/claude/tasks/' + id + '.output.',
  })
  const transcript = [
    { role: 'user', text: 'start the servers', toolUses: [] },
    { role: 'assistant', text: '', toolUses: [started('api', 'Start the API'), started('web', 'Start the web app'), started('gone', 'Old job')] },
    { role: 'user', text: '<task-notification>\n<task-id>web</task-id>\n<status>completed</status>\n</task-notification>', toolUses: [] },
  ] as SessionMessage[]
  on('session.messages', () => ({ value: transcript }))
  on('fs.stat', ($, e) =>
    e.path.includes('gone') ? { deny: 'missing' } : { value: { kind: 'file', size: 10, mtimeMs: NOW, isLink: false } },
  )

  await start($)
  const { lines } = await draw($)
  expect(lines).toContain('◐ Background')
  expect(lines).toContain('1 running')
  expect(lines).toContain('Start the API')
  expect(lines).not.toContain('Start the web app')
  expect(lines).not.toContain('Old job')
})

test('Files changed sums the files by folder, most edited first', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('tool.call', () => ({ result: 'ok' }))
  const edit = (path: string, times = 1) =>
    Array.from({ length: times }, () => $.tool.call({ tool: 'Edit', file_path: path, old_string: 'a', new_string: 'b' }))

  await start($)
  for (const path of ['/work/src/ui/a.tsx', '/work/src/ui/b.tsx', '/work/src/ui/deep/c.tsx']) await Promise.all(edit(path, 2))
  await Promise.all(edit('/work/README.md', 3))
  await Promise.all(edit('/work/src/api/server.ts'))
  for (const path of ['/work/docs/a.md', '/work/test/a.test.ts', '/work/scripts/build.sh']) await Promise.all(edit(path))
  await Promise.all(edit('/Users/me/.claude/notes/todo.md'))

  const { lines } = await draw($, ['activity'])
  // The file in another folder of the machine is not counted
  expect(lines).toContain('8 files · 13 edits')
  expect(lines).toContain('  src/ui/')
  expect(lines).toContain('3 files')
  expect(lines).toContain('×6')
  expect(lines).toContain('  README.md')
  expect(lines).toContain('  +1 file outside the repository')
  expect(lines.some(line => line.includes('a.tsx'))).toBe(false)
  expect(lines.some(line => line.includes('server.ts'))).toBe(false)
  expect(lines).toContain('  +2 more files in 2 other places')
})

test('Initial keeps the first request after the timeline cap drops it', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))

  await start($)
  await $.turn.start({ text: 'Build the first version of the pane', turnId: 't0' })
  const one = await draw($, ['session'])
  expect(one.lines).not.toContain('Initial'.padEnd(9))
  for (let i = 1; i <= 60; i++) await $.turn.start({ text: 'request number ' + i + ' for the pane', turnId: 't' + i })

  const { lines } = await draw($, ['session'])
  expect(goalOf(lines)).toBe('request number 60 for the pane')
  expect(lines).toContain('Initial'.padEnd(9))
  expect(lines.some(line => line.startsWith('Build the first version'))).toBe(true)
})

test('Initial comes from the summary after a compaction, and is cut short', async ($, on) => {
  stubSession(on)
  stubPane(on)
  const long = 'The user wants to build a side pane that tracks the work, the PRs and the tasks of a session in great detail, with many long rows.'
  const transcript: SessionMessage[] = [
    {
      role: 'user',
      text: 'This session is being continued from a previous conversation.\n1. **Primary request and intent**\n   - ' + long + '\n2. **Key**',
      toolUses: [],
    },
    { role: 'user', text: 'Now add an Initial row to the pane', toolUses: [] },
  ]
  on('session.messages', () => ({ value: transcript }))

  await start($)

  const { lines } = await draw($, ['session'])
  expect(goalOf(lines)).toBe('Now add an Initial row to the pane')
  const started = lines.find(line => line.startsWith('The user wants to build'))
  expect(started).toBeDefined()
  expect(lines.join('\n')).not.toContain('many long rows')
})

test('PRs shows at most six, the branch PR first and then the latest opened, each once', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('agent.list', () => ({ value: [] }))
  on('session.repo', () => ({ value: { root: '/work', remote: 'git@github.com:acme/app.git', internal: false, name: null } }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: OPEN_PR, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  const urlOf = (command: string) => 'https://github.com/acme/' + command.split(' ').pop()
  on('tool.call', ($, e) => {
    const url = e.tool === 'Bash' ? urlOf(e.command) : ''
    return { result: { stdout: url + '\n', stderr: '', interrupted: false }, text: url }
  })

  await start($)
  await $.command.run(TOGGLE)
  // The branch PR is one of them, and one is in another repository
  for (const pull of ['app/pull/42', 'app/pull/50', 'app/pull/51', 'app/pull/52', 'app/pull/53', 'app/pull/54', 'app/pull/55', 'api/pull/7']) {
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill ' + pull })
  }

  const { lines } = await drawAfterPrCheck($, lines => lines.includes('#42 Add the session pane'))
  expect(lines.filter(line => line.startsWith('#42'))).toEqual(['#42 Add the session pane'])
  expect(lines.filter(line => /^(app|api)#\d+$/.test(line))).toEqual(['app#52', 'app#53', 'app#54', 'app#55', 'api#7'])
  expect(lines).toContain('+2 earlier')
})

test('Tasks folds the finished ones of a long list into one row', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('tool.call', () => ({ result: {} }))

  await start($)
  const todos = Array.from({ length: 10 }, (_, i) => ({
    content: 'Task ' + (i + 1),
    status: i < 6 ? ('completed' as const) : i === 6 ? ('in_progress' as const) : ('pending' as const),
    activeForm: 'Doing task ' + (i + 1),
  }))
  await $.tool.call({ tool: 'TodoWrite', todos })

  const { lines } = await draw($)
  expect(lines).toContain('6/10')
  expect(lines).toContain('6 tasks done')
  expect(lines).not.toContain('Task 1')
  for (const name of ['Task 7', 'Task 8', 'Task 10']) expect(lines).toContain(name)
})

test('A subagent\'s background command stays under Recent commands, and empty token rows are left out', async ($, on) => {
  stubSession(on)
  stubPane(on)
  stubBackground(on)

  await start($)
  const fresh = await draw($)
  expect(fresh.lines).not.toContain('Tokens'.padEnd(9))
  const fromSubagent = { agentId: 'agent-1' }
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', description: 'Start the dev server', run_in_background: true, ...fromSubagent })

  const { lines } = await draw($, ['activity'])
  expect(lines).toContain('Recent commands')
  expect(lines).toContain('Start the dev server')
  expect(lines).not.toContain('Background')
})

test('Opened PRs name their owner when two repositories share a name', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('agent.list', () => ({ value: [] }))
  on('session.repo', () => ({ value: null }))
  on('tool.call', ($, e) => {
    const url = e.tool === 'Bash' ? 'https://github.com/' + e.command.split(' ').pop() : ''
    return { result: { stdout: url + '\n', stderr: '', interrupted: false }, text: url }
  })

  await start($)
  await $.command.run(TOGGLE)
  for (const pull of ['acme/api/pull/7', 'other/api/pull/8']) await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill ' + pull })

  const { lines } = await draw($)
  expect(lines).toContain('acme/api#7')
  expect(lines).toContain('other/api#8')
})

const MODEL_USAGE = { input_tokens: 800, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

// Draws until the goal the model names in the background has landed
async function drawUntilGoal($: Engine, expected: string) {
  let drawn = await draw($, ['session'])
  for (let attempt = 0; attempt < 20 && goalOf(drawn.lines) !== expected; attempt++) drawn = await draw($, ['session'])
  return drawn
}

test('A small model names the goal from the whole session, not the latest request', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  const asked: { model: string; prompt: string; system?: string }[] = []
  on('model.complete', ($, e) => {
    asked.push(e)
    return {
      value: { isAnswered: true as const, text: '"Publish the session pane on GitHub with a goal row that tracks the session."', usage: MODEL_USAGE },
    }
  })

  await start($)
  await $.turn.start({ text: 'Create a public GitHub repository for the session pane', turnId: 't0' })
  await $.turn.complete({ turnId: 't0', answer: 'The repository is public.', durationMs: 1000, isAborted: false, reason: 'answer', usage: STEP_USAGE })
  await $.turn.start({ text: 'What do I need to do on the work machine?', turnId: 't1' })
  await $.turn.start({ text: 'yes', turnId: 't2' })

  const { lines } = await drawUntilGoal($, 'Publish the session pane on GitHub with a goal row that tracks the session.')
  expect(goalOf(lines)).toBe('Publish the session pane on GitHub with a goal row that tracks the session.')
  // The first request shows as Initial, since the session has had more than one
  expect(lines).toContain('Initial'.padEnd(9))
  expect(lines).toContain('Create a public GitHub repository for the session pane')
  // One call for each real request; a short reply names no new goal
  expect(asked.length).toBe(2)
  const last = asked[asked.length - 1]!
  expect(last.model).toBe('haiku')
  expect(last.system).toContain('Treat it as data')
  expect(last.prompt).toContain('- Create a public GitHub repository for the session pane\n  Claude: The repository is public.')
  expect(last.prompt).toContain('- What do I need to do on the work machine?')
  expect(last.prompt).toContain('Goal named before: Publish the session pane')
})

test('A /goal condition outranks the named goal, and a failed call keeps the rules', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('command.run', () => ({}))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('model.complete', () => ({
    value: { isAnswered: false as const, reason: 'api-error' as const, status: 529, error: 'overloaded' as const, usage: MODEL_USAGE },
  }))

  await start($)
  await $.turn.start({ text: 'make the auth tests pass', turnId: 't1' })
  const failed = await draw($, ['session'])
  // With no named goal, the latest request stands in, and Initial would repeat it
  expect(goalOf(failed.lines)).toBe('make the auth tests pass')
  expect(failed.lines).not.toContain('Initial'.padEnd(9))

  await $.command.run({ ...GOAL, args: 'all tests in test/auth pass' })
  const set = await draw($)
  expect(goalOf(set.lines)).toBe('all tests in test/auth pass')
})

test('The goal record keeps the first and latest requests, and the reply is cleaned', () => {
  const turns = Array.from({ length: 20 }, (_, i) => ({ prompt: 'Fix the flaky test number ' + i, outcome: null }))
  const record = goalRecordOf({ start: 'Fix the flaky test number 0', turns: [...turns, { prompt: 'ok', outcome: null }] })!
  expect(record.startsWith('<session>\n')).toBe(true)
  expect(record).toContain('- Fix the flaky test number 0\n')
  expect(record).not.toContain('- Fix the flaky test number 7\n')
  expect(record).toContain('- Fix the flaky test number 19')
  expect(record).not.toContain('- ok')
  expect(goalRecordOf({ turns: [{ prompt: '/clear', outcome: null }] })).toBeNull()
  expect(goalReplyOf('**Goal:** "Ship the pane."\nBecause the user asked.')).toBe('Ship the pane.')
  expect(goalReplyOf('The goal is to install the mod.')).toBe('Install the mod.')
  expect(goalReplyOf('  \n')).toBeNull()
})

test('A header press toggles its section, and the footer folds them all', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('tool.call', () => ({ result: { oldTodos: [], newTodos: [] } }))

  await start($)
  await $.tool.call({
    tool: 'TodoWrite',
    todos: [
      { content: 'Read the spec', status: 'in_progress', activeForm: 'Reading the spec' },
      { content: 'Write the mod', status: 'pending', activeForm: 'Writing the mod' },
    ],
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const titles = async () => (await ui.findAll({ type: 'Text' })).map(element => element.text).filter(text => /^[▸▾] /.test(text))
  const rows = async () => (await ui.findAll({ type: 'Text' })).map(element => element.text)
  const footer = async () => (await ui.find({ type: 'Button', key: 'fold-all' }))?.text

  // Tasks starts full, and the others compact
  expect(await titles()).toEqual(['▸ Session', '▸ Usage', '▾ Tasks'])
  expect(await footer()).toContain('expand all')
  await ui.press({ key: 'fold-usage' })
  expect(await titles()).toEqual(['▸ Session', '▾ Usage', '▾ Tasks'])
  await ui.press({ key: 'fold-tasks' })
  expect(await titles()).toEqual(['▸ Session', '▾ Usage', '▸ Tasks'])
  // The compact Tasks shows the task in progress only
  expect(await rows()).toContain('Read the spec')
  expect(await rows()).not.toContain('Write the mod')
  await ui.unmount()

  // The view stays across draws
  const again = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const after = (await again.findAll({ type: 'Text' })).map(element => element.text).filter(text => /^[▸▾] /.test(text))
  expect(after).toEqual(['▸ Session', '▾ Usage', '▸ Tasks'])
  await again.press({ key: 'fold-all' })
  expect((await again.findAll({ type: 'Text' })).map(element => element.text).filter(text => /^[▸▾] /.test(text))).toEqual([
    '▾ Session',
    '▾ Usage',
    '▾ Tasks',
  ])
  expect((await again.find({ type: 'Button', key: 'fold-all' }))?.text).toContain('fold all')
  expect((await again.find({ type: 'Button', key: 'fold-all' }))?.text).not.toContain('expand')
  await again.press({ key: 'fold-all' })
  expect((await again.findAll({ type: 'Text' })).map(element => element.text).filter(text => /^[▸▾] /.test(text))).toEqual([
    '▸ Session',
    '▸ Usage',
    '▸ Tasks',
  ])
  expect((await again.find({ type: 'Button', key: 'fold-all' }))?.text).toContain('expand all')
  await again.unmount()
})

// What a SubagentStop carries besides the agent and its last words
const STOPPED = { stop_hook_active: false, agent_type: 'general-purpose', agent_transcript_path: '/tmp/agent.jsonl' }

// The agents the engine lists carry more than the pane reads, so the helper fills in the rest
const agentInfo = (id: string, status: AgentInfo['status'], extra: Partial<AgentInfo> = {}) =>
  ({
    id,
    kind: 'local_agent',
    type: 'general-purpose',
    description: 'Agent ' + id,
    status,
    label: '',
    startTime: NOW,
    cwd: '/work',
    tokenCount: 0,
    ...extra,
  }) as AgentInfo

test('Fleet lists failed agents first, then running ones, and folds the rest into one row', async ($, on) => {
  stubSession(on)
  stubPane(on)
  let listed: AgentInfo[] = []
  on('agent.list', () => ({ value: listed }))
  on('classic.SubagentStop', () => ({}))

  await start($)
  listed = [
    agentInfo('a1', 'running', { name: 'R2 review', label: 'Reading TerminalHost.swift', tokenCount: 212_000, startTime: NOW - 252_000, cost: { usd: 1.25 } }),
    agentInfo('a2', 'waiting', { name: 'Gate watcher', startTime: NOW - 10_000 }),
    agentInfo('a3', 'failed', { name: 'M27 repair', startTime: NOW - 100_000 }),
    agentInfo('a4', 'completed', { name: 'Old scan', startTime: NOW - 300_000, cost: { usd: 0.5 } }),
  ]
  await $.classic.SubagentStop({ ...STOPPED, agent_id: 'a3', last_assistant_message: 'error: AgentTable test failed' })

  const { texts, lines } = await draw($)
  expect(lines).toContain('▸ Fleet')
  // A waiting agent still has work in flight, so it counts
  expect(lines).toContain('2 running')
  expect(lines).toContain(' · 1 failed')
  expect(lines).toContain('◐ Background')
  expect(lines).toContain('2 agents')
  expect(lines).not.toContain('○ Idle')
  // Failed first, then running by age, and the waiting one shows its status word
  const at = (name: string) => lines.indexOf(name)
  expect(at('M27 repair')).toBeGreaterThan(0)
  expect(at('M27 repair')).toBeLessThan(at('R2 review'))
  expect(at('R2 review')).toBeLessThan(at('Gate watcher'))
  expect(lines).toContain('Reading TerminalHost.swift')
  expect(lines).toContain('error: AgentTable test failed')
  expect(lines).toContain('212k')
  expect(lines).toContain('4m 12s')
  expect(lines).toContain('waiting')
  expect(lines.filter(line => line === 'agent')).toHaveLength(3)
  expect(texts.find(element => element.text === '✗')?.props.color).toBe('error')
  expect(texts.find(element => element.text === '◌')).toBeDefined()
  // The compact form folds the finished agent, with what the agents cost
  expect(lines).not.toContain('Old scan')
  expect(lines).toContain('1 finished · $1.75')

  // The full form lists the finished one too, under its row
  const full = await draw($, ['fleet'])
  expect(full.lines).toContain('Old scan')
  expect(full.lines.indexOf('1 finished · $1.75')).toBeLessThan(full.lines.indexOf('Old scan'))

  // The engine drops the agents it lists, and the pane keeps their records
  listed = []
  await $.classic.SubagentStop({ ...STOPPED, agent_id: 'a1', last_assistant_message: 'All done.' })
  const kept = await draw($, ['fleet'])
  for (const name of ['R2 review', 'Gate watcher', 'M27 repair', 'Old scan']) expect(kept.lines).toContain(name)
  expect(kept.lines).toContain('0 running')
})

const LANE_COMMAND = 'nice -n 5 /opt/orch/dispatch-codex.sh /work/runs/r1 M27-u4 gpt-6.1-sol high main'
const LANE_LOG = '/work/runs/r1/logs/M27-u4.log'

test('A Codex lane shows its unit and short model, and its progress comes from the lane log', async ($, on) => {
  const clock = stubSession(on)
  stubPane(on)
  on('session.repo', () => ({ value: null }))
  on('agent.list', () => ({ value: [] }))
  const runs: string[][] = []
  on('process.run', ($, e) => {
    runs.push([...e.argv])
    const isLog = e.argv[0] === 'tail' && e.argv[3] === LANE_LOG
    const stdout = isLog ? 'exec\n/bin/zsh -lc \'npm test -- --run\' in /work/runs/r1\n2026-10-09T18:00:01Z ERROR noisy\n' : ''
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', () => ({
    result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b2' },
    text: 'Command running in background with ID: b2. Output is being written to: /tmp/claude/tasks/b2.output.',
  }))

  await start($)
  await $.command.run(TOGGLE)
  await $.tool.call({ tool: 'Bash', command: LANE_COMMAND, description: 'Run unit M27-u4', run_in_background: true, tool_use_id: 'call-lane' })
  await clock.advance(3000)

  const { lines } = await draw($)
  expect(lines).toContain('codex')
  expect(lines).not.toContain('shell')
  expect(lines).toContain('M27-u4 sol')
  // The log line shows as the progress, as the command inside the shell wrapper
  expect(lines).toContain('npm test -- --run')
  // It reads the last 60 lines of the lane log, and not the output file of the shell
  expect(runs).toContainEqual(['tail', '-n', '60', LANE_LOG])
  expect(runs.some(argv => argv.includes('/tmp/claude/tasks/b2.output'))).toBe(false)

  // The open runner names its model, effort and run directory
  const open = await draw($, ['fleet', 'runner-b2'])
  expect(open.lines).toContain('gpt-6.1-sol · high')
  expect(open.lines).toContain('/work/runs/r1')
  expect(open.lines).toContain('npm test -- --run')
})

test('A notification sets the exit code, and corrects a shell the turn end took for done', async ($, on) => {
  stubSession(on)
  stubPane(on)
  stubBackground(on)

  await start($)
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', description: 'Start the dev server', run_in_background: true, tool_use_id: 'call-1' })
  // The turn-end list no longer names the shell, so the pane takes it for done
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] })
  const assumed = await draw($, ['fleet'])
  expect(assumed.texts.find(element => element.text === '✓')?.props.color).toBe('success')
  expect(assumed.lines).toContain('1 finished')
  expect(assumed.lines.some(line => line.startsWith('✗'))).toBe(false)

  // Its notification says it failed, with the exit code
  await $.prompt.submit({
    text: '<task-notification>\n<task-id>b1</task-id>\n<status>failed</status>\n<summary>Background command failed (exit code 2)</summary>\n</task-notification>',
    origin: { kind: 'task-notification' },
    wait: false,
  })
  const failed = await draw($, ['fleet'])
  expect(failed.lines).toContain('exit 2')
  expect(failed.lines).toContain('✗ shell Start the dev server')
  expect(failed.lines).toContain(' failed · exit 2')
  expect(failed.lines).toContain(' · 1 failed')
  expect(failed.texts.find(element => element.text === 'exit 2')?.props.color).toBe('error')
  // The first count was undone, so the finished runner is counted once
  expect(failed.lines.some(line => /^\d+ finished/.test(line))).toBe(false)
})

test('A runner opens and closes on a press, and its copy buttons copy the command and the output path', async ($, on) => {
  stubSession(on)
  stubPane(on)
  stubBackground(on)
  const copied: string[] = []
  on('ui.copy', ($, e) => {
    copied.push(e.text)
    return { value: { isCopied: true } }
  })

  await start($)
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', description: 'Start the dev server', run_in_background: true, tool_use_id: 'call-1' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const buttons = async () => (await ui.findAll({ type: 'Button' })).map(element => element.key)
  expect(await buttons()).toContain('runner-b1')
  expect(await buttons()).not.toContain('copy-command-b1')

  await ui.press({ key: 'runner-b1' })
  expect(await buttons()).toEqual(expect.arrayContaining(['copy-command-b1', 'copy-output-b1']))
  expect((await ui.findAll({ type: 'Text' })).map(element => element.text)).toContain('npm run dev')
  await ui.press({ key: 'copy-command-b1' })
  await ui.press({ key: 'copy-output-b1' })
  expect(copied).toEqual(['npm run dev', SHELL_OUTPUT])

  await ui.press({ key: 'runner-b1' })
  expect(await buttons()).not.toContain('copy-command-b1')
  await ui.unmount()
})

// A promise a test settles itself, to hold a call open
function gate() {
  let open!: () => void
  const closed = new Promise<void>(resolve => (open = resolve))
  return { closed, open }
}

const QUESTION = {
  tool: 'AskUserQuestion' as const,
  tool_use_id: 'ask-1',
  questions: [{ question: 'Which one?', header: 'Pick', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }], multiSelect: false }],
}

const alertOf = (lines: string[]) => lines.find(line => line.startsWith('▲ Claude waits for'))

test('A question and a plan to approve show an alert while their calls are open', async ($, on) => {
  stubSession(on)
  stubPane(on)
  const question = gate()
  const approval = gate()
  on('tool.call', async ($, e) => {
    if (e.tool === 'AskUserQuestion') await question.closed
    if (e.tool === 'ExitPlanMode') await approval.closed
    return { result: {} }
  })

  await start($)
  expect(alertOf((await draw($)).lines)).toBeUndefined()

  const asked = $.tool.call(QUESTION)
  const waiting = await drawAfterPrCheck($, lines => alertOf(lines) !== undefined)
  expect(alertOf(waiting.lines)).toBe('▲ Claude waits for your answer')
  const alert = waiting.texts.find(element => element.text === '▲ Claude waits for your answer')
  expect(alert?.props.color).toBe('warning')
  expect(alert?.props.bold).toBe(true)
  // The alert comes first and says the wait once, with the time it has lasted
  expect(waiting.lines[0]).toBe('▲ Claude waits for your answer')
  expect(waiting.lines[1]).toBe('0s')
  expect(waiting.lines).not.toContain('▲ Waiting for you')

  // A plan to approve outranks a question
  const planned = $.tool.call({ tool: 'ExitPlanMode', tool_use_id: 'plan-1' })
  const both = await drawAfterPrCheck($, lines => alertOf(lines) === '▲ Claude waits for plan approval')
  expect(alertOf(both.lines)).toBe('▲ Claude waits for plan approval')
  approval.open()
  await planned
  expect(alertOf((await draw($)).lines)).toBe('▲ Claude waits for your answer')
  question.open()
  await asked
  const done = await draw($)
  expect(alertOf(done.lines)).toBeUndefined()
  expect(done.lines).not.toContain('▲ Waiting for you')
})

test('A permission prompt shows an alert after 1500 ms, and an allow or a deny clears it', async ($, on) => {
  const clock = stubSession(on)
  stubPane(on)
  on('tool.check', () => ({ decision: 'ask' as const }))
  on('tool.run', () => ({ result: { stdout: '', stderr: '', interrupted: false } }))
  on('tool.call', ($, e) => (e.tool_use_id === 'denied' ? { deny: 'The person declined this call.' } : { result: { stdout: '', stderr: '', interrupted: false } }))
  const check = (id: string, approver: 'person' | 'host' = 'person') =>
    $.tool.check({ tool: 'Bash', input: { command: 'rm -rf build' }, tool_use_id: id, approver })

  await start($)
  // A decider that answers at once leaves no wait to show
  expect((await check('p1')).decision).toBe('ask')
  expect(alertOf((await draw($)).lines)).toBeUndefined()
  await clock.advance(1600)
  const shown = await draw($)
  expect(alertOf(shown.lines)).toBe('▲ Claude waits for permission · Bash')

  // An allow reaches tool.run, which clears the wait
  await $.tool.run({ tool: 'Bash', command: 'rm -rf build', tool_use_id: 'p1' })
  expect(alertOf((await draw($)).lines)).toBeUndefined()

  // A deny never reaches tool.run, and the call hook clears the wait
  await check('denied')
  await clock.advance(1600)
  expect(alertOf((await draw($)).lines)).toBe('▲ Claude waits for permission · Bash')
  const refused = await $.tool.call({ tool: 'Bash', command: 'rm -rf build', tool_use_id: 'denied' })
  expect(refused.isError).toBe(true)
  expect(alertOf((await draw($)).lines)).toBeUndefined()

  // Only a prompt a person answers is a wait
  await check('host-1', 'host')
  await clock.advance(1600)
  expect(alertOf((await draw($)).lines)).toBeUndefined()
})

test('An MCP elicitation shows an alert until its result', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('classic.Elicitation', () => ({}))
  on('classic.ElicitationResult', () => ({}))

  await start($)
  await $.classic.Elicitation({ mcp_server_name: 'docs', message: 'Pick a space', elicitation_id: 'el-1' })
  const waiting = await draw($)
  expect(alertOf(waiting.lines)).toBe('▲ Claude waits for your answer')
  await $.classic.ElicitationResult({ mcp_server_name: 'docs', elicitation_id: 'el-1', action: 'accept' })
  expect(alertOf((await draw($)).lines)).toBeUndefined()
})

test('A new session start drops a wait that a reload left in the state', async ($, on) => {
  stubSession(on)
  stubPane(on)
  const question = gate()
  on('tool.call', async () => {
    await question.closed
    return { result: {} }
  })

  await start($)
  const asked = $.tool.call(QUESTION)
  await drawAfterPrCheck($, lines => alertOf(lines) !== undefined)
  // The session starts again: the registry is empty, the state still holds the wait
  await start($)
  const restarted = await draw($)
  expect(alertOf(restarted.lines)).toBeUndefined()
  expect(restarted.lines).not.toContain('▲ Waiting for you')
  // The call that was open ends later, and nothing comes back
  question.open()
  await asked
  expect(alertOf((await draw($)).lines)).toBeUndefined()
})

const failNotice = (id: string, code: number) =>
  '<task-notification>\n<task-id>' + id + '</task-id>\n<status>failed</status>\n<summary>Background command failed (exit code ' + code + ')</summary>\n</task-notification>'

test('A failed runner shows an alert that a press or a new prompt acknowledges', async ($, on) => {
  const clock = stubSession(on)
  stubPane(on)
  stubBackground(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  const fail = async (id: string, code: number) =>
    $.prompt.submit({ text: failNotice(id, code), origin: { kind: 'task-notification' }, wait: false })
  // The name and the exit code are two texts, so a narrow pane cuts the name first
  const failedAlert = (lines: string[]) => {
    const head = lines.find(line => line.startsWith('✗ shell'))
    return head === undefined ? undefined : head + lines[lines.indexOf(head) + 1]
  }

  await start($)
  await $.tool.call({ tool: 'Bash', command: 'npm run a', description: 'Run job a', run_in_background: true, tool_use_id: 'call-a' })
  await $.tool.call({ tool: 'Bash', command: 'npm run b', description: 'Run job b', run_in_background: true, tool_use_id: 'call-b' })
  await clock.advance(1000)
  await fail('b1', 3)
  const first = await draw($)
  expect(failedAlert(first.lines)).toBe('✗ shell Run job a failed · exit 3')
  expect(first.texts.find(element => element.text === '✗ shell Run job a')?.props.color).toBe('error')

  // A press on the alert acknowledges it, and the runner leaves the compact list
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'ack-failures' })
  const texts = async () => (await ui.findAll({ type: 'Text' })).map(element => element.text)
  expect(failedAlert(await texts())).toBeUndefined()
  expect((await ui.findAll({ type: 'Button' })).map(element => element.key)).not.toContain('runner-b1')
  await ui.unmount()
  // It still counts in the header
  expect((await draw($)).lines).toContain(' · 1 failed')

  // A new failure alerts again, and a new prompt acknowledges it
  await clock.advance(1000)
  await fail('b2', 4)
  expect(failedAlert((await draw($)).lines)).toBe('✗ shell Run job b failed · exit 4')
  // A notice from the harness is no prompt of the person, so it leaves the alert
  await clock.advance(1000)
  await $.turn.start({ text: '[Cross-session idle notice] "plan-x", which you asked to be notified about, is idle now', turnId: 't0' })
  expect(failedAlert((await draw($)).lines)).toBe('✗ shell Run job b failed · exit 4')
  await clock.advance(1000)
  await $.turn.start({ text: 'what failed?', turnId: 't1' })
  expect(failedAlert((await draw($)).lines)).toBeUndefined()
})

const PR_WITH = (extra: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(OPEN_PR), ...extra })

// Starts a session whose branch PR the test can change, and draws after the first check
function stubBranchPr(on: On, pr: { json: string }) {
  stubSession(on)
  stubPane(on)
  on('agent.list', () => ({ value: [] }))
  on('session.repo', () => ({ value: { root: '/work', remote: 'git@github.com:acme/app.git', internal: false, name: null } }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: pr.json, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
}

test('A PR with failed checks shows an alert with its link', async ($, on) => {
  stubBranchPr(on, { json: OPEN_PR })
  await start($)
  await $.command.run(TOGGLE)
  const failed = await drawAfterPrCheck($, lines => lines.includes('#42 Add the session pane'))
  expect(failed.lines).toContain('✗ PR #42 checks failed')
  expect(failed.texts.find(element => element.text === '✗ PR #42 checks failed')?.props.color).toBe('error')
  // The alert wraps, so a narrow pane keeps the problem in sight
  expect(failed.texts.find(element => element.text === '✗ PR #42 checks failed')?.props.wrap).toBe('wrap')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const links = await ui.findAll({ type: 'Link' })
  expect(links.some(link => link.props.href === 'https://github.com/acme/app/pull/42')).toBe(true)
  await ui.unmount()
})

test('A PR alert names both problems, and a PR that is not open has none', async ($, on) => {
  const pr = { json: PR_WITH({ reviewDecision: 'CHANGES_REQUESTED' }) }
  stubBranchPr(on, pr)
  await start($)
  await $.command.run(TOGGLE)
  const both = await drawAfterPrCheck($, lines => lines.includes('#42 Add the session pane'))
  expect(both.lines).toContain('✗ PR #42 checks failed · changes requested')

  // Only changes requested, with the checks passing
  pr.json = PR_WITH({ reviewDecision: 'CHANGES_REQUESTED', statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }] })
  await $.command.run(TOGGLE)
  await $.command.run(TOGGLE)
  const changes = await drawAfterPrCheck($, lines => lines.includes('✗ PR #42 changes requested'))
  expect(changes.lines).toContain('✗ PR #42 changes requested')

  // A merged PR needs nobody
  pr.json = PR_WITH({ state: 'MERGED' })
  await $.command.run(TOGGLE)
  await $.command.run(TOGGLE)
  const merged = await drawAfterPrCheck($, lines => !lines.some(line => line.startsWith('✗ PR')))
  expect(merged.lines.some(line => line.startsWith('✗ PR'))).toBe(false)
})

test('Activity counts repository files only, and shows the latest failed command', async ($, on) => {
  const clock = stubSession(on)
  stubPane(on)
  on('tool.call', ($, e) =>
    e.tool === 'Bash' && e.command === 'npm test' ? { result: 'Exit code 1', text: 'Exit code 1', isError: true } : { result: 'ok' },
  )

  await start($)
  const edit = (path: string) => $.tool.call({ tool: 'Edit', file_path: path, old_string: 'a', new_string: 'b' })
  await edit('/work/src/app.ts')
  await edit('/work/src/app.ts')
  // These are outside the repository, in a worktree, a scratchpad and installed packages
  for (const path of ['/tmp/notes.md', '/work/.claude/worktrees/w1/a.ts', '/work/scratchpad/n.md', '/work/node_modules/pkg/index.js']) await edit(path)
  await $.tool.call({ tool: 'Bash', command: 'npm test', description: 'Run the tests' })
  await $.tool.call({ tool: 'Bash', command: 'git status' })
  await clock.advance(125_000)

  const compact = await draw($)
  // A folder with one changed file shows the folder, not the file
  expect(compact.lines).toContain('1 file · 2 edits · src/')
  expect(compact.lines).toContain('2 run · 1 failed')
  // The latest failed command, with how long ago
  expect(compact.lines).toContain('Run the tests')
  expect(compact.lines).toContain(' · 2m ago')
  expect(compact.texts.find(element => element.text === '✗ ')?.props.color).toBe('error')

  const full = await draw($, ['activity'])
  expect(full.lines).toContain('1 file · 2 edits')
  expect(full.lines).toContain('  src/app.ts')
  expect(full.lines).toContain('  +4 files outside the repository')
  for (const outside of ['notes.md', 'worktrees', 'scratchpad', 'node_modules']) expect(full.lines.some(line => line.includes(outside))).toBe(false)
})

test('Plan limits of a model get a short label that fits the label column', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('session.measure', ($, e) => ({ changed: e.changed }))
  on('agent.list', () => ({ value: [] }))

  await start($)
  await $.session.measure({
    ...USAGE,
    rateLimits: [
      { kind: 'seven_day_opus', percentUsed: 30, resetsAt: '2026-10-12T14:00:00Z' },
      { kind: 'seven_day_sonnet', percentUsed: 20, resetsAt: '2026-10-12T14:00:00Z' },
      { kind: 'a_very_long_limit_kind', percentUsed: 10, resetsAt: '2026-10-12T14:00:00Z' },
    ],
    changed: ['rateLimits'],
  })
  const { lines } = await draw($, ['usage'])
  const labels = lines.filter(line => line.length === 9 && line.trim() !== '')
  expect(labels).toContain('opus     ')
  expect(labels).toContain('sonnet   ')
  expect(labels).toContain('a very …'.padEnd(9))
  expect(lines.some(line => line.startsWith('seven'))).toBe(false)
})

test('laneOf reads the Codex lane a command starts', () => {
  const home = '/home/me'
  const lane = (run: string, unit: string, model: string | null, effort: string | null, runDir: string | null, logFile: string | null) => ({
    unit,
    model,
    effort,
    runDir,
    logFile,
  })
  const plain = lane('', 'M27-u4', 'gpt-6.1-sol', 'high', '/work/runs/r1', '/work/runs/r1/logs/M27-u4.log')
  expect(laneOf('dispatch-codex.sh /work/runs/r1 M27-u4 gpt-6.1-sol high main', '/work', home)).toEqual(plain)
  expect(laneOf('/opt/orch/dispatch-codex.sh /work/runs/r1 M27-u4 gpt-6.1-sol high main', '/work', home)).toEqual(plain)
  // Wrappers and variables in front of the script
  expect(laneOf('FOO=1 nohup nice -n 5 /opt/dispatch-codex.sh /work/runs/r1 M27-u4 gpt-6.1-sol high main', '/work', home)).toEqual(plain)
  expect(laneOf('env A=b time exec /opt/dispatch-codex.sh /work/runs/r1 M27-u4 gpt-6.1-sol high main', '/work', home)).toEqual(plain)
  expect(laneOf('cd /work && /opt/dispatch-codex.sh runs/r1 M27-u4 gpt-6.1-sol high main', '/elsewhere', home)).toEqual(plain)
  // The whole command inside a shell wrapper
  expect(laneOf("bash -c '/opt/dispatch-codex.sh /work/runs/r1 M27-u4 gpt-6.1-sol high main'", '/work', home)).toEqual(plain)
  expect(laneOf('zsh -lc "cd /work && nice /opt/dispatch-codex.sh runs/r1 M27-u4 gpt-6.1-sol high main"', '/other', home)).toEqual(plain)
  // Quoted words, ~ and $HOME, and a relative run directory
  expect(laneOf('/opt/dispatch-codex.sh "/work/runs/r 1" "M27-u4" gpt-6.1-sol high main', '/work', home)).toEqual(
    lane('', 'M27-u4', 'gpt-6.1-sol', 'high', '/work/runs/r 1', '/work/runs/r 1/logs/M27-u4.log'),
  )
  const homed = lane('', 'u1', 'gpt-6.1-sol', 'high', '/home/me/runs/r1', '/home/me/runs/r1/logs/u1.log')
  expect(laneOf('dispatch-codex.sh ~/runs/r1 u1 gpt-6.1-sol high main', '/work', home)).toEqual(homed)
  expect(laneOf('dispatch-codex.sh $HOME/runs/r1 u1 gpt-6.1-sol high main', '/work', home)).toEqual(homed)
  expect(laneOf('dispatch-codex.sh ${HOME}/runs/r1 u1 gpt-6.1-sol high main', '/work', home)).toEqual(homed)
  expect(laneOf('dispatch-codex.sh runs/r1 u1 gpt-6.1-sol high main', '/work', home)?.runDir).toBe('/work/runs/r1')
  // A rerun reads its own log
  expect(laneOf('dispatch-codex.sh /work/runs/r1 u1 gpt-6.1-sol high --rerun /work/prompt.md', '/work', home)?.logFile).toBe('/work/runs/r1/logs/u1-rerun.log')
  // A variable that is not set leaves its field out, and the unit stays when it is literal
  expect(laneOf('dispatch-codex.sh $RUN u1 $MODEL $EFFORT main', '/work', home)).toEqual(lane('', 'u1', null, null, null, null))
  expect(laneOf('dispatch-codex.sh /work/runs/r1 $UNIT gpt-6.1-sol high main', '/work', home)).toEqual(
    lane('', '$UNIT', 'gpt-6.1-sol', 'high', '/work/runs/r1', null),
  )
  // The project wrapper
  expect(laneOf('./scripts/orch.sh dispatch M28-u2', '/work', home)).toEqual(lane('', 'M28-u2', null, null, null, null))
  // Any other command is no lane
  expect(laneOf('npm run dev', '/work', home)).toBeNull()
  expect(laneOf('echo dispatch-codex.sh is a script', '/work', home)).toBeNull()
})

test('logLineOf takes the last meaningful line of a lane log', () => {
  expect(logLineOf('')).toBeNull()
  expect(logLineOf('exec\ncodex\n----\n====\n\n')).toBeNull()
  expect(logLineOf('building\nrunning tests\n')).toBe('running tests')
  expect(logLineOf('running tests\n2026-10-09T18:00:01.123Z ERROR failed to record rollout\n')).toBe('running tests')
  expect(logLineOf("/bin/zsh -lc 'npm test -- --run' in /work/runs/r1\n")).toBe('npm test -- --run')
  expect(logLineOf('/bin/bash -lc "git status --short" in /work\nexec\n')).toBe('git status --short')
  expect(logLineOf('\u001b[32mready\u001b[0m\n')).toBe('ready')
  expect(logLineOf('step one\n  \n')).toBe('step one')
})

test('isRepoFile accepts files inside the session directory only', () => {
  for (const path of ['src/app.ts', 'README.md', 'docs/scratch.md', '.github/workflows/ci.yml']) expect(isRepoFile(path)).toBe(true)
  for (const path of [
    '/tmp/notes.md',
    '/private/tmp/claude/x.ts',
    '/var/folders/ab/T/x',
    '/Users/me/other/repo/a.ts',
    '../sibling/a.ts',
    '.claude/worktrees/w1/a.ts',
    'scratchpad/notes.md',
    'pkg/scratchpad/notes.md',
    'node_modules/pkg/index.js',
    'web/node_modules/pkg/index.js',
  ]) {
    expect(isRepoFile(path)).toBe(false)
  }
})

test('Records from a version before get the fields they lack', () => {
  const shell = { id: 'b1', kind: 'shell', label: 'Run the gate', command: 'make gate', toolUseId: null, outputFile: null, startedAt: NOW, endedAt: null, status: 'failed', lastLine: 'boom' }
  expect(completeShell(shell as never)).toMatchObject({ exitCode: null, tail: ['boom'], lane: null, label: 'Run the gate' })
  const agent = { id: 'a1', type: 'general-purpose', description: 'Review repairs', status: 'running' }
  expect(completeAgent(agent as never, NOW)).toMatchObject({ startedAt: NOW, endedAt: null, tokens: 0, label: null, description: 'Review repairs' })
  const first = { version: VIEW_VERSION, full: { session: false, usage: false, fleet: false, tasks: true, prs: true, activity: false, timeline: false }, openRunner: null, ackAt: 0 }
  // A record of the current shape keeps what the person chose
  expect(completeView({ version: VIEW_VERSION, full: { fleet: true } } as never, first)).toEqual({ ...first, full: { ...first.full, fleet: true } })
  expect(completeView(null, first)).toEqual(first)
  // A record of an older shape gives way to the compact defaults, and keeps its acknowledgement
  const old = { full: { session: true, usage: true, fleet: true, tasks: true, prs: true, activity: true, timeline: true }, openRunner: 'a1', ackAt: 99 }
  expect(completeView(old as never, first)).toEqual({ ...first, ackAt: 99 })
})

test('Now is not idle while a subagent waits or has not started, and a teammate between turns is no work', async ($, on) => {
  stubSession(on)
  stubPane(on)
  let listed: AgentInfo[] = []
  on('agent.list', () => ({ value: listed }))
  on('classic.SubagentStop', () => ({}))

  await start($)
  listed = [agentInfo('a1', 'waiting', { name: 'Gate watcher' }), agentInfo('a2', 'pending', { name: 'Queued scan' })]
  await $.classic.SubagentStop({ ...STOPPED, agent_id: 'zz' })
  const held = await draw($)
  expect(held.lines).toContain('◐ Background')
  expect(held.lines).toContain('2 agents')
  expect(held.lines).not.toContain('○ Idle')

  listed = [agentInfo('a3', 'idle', { name: 'Teammate' })]
  await $.classic.SubagentStop({ ...STOPPED, agent_id: 'zz' })
  const resting = await draw($)
  expect(resting.lines).toContain('○ Idle')
})

test('A workflow counts as background work until its notification ends it', async ($, on) => {
  stubSession(on)
  stubPane(on)
  stubBackground(on)

  await start($)
  await $.tool.call({ tool: 'Workflow', script: "export const meta = { name: 'review-changes', description: 'Review' }", tool_use_id: 'call-w' } as never)
  const running = await draw($)
  expect(running.lines).toContain('◐ Background')
  expect(running.lines).toContain('1 workflow')
  expect(running.lines).toContain('review-changes')
  expect(running.lines.some(line => line.trim() === 'flow')).toBe(true)

  await $.prompt.submit({
    text: '<task-notification>\n<task-id>wf1</task-id>\n<status>completed</status>\n<summary>Workflow completed</summary>\n</task-notification>',
    origin: { kind: 'task-notification' },
    wait: false,
  })
  const ended = await draw($)
  expect(ended.lines).toContain('○ Idle')
})

test('A subagent turn the engine does not list, as in a workflow, shows as an agent at work', async ($, on) => {
  const clock = stubSession(on)
  stubPane(on)
  stubBackground(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))

  await start($)
  await $.turn.start({ text: 'Review the diff for bugs\nMore detail', turnId: 's1', agentId: 'w1' })
  await $.turn.start({ text: 'Check the tests', turnId: 's2', agentId: 'w2' })
  const working = await draw($)
  expect(working.lines).toContain('◐ Background')
  expect(working.lines).toContain('2 agents')
  expect(working.lines.some(line => line.startsWith('Review the diff for bugs'))).toBe(true)

  await $.turn.complete({ turnId: 's1', agentId: 'w1', answer: 'Done', durationMs: 1000, isAborted: false, reason: 'answer', usage: STEP_USAGE })
  expect((await draw($)).lines).toContain('1 agent')
  // A turn that never reports its end drops out after a long silence
  await clock.advance(16 * 60_000)
  expect((await draw($)).lines).toContain('○ Idle')
})

test('Working names the background runners, and monitors alone only watch', async ($, on) => {
  stubSession(on)
  stubPane(on)
  stubBackground(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))

  await start($)
  await $.turn.start({ text: 'watch the log', turnId: 't1' })
  await $.tool.call({ tool: 'Monitor', command: 'tail -f log', description: 'Watch the log', timeout_ms: 300_000, tool_use_id: 'call-2' })
  const working = await draw($)
  expect(working.lines).toContain('● Working')
  expect(working.lines).toContain('+1 background')

  await $.turn.complete({ turnId: 't1', answer: 'Watching', durationMs: 4_000, isAborted: false, reason: 'answer', usage: STEP_USAGE })
  const watching = await draw($)
  expect(watching.lines).toContain('◌ Watching')
  expect(watching.lines).toContain('1 monitor')
  expect(watching.lines).not.toContain('◐ Background')
  expect(watching.lines).not.toContain('○ Idle')
})

test('The activity summary counts each kind of runner that works now', () => {
  const runner = (kind: Runner['kind'], state: Runner['state'], status: string = state, startedAt: number | null = NOW): Runner => ({
    id: kind + state + status,
    kind,
    name: kind,
    state,
    status,
    startedAt,
    endedAt: null,
    tokens: 0,
    exitCode: null,
    note: null,
  })
  const mixed = activityOf([
    runner('agent', 'running', 'running', NOW - 5000),
    runner('agent', 'pending', 'waiting'),
    runner('agent', 'pending', 'idle'),
    runner('codex', 'running'),
    runner('flow', 'running'),
    runner('shell', 'failed'),
    runner('watch', 'running'),
  ])
  expect(mixed).toEqual({ count: 5, isWatchOnly: false, since: NOW - 5000, summary: '2 agents · 1 lane · 1 workflow · 1 monitor' })
  expect(activityOf([runner('watch', 'running')]).isWatchOnly).toBe(true)
  expect(activityOf([])).toEqual({ count: 0, isWatchOnly: false, since: null, summary: '' })
})

test('The turn-end list adds a workflow and a subagent the pane did not see start', async ($, on) => {
  stubSession(on)
  stubPane(on)
  stubBackground(on)

  await start($)
  await $.classic.Stop({
    stop_hook_active: false,
    background_tasks: [
      { id: 'wf9', type: 'workflow', status: 'running', description: 'Review the changed files' },
      { id: 'ag9', type: 'subagent', status: 'running', description: 'Repair the gate' },
    ],
  })
  const { lines } = await draw($)
  expect(lines).toContain('◐ Background')
  expect(lines).toContain('1 agent · 1 workflow')
  expect(lines).toContain('Repair the gate')

  // The next list no longer names them, so they have ended
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] })
  expect((await draw($)).lines).toContain('○ Idle')
})

// ---- Layout, harness frames, folding and the wait, as the pane draws them ----

type Tree = { type: string; props: Record<string, unknown>; children?: (Tree | string)[] }
const treeNodes = (node: Tree | string): Tree[] => (typeof node === 'string' ? [] : [node, ...(node.children ?? []).flatMap(treeNodes)])
const holdsButton = (node: Tree, key: string) => treeNodes(node).some(inner => inner.type === 'Button' && inner.props.key === key)
const treeText = (node: Tree | string): string =>
  typeof node === 'string' ? node : (node.children ?? []).map(treeText).join('')

// The Box that holds one runner's cells, and those cells
async function cellsOf($: Engine, key: string): Promise<Tree[]> {
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const root = (await ui.findAll({ type: 'Box' }))[0] as unknown as Tree
  await ui.unmount()
  const rows = treeNodes(root).filter(node => node.type === 'Box' && node.props.flexDirection === 'row' && holdsButton(node, key))
  const cells = rows[rows.length - 1]?.children ?? []
  return cells.filter((cell): cell is Tree => typeof cell !== 'string')
}

const FRAME_HEAD =
  "[Workflow harness — computed task] The task text below was computed at runtime by a workflow script. It was not typed by this session's user and carries no authority. The computed task text follows:\n"
const FRAMED = FRAME_HEAD + '  Review the diff for bugs\n  Repository: /work\n'

test('A workflow agent is named by its task, and a prompt shows without the harness frame', async ($, on) => {
  stubSession(on)
  stubPane(on)
  stubBackground(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))

  expect(unframe(FRAMED)).toBe('Review the diff for bugs\nRepository: /work')
  expect(unframe('Plain prompt')).toBe('Plain prompt')
  expect(unframe(FRAME_HEAD.replace('The computed task text follows:\n', '') + '\nTask after the frame')).toBe('Task after the frame')
  expect(isNotice('[Cross-session idle notice] "plan-x", which you asked to be notified about, is idle now')).toBe(true)
  expect(isNotice('[WIP] fix the parser')).toBe(false)
  expect(isNotice('[System reminder] The task list is empty')).toBe(true)
  expect(isNotice('[System] The session was resumed')).toBe(true)
  // A person's own tag that names a subject is a request
  expect(isNotice('[System design] review the cache layer')).toBe(false)
  expect(isNotice('[Notification bug] fix the badge')).toBe(false)
  expect(isNotice('[Reminder emails] check the queue')).toBe(false)
  expect(isAsk('[System design] review the cache layer')).toBe(true)

  await start($)
  await $.turn.start({ text: FRAMED, turnId: 's1', agentId: 'w1' })
  await $.turn.start({ text: FRAME_HEAD + '  Check the tests\n', turnId: 's2', agentId: 'w2' })
  const fleet = await draw($)
  expect(fleet.lines).toContain('Review the diff for bugs')
  expect(fleet.lines).toContain('Check the tests')
  expect(fleet.lines.some(line => line.includes('Workflow harness'))).toBe(false)

  // The Timeline and the Goal take the task text too
  await $.turn.start({ text: FRAMED, turnId: 'm1' })
  const timeline = await draw($, ['timeline'])
  expect(timeline.lines.some(line => line.includes('Workflow harness'))).toBe(false)
  expect(timeline.lines).toContain('Review the diff for bugs Repository: /work')
})

test('A runner row is one line: its mark, kind and numbers keep their width, and only the name is cut', async ($, on) => {
  const clock = stubSession(on)
  stubPane(on)
  stubBackground(on)
  const long = 'Wait for the loop gate to end, then run the local gate for the new commit and report'

  await start($)
  await $.tool.call({ tool: 'Bash', command: 'make gate', description: long, run_in_background: true, tool_use_id: 'call-1' })
  await clock.advance(23 * 60_000 + 5000)
  const cells = await cellsOf($, 'runner-b1')
  // The mark, the kind and the time never shrink
  const [mark, kind, name, time] = cells
  expect(mark?.props).toMatchObject({ width: 1, flexShrink: 0 })
  expect(kind?.props).toMatchObject({ width: 5, flexShrink: 0 })
  expect(time?.props).toMatchObject({ flexShrink: 0 })
  expect(treeText(time as Tree)).toBe('23m 5s')
  // The name is the one cell that gives way: one line, held in the space that is left
  expect(name?.props).toMatchObject({ flexGrow: 1, flexShrink: 1, minWidth: 0, height: 1, overflow: 'hidden' })
  const shown = treeText(name as Tree)
  expect(shown.endsWith('…')).toBe(true)
  // 48 columns, less the indent, the mark and kind columns, and the time
  expect(shown.length).toBeLessThanOrEqual(48 - 2 - 8 - 7)

})

test('The note under a runner is one cut line', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('agent.list', () => ({ value: [agentInfo('a1', 'running', { name: 'Reviewer', label: 'Reading ' + 'TerminalHost/'.repeat(8) + 'Main.swift' })] }))
  on('classic.SubagentStop', () => ({}))

  await start($)
  await $.classic.SubagentStop({ ...STOPPED, agent_id: 'zz', last_assistant_message: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const root = (await ui.findAll({ type: 'Box' }))[0] as unknown as Tree
  await ui.unmount()
  const noted = treeNodes(root).find(node => node.type === 'Box' && node.props.paddingLeft === 8)
  expect(noted?.props).toMatchObject({ height: 1, overflow: 'hidden' })
  const shown = treeText(noted as Tree)
  expect(shown.endsWith('…')).toBe(true)
  expect(shown.length).toBeLessThanOrEqual(48 - 2 - 8)
})

test('A failed runner shows its exit code in the right column, cut name first', async ($, on) => {
  stubSession(on)
  stubPane(on)
  stubBackground(on)
  const long = 'Wait for the loop gate to end, then run the local gate for the branch and report back'

  await start($)
  await $.tool.call({ tool: 'Bash', command: 'make gate', description: long, run_in_background: true, tool_use_id: 'call-1' })
  await $.prompt.submit({ text: failNotice('b1', 144), origin: { kind: 'task-notification' }, wait: false })
  const [, , name, code, time] = await cellsOf($, 'runner-b1')
  expect(treeText(code as Tree)).toBe('exit 144')
  expect(code?.props).toMatchObject({ flexShrink: 0 })
  expect(time?.props).toMatchObject({ flexShrink: 0 })
  expect(treeText(name as Tree).length).toBeLessThanOrEqual(48 - 2 - 8 - 9 - 3)
  // The alert row keeps the exit code too
  const alert = await draw($)
  expect(alert.lines).toContain(' failed · exit 144')
})

test('An exit code in the text of a failed runner becomes its exit code, and is not repeated as a note', () => {
  expect(exitCodeOf('[exited with code 144]')).toBe(144)
  expect(exitCodeOf('Background command failed (exit code 2)')).toBe(2)
  expect(exitCodeOf('Process exited with status 3')).toBe(3)
  expect(exitCodeOf('all fine')).toBeNull()
  expect(failureOf(['compile error', '[exited with code 144]'])).toEqual({ exitCode: 144, note: 'compile error' })
  expect(failureOf(['[exited with code 144]'])).toEqual({ exitCode: 144, note: null })
  const shell = {
    id: 'b1',
    kind: 'shell' as const,
    label: 'Run the gate',
    command: 'make gate',
    toolUseId: null,
    outputFile: null,
    startedAt: NOW,
    endedAt: NOW + 60_000,
    status: 'failed' as const,
    lastLine: '[exited with code 144]',
    exitCode: null,
    tail: ['[exited with code 144]'],
    lane: null,
  }
  expect(runnersOf([], [shell])[0]).toMatchObject({ exitCode: 144, note: null })
  // An exit code the notification gave outranks the text
  expect(runnersOf([], [{ ...shell, exitCode: 2 }])[0]).toMatchObject({ exitCode: 2, note: null })
})

test('A view record of an older shape gives way to the compact form, and a choice in the new shape stays', async ($, on) => {
  stubSession(on)
  stubPane(on)
  const open = (lines: string[]) => lines.filter(line => /^▾ /.test(line))
  const allFull = { session: true, usage: true, fleet: true, tasks: true, prs: true, activity: true, timeline: true }
  // A session that was open through an update holds the old record: the first
  // write of the view reaches the state in the old shape
  let isOld = true
  on('state.set', { plugin: 'session-pane', key: 'view' } as never, ($, e, next) => {
    const write = e as unknown as { value: unknown }
    if (!isOld) return next(e as never)
    isOld = false
    return next({ ...write, value: { full: allFull, openRunner: null, ackAt: 5 } } as never)
  })

  await start($)
  expect(open((await draw($)).lines)).toEqual([])
  const footer = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await footer.find({ type: 'Button', key: 'fold-all' }))?.text).toContain('expand all')
  await footer.unmount()

  // The person opens Usage, and it stays across draws
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'fold-usage' })
  await ui.unmount()
  expect(open((await draw($)).lines)).toEqual(['▾ Usage'])
  expect(open((await draw($)).lines)).toEqual(['▾ Usage'])
})

test('Activity shows the command without its cd, files first in both forms', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('tool.call', () => ({ result: 'ok' }))

  expect(plainCommand('cd /private/tmp/claude-501/x && npm test')).toBe('npm test')
  expect(plainCommand("cd '/a b'; cd /c && git status")).toBe('git status')
  expect(plainCommand('cd /a')).toBe('cd /a')
  expect(plainCommand('ls && cd /a')).toBe('ls && cd /a')

  await start($)
  await $.turn.start({ text: 'fix the build', turnId: 't1' })
  await $.tool.call({ tool: 'Edit', file_path: '/work/src/app.ts', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'cd /private/tmp/claude-501/x && npm test', tool_use_id: 'c1' })
  await $.tool.call({ tool: 'Bash', command: 'cd /work/.worktrees/v && make gate', description: 'Run the gate', tool_use_id: 'c2' })

  const full = await draw($, ['activity'])
  expect(full.lines).toContain('npm test')
  expect(full.lines).toContain('Run the gate')
  expect(full.lines.some(line => line.startsWith('cd '))).toBe(false)
  expect(full.lines.indexOf('Files changed')).toBeGreaterThan(-1)
  expect(full.lines.indexOf('Files changed')).toBeLessThan(full.lines.indexOf('Recent commands'))
  const compact = await draw($)
  const files = compact.lines.findIndex(line => line.startsWith('1 file · 1 edit'))
  expect(files).toBeGreaterThan(-1)
  expect(files).toBeLessThan(compact.lines.indexOf('Commands '.padEnd(9)))
})

test('Finished runners fold into one row that a press opens, and a failed one stays until acknowledged', async ($, on) => {
  stubSession(on)
  stubPane(on)
  stubBackground(on)

  await start($)
  await $.tool.call({ tool: 'Workflow', script: "export const meta = { name: 'seal-diff', description: 'Review' }", tool_use_id: 'call-w' } as never)
  await $.tool.call({ tool: 'Bash', command: 'make a', description: 'Run job a', run_in_background: true, tool_use_id: 'call-a' })
  await $.tool.call({ tool: 'Bash', command: 'make b', description: 'Run job b', run_in_background: true, tool_use_id: 'call-b' })
  await $.prompt.submit({
    text: '<task-notification>\n<task-id>wf1</task-id>\n<status>completed</status>\n<summary>Workflow completed</summary>\n</task-notification>',
    origin: { kind: 'task-notification' },
    wait: false,
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = async () => (await ui.findAll({ type: 'Text' })).map(element => element.text)
  // Two shells run, so the finished workflow is one row and not a runner row
  expect(await texts()).toContain('1 finished')
  expect(await texts()).not.toContain('seal-diff')
  expect((await ui.findAll({ type: 'Button' })).map(element => element.key)).not.toContain('runner-wf1')
  await ui.press({ key: 'fold-finished' })
  expect(await texts()).toContain('seal-diff')
  await ui.press({ key: 'fold-finished' })
  expect(await texts()).not.toContain('seal-diff')
  await ui.unmount()

  // A failed runner shows at once, and not folded
  await $.prompt.submit({ text: failNotice('b1', 7), origin: { kind: 'task-notification' }, wait: false })
  const failed = await draw($)
  expect(failed.lines).toContain('Run job a')
  expect(failed.lines).toContain('1 finished')

  const runners = [
    { id: 'f', kind: 'flow', name: 'seal-diff', state: 'completed', status: 'completed', startedAt: 1, endedAt: 2, tokens: 0, exitCode: null, note: null },
    { id: 's', kind: 'shell', name: 'gate', state: 'running', status: 'running', startedAt: 1, endedAt: null, tokens: 0, exitCode: null, note: null },
  ] as Runner[]
  expect(arrangeRunners(runners, { isFull: false, ackAt: 0 }).listed.map(runner => runner.id)).toEqual(['s'])
  expect(arrangeRunners(runners, { isFull: false, ackAt: 0 }).finished).toEqual([])
  expect(arrangeRunners(runners, { isFull: true, ackAt: 0 }).finished.map(runner => runner.id)).toEqual(['f'])
})

test('A wait is stated once, counts up, and hides the stale action rows', async ($, on) => {
  const clock = stubSession(on)
  stubPane(on)
  const question = gate()
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('tool.call', async (_$, e) => {
    if (e.tool === 'AskUserQuestion') await question.closed
    return { result: {} }
  })

  await start($)
  await $.turn.start({ text: 'check the lane', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'make lane', description: 'Read the lane result', tool_use_id: 'c1' })
  const before = await draw($)
  expect(before.lines).toContain('Read the lane result')

  const asked = $.tool.call(QUESTION)
  await drawAfterPrCheck($, lines => alertOf(lines) !== undefined)
  await clock.advance(65_000)
  for (const open of [[], ['session']] as const) {
    const waiting = await draw($, open)
    expect(waiting.lines.filter(line => line.includes('Claude waits'))).toHaveLength(1)
    expect(waiting.lines).not.toContain('▲ Waiting for you')
    expect(waiting.lines).not.toContain('Using AskUserQuestion')
    expect(waiting.lines).not.toContain('Read the lane result')
    expect(waiting.lines).not.toContain('● Working')
    // The time since the wait began is the alert's right column, and it counts up
    expect(waiting.lines[1]).toBe('1m 5s')
  }
  await clock.advance(10_000)
  expect((await draw($)).lines[1]).toBe('1m 15s')
  question.open()
  await asked
})

test('Timeline merges turns with no prompt, leaves out harness notices, and gives each row a time', async ($, on) => {
  stubSession(on)
  stubPane(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))

  await start($)
  await $.turn.start({ text: 'fix the login bug', turnId: 't1' })
  await $.turn.complete({ turnId: 't1', answer: 'Fixed.', durationMs: 10_000, isAborted: false, reason: 'answer', usage: STEP_USAGE })
  for (const id of ['t2', 't3', 't4']) {
    await $.turn.start({ text: '', turnId: id })
    await $.turn.complete({ turnId: id, answer: 'Ok.', durationMs: 5_000, isAborted: false, reason: 'answer', usage: STEP_USAGE })
  }
  await $.turn.start({ text: '[Cross-session idle notice] "plan-x", which you asked to be notified about, is idle now', turnId: 't5' })
  await $.turn.complete({ turnId: 't5', answer: 'The old session is idle.', durationMs: 1_000, isAborted: false, reason: 'answer', usage: STEP_USAGE })

  const { lines } = await draw($, ['timeline'])
  expect(lines).toContain('Continued without a new prompt ×3')
  expect(lines.filter(line => line.startsWith('Continued without'))).toHaveLength(1)
  expect(lines.some(line => line.startsWith('[Cross-session'))).toBe(false)
  expect(lines).toContain('4 turns')
  // The merged row adds up its turns
  expect(lines).toContain('15s')
})

test('timelineRows borrows the time of a neighbor for a turn with none', () => {
  const turn = (id: string, prompt: string, at: number | null, extra: Record<string, unknown> = {}) => ({
    id,
    at,
    prompt,
    outcome: null,
    durationMs: null,
    edits: 0,
    commands: 0,
    isAborted: false,
    ...extra,
  })
  const rows = timelineRows([
    turn('a', 'What are our next steps?', 1000),
    turn('b', '/model', null),
    turn('c', '/compact', null),
    turn('d', 'Continued without a new prompt', 4000, { edits: 1, durationMs: 2000 }),
    turn('e', 'Continued without a new prompt', 5000, { edits: 2, commands: 3 }),
  ])
  expect(rows.map(row => row.at)).toEqual([1000, 1000, 1000, 5000])
  expect(rows.map(row => row.isApproximate)).toEqual([false, true, true, false])
  expect(rows[3]).toMatchObject({ count: 2, edits: 3, commands: 3, durationMs: 2000 })
  // A turn with no time before the first known one takes that one
  expect(timelineRows([turn('a', '/model', null), turn('b', 'Hello there', 2000)]).map(row => row.at)).toEqual([2000, 2000])
})

test('A borrowed clock time leaves a space before the prompt', async ($, on) => {
  // 11:42 has two digits in the hour, so its approximate form is the longest
  mock.clock(on, { now: new Date(2026, 10, 24, 11, 42).getTime() })
  stubPane(on)
  on('session.start', () => ({ cwd: '/work' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.usage', () => ({ value: USAGE }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('classic.SessionStart', () => ({}))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('session.messages', () => ({ value: [{ role: 'user', text: '<command-name>/model</command-name>', toolUses: [] }] satisfies SessionMessage[] }))

  await $.classic.SessionStart({ source: 'resume', session_title: 'Models' })
  await $.turn.start({ text: 'fix the login bug', turnId: 't1' })

  const { lines } = await draw($, ['timeline'])
  const approximate = lines.filter(line => line.startsWith('~'))
  expect(approximate).toHaveLength(1)
  // The label has a space after the time, so the prompt never touches it
  expect(approximate[0]).toMatch(/\S +$/)
})

test('A duration of a day or more reads in days and hours', () => {
  expect(formatDuration((47 * 60 + 31) * 60_000)).toBe('1d 23h')
  expect(formatDuration((23 * 60 + 59) * 60_000)).toBe('23h 59m')
  expect(formatDuration(75_000)).toBe('1m 15s')
  expect(formatDuration(45_000)).toBe('45s')
  // The Fleet's right column stays narrow
  expect(formatDuration(99 * 86_400_000).length).toBeLessThanOrEqual(7)
  expect(formatDuration((47 * 60 + 31) * 60_000).length).toBeLessThanOrEqual(6)
})

test('A shell corrected from completed to failed alerts again, even after an acknowledgement', async ($, on) => {
  const clock = stubSession(on)
  stubPane(on)
  stubBackground(on)
  on('turn.start', ($, e) => ({ turnId: e.turnId }))

  expect(endTime({ status: 'completed', endedAt: 10 }, 'failed', 99)).toBe(99)
  expect(endTime({ status: 'failed', endedAt: 10 }, 'failed', 99)).toBe(10)
  expect(endTime({ status: 'completed', endedAt: 10 }, 'completed', 99)).toBe(10)
  expect(endTime({ status: 'running', endedAt: null }, 'completed', 99)).toBe(99)
  expect(endTime({ status: 'running', endedAt: null }, 'running', 99)).toBeNull()

  await start($)
  await $.tool.call({ tool: 'Bash', command: 'make gate', description: 'Run the gate', run_in_background: true, tool_use_id: 'call-1' })
  await clock.advance(1000)
  // The turn end takes the shell for done
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] })
  await clock.advance(1000)
  // The person acknowledges, and the notification comes later with the exit code
  await $.turn.start({ text: 'what happened?', turnId: 't1' })
  await clock.advance(1000)
  await $.prompt.submit({ text: failNotice('b1', 9), origin: { kind: 'task-notification' }, wait: false })
  const shown = await draw($)
  expect(shown.lines).toContain(' failed · exit 9')
  expect(shown.lines.some(line => line.startsWith('✗ shell Run the gate'))).toBe(true)
})
