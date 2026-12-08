# session-pane

A Claude Code mod that opens a dense side pane for the current session. The pane answers two questions. What does Claude do now, and does something need you? The pane then shows the usage, the fleet of background runners, the tasks, the PRs, the activity and the recent turns.

The mod never changes what Claude does. It never calls `$.prompt.submit` or `$.agent.spawn`, and every hook passes its event on unchanged. It never changes a tool result or a permission verdict. The controls in the pane change only what the pane shows. Its one model call is a small Haiku completion that names the goal after each new request. Each call reads about 1,000 to 3,000 tokens.

The pane uses color only for state. Yellow means work or a wait. Red means a failure. Green means good or done. Each section has a compact form and a full form. Most sections start compact. Tasks and PRs start full.

```text
▲ Claude waits for your answer
✗ codex M27-u4 failed · exit 1

▾ Session                          19h 24m
  Now      ● Working                3m 46s
           Make the M28 integration branch
  Goal     Reviewing the Village app against
           herdr, then asking multiple-choice…

▸ Usage                           $261.56
  Context  ━━━───────────  18%  176k / 1M
  7-day    ━━━━━━━━━─────  61%  Sun 10:00 AM

▸ Fleet            3 running · 1 failed
  ✗ codex M27-u4 terra     exit 1  2m 50s
          error: AgentTable test failed
  ● agent R2 review repairs  212k  4m 12s
          Reading TerminalHost.swift
  ● shell M27 gate                 0m 41s
          142 of 300 tests pass
  ✓ 41 finished · $48.20

▸ Activity
  Files    46 files · 62 edits · src/ scripts/ +3
  Commands 3680 run · 119 failed
           ✗ Run the native tests · 2m ago

▸ Timeline                        50 turns
  4:57 PM  ask me in a multiple choice style…

e: expand all
```

## Sections

Sections with nothing to show are left out. The order is fixed. Each section header is a button. A press on the header changes the section between the compact form (`▸`) and the full form (`▾`). The header shows a short detail on the right.

