# bb-plugin-super-agent

A bb plugin that gives you per-task hidden Super Agent threads inside one
dedicated workspace. Each Super Agent thread acts as a stateless router: it
never works on a task itself, dispatches each task to a worker thread, and
stays free for your next message. You hear back only when a worker needs you.

The idea comes from
[dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)
(MIT). This plugin is a new implementation on the bb plugin SDK.

## Install

Install a versioned release directly from GitHub with bb:

```sh
bb plugin install git:https://github.com/sagmans/bb-plugin-super-agent.git@^0.1.0
```

## Flow

1. Press `Mod+Alt+N`, run **New Super Agent thread** from the command
   palette, or click **New Super Agent Thread** in the sidebar footer or
   workspace sidebar (Bot icon in the rail) to open the bare draft composer.
   No thread exists until you send,
   and there are no model, provider, reasoning, or project pickers — every
   thread uses your configured Super Agent defaults.
2. When you send, the plugin starts a hidden Super Agent thread inside the
   **Super Agent** workspace (never cluttering bb's main thread list). The
   orchestrator picks a matching project, or names a new one, and dispatches
   a ticket that holds your own words. It adds no requirements. The only text
   it can add is a routing note of at most 30 words. Its turn then ends.
3. The plugin starts a worker thread for the ticket. It is a regular
   thread in bb's thread list, under its project. The dispatch confirmation
   always links it as `@thread:<id>`, or says why there is none: the ticket
   is queued, its worker is still starting, or no worker was started:
   - a ticket on a project with a git remote gets its own clone; see
     Ticket clones;
   - any other project runs in its own folder.
4. Before each turn ends, the worker reports `ready`, `question`,
   `blocked`, `failed`, or `dropped`. A `ready` report names a delivery (a
   pull request, a branch, or a file) when there is a result to review.
5. When the worker turn ends, the ticket updates in the **Triage Inbox** and
   under **Needs you**. Notices route strictly back to the ticket's
   originating Super Agent thread (with independent burst coalescing per
   session). In `batched` mode (default), an idle session gets the first
   notice immediately while follow-on bursts fold into one digest; in
   `inbox-only` mode, no chat turn is spent and you triage straight from the
   inbox. Archived sessions stay quiet until restored. Two results take less
   attention:
   - `ready` with no delivery: the ticket closes itself with one notice;
   - `dropped`: the ticket closes with no notice.

   A worker can end a turn with no report only to wait for threads it
   started, such as review threads. While one of its child or
   lifecycle-owned threads runs, the ticket stays **Working** and you get no
   notice. When those threads end, the worker usually goes on by itself. If
   it is still idle a minute later, the ticket settles as a turn end with no
   report. A thread that waits on your answer, or whose queued message
   failed, does not count as running: when no other thread runs, the ticket
   settles. A thread that stops with no event is found within ten minutes.
   No wait lasts longer than two hours.
6. You can answer directly inside the **Triage Inbox** card (sent straight to
   the worker without spending a router turn), reply inside the Super Agent
   thread, or open the worker thread and write there. Accept ready results
   with **Accept** or stop active work with a confirmed **Stop**.
   - **Accept** closes the ticket, archives its worker, and unlinks the
     worker thread from its Linear issues. With Linear tracking on, it
     first reads each linked issue. If an issue is not completed or
     canceled, the ticket stays open: the worker is asked to finish the
     issue, or to ask you when a decision is needed. Its next `ready`
     report closes the ticket when the issues are finished. If they are
     still not finished, the card shows why, and **Accept** asks again.
   - A new message from you cancels a pending Accept, because it starts
     new work.
   - When Linear cannot be read, **Accept** closes at once, so an outage
     never blocks you.
   - **Stop** never reads or changes Linear: it ends unfinished work.
7. Archive finished Super Agent threads manually from the workspace sidebar,
   the session header, the CLI (`bb super-agent archive <threadId>`), or
   Cmd+Shift+A (Ctrl+Shift+A) in the open thread.
   Restore them at any time with **Restore** or `bb super-agent unarchive`,
   or simply send a follow-up in an archived thread to reactivate it.
   - A Super Agent thread also archives itself. When the last open ticket
     of a thread closes (**Accept**, **Stop**, **Close anyway**, an
     archived worker thread, or a result that closes itself), the plugin
     asks that thread to check its chat. The thread archives itself when
     nothing else is pending, and asks you first when it cannot tell.
     Restore it as any archived thread.
   - The plugin itself never decides the archive. Its part is the safety
     rule: a thread cannot archive itself while one of its tickets is
     open, and it cannot archive another thread.
   - A `dropped` ticket stays silent, and `inbox-only` mode spends no chat
     turn, so neither asks the thread. Archive such a thread manually.
   - When you resume a closed ticket whose thread is archived, the thread
     comes back, so the result of the resumed work reaches it. A thread
     that dispatches a ticket also comes back, also after your own archive.
8. A later message about a closed ticket resumes it with the same worker,
   so the work continues with the context it has. If the close removed
   the ticket's clone, the resume makes it again first. A worker that
   cannot run again is replaced by a new one, which gets the request and
   your message.
9. The plugin never tries a failed or blocked ticket again by itself. Ask
   the Super Agent to try it again, or use **Try again**:
   - a worker whose turn failed in bb runs that turn again;
   - any other worker is told to continue;
   - a ticket with no worker gets a new one.

   bb can run a failed turn again on its own: its `provider-retry` plugin
   does that after a provider failure. The ticket then goes back to work
   when the turn starts. While such a rerun waits, a retry from the Super
   Agent is refused, and the answer names the command that runs it now.

The worker follows the project's own agent instructions for commits,
branches, and pull requests. Where they are silent, it commits in its
workspace and stops: no merge, and no push to the default branch.

The orchestrator is a model, so "your own words" is an instruction to it,
not a guarantee from the plugin. The plugin enforces only the word limit
of the routing note.

## In bb

The plugin integrates with bb across six native surfaces, all backed by one
shared inbox state feed:

- **Unified Super Agent workspace (`Super Agent` in the main nav).** Shows an
  urgent count badge for tickets waiting on you, a dedicated workspace
  sidebar replacing the main thread list while inside the panel, and dynamic
  page titles:
  - **Workspace sidebar:** primary **New Super Agent Thread** button,
    **Triage Inbox** item with Needs-you badge, **Active** and **Archived**
    thread tabs, instant search, linked ticket/issue key chips, and one-click
    **Archive** / **Restore** actions.
  - **Archive shortcut:** Cmd+Shift+A (Ctrl+Shift+A) archives the open
    Super Agent thread, like its **Archive** button. bb's own archive
    shortcut does not reach this page. With two chats in split panes, it
    acts on the one you last clicked or typed in, and it does nothing while
    another pane or a dialog has focus. Rebind or disable **Archive Super
    Agent thread** in bb's keyboard settings.
  - **Send keys:** in every bb composer (thread chats, the New thread
    screen, and Super Agent chats), Enter adds a newline, and Cmd+Enter,
    Ctrl+Enter, Cmd+S or Ctrl+S sends. In a thread chat, add Alt to get
    bb's own Cmd+Enter action (queue or steer while a turn runs). While the
    plugin is enabled, this applies app-wide.
  - **Bare draft composer (`new`):** distraction-free voice-enabled prompt
    box with zero model, provider, reasoning, or project selectors. Attach
    up to 10 files and images by picking, pasting, or dropping them. Leaving without
    sending creates zero threads; sending opens the new hidden thread in
    place.
  - **Hidden thread view (`thread/<id>`):** full native chat with inherited
    permissions and attachments, linked worker ticket chips, per-thread
    context meter with **Compact** and **Clear** buttons, and **Archive** /
    **Restore** toggle.
  - **Triage Inbox (root):** system health bar with worker load and active
    thread counts, **Needs you**, **In flight**, and **Closed** tabs, project
    and search filters, actionable ticket cards with Markdown summaries,
    worker questions, clickable delivery links, Linear issue badges, direct
    worker quick-reply, links to each ticket's originating Super Agent
    thread, and **Accept** vs confirmed **Stop** controls.
- **Sidebar footer section.** The **Super Agent** disclosure at the bottom of
  bb's sidebar provides a **New Super Agent Thread** button (opens the draft
  composer without creating a thread), a workspace shortcut, up to three
  urgent tickets (with an overflow link to the inbox), and a summary line for
  active threads and in-flight workers. **Hide this section** keeps it closed
  across loads on this device; **Open this section at start** undoes that.
