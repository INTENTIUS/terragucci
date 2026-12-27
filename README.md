<p align="center"><img src="docs-site/public/brand/taco-160.png" width="160" height="96" alt="terragucci's logo, a pixel-art taco with a diamond in it"></p>

# terragucci

Terraform ops and governance.

Built on chant; can run choudoufu as its engine.

CI does this: each job runs in your forge's CI and writes to your git and your bucket.

It is a starting point your team owns. The whole pipeline is CI files in your repository, set from `terragucci.yml`. terragucci adds no service.

| You get | How |
|---|---|
| [No server to host](https://intentius.io/terragucci/concepts/how-it-works/#components) | Every job runs in your CI. State, plan reports and approvals stay in your git and your bucket. |
| [Built for many roots](https://intentius.io/terragucci/concepts/why-plans-are-grouped/) | One grouped note for 200 plans. Canary roots apply first, then the rest in [waves](https://intentius.io/terragucci/concepts/waves-and-approvals/). An approval covers exactly the plans it was shown, and a plan that changed after it is refused. |
| [A trace of every run](https://intentius.io/terragucci/guides/send-traces-and-metrics/) | One OpenTelemetry trace per stage run, with a span per root and the binary's own spans inside it (lock waits and slow provider calls with choudoufu). Metrics and dashboards come with it. |

Works with:

- Forges: [GitHub, GitLab and Forgejo](https://intentius.io/terragucci/guides/add-to-a-repo/#per-forge)
- Buckets: [S3, GCS and Azure Blob](https://intentius.io/terragucci/guides/keep-reports-in-a-bucket/), reached over [OIDC with no stored keys](https://intentius.io/terragucci/reference/pipeline/#credentials)
- Binaries: [Terraform, OpenTofu](https://intentius.io/terragucci/guides/use-a-binary/), [Terragrunt](https://intentius.io/terragucci/guides/use-terragrunt/) and [choudoufu](https://intentius.io/terragucci/guides/use-a-binary/#choudoufu)
- Platforms: roots on [HCP Terraform workspaces with local execution](https://intentius.io/terragucci/guides/coming-from-hcp-terraform-scalr-or-otf/) and [Spacelift stacks on your own backend](https://intentius.io/terragucci/guides/coming-from-spacelift-or-env-zero/) plan as they are
- Also: [drift checks](https://intentius.io/terragucci/guides/turn-on-drift-checks/), [module publishing](https://intentius.io/terragucci/guides/publish-modules/) and [pinned rollouts](https://intentius.io/terragucci/guides/roll-out-a-module-version/)

[Pull request automation](https://intentius.io/terragucci/#pull-request-automation) lists what runs on a pull request (re-plans, locks, apply before merge, approvals) as plain CI jobs. Only the four opt-in agent features (agent comment, drift agent, review and refused-wave summary) run a model.

```bash
npm i -D @intentius/terragucci
npx terragucci init
```

The site is [intentius.io/terragucci](https://intentius.io/terragucci/); [Architecture](https://intentius.io/terragucci/concepts/how-it-works/) follows one change through its lifecycle.

## For agents

Paste this prompt into a coding agent to set terragucci up.

```text
Set up terragucci in this repository.
Read https://intentius.io/terragucci/llms.txt first, then
https://intentius.io/terragucci/getting-started/agents/ and follow it.
Ask me whether waves should wait for an approval, and pass `--gate` to `init` to match.
Open a pull request with the result.
Never apply, approve (a pull request review or `terragucci approve`), override a policy denial (`terragucci override`), use `--mode apply`, or merge; never touch `.chant/allowed_signers` or `chant/lifecycle`.
`terragucci apply`, `terragucci rollout --apply`, `terragucci control reconcile --apply` and `terragucci state unlock` are for a person to run too.
```

`llms.txt` lists every page and `llms-full.txt` holds their text. After setup an agent reads the estate (down to a root's last apply) and the audit trail over the read-only MCP server `terragucci mcp` ([Read the estate over MCP](https://intentius.io/terragucci/guides/agent-read-over-mcp/)). Agents working on this repo itself follow [AGENTS.md](AGENTS.md).

## Working on this repo

See [CONTRIBUTING.md](CONTRIBUTING.md).

What the test stack checks, and how, is in [EVIDENCE.md](EVIDENCE.md).

## License

terragucci is Apache-2.0 ([LICENSE](./LICENSE)) and there is nothing to buy.
