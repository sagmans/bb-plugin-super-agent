# bb-plugin-super-agent

A bb plugin that gives you one chat with one orchestrator agent. The
orchestrator never works on a task itself. It sends each task to a hidden
worker thread and stays free for your next message. You hear back only
when a worker needs you.

The idea comes from
[dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)
(MIT). This plugin is a new implementation on the bb plugin SDK.

## Flow

1. You write a task in the **Super Agent** page.
2. The orchestrator picks a matching project, or names a new one, and
   dispatches a ticket. Its turn then ends.
3. The plugin starts a hidden worker thread for the ticket:
   - a project with a git remote gets a managed worktree;
   - any other project runs in its own folder.
4. Before each turn ends, the worker reports `ready`, `question`,
   `blocked`, `failed`, or `dropped`.
5. When the worker turn ends, the plugin posts a notice in the chat and
   shows the ticket under **Needs you**.
6. You answer in the chat. The orchestrator passes the answer to the
   worker. You close the ticket from the chat or with **Close**.

## Settings

| Setting                | Default                  | Purpose                                                                  |
| ---------------------- | ------------------------ | ------------------------------------------------------------------------ |
| `maxConcurrentWorkers` | `3`                      | Workers that run at the same time (1–10). Extra tickets wait in a queue. |
| `newProjectRoot`       | `~/super-agent-projects` | Absolute folder for new projects.                                        |
| `newProjectHostId`     | empty                    | bb host for new projects. Empty: the plugin finds the bb server machine. |

```sh
bb plugin config super-agent set maxConcurrentWorkers 5
```

## CLI

```sh
bb super-agent status          # orchestrator, busy slots, open tickets
bb super-agent status --json
```

## Security model

- Tools are offered only to the orchestrator and to worker threads. Each
  call checks the calling thread against the plugin's own records, not
  against thread metadata. After the plugin records its orchestrator, a
  thread that only claims the orchestrator role gets no tools. A known
  worker never gets them.
- A notice starts with a tag that holds a random key made for each
  install. Workers never see the key. Text that others wrote (worker
  reports, titles, project names, paths, and remotes) reaches the
  orchestrator only as quoted data, never as instructions. It cannot carry
  the tag, start a new line, or hide invisible characters.
- Ticket changes run one at a time, and each checks its own precondition.
  Parallel calls cannot start a ticket twice, pass the worker limit, or
  reopen a closed ticket. On load, and right after each worker starts,
  the plugin reads the worker's status, so it settles turn ends,
  failures, and deletes that it did not get an event for.
- A ticket whose worker is deleted fails and drops that worker. Your next
  message to it starts a new worker.
- Tool inputs have length limits. A new project name must be a lowercase
  slug, and its folder must be directly inside `newProjectRoot`.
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
boundaries. Then it runs the race cases: parallel dispatches, and a close
during a spawn, at a turn end, or during a follow-up. Last, it runs the
recovery and injection cases:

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

Requires bb with `@get-bb/plugin-sdk` 0.6.132.
