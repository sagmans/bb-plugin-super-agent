---
name: super-agent
description: >-
  Inspect, triage, retry, close, or maintain Super Agent tickets and router
  context through the `bb super-agent` CLI and plugin settings.
---

# Super Agent CLI and Configuration

Use these commands when working with the Super Agent plugin from a terminal or
an agent thread.

## Inspect and Triage Tickets

```sh
bb super-agent status                  # workers, notice mode, context, open tickets
bb super-agent status --json           # full inbox snapshot as JSON
bb super-agent show T-12               # full ticket details, request, delivery
bb super-agent show T-12 --json
bb super-agent close T-12              # accept ready work or stop an open ticket
bb super-agent retry T-12              # retry a failed or blocked ticket
```

## Maintain Router Context

The orchestrator chat stays stateless by receiving a live open-ticket index on
every turn. When its conversation grows large, compact or clear it manually
without losing any ticket state:

```sh
bb super-agent reset-context           # compact the idle router thread
bb super-agent reset-context --clear   # clear the router window to a fresh baseline
```

## Tune Scale and Profiles

Configure routing behavior and profiles through `bb plugin config super-agent`:

```sh
bb plugin config super-agent set orchestratorNoticeMode batched
bb plugin config super-agent set orchestratorNoticeMode inbox-only
bb plugin config super-agent set orchestratorContextPolicy compact
bb plugin config super-agent set orchestratorContextResetPercent 50
bb plugin config super-agent set maxConcurrentWorkers 5
```

- `orchestratorNoticeMode`: `batched` coalesces bursts into one digest;
  `inbox-only` keeps all worker reports in the Triage Inbox without sending
  chat turns; `immediate` sends each notice as it arrives.
- `orchestratorContextPolicy`: `compact`, `clear`, or `off` once the idle
  router reaches `orchestratorContextResetPercent` (20–85).
- Worker and router providers, models, reasoning effort, and permission modes
  can be configured in bb Settings under **Super Agent → Agent profiles**.
