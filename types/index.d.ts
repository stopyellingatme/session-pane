declare module 'claude-code' {
  type SessionPaneTokens = {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
  }

  type SessionPaneUsage = {
    context: { tokens: number | null; window: number; percent: number | null }
    rateLimits: { kind: string; percentUsed: number; resetsAt: string | null }[]
    costUsd: number | null
  }

  type SessionPanePr =
    | { kind: 'pending' }
    | { kind: 'none'; reason: string }
    | {
        kind: 'pr'
        number: number
        title: string
        url: string
        state: string
        isDraft: boolean
        reviewDecision: string
        checks: 'pass' | 'fail' | 'pending' | 'none'
      }

  type SessionPaneTurnRecord = {
    id: string
    at: number | null
    prompt: string
    outcome: string | null
    durationMs: number | null
    edits: number
    commands: number
    isAborted: boolean
  }

  // A Codex lane the orchestrate skill dispatches, read from the command that
  // started it. A field the command does not spell is null.
  type SessionPaneLane = {
    unit: string
    model: string | null
    effort: string | null
    runDir: string | null
    logFile: string | null
  }

  // A command Claude started in the background (Bash run_in_background, Ctrl+B
  // or Monitor), followed until its notification says it ended
  type SessionPaneShell = {
    id: string
    // 'subagent' is one the engine's agent list does not name, seen in the turn-end list
    kind: 'shell' | 'monitor' | 'workflow' | 'subagent'
    label: string
    command: string | null
    toolUseId: string | null
    outputFile: string | null
    // Unknown for a shell found in the transcript after a reload
    startedAt: number | null
    endedAt: number | null
    status: 'running' | 'completed' | 'failed' | 'killed'
    lastLine: string | null
    // From the ended task's notification, when it names one
    exitCode: number | null
    // The last few lines of output, the latest last
    tail: string[]
    lane: SessionPaneLane | null
  }

  // A subagent, kept by the pane after the engine drops it
  type SessionPaneAgent = {
    id: string
    type: string
    description: string
    name: string | null
    // The latest progress summary, when it differs from the description
    label: string | null
    status: string
    startedAt: number
    endedAt: number | null
    model: string | null
    tokens: number
    costUsd: number | null
    cwd: string | null
    parentId: string | null
    // The first sentence of the agent's last message, once it stopped
    lastText: string | null
  }

  type SessionPaneSection = 'session' | 'usage' | 'fleet' | 'tasks' | 'prs' | 'activity' | 'timeline'

  // What the person chose to see: sections in full or compact form, the runner
  // whose detail is open, and when they last acknowledged failed runners
  type SessionPaneView = {
    // The shape of the record: one of an older version gives way to the defaults
    version: number
    full: Record<SessionPaneSection, boolean>
    openRunner: string | null
    ackAt: number
  }

  // Something Claude waits on the person for
  type SessionPaneWait = {
    kind: 'plan' | 'question' | 'permission'
    tool: string | null
    since: number
  }

  // A subagent turn that runs now. The engine's agent list does not name the
  // agents of a workflow, so their turns are the one sign of them.
  type SessionPaneLiveTurn = { id: string; startedAt: number; at: number; text: string }

  interface PluginState {
    'session-pane': {
      usage: SessionPaneUsage | null
      tokens: { main: SessionPaneTokens; subagents: SessionPaneTokens }
      turn: { startedAt: number } | null
      lastTurn: { durationMs: number; input: number; output: number; isAborted: boolean } | null
      files: { path: string; edits: number }[]
      commands: { id: string; command: string; description?: string | null; status: 'running' | 'background' | 'ok' | 'failed' }[]
      shells: SessionPaneShell[]
      agents: SessionPaneAgent[]
      pr: SessionPanePr
      createdPrs: { number: number; url: string }[]
      tasks: {
        id: string
        subject: string
        status: 'pending' | 'in_progress' | 'completed'
        activeForm: string | null
      }[]
      title: string | null
      goal: { condition: string; setAt: number; via: 'command' | 'tool' } | null
      plan: string | null
      planAt: number | null
      // What Claude last said it is doing, in the running turn
      note: string | null
      intent: string | null
      // The session's first request, captured once; it outlives the capped timeline
      start: { text: string; at: number | null } | null
      // The goal a small model named from a record of the session
      named: { text: string; at: number } | null
      action: string | null
      timeline: SessionPaneTurnRecord[]
      startedAt: number | null
      totals: {
        turns: number
        edits: number
        commands: number
        failed: number
        subagents: number
        // Runners that ended, counted once each, as the kept records are capped
        runnersDone: number
        runnersFailed: number
      }
      view: SessionPaneView
      waiting: SessionPaneWait | null
      // The latest command that failed, as the pane names it
      lastFailure: { text: string; at: number } | null
      // Subagent turns in flight, from the turn events. `at` is the latest sign of life.
      liveTurns: SessionPaneLiveTurn[]
    }
  }
}
