# Super Agent

Talk to one agent. It hands each task to a worker thread and comes back
only when a worker needs you.

## What you get

- A **Super Agent** page in the left sidebar with one permanent chat.
- The Super Agent never does the work itself. It sends each task to a
  hidden worker thread in a matching project, or in a new project.
- A **Needs you** list beside the chat with each question, result, or
  blocker, plus **Open** and **Close** buttons.
- A sidebar badge that counts the tickets that wait on you.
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
wait in a queue.

Everything stays on your bb server. The plugin needs no account or API key.
