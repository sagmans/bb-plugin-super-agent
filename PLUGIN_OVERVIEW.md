# Super Agent

Talk to one agent. It hands each task to a worker thread and comes back
only when a worker needs you.

## What you get

- One permanent **Super Agent** chat, pinned at the top of the thread
  list, and a small **Super Agent** section at the bottom of the sidebar
  that opens it with one click.
- The Super Agent never does the work itself. It sends each task to a
  worker thread in a matching project, or in a new project. Each worker
  is a regular thread in bb's thread list, under its project, with that
  project's provider and model, or with the ones that you set.
- A **Needs you** list in the section with each question, result, or
  blocker. A click opens the worker thread.
- **Close** and **Try again** buttons in the header of each worker
  thread.
- A `bb super-agent status` command for the terminal.

## How it works

Each task becomes a ticket that holds your own words. The Super Agent adds
no requirements. A worker reports once at the end of each turn (ready,
question, blocked, failed, dropped). The plugin then posts a short notice
in the Super Agent chat. A result with nothing to review closes its ticket,
and a ticket that needed no work ends without a notice. A later message
about a closed ticket resumes it, with the same worker when that worker
can still run. The plugin tries a failed or blocked ticket again only when
you ask the Super Agent for it; bb itself can run a failed turn again
after a provider failure. A limit (3 by
default) controls how many workers run at the same time; extra tickets
wait in a queue. Two settings limit the bb permission mode of new workers
(`auto` by default) and of a new Super Agent chat (`accept-edits` by
default). A thread never starts with more access than its setting allows.
Three settings name the provider, the model, and the reasoning effort of
new workers (`claude-code`, `claude-opus-5-5`, and `medium` by default).
A ticket whose worker turn fails gives the cause that the worker thread
shows.
An optional setting makes each worker keep a Linear issue for its ticket,
with the Linear tools of its own thread; the ticket then shows the issue.
Everything stays on your bb server. The plugin needs no account or API key.
