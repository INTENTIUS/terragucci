---
title: Set up with a coding agent
description: How a coding agent adopts terragucci in a repository, and the prompt to hand it.
prompt: setup
---

Setup needs no agent. [Get your first plan note](/terragucci/getting-started/) gives every step by hand, and only four opt-in features [run a model](/terragucci/#opt-in-coding-agent).

Give the prompt above to an agent working in a repository of Terraform or OpenTofu roots, including a Terragrunt, Atmos, Terramate or CDK Terrain repo.

## Agent inputs

| File | Holds |
|---|---|
| [`llms.txt`](https://intentius.io/terragucci/llms.txt) | every page, with a one-line description |
| [`llms-full.txt`](https://intentius.io/terragucci/llms-full.txt) | the text of every page in one file |
| Copy page as Markdown, under each page's title | that page's text, with its prompt |

A task page's own prompt sits under its title as "Optional: hand this page to your coding agent". Each one carries the line in step 6.

A key that `terragucci config check` refuses is not part of terragucci.

## Steps for the agent

1. Install terragucci with `npm i -D @intentius/terragucci` and run `npx terragucci init --dry-run --json`. Show the user the findings with their reasons and the files it would write.
2. Check what it found. Pass `--binary` or `--forge` if either is wrong, or ask the user.
3. Ask the user whether waves should wait for a person's approval before they apply, and pick the `--gate` that matches. With no answer, leave the flag off and keep the default.

   | The team wants | Flag |
   |---|---|
   | a wave that destroys or replaces something to wait (the default) | `--gate on-destructive`, or no flag |
   | every wave that changes something to wait | `--gate always` |
   | no wave to wait; review and branch protection are enough | `--gate never` |

4. Write a `terragucci.yml`, as small as possible, only if the defaults are wrong; [terragucci.yml keys](/terragucci/reference/config/) lists every key. `init --gate` writes the `gate` key itself.
5. Run `npx terragucci init`, with the `--gate` from step 3, to write the pipeline, and show the user the files it wrote. If `init` exits 1 because `terragucci.yml` sets another gate, show the user both values and ask before passing `--force`.
6. Open a pull request with the config and the files `init` wrote; check `git status` so the commit holds nothing else. Then stop. Approvals are records on [`chant/lifecycle`](/terragucci/concepts/glossary/#chantlifecycle), and they belong to the user.

   ```text
   Never apply, approve (a pull request review or `terragucci approve`), override a policy denial (`terragucci override`), use `--mode apply`, or merge; never touch `.chant/allowed_signers` or `chant/lifecycle`.
   ```
7. Under `approval: sealed`, tell the user to add their key to `.chant/allowed_signers` ([Before your first approval](/terragucci/getting-started/#first-approval)). Do not add a key yourself. The file must be on the default branch before the first merge that destroys something, because the apply reads it from before the merge.

## Rules for the agent

- Set terragucci up or change its config from the shell with `--json`, and parse the envelope ([JSON output](/terragucci/reference/cli-json/)).
- Read what terragucci already wrote through `terragucci mcp`, when the user has added it ([Read the estate over MCP](/terragucci/guides/agent-read-over-mcp/)).
- To get a change planned, commit it to a branch and call `propose` on `terragucci mcp --propose`, then `plan_result`, rather than applying a pipeline root from the shell ([Have an agent propose a change over MCP](/terragucci/guides/agent-propose-over-mcp/)). With `terragucci guard install` run, the binaries refuse `apply`, `destroy` and `-auto-approve` in a root.
- Run `npx terragucci config check --json` after writing a config; it lists every problem at once.
- Approvals belong to people. Print the `terragucci approve` command for a waiting wave but never run it; an approval made over MCP or ACP is refused.
- [Responses to pipeline events](/terragucci/reference/responses/) need no model.
- Credentials stay in the forge's secrets. The config names environment variables (`token_env`) and never holds a value.

## MCP or `--json`

| You want to | Use | Why |
|---|---|---|
| find the roots, binary and forge, write a config, check it, write the pipeline | the CLI with `--json` | these commands write files in the repo, and the envelope gives each finding and the exit code |
| plan a root, or run a response in dry run | the CLI with `--json` | they run the binary in the checkout |
| read the estate, a root's last apply, a run's report, the state versions, the audit trail or the DORA figures | `terragucci mcp` | it reads the reports bucket with the credentials in its own environment, and these tools only read |
| find a waiting wave and its digest | `terragucci mcp`'s `waiting` tool | it prints the `terragucci approve` command for a person to run |
| push a branch, open a pull request, ask for its plan and read the note and policy result | `terragucci mcp --propose`'s `propose`, `request_plan` and `plan_result` | they write to the forge with the server's token and never approve, apply or merge |
| approve, apply, override or merge | neither | these belong to a person at a shell; the server has no such tool, and an approval made over MCP is refused |

## Next

After setup, see [read the estate over MCP](/terragucci/guides/agent-read-over-mcp/), [propose a change over MCP](/terragucci/guides/agent-propose-over-mcp/), [summarize a refused wave](/terragucci/guides/agent-refused-wave/) (comment-only token), [change a pull request](/terragucci/guides/agent-change-a-pull-request/), [fix drift](/terragucci/guides/agent-fix-drift/), [start an agent from an alert, a failed apply or a schedule](/terragucci/guides/agent-start-from-an-alert/), and [review a pull request](/terragucci/guides/agent-review-a-pull-request/).
