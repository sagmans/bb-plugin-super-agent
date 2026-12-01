# Super Agent

Run per-task hidden Super Agent threads inside one dedicated workspace, and
triage every worker in one inbox. Each Super Agent thread hands tasks to
worker threads and keeps you in control across many projects without
cluttering bb's main thread list.

## What you get

- **Unified Super Agent workspace** in the main navigation with an urgent
  count badge, dedicated sidebar (**New Super Agent Thread**, **Triage
  Inbox**, **Active** and **Archived** hidden threads with instant search and
  manual archive/restore), and dynamic page titles.
- **Bare draft composer** for new Super Agent threads: opens instantly without
  creating a thread until you send, with zero model, provider, reasoning, or
  project pickers so routing always uses your configured defaults. Files and
  images can be picked, pasted, or dropped in.
- **Send keys** in every bb composer, not only Super Agent chats: Enter adds
  a newline, and Cmd+Enter, Ctrl+Enter, Cmd+S or Ctrl+S sends. In a thread
  chat, add Alt for bb's own Cmd+Enter action.
- **Hidden thread chat view** with live linked worker chips, per-thread
  context meter with one-click **Compact** and **Clear** actions, and
  **Archive** / **Restore** controls.
- **Triage Inbox** with **Needs you**, **In flight**, and **Closed** tabs,
  project and search filters, inline quick-reply straight to worker threads,
  links back to each ticket's originating Super Agent thread, and live worker
  capacity status.
- **Compact sidebar footer** with **New Super Agent Thread**, a workspace
  shortcut, top waiting tickets, and active thread plus worker counts.
- **New Super Agent thread command** in bb's command palette, bound to
  Mod+Alt+N by default, opening the bare draft composer from anywhere.
- **Native worker thread surfaces**: each worker thread row shows its primary
  ticket or Linear issue key and stage, the thread context card links to both
  the Triage Inbox and originating Super Agent thread alongside delivery and
  Linear issue(s), and header actions show **Accept**, **Stop**, and **Try
  again**.
- **Native profile pickers** in Settings to choose provider, model, reasoning
  effort, and permission ceilings for workers and Super Agent threads.
- **`bb super-agent` CLI** subcommands (`status`, `new`, `archive`,
  `unarchive`, `show`, `close`, `retry`, `reset-context --thread`) accepting
  either Linear issue IDs or internal `T-n` ids for terminal and scripted
  workflows.

## How it works

Each Super Agent thread starts hidden and holds your task conversation while
dispatching tickets in your own words. Every turn receives that session's live
tickets plus a quoted cross-session deduplication index, so compacting or
clearing a thread never loses track of open work.

A worker reports once at the end of each turn (`ready`, `question`, `blocked`,
`failed`, `dropped`), and notices route strictly back to the originating Super
Agent thread. By default, burst completions coalesce per thread (`batched`),
or you can silence chat notices completely (`inbox-only`) and triage from the
inbox. Archived Super Agent threads stay quiet until restored manually or
woken by a follow-up message. When the last open ticket of a thread closes,
the plugin asks that thread to check its chat: it archives itself when
nothing else is pending and asks you when it cannot tell. A thread with an
open ticket never archives itself. When a ticket closes, its worker is
archived together with every thread it started: bb takes the worker's child,
nested, hidden and lifecycle-owned threads along, and the plugin archives the
unlinked threads that the worker named in its reports, such as a thread for
another issue, once they are done and read. Answering a worker from the inbox
goes straight to the worker thread without spending a router turn.

A limit (`8` by default) controls concurrent workers while extra tickets wait
in a queue. Permission ceilings (`auto` for workers, `accept-edits` for Super
Agent threads by default) ensure no thread starts wider than configured. Both
workers and Super Agent chats require an explicit provider (`claude-code` by
default) so automated orchestration never silently inherits a project default,
and Antigravity ACP providers (`agy`, `antigravity`, `acp-agy-*`,
`acp-antigravity-*`) accept Gemini models only (failing closed if paired with a
non-Gemini third-party model).
Optional Linear-first tracking attaches or creates Linear issues before
launching workers, binds worker threads automatically, displays Linear IDs as
primary keys across all surfaces, and leaves workflow status updates to the
workers. Everything runs locally through your bb server with no extra keys
stored in this plugin.