| Section | Compact form | Full form |
| :- | :- | :- |
| **Alert rows** | None. The rows have no header and show only when something needs you. See [How the alerts work](#how-the-alerts-work). | None. The form is the same. |
| **Session** | The header shows the session length. **Now:** `● Working` with the turn time and the count of background runners. `◐ Background` when no turn runs but a subagent, a workflow, a Codex lane or a shell works, with a row that counts each kind. `◌ Watching` when only monitors run. `○ Idle` when nothing runs. While Claude waits for you, the alert at the top states the wait with its time, and Session shows no action rows. For a working turn, one row shows the in-progress task, or what Claude said, and one dim row shows the latest tool call. **Goal:** two lines at most. When idle, a row shows the last turn. | The same rows, but each text wraps in full. **Initial:** what the session started with. This row shows only after more than one request, and only when it differs from Goal. |
| **Usage** | The header shows the cost. The Context bar with the tokens and the window. One plan limit row: the limit with the highest use, with its reset time. | Context and every plan limit. A bar is green below 50%, yellow to 80% and red above 80%. Then the Tokens row for the main conversation and the Agents row for subagents, when they ran. |
| **Fleet** | The header shows the running count and, in red, the failed count. Each failed runner that you did not acknowledge. Each running runner. One row for the rest: `✓ N finished`, with the cost of the subagents. A press on this row opens the finished runners. | The same, and the finished runners too under that row, the latest 8, newest first. A press on the row folds them again. |
| **Tasks** | The header shows done/total. Only the in-progress task, or the first pending task. With none, `✓ N tasks done`. | Claude's task list. A list of more than 8 tasks folds its finished tasks into one row. |
| **PRs** | Only the link to the branch PR, or the Opened row when no branch PR exists. | The branch PR with its state, review decision and checks. Then the PRs opened this session as links. The section shows 6 PRs at most. |
| **Activity** | **Files** show first in both forms. **Files:** the count of files and edits, then the two folders with most edits and `+N` for the others. **Commands:** the run count and the failed count. After a failure, one row shows the latest failed command and its age. | **Files changed:** each folder with its files and edits, and `+N files outside the repository`. **Recent commands:** the count, and the last 5 commands by Claude's plain-words description. A command with no description shows without its leading `cd <path> &&`. |
| **Timeline** | The header shows the turn count. One row: the time and the prompt of the latest turn. | The 5 latest rows, newest first: the prompt, the first sentence of the answer, the time taken, and the edits and commands. Turns that continue with no new prompt merge into one row with a count, such as `×3`. The pane leaves out notices that the harness wrote, such as `[Cross-session idle notice]`. A turn with no time of its own shows the time of the turn before it, marked with `~`. |

A file counts as a repository file only when its path is inside the session directory. The pane does not count absolute paths, paths that start with `..`, `.claude/worktrees/`, or a `scratchpad` or `node_modules` folder. The mod still stores these files, but the pane does not show them in the counts.

The Fleet lists these runners in one list:

| Word | Runner |
| :- | :- |
| `agent` | A subagent |
| `shell` | A background shell |
| `watch` | A monitor |
| `codex` | A Codex lane |

Each row has a mark: `●` running, `◌` pending or waiting, `✗` failed, `■` killed, `✓` done. The name is a button. A running runner shows its progress on a second row. A failed runner shows its last output line on a second row. The order is failed runners, running runners, then finished runners. A failed shell or lane shows `exit N` when the exit code is known. The mod also reads the code from text such as `[exited with code 144]`, and does not repeat it as a note. Each runner takes one line. The mark, the kind and the right column keep their width. Only the name is cut, with an ellipsis. The note under a runner is one cut line. A subagent of a workflow shows the first line of its task. The pane removes the workflow harness frame. A killed runner counts as done, not failed.

## Controls

- **Header press:** press a section header to change that section between compact and full.
- **The `e` key:** the footer button reads `e: expand all` when any shown section is compact. It reads `e: fold all` when all are full. Press it, or press `e`, to change all sections together. The pane must have the keyboard focus for the `e` key. The mod does not open the pane with focus. Move the focus to the pane first.
- **Runner press:** press the name of a runner in the Fleet to open its detail. A second press closes it. One runner is open at a time. The detail shows the full task or command, the model and effort, the working directory or run directory, the tokens and cost for an agent, and the last 5 output lines for a shell.
- **Copy buttons:** an open shell or lane shows `copy command` and, when a path is known, `copy output path`. A press copies the text to the clipboard.
- **Finished row:** a press on `✓ N finished` opens or folds the finished runners.
- **Alert press:** a press on a failed-runner alert row acknowledges the failure.

These controls change only the view. The view state lives in `$.state`, so it stays after a module reload. The record has a version. A record of an older version gives way to the compact defaults one time. It keeps only the acknowledgement of failures.

## How the alerts work

The pane shows an alert row at the top for three conditions, in this order.

1. **Claude waits for you.** The row shows the time since the wait began, and it counts up. The row reads `▲ Claude waits for your answer` for a question or an MCP elicitation. It reads `▲ Claude waits for plan approval` for a plan. It reads `▲ Claude waits for permission · <tool>` for a permission prompt.
2. **A runner failed.** The row reads `✗ <kind> <name> failed`, with `· exit N` when the exit code is known. With more than one failure, it reads `✗ N runners failed · <name>`. In a narrow pane, the name is cut first, so the exit code stays in sight.
3. **The branch PR has a problem.** The row is a link. It reads `✗ PR #N checks failed`, `changes requested`, or both. It shows only while the PR is open.

A permission wait shows only after it has been open for 1.5 seconds. An automatic classifier can answer a permission prompt at once, and the pane does not show that answer as a wait. A question or a plan shows at once. The wait ends when the call ends, when the turn completes, or when the session stops.

You acknowledge a failure in one of two ways. Press the alert row. Or send a new prompt. A runner that fails later raises the alert again. A killed runner does not raise an alert.

## How a Codex lane is recognized

The mod reads the full text of each background Bash command. A command that runs `dispatch-codex.sh` is a Codex lane. The script can be in any directory. Wrappers such as `nice`, `nohup`, `env`, `time`, `exec`, `bash` and a `cd X &&` before the script are allowed. The five words after the script are the run directory, the unit, the model, the effort and the base. The lane name is the unit and the short model, for example `M27-u4 terra`. If the command has no script but runs `orch.sh dispatch <unit>`, the unit is the name and the other fields are unknown.

The lane log is `<run>/logs/<unit>.log`. With a base of `--rerun`, it is `<run>/logs/<unit>-rerun.log`. While the lane runs, the mod reads the last 60 lines of the log and shows the last meaningful line as the progress. If the mod cannot read the log, it reads the output file of the shell.

### How the goal is chosen

- A `/goal` condition, or a goal that Claude proposes, holds while it is set.
- Otherwise, Haiku names the goal. The mod sends it a record of the session: the first request, the latest 12 requests with the first sentence of each answer, the approved plan, the tasks and the goal it named before. Haiku names the outcome the user works toward across these requests, in one sentence. It does not restate only the latest question.
- The mod asks again after each real request, after a plan is approved, and after a compaction or `/resume`. A real request is not a slash command, a notification or a short reply such as "yes, do it". A newer call cancels the one before.
- Until Haiku answers, or when the call fails, the rules in `hooks/goal.ts` name the goal. The newer of the approved plan and the latest real request wins. With no request yet, the "Primary request and intent" of a compaction summary stands in, then the session title.
- If the engine refuses the call, as for a blocked model, the mod stops calling for the rest of the session.

The initial goal is the first real request of the session. It is kept apart from the turn history, so it stays after old turns drop out. After a compaction, the summary's stated request stands in for it.

## Install

You need Claude Code 2.1.287 or later in a terminal. For the PRs section, you also need `gh`, signed in.

Run these commands on each machine:

```sh
claude plugin marketplace add stopyellingatme/session-pane
claude plugin install session-pane@session-pane
```

Then, in a session, run `/session-pane` to open or close the pane. If a session was open during the install, run `/reload-plugins` in it first.

To update, run `claude plugin marketplace update session-pane`, then `claude plugin update session-pane@session-pane`, then restart Claude Code. An installed copy changes only when the `version` in `.claude-plugin/plugin.json` changes.

### If the mod does not load

Managed settings can block mods that a user installs. Examples are `allowManagedModsOnly`, `allowManagedHooksOnly` and `disableAllHooks`. You cannot override these settings from user settings. To find the cause, run `claude --debug` and read the mod lines in the debug log. Refer to [Check whether mods can load](https://code.claude.com/docs/en/plugins/mods/troubleshoot#check-whether-mods-can-load).

## Behavior

- `/session-pane` is registered with `immediate: true`, so it also works while Claude is in a turn.
- The pane opens only on `/session-pane`. It does not open by itself at session start.
- Usage refreshes on `session.measure`, after each turn. No timer runs for it.
- The PR check runs `gh pr view` every 60 seconds while the pane is open. It also runs after each Bash call that runs `git push` or `gh pr`.
- A 1-second timer redraws the pane while Claude works, while a wait is open, and while a shell or subagent runs.
- Every 3 seconds, while the pane is open, the mod reads the output of each running shell with `tail -c 4096`. It reads the log of a Codex lane with `tail -n 60`. It also reads the subagent list again, because progress is not an event.
- The mod finds runners from four sources: the tool calls that start them, the subagent list of the engine, the turns of each subagent, and the list of background work that the engine gives at the end of each turn. The engine does not list the subagents of a workflow, so the mod knows them from their turns. A subagent turn with no sign of life for 15 minutes drops out.
- A subagent counts as running while it works, waits on its own background work, or has not started. A teammate between turns does not count.
- The mod also reads the subagent list after a subagent event and when the pane opens. The Fleet keeps all running subagents and the latest 20 finished subagents. It keeps the latest 20 finished shells.
- A shell notification carries the exit code. It can correct a shell that the mod first took as completed. The runner then takes the time of the correction as its end time, so the failure shows as a new alert.
- A time of a day or more reads in days and hours, such as `1d 23h`.
- Session data lives in `$.state`. It stays after a module reload, and resets on `/clear`, `/resume` and `/branch`. After `/resume`, the timeline and the initial goal are rebuilt from the transcript.
- The terminal and the Desktop Code tab draw the pane. The VS Code chat panel and `claude -p` draw nothing.

## Develop

Load the mod from a clone, with no install:

```sh
claude --plugin-dir /path/to/session-pane
```

When Claude Code loads the mod this way, it writes the engine type declarations into `.claude-plugin/types/`. Git ignores that directory. `tsconfig.json` extends it, so type-checking works only after the first load.

```sh
claude plugin test .              # the tests in hooks/register.test.ts
claude plugin validate --strict . # the manifest, the marketplace and the hooks
```

| File | Holds |
| :- | :- |
| `hooks/register.ts` | The state, the hooks and the pane |
| `hooks/fleet.ts` | Pure helpers for the Fleet: Codex lane and log parsing, agent merging, runner order and the repository file filter |
| `hooks/goal.ts` | The goal record and prompt for Haiku, and the fallback rules, as pure functions |
| `hooks/register.test.ts` | Tests that draw each section from fixture events, and the pure helpers |
| `types/index.d.ts` | The `$.state` declarations |
| `.claude-plugin/plugin.json` | The plugin manifest |
| `.claude-plugin/marketplace.json` | The one-plugin marketplace that the install uses |

## References

[Mods overview](https://code.claude.com/docs/en/plugins/mods/overview) · [Interface](https://code.claude.com/docs/en/plugins/mods/interface) · [Events](https://code.claude.com/docs/en/plugins/mods/events) · [API](https://code.claude.com/docs/en/plugins/mods/api) · [Reference](https://code.claude.com/docs/en/plugins/mods/reference)
