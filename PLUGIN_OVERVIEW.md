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

Each task becomes a ticket. A worker reports once at the end of each turn
(ready, question, blocked, failed). The plugin then posts a short notice in
the Super Agent chat. A limit (3 by default) controls how many workers run
at the same time; extra tickets wait in a queue.

Everything stays on your bb server. The plugin needs no account or API key.
