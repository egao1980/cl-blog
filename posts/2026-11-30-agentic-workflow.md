---
title: "How my agents write Common Lisp: lisp-workspace, lisp-mcp and skills"
date: 2026-11-30 12:00
tags: [lisp, cl-stack, cl-repo, ai]
---

cl-stack is now about 300 repositories, and almost all of the code in them is written by AI agents. I act as architect and lead; they do the work. People asked how this is set up, so here it is: one workspace, one Lisp MCP server, and a set of skills and rules that tell the agents how we do things here.

<!--more-->

## The workspace

Everything lives in one flat directory: every cl-stack repository, the forks, the demos, this blog. The root is a small Git repository that checks out [lisp-workspace](https://github.com/egao1980/lisp-workspace) as `.lisp-workspace/`. That one is public, and it holds what the agents need:

- `AGENTS.md`: the instructions every agent reads. `CLAUDE.md` just imports it, Cursor reads it directly.
- `skills/`: one folder per skill, in the [Agent Skills](https://agentskills.io/) format.
- `rules/`: short rules scoped by path, loaded when an agent touches a matching file.
- `MEMORY.md` and `LESSONS_LEARNED.md`: preferences and gotchas that outlive a session.
- `scripts/`: adding a project, creating a first-party repo, launching lisp-mcp.

`link-agent-config.sh` symlinks skills and rules to where Claude Code and Cursor look for them. Claude Code is the main agent now; Cursor and local models read the same files.

`AGENTS.md` is short on purpose. It says: act as a senior Common Lisp developer, use conditions and restarts, tests are Rove, use the stack's own libraries before third-party ones, branches are `agent/<topic>-<hex>`, PRs merge when green. Everything longer goes into a skill and is loaded only when needed.

## lisp-mcp

Agents are bad at editing Lisp as text. They miscount parentheses, and then spend ten turns fixing what they broke. [lisp-mcp](https://github.com/egao1980/lisp-mcp) is our MCP server for that, written on cl-stack. It runs as two servers:

- **lisp-code**: static tools that never run your code. `source-outline`, `source-read` (a form plus its hash), `source-check` (reader errors, unbalanced forms with the fix), `source-find-definitions` and `-references`. And structural edits: `edit-replace`, `edit-insert`, `edit-delete`, wrap, splice, slurp, barf, rename a symbol, add an export. An edit can't leave a file unbalanced, and it is re-indented as SLIME would.
- **lisp-image**: a live Swank or Slynk image. `repl-eval`, `repl-load-system`, `repl-run-tests`, and the debugger: backtrace, frame locals, eval in frame, invoke a restart.

Edits find their target by names like `"defun foo"` or `"defmethod m (c t)"` and carry the hash from the last read. If the file changed in between, the edit is refused and the agent gets the current form. From 6 to 30 November the agents made about 10,000 lisp-mcp calls. `edit-replace` alone is a third of them, then `source-read` (18%), `repl-eval` and `edit-insert` (12% each). Edits are 56% of all calls, reads 25%, the live image 18%. The agents edit and read far more than they evaluate.

They still touch `.lisp` files as text too. Of all their `.lisp` edits in that period, 62% went through lisp-mcp, 21% were text edits and 17% rewrote the whole file. The structural tools win, but text editing is a habit that is hard to break.

The launcher installs lisp-mcp from GHCR with `cl-repo` and builds a fast-start executable on first run, so a new machine needs no setup.

## Skills

There are 25 skills. Ordered by how often agents loaded them in November; team-solve alone is over a quarter of all loads:

- **team-solve**: for a new protocol or backend. A PR with the failing tests and stubs comes first; I review it. Then fresh agents for plan, solve, review and repair, shared notes in files between them, and `check-feature.sh` decides if the work is done. Solvers may not touch `tests/`. The method comes from the [team-solve workflow](https://github.com/guregodevo/memdoor/tree/main/examples/workflows/team-solve/steps) in [memdoor](https://github.com/guregodevo/memdoor) (Apache-2.0), which runs a team of small models on contest problems. I changed it to work on whole projects in Lisp: a cl-stack repository, a short design brief and the repository's ASDF tests to check the result.
- **cl-repository-ci** and **pr-merge-publish**: ready-made GitHub Actions workflows, publishing to GHCR, fork vs. import, and merging when CI is green on Linux, macOS and Windows. No human review: a PR is a record of the change.
- **cl-stack-conditions**: CLHS chapter 9 conditions and restarts everywhere.
- **lisp-mcp-tooling**: how to use the MCP.
- **cl-unit-testing** and **rove**: Rove by default, `deftest-parametrize` from our fork.
- **asdf**: how a new first-party `.asd` looks, `:depends-on` with version floors, why a component isn't found.

The rest, like the Eclector reader check or the Docker and shell skills, are loaded a few times a month. This post went through the **blog** skill.

Skills change as we go. When an agent finds a mistake in a skill during a task, it appends the fix to `STAGED.md` next to the skill, and `/review-skill-improvements` applies or rejects it later. This keeps one bad session from rewriting the rules for everyone.

## Rules

Rules are short and path-scoped. There are three:

- **cl-repo-asd** (`*.asd`): a plain `.asd` is enough, and dependencies come from OCI. Native libraries are [asdf-native](https://github.com/egao1980/asdf-native) components, `(:native-library "name")`, which load by absolute path and become the platform overlays when published. A `:cl-repo` block can be used for custom overlays: headers, data files, extra platforms.
- **cl-stack-conditions** (`*.lisp`): signal typed conditions, offer restarts.
- **rules-and-logic** (`*.lisp`): permissions, which rule wins, allow/deny and state transitions go through policy-protocol, logic-protocol or sat-protocol. Agents love to write rule tables by hand; this rule stops that. It is also the one they open most: about three quarters of all rule loads.

## What I learned

- **Small instructions, loaded when needed.** A skill loaded at the right moment gets followed, so `AGENTS.md` stays short.
- **One fix at a time.** Parallel fix agents filled the disk and got in each other's way in shared checkouts. Now one fix runs to merge and publish, and only investigation runs in parallel.
- **Tests and CI decide.** Agents sound just as sure when they are wrong. A fixed test suite and CI on three OSes tell you if the work is done.
- **Fix it in the stack.** When an agent hits a bug in our own library, it fixes the library: PR, release, publish.
- **Memory is a file.** Preferences go into `MEMORY.md` in the repository, so every agent on every machine sees them.

All of it is public in [lisp-workspace](https://github.com/egao1980/lisp-workspace). If you run agents on a Lisp code base, take what's useful.
