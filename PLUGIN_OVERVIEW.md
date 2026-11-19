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
- **Native thread surfaces**: each worker thread row shows its primary ticket or
  Linear issue key and stage, the thread context card surfaces its linked
  Linear issue(s) and delivery, and header actions show **Accept** for ready
  work, **Stop** for active work, and **Try again** on failures or blockers.
- **Native profile pickers** in Settings to choose provider, model, reasoning
  effort, and permission ceilings for workers and for the router chat.
- **`bb super-agent` CLI** subcommands (`status`, `show`, `close`, `retry`,
  `reset-context`) accepting either Linear issue IDs or internal `T-n` ids for
  terminal and scripted workflows.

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
Linear-first tracking attaches or creates Linear issues before launching
workers, binds worker threads automatically, displays Linear IDs as primary
keys across all surfaces, and leaves workflow status updates to the workers.
Everything runs locally through your bb server with no extra keys stored in
this plugin.
