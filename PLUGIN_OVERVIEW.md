# Super Agent

Talk to one stateless router agent, or triage everything in one inbox. The
Super Agent hands each task to a worker thread and keeps you in control across
many projects and parallel threads.

## What you get

- **Triage Inbox panel** in the main navigation with an urgent count badge:
  tabs for **Needs you**, **In flight**, and **Closed**, project and search
  filters, inline quick-reply straight to worker threads, and a live health bar
  with worker load and router context controls.
- **One pinned Super Agent chat** and a compact **Super Agent** footer in the
  sidebar that shows the top waiting tickets and opens the chat or inbox in one
  click.
- **Native thread surfaces**: each worker thread row shows its ticket badge and
  stage, the thread context card surfaces its ticket summary and delivery, and
  header actions show **Accept T-n** for ready work, **Stop T-n** for active
  work, and **Try T-n again** on failures or blockers.
- **Native profile pickers** in Settings to choose provider, model, reasoning
  effort, and permission ceilings for workers and for the router chat.
- **`bb super-agent` CLI** subcommands (`status`, `show`, `close`, `retry`,
  `reset-context`) for terminal and scripted workflows.

## How it works

Each task becomes a ticket that holds your own words. The Super Agent adds no
requirements and receives a live open-ticket index on every turn, so
compacting or clearing the router chat never loses track of open work.

A worker reports once at the end of each turn (`ready`, `question`, `blocked`,
`failed`, `dropped`). By default, burst completions coalesce into a single
digest notice (`batched`), or you can silence chat notices completely
(`inbox-only`) and triage from the inbox. Answering a worker from the inbox
goes straight to the worker thread without spending a router turn.

A limit (`3` by default) controls concurrent workers while extra tickets wait
in a queue. Permission ceilings (`auto` for workers, `accept-edits` for the
router by default) ensure no thread starts wider than configured. Optional
Linear tracking lets workers maintain linked issues with their own thread
tools. Everything stays on your bb server with no external accounts or keys.
