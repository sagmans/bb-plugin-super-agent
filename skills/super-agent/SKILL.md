---
name: super-agent
description: >-
  Start, archive, restore, inspect, triage, retry, close, or maintain Super
  Agent hidden threads, tickets, and router context through the
  `bb super-agent` CLI and plugin settings.
---

# Super Agent CLI and Configuration

Use these commands when working with the Super Agent plugin from a terminal or
an agent thread.

## Manage Hidden Super Agent Threads

Start a new per-task hidden Super Agent thread with configured defaults, or
manually archive and restore sessions:

```sh
bb super-agent new "Investigate flaky auth test"   # start hidden Super Agent thread
bb super-agent archive <threadId>                  # archive session and silence notices
bb super-agent unarchive <threadId>                # restore archived session
```

## Inspect and Triage Tickets

Every ticket command accepts either an internal ticket id (`T-12`) or a linked
Linear issue identifier (`ASG-123`):

```sh
bb super-agent status                              # sessions, workers, notice mode, tickets
bb super-agent status --json                       # full inbox and session snapshot as JSON
bb super-agent show ASG-123                        # full ticket details and related threads
bb super-agent show T-12 --json
bb super-agent close ASG-123                       # accept ready work or stop an open ticket
bb super-agent retry ASG-123                       # retry a failed or blocked ticket
```

Closing a ticket archives its worker with all its child threads (reviews,
audits, nested and hidden ones). Unlinked threads the worker named in its
reports are archived too, once they are done and read.

## Maintain Router Context

Each Super Agent thread stays stateless by receiving its scoped ticket list
and a quoted cross-session open-ticket index on every turn. When a thread
grows large, compact or clear it manually without losing any ticket state:

```sh
bb super-agent reset-context                       # compact the active router thread
bb super-agent reset-context --thread <threadId>   # compact a specific Super Agent thread
bb super-agent reset-context --thread <id> --clear # clear a specific thread's context window
```

## Tune Scale and Profiles

Configure routing behavior and profiles through `bb plugin config super-agent`:

```sh
bb plugin config super-agent set orchestratorNoticeMode batched
bb plugin config super-agent set orchestratorNoticeMode inbox-only
bb plugin config super-agent set orchestratorContextPolicy compact
bb plugin config super-agent set orchestratorContextResetPercent 50
bb plugin config super-agent set maxConcurrentWorkers 5
bb plugin config super-agent set linearTracking true
```

- `orchestratorNoticeMode`: `batched` coalesces bursts per originating session
  into one digest; `inbox-only` keeps all worker reports in the Triage Inbox
  without sending chat turns; `immediate` sends each notice as it arrives.
- `orchestratorContextPolicy`: `compact`, `clear`, or `off` once an idle
  session reaches `orchestratorContextResetPercent` (20–85).
- `linearTracking`: when enabled, Super Agent checks Linear before dispatching
  actionable work, attaches existing or newly created issue(s) (placed in the
  matched Linear project or No Project), uses Linear IDs as primary keys, and
  binds or finishes BB thread work automatically while workers own all Linear
  workflow status transitions.
- Worker and Super Agent providers (`workerProvider` and `orchestratorProvider`,
  defaulting to `claude-code`), models, reasoning effort, and permission modes
  can be configured in bb Settings under **Super Agent → Agent profiles**.
  Antigravity ACP providers (`agy`, `antigravity`, `acp-agy-*`,
  `acp-antigravity-*`) accept Gemini models (`gemini-4-neon`, etc.; omitting
  model pins `gemini-4-neon`) and fail closed on non-Gemini third-party models.