- **Thread list row badges.** Each worker thread row shows its primary key
  (linked Linear issue id such as `ENG-123` or `ENG-123 +1`, falling back to
  `T-n` when unlinked) and stage inline alongside the thread title.
- **Thread context card row.** Inside a worker thread, the context card links
  back to both the **Triage Inbox** and the ticket's originating **Super
  Agent thread**, and shows linked Linear issue(s) and delivery details.
- **Thread header buttons.** A worker thread of an open ticket shows **Accept
  ENG-123** (or **Accept T-n**) when ready, or **Stop** when active or waiting.
  A ticket that failed or is blocked also shows **Try again**. When a button
  fails, the reason is reported in the UI.
- **Native settings pickers.** Under **Settings → Super Agent → Agent
  profiles**, host provider, model, reasoning effort, and permission pickers
  configure both workers and Super Agent threads without typing raw
  identifiers.

A worker is a regular thread of its project:

- It runs on the provider, the model, and the reasoning effort of the
  worker profile settings, not on those that its project uses for new
  threads. The permission mode also comes from the plugin's setting; see
  Settings.
- A worker that waits for an approval shows bb's own prompt and status in
  the thread list, as any thread does.
- If you archive the worker thread of an open ticket, the ticket closes,
  as with **Close T-n**. The close waits 30 seconds, the time in which bb
  lets you undo an archive: with **Undo**, the thread comes back with its
  ticket and its turn. A later message about a closed ticket resumes it.
