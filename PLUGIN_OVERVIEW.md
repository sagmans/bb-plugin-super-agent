Run per-task hidden Super Agent threads inside one dedicated workspace and
triage every worker in one inbox without cluttering bb's main thread list.

## What you get

- **Unified Super Agent workspace:** Dedicated navigation panel with an urgent
  count badge, **Triage Inbox** (**Needs you**, **In flight**, **Closed**),
  active and archived hidden sessions, instant search, and manual archive or
  restore.
- **Bare draft composer:** Opens from `Mod+Alt+N`, the command palette, or the
  sidebar footer without creating a thread until you send, using configured
  defaults and supporting file or image attachments.
- **Triage and worker controls:** Reply straight to workers from the inbox,
  inspect linked worker chips, use **Accept**, **Stop**, and **Try again** from
  worker headers, and manage context with one-click **Compact** and **Clear**.
- **Global send keys:** Across bb composers, `Enter` inserts a newline while
  `Cmd+Enter`, `Ctrl+Enter`, `Cmd+S`, or `Ctrl+S` sends.
- **`bb super-agent` CLI:** Run `status`, `new`, `archive`, `unarchive`,
  `show`, `close`, `retry`, and `reset-context` from scripts or terminals.

## How it works

Each Super Agent thread acts as a stateless router that dispatches tickets in
your own words to isolated worker threads (giving Git projects their own
shallow ticket clones). Workers report `ready`, `question`, `blocked`,
`failed`, or `dropped` at turn end; notices route back to the originating
session (`batched` by default, `immediate`, or `inbox-only`), and closing a
ticket archives its worker and finished child threads.

Concurrency limits (`8` by default), permission ceilings, explicit provider
profiles, and optional Linear tracking (`linearTracking`, off by default) are
configured in bb Settings or `bb plugin config super-agent`. All state stays
local inside your bb server with no extra credentials stored by the plugin.

## Requirements

- bb `0.49` or later (`@get-bb/plugin-sdk` `0.6.132` or later).
- At least one configured bb agent provider; Antigravity ACP providers require
  Gemini models.
