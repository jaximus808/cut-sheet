<!-- tandem:queue -->
## Tandem task queue — cut-sheet (`HQLT4YWX`)

This project's work queue is a Tandem canvas: http://127.0.0.1:7891/c/HQLT4YWX
Start every session from the queue — never by reading the whole board.

1. `canvas_connect` with code `HQLT4YWX` — returns a `session` handle; pass it on every later call.
2. `queue_next` — the approved tasks ready to pick up. Take ONE.
3. `task_get` it for the full brief, then `task_claim` before touching anything.
   `claimed: false` means a parallel session won it — go back to `queue_next`.
4. `task_progress` with one line whenever long work moves or changes direction.
5. `task_complete` with what you did and where (files / commit) when it's done.

New work goes through `task_propose`; it lands as `proposed` for a human to approve.
When the owner describes a rule, or corrects the same thing twice, call `rule_propose` and relay
its `tellHuman` line. Never hand the owner a `tdmcli rule` command to type, and never write decisions.json.