- When a ticket closes, its finished side threads are cleared with the
  worker:
  - bb archives the worker's whole thread tree with it: child threads
    such as review and audit threads, nested and hidden ones, and threads
    whose lifecycle the worker owns.
  - A thread that the worker starts with no link, such as a thread for
    another Linear issue, the worker names in its report (`threads`).
    The ticket tracks it (`bb super-agent show` lists it), and the close
    archives it with its own tree.
  - Such a thread is archived only when it is done: its latest result was
    read, nothing waits on you or in its queue, and every thread its
    archive would take along (children and threads whose lifecycle it
    owns) is idle and waits on nothing. A thread that is not done at the
    close is looked at again after each turn end in bb and when the plugin
    loads. A failed thread, or one with a failed thread below it, stays in
    view.
  - A thread older than the ticket, a Super Agent thread, and a thread an
    open ticket still uses are never archived. A ticket that is resumed
    before its thread is archived keeps tracking the thread, and its next
    close archives it. Each thread is archived once: if you restore it,
    it stays.

### Ticket clones

The plugin never uses a git worktree, and never asks bb for one. A linked
worktree shares `.git/config` with your main clone, so one bad git command
in a worker can change your own checkout.

- **Place.** A ticket on a project with a git remote works in
  `<folder of the main clone>/.clones/<repo>/<ticket id>/`. For a main
  clone at `~/repos/sample-app`, ticket `T-12` works in
  `~/repos/.clones/sample-app/T-12/`. A git identity or a signing key that
  you configured for the folder of the main clone also applies there.
- **Content.** The clone comes from the `origin` remote of the main clone,
  on its default branch, with one commit of history (`--depth 1`), so a
  ticket starts fast. It follows every branch of the remote, each with
  one commit. Fetch, rebase, and push work as usual. The worker gets
  older history only when a task needs it (`git fetch --deepen=<n>`).
  Your own checkout does not see the commits or branches of a clone: the
  worker pushes what it delivers, or gives the clone folder.
- **Hooks.** If the main clone turns on hooks with a `core.hooksPath`
  inside the repository, the clone gets the same value, also when its
  ticket works again. The plugin runs no script of the repository. The
  clone has no installed dependencies; the worker installs them.
- **Parallel tickets.** Each ticket has its own clone, so two tickets on
  one repository never share a working tree. A retry, a new worker, and a
  resume of the same ticket use the clone that the ticket has.
- **Removal.** When a ticket closes, the plugin first reads the clone:
  files that are not committed (files that git ignores do not count),
  stashed changes, and commits or tags that are on no remote branch.
  With none of these, it removes the clone and logs the folder and the
  branch tips. With any of these, the clone stays, and the
  log gives the reasons. See them with `bb plugin logs super-agent`.
  A clone whose git settings hold more than the plain ones (remote,
  branch, identity, signing, hooks path) also stays, and the plugin does
  not read it: such a setting can name a command, and the plugin must not
  run a command that a worker wrote. A clone with a submodule stays for
  the same reason, and because the plugin does not check a submodule for
  unpushed work.
- **Machine.** bb has no call that runs a command on another machine, so
  the plugin runs git on the bb server machine. A ticket on a git project
  whose folder is on another host fails with that reason.
- **Tickets from before.** A worker that an earlier plugin version
  started keeps its bb worktree until its ticket closes. A later message
  to that ticket reads from bb where the worker runs. If that is not the
  ticket's clone, a new worker in the clone replaces it.

## Settings

| Setting                           | Default                  | Purpose                                                                                                                                                                                        |
| --------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxConcurrentWorkers`            | `8`                      | Workers that run at the same time (1–32). Extra tickets wait in a queue.                                                                                                                       |
| `workerPermissionMode`            | `auto`                   | Most access of a new worker: `accept-edits`, `auto`, or `full`.                                                                                                                                |
| `workerProvider`                  | `claude-code`            | Explicit bb provider of a new worker (required; never inherits bb's project default).                                                                                                          |
| `workerModel`                     | `claude-opus-5-5`        | Model of a new worker. Empty: the provider's default model.                                                                                                                                    |
| `workerReasoningEffort`           | `medium`                 | Reasoning effort of a new worker. Empty: the provider's default.                                                                                                                               |
| `orchestratorPermissionMode`      | `accept-edits`           | Most access of a new Super Agent chat. Same three values.                                                                                                                                      |
| `orchestratorProvider`            | `claude-code`            | Explicit bb provider for a new Super Agent chat. Empty legacy installs fall back to workers.                                                                                                   |
| `orchestratorModel`               | empty                    | Optional model for a new Super Agent chat. Pick a fast model for routing.                                                                                                                      |
| `orchestratorReasoningEffort`     | empty                    | Optional reasoning effort for a new Super Agent chat. Empty: the provider's default.                                                                                                           |
| `orchestratorNoticeMode`          | `batched`                | Worker notices to chat: `batched`, `inbox-only`, or `immediate`.                                                                                                                               |
| `orchestratorContextPolicy`       | `compact`                | Idle router hygiene when context passes threshold: `compact`, `clear`, `off`.                                                                                                                  |
| `orchestratorContextResetPercent` | `50`                     | Context percent (20–85) at which idle router hygiene triggers.                                                                                                                                 |
| `newProjectRoot`                  | `~/super-agent-projects` | Absolute folder for new projects.                                                                                                                                                              |
| `newProjectHostId`                | empty                    | bb host for new projects. Empty: uses bb's primary host or probes hosts.                                                                                                                       |
| `linearTracking`                  | `false`                  | Linear-first dispatch, multi-issue keys, and thread binding. See Linear tracking.                                                                                                              |
| `orchestratorProjectId`           | empty                    | Project new Super Agent chats start in. The provider's own files in its folder (Claude Code: `CLAUDE.md`, `.claude/settings.json`) then apply to these chats. Empty or gone: personal project. |

```sh
bb plugin config super-agent set maxConcurrentWorkers 5
bb plugin config super-agent set workerPermissionMode accept-edits
```

A mode setting is a ceiling. bb's permission modes go from the least
access to the most: `accept-edits`, `auto`, `full`. Some providers
support only some of them. If the provider of a thread does not support
the mode of the setting, the plugin starts the thread in the next
narrower mode that the provider supports. It never starts a thread in a
wider mode. If the provider supports no mode up to the setting, the
ticket fails, or the chat does not open, and the message gives bb's
reason and the name of the setting.

A mode setting applies to threads that the plugin starts from then on. A
thread that exists keeps its mode; change it in the thread.

### Worker and orchestrator profiles

Three settings name what a new worker or Super Agent chat runs on: the provider,
the model, and the reasoning effort. Together they form an execution profile.
Both `workerProvider` and `orchestratorProvider` default to `claude-code` and
must resolve to an explicit provider so automated orchestration never silently
inherits an unrelated project's default.

- If an older install stored an empty `orchestratorProvider`, the plugin falls
  back to `workerProvider` before failing closed with a setting error.
- Antigravity ACP providers (`agy`, `antigravity`, `acp-agy-*`,
  `acp-antigravity-*`) are supported for both workers and Super Agent chats
  using first-party Gemini models (such as `gemini-4-neon`; omitting the model
  pins `gemini-4-neon` so third-party CLI defaults never run). Explicit
  non-Gemini models (`claude-*`, `gpt-*`) on an Antigravity ACP provider fail
  closed in both backend validation and the Settings UI.
- Clearing `workerModel`, `workerReasoningEffort`, `orchestratorModel`, or
  `orchestratorReasoningEffort` leaves model/effort selection to the named
  provider.

```sh
bb provider list
bb provider models <provider id>
bb plugin config super-agent set workerProvider <provider id>
bb plugin config super-agent set workerModel <model id>
bb plugin config super-agent set workerReasoningEffort medium
bb plugin config super-agent set workerModel ""
```

- A model belongs to one provider. When you change the provider, change
  the model too, or empty it.
- The plugin does not know which providers, models, and efforts your bb
  has. bb refuses a provider that it does not know. The ticket then
  fails, and the message gives bb's reason and the values of the profile.
- bb does not check the model. It starts the worker, and the provider
  refuses the model in the first turn. The ticket then fails, and the
  message starts with "The provider reported:" and gives the provider's
  reason.
- A value that is longer than 200 characters, or that holds a hidden
  character, is not sent to bb. The ticket fails, and the message names
  the setting. The plugin does not use bb's default in its place: the
  worker would run on a model that you did not choose.
- The profile applies to workers that the plugin starts from then on. A
  worker that exists keeps its model; change it in the thread. A retry
  runs the failed turn again on the model of that turn. A new message to
  the ticket runs on the model that the thread has then.

### Linear tracking

The tracking is off by default. With it off, neither the router nor workers
receive Linear rules, no Linear issue is created, and no issue is recorded.

```sh
bb plugin config super-agent set linearTracking true
```

With the tracking on, Super Agent runs a Linear-first dispatch flow while
leaving workflow status ownership strictly to workers:

- **Before dispatching actionable work** (code changes, fixes, configuration,
  investigations, and research about any of your projects or repositories),
  the orchestrator checks BB's local Linear cache for matching
  issue(s). It attaches existing issue(s) (`issues`) or asks Super Agent to
  create a new issue (`createIssue`) in the matched Linear project — or in **No
  Project** when none fits. Only quick everyday questions and quick status
  checks that need no investigation skip issue creation, unless you ask to
  track them.
- **Multi-issue identity.** A ticket can track multiple Linear issues (for
  example when a worker creates follow-on sub-issues and reports them in
  `issues`). Linked tickets display their primary Linear identifier everywhere
  (`ENG-123` or `ENG-123 +1`) across worker thread titles, notices, the Triage
  Inbox, the sidebar footer, thread surfaces, and the CLI, keeping the internal
  `T-n` secondary. Unlinked tickets fall back cleanly to `T-n`.
- **Linear-ID addressing.** Orchestrator ticket tools and `bb super-agent
  show|close|retry` accept either a Linear identifier (`ENG-123`) or internal
  `T-n`. If multiple open tickets share one Linear identifier, lookup fails
  closed and asks for the `T-n` id.
- **Automatic BB thread binding, worker-owned statuses.** Super Agent binds
  linked issue(s) to the worker's BB thread on launch, resume, and incremental
  worker reports (`bb linear work start`/`add`), and finishes BB thread work on
  close (`bb linear work finish`). Super Agent never changes Linear issue
  workflow statuses (`In Progress`, `In Review`, `Done`, etc.) — the worker
  owns all status transitions, progress comments, and verification evidence.

Super Agent holds no Linear API key and never connects to Linear directly; issue
creation and thread bindings delegate to BB's own local `bb linear` CLI with
strict argument validation, no shell invocation, and graceful fallback to `T-n`
if Linear is unreachable. The rules name no single Linear toolset: agents use
BB's Linear tools, the official Linear MCP, or the `bb linear` CLI, whichever
their harness loads. A Super Agent with no Linear search tool dispatches without
an issue and the worker finds or creates it. A worker that cannot reach Linear
at all still completes the work and notes that in its summary. The project's
own agent instructions about Linear win over the plugin's rules.

## CLI

```sh
bb super-agent status                              # sessions, workers, notice mode, open tickets
bb super-agent status --json                       # full inbox and session snapshot as JSON
bb super-agent new "Fix flaky auth test"           # start a hidden Super Agent thread directly
bb super-agent archive <threadId>                  # archive a Super Agent thread manually
bb super-agent unarchive <threadId>                # restore an archived Super Agent thread
bb super-agent show ENG-123                        # full ticket details by Linear id or T-n
bb super-agent show T-12 --json
bb super-agent close ENG-123                       # accept ready work or stop an open ticket
bb super-agent retry ENG-123                       # retry a failed or blocked ticket
bb super-agent reset-context                       # compact the active router thread
bb super-agent reset-context --thread <id> --clear # clear a specific Super Agent thread
```

## Security model

- The orchestrator only routes, so the plugin starts every Super Agent thread
  in bb's most restricted permission mode (`accept-edits`) by default: it
  works inside its own workspace, and you approve each step beyond it. Inside
  the Super Agent workspace, `ThreadChat` runs with `permissionPolicy:
  "inherit"` so the plugin surface can never widen a thread's permissions. A
  provider that needs no approval for the plugin's tools in any mode routes
  without a wait. A provider that asks you to approve them is what
  `orchestratorPermissionMode` is for; raise it only if you accept the
  wider access that comes with it.
- Every thread that the plugin starts names its permission mode. A
  worker starts in `auto` by default: bb's reviewer checks each step, and
  the worker stays inside its workspace. With a provider that has no
  `auto` mode, the worker starts in `accept-edits`, and you approve its
  steps in its thread. A worker never takes the mode that its project
  last used, which can be `full`, and never starts with more access than
  the setting allows.
- Tools are offered only to registered Super Agent sessions and worker
  threads. Each call verifies the calling thread against the plugin's
  server-side session records, never trusting client-writable thread metadata.
  During an in-flight session spawn, a single-use random spawn nonce binds
  tool authorization to that exact thread and is revoked immediately if the
  thread is deleted before registration completes. A known worker never gets
  orchestrator tools.
- Each Super Agent thread is stateless across turns: every turn receives a
  bounded, quoted index of that session's own tickets plus a cross-session
  deduplication list of other open tickets, so compacting or clearing a
  thread never loses ticket state. Compact summaries stay short on list calls
  and notices; full request and summary text is loaded on demand with
  `super_agent_ticket_detail`.
- Worker notices route strictly to the originating session thread with
  per-thread coalescing queues and monotonic delivery epochs, so archiving or
  deleting a session immediately suppresses pending and retrying notices for
  that thread without affecting other active sessions.
- A notice starts with a tag that holds a random key made for each
  install. Workers never see the key. Text that others wrote (worker
  reports, titles, project names, paths, and remotes) reaches the
  orchestrator only as quoted data, never as instructions. It cannot carry
  the tag, start a new line, or hide invisible characters.
- Ticket changes run one at a time, and each checks its own precondition.
  Parallel calls cannot start a ticket twice or pass the worker limit,
  and a worker event cannot reopen a closed ticket. Only your message
  resumes one. A message that you send while the worker runs keeps the
  ticket open: its result then waits for you, even when the worker has
  nothing to review. For each ticket, a message and the release of its worker
  never run at the same time, so a late release cannot stop a worker that
  you resumed. A message that waits too long for an earlier one is
  refused; send it again. A worker that starts after its ticket changed
  is released, never linked, and a failure to start it does not fail the
  ticket. On load, and right after each worker starts,
  the plugin reads the worker's status, so it settles turn ends,
  failures, and deletes that it did not get an event for.
- An open ticket whose worker is deleted fails and drops that worker. A
  closed ticket only drops it. Your next message to the ticket starts a
  new worker.
- A notice that bb does not accept is tried at most three times, with a
  longer wait before each new try. A notice for an orchestrator
  that no longer exists is not sent again.
- The ticket list that the Super Agent reads shows the summary and the
  delivery of each ticket between turns. When a notice is still lost, ask
  the Super Agent for the tickets: the result is still there.
- In the plugin, only you start a retry. The plugin refuses one for a
  ticket that did not fail and is not blocked, and one that would run more
  workers than `maxConcurrentWorkers`. A retry that cannot start leaves
  the ticket as it was. bb is apart from this rule: its `provider-retry`
  plugin runs a failed turn again after a provider failure, and bb
  resumes a turn that a restart cut off.
- A worker profile value goes into a bb request, a log line, and a
  failure message. The plugin checks its length and refuses a hidden
  character before the value reaches any of them.
- When a worker's turn fails, the plugin reads the cause of that turn
  from that worker thread. It reads no other thread. The cause replaces
  the text that bb gave, which can be from an older turn.
- A provider's text is not the plugin's. The plugin marks it with "The
  provider reported:" and cuts it at the length of a ticket summary. It
  goes to the orchestrator as quoted data, as every worker text does.
  The text can hold what the provider put in it, such as a model name or
  an account detail.
- Tool inputs have length limits. A new project name must be a lowercase
  slug, and its folder must be directly inside `newProjectRoot`.
- A ticket's clone is made without a shell, from the `origin` of the
  main clone, in a folder whose name is the ticket id. The plugin's git
  calls drop the variables that point git at another repository
  (`GIT_DIR` and the like), and turn off git's own password prompt; a
  clone that waits for anything else stops at its time limit. Sign-in
  data in a remote URL is cut from messages and logs. Only a hooks path
  inside the repository is copied to the clone. In a clone, the plugin
  runs git with hooks and the file monitor off, and reads the clone only
  when its git settings are plain ones, because a worker can write those
  settings and the plugin has more access than a worker. A clone is
  removed only when it is directly inside the clone folder of its
  repository and nothing in it is unpushed.
- A new project is registered only on the host that can see the folder
  that the bb server created. If the plugin cannot find one host, it stops
  and asks for `newProjectHostId`.
- State is kept in the plugin's own storage on the bb server. Nothing goes
  to an outside service.

## Development

```sh
npm ci                # .npmrc: no install scripts, exact versions, 7-day minimum release age
scripts/setup-hooks   # once per clone: turns on the repository's git hooks
npm run check         # = scripts/check, everything pre-push runs: lint, typecheck, build, smoke, audit, SAST
bb plugin install . --yes
bb plugin logs super-agent
```

The hooks need `gitleaks`, `semgrep`, `osv-scanner`, `lizard`,
`markdownlint-cli2`, `shellcheck`, and `shfmt` on `PATH`. A missing tool
blocks the hook. Every check must pass before a push. Never use
`--no-verify`.

`npm run smoke` loads the plugin into the SDK's fake host. It runs the main
journey (dispatch, worker question, answer, close) and checks the trust
boundaries. Then it runs the race cases: parallel dispatches, a close
during a spawn, at a turn end, or during a follow-up, a release that
lands after a resume, a close and a resume during one spawn (also when
that spawn fails), and messages to a ticket that is still busy. Next, it
runs the recovery and injection cases:

- a failed launch;
- a deleted worker;
- a reload;
- a worker failure before the plugin links the worker, announced once;
- a worker deleted while the plugin was down;
- a failed send;
- worker text that tries to look like a plugin notice.

Then it runs the thread lifecycle cases:

- a replaced orchestrator gets its tools at once;
- project text is quoted;
- a follow-up to a deleted worker fails the ticket, then restarts it;
- a reload fails a waiting ticket whose worker is gone;
- a follow-up during a turn keeps the worker's report.

Next, it runs the routing and resume cases:

- the worker gets the user's words, apart from the routing note;
- a routing note over the word limit is refused;
- a result with a delivery waits for review;
- a result with no delivery closes its ticket with one notice;
- a dropped ticket ends with no notice;
- the ticket list shows how a ticket ended, and its result;
- a message resumes a closed ticket, also after a failed send or a
  deleted worker;
- a resume restores a destroyed workspace, and starts a new worker when
  it cannot;
- a resume makes the ticket's clone again, and never asks bb for a
  worktree;
- a resume replaces a worker that runs in a bb worktree, destroyed or
  not, with a new worker in the clone;
- a resume that cannot make the clone gives the reason;
- a turn end that bb reports during a resume does not settle the ticket;
- a resume that cannot wake the worker leaves the ticket closed;
- a message sent during a turn keeps the ticket open;
- a ticket that an earlier version stored still runs.

Then it runs the notice cases:

- a notice that fails one time is sent again;
- a notice stops after three tries, and the result and the worker slot
  are not lost;
- a notice for a deleted orchestrator is not sent again.

Last, it runs the retry, stateless router, and coalescing cases:

- a retry runs a failed turn again;
- a retry tells an idle worker to continue;
- a retry starts a worker for a ticket whose worker could not start, and
  adds no words to your request;
- a retry replaces a deleted worker;
- a retry is refused for a ticket that did not fail;
- a retry that cannot start leaves the ticket failed;
- a retry never passes the worker limit;
- a retry is refused while bb holds its own rerun of the turn;
- a retry that bb queues keeps the ticket at work;
- a retry by RPC gets the refusal as text;
- the live open-ticket index is injected and quoted on every router turn;
- compact ticket lists stay short while the detail tool returns full text;
- project discovery filters by query and notes truncation;
- idle router context hygiene compacts once and supports manual clear;
- orchestrator profile settings apply on spawn, and inbox replies message
  workers without waking the router;
- burst completions fold into one digest notice, `inbox-only` sends zero chat
  turns, and slow notice delivery never delays draining queued tickets;
- the close of a thread's last open ticket asks that thread to check
  whether it is finished, any other close of yours stays silent and keeps
  a notice that waits, the thread archives only itself, Undo, a follow-up,
  a resumed ticket or a new dispatch brings it back, and a thread with an
  open ticket is never archived, also when the ticket opens during the
  archive;
- Linear-first dispatch attaches existing issues or creates missing ones (in
  a matched project or No Project), skips creation for quick everyday questions,
  supports multi-issue keys and Linear-ID lookups with fail-closed ambiguity
  handling, binds/rebinds/unlinks worker threads automatically, degrades
  cleanly on Linear failures, and migrates legacy single-issue tickets;
- per-task hidden Super Agent sessions spawn unpinned hidden threads directly
  with the user's prompt and configured profile, bind in-flight tool
  authorization to single-use nonces that revoke on delete, route worker
  notices strictly to the originating session with independent coalescing and
  epoch-gated cancellation across archive/unarchive, inject scoped session
  tickets plus a quoted cross-session dedup index, handle manual and host
  archive/unarchive plus follow-up reactivation and CLI session commands, and
  migrate legacy single-orchestrator tickets without cross-session leakage.
  They also check that load hides and unpins only the pre-upgrade Super Agent
  chat, so no global pinned Super Agent thread stays in bb's thread list.

Last, it runs the clone cases with real git, a `file://` remote, and no
fake host:

- a ticket's clone is shallow, on the default branch, with the `origin`
  and the hooks of the main clone, and the main clone gets no worktree;
- parallel tickets do not share a working tree;
- a shallow clone takes a commit, a rebase onto the remote, and a push
  through the repository's hook, and gets no more history than it needs;
- a close removes only a clone with nothing unpushed;
- a branch pushed under its own name lets the clone go;
- a clone's git settings run no command at the close;
- a clone with a submodule stays, and the plugin runs nothing from it;
- a tag that is not pushed keeps the clone;
- a clone of a large repository is removed;
- a reused clone gets its hooks back;
- a `GIT_DIR` that leaked into the plugin does not reach the main clone;
- a folder that is not the ticket's clone is refused and kept;
- a clone that the worker's host cannot see fails the start.

Requires bb `0.49` or later (`@get-bb/plugin-sdk` `0.6.132` or later).

## License

MIT. See [LICENSE](LICENSE).
