---
title: terragucci.yml keys
description: Every key of the config file, its default, and the defaults terragucci uses when there is no file.
prompt: |
  Read https://intentius.io/terragucci/reference/config/.
  Run `npx terragucci config check --json` on this repo's terragucci.yml and list each problem it finds.
  Propose the smallest file that keeps current behavior, run config check again, and open a pull request with it.
  Never apply, approve (a pull request review or `terragucci approve`), override a policy denial (`terragucci override`), use `--mode apply`, or merge; never touch `.chant/allowed_signers` or `chant/lifecycle`.
---

terragucci reads `terragucci.yml`, `.yaml`, `.json` or `.ts`; two in one directory is an error. `terragucci config check` lists every problem.

## Config lookup

A command uses the nearest config from the directory you run it in up to the repo root, the first directory that holds `.git`. Outside a repo it looks in the current directory. `--config <file>` names another file.

From a folder below the config, the command prints the file it uses and runs from that file's directory:

```console
$ cd envs/dev
$ terragucci plan
terragucci: using ../../terragucci.yml; before, a run here used no config
```

The plan, the state locks, the names on the ledger and the files written by default are the same as from the config's directory. On the command line, a root or a glob is spelled as `terragucci.yml` spells it. A root spelled as a path, such as `.` or `../prod`, starts from the directory you are in. So does a path given to a file flag, such as `--out`, and the directory given to `check-root`, `check-sources` or `modules adopt`. `fmt`, `guard` and `install` run where you are.

## Schema

The file's JSON Schema is at [`https://intentius.io/terragucci/terragucci.schema.json`](/terragucci/terragucci.schema.json), and in the package as `@intentius/terragucci/terragucci.schema.json`. `config check` validates against it. The schema checks each key's type and values; rules across keys, and those that read the repo, are `config check`'s alone.

For completion and checks in an editor that runs the YAML language server, start the file with:

```yaml
# yaml-language-server: $schema=https://intentius.io/terragucci/terragucci.schema.json
binary: tofu
```

## Defaults with no file

| Setting | Default |
|---|---|
| Roots | every directory whose `*.tf` or `*.tofu` files declare a backend or configure a provider, or, in a Terragrunt repo, each unit `terragrunt find` lists |
| Binary | `.opentofu-version` gives `tofu`, `.terraform-version` gives `terraform`, then `.tofu` files, then the path, then `tofu` |
| Version | the repo's `.opentofu-version` or `.terraform-version`, then the one `required_version` pins exactly, or terragucci's default for the binary; a root that pins its own runs that one ([A version per root](#a-version-per-root)) |
| Forge | from a workflow directory already in the repo, or the host of its `origin` remote |
| Order | a root that reads another's state through `terraform_remote_state`, or with `binary: choudoufu` another estate's outputs through `terraform_estate_outputs`, applies after it |
| Gate | `on-destructive`, so a wave waits for an approval only when it destroys or replaces something |
| Drift | off |
| Runtime | your forge's CI |
| Reports | a CI artifact, linked from the pull-request note |

Running `init` again changes nothing unless the repo changed.

## A file for one repo

Put `terragucci.yml` at the repo root to change only the defaults that do not fit:

```yaml
binary: tofu
waves:
  canary: [envs/dev/core]
drift:
  schedule: "17 4 * * *"
```

## A file for many repos

[Setting levels](/terragucci/concepts/setting-levels/) shows every level together and how each glob-keyed key matches. In a [control repo](/terragucci/concepts/control-repo/), a project's keys override `defaults`; see [Govern many repos](/terragucci/guides/govern-many-repos/). `defaults` takes every key but `forge_url` and its earlier spelling `url`, which name one project's repo, and `rollouts`, which a control repo runs with `terragucci respond rollout` instead.

A key the control repo sets away from its default reaches each project one of two ways:

| How it reaches the project | Keys |
|---|---|
| `reconcile` writes it into the project's own `terragucci.yml`, which the jobs read | `policy`, `sources`, `comment_allow`, `reports`, `approval`, `approval_rules`, `labels`, `gate`, `roots`, `backend_config`, `var_files`, `instances`, `waves`, `parallelism`, `synth`, `drift`, `cost`, `tips`, `runtime`, `telemetry`, `respond`, `decide`, `audit_region` (from `drift.audit_log`), `modules` (with `modules.attest`, `modules.require`, `modules.trusted`, `modules.test` and `modules.registry`), `terragrunt`, `token_env`, `ephemeral`, `generate` (whose files `reconcile` also writes into the same pull request), `review` (its jobs are in the pipeline too), `environments` (each environment's roles are in the pipeline too, by its root globs) |
| in the pipeline `reconcile` writes | `binary`, `version`, `forge`, `apply` (with `apply.resume`), `locks`, `branches`, `comments`, `gitlab`, `env`, `telemetry` (its `endpoint` and `headers_secret`), `oidc`, `identity`, `agent`, `atlantis_comments`, `dashboards`, `notify` (with `notify.webhook`) |

`audit_log_group` reaches no project: `terragucci audit record` reads it in the control repo.

```yaml
defaults:
  binary: tofu
  gate: on-destructive
projects:
  github.com/acme/infra:
    roots: ["envs/*/*"]
  gitlab.example.com/platform/network:
    binary: terraform
    drift:
      schedule: "17 4 * * *"
  codeberg.org/acme/edge: {}
```

## A full example

Most settings here differ from their default, and [Keys](#keys) lists every one. Keep only the lines you need; this file passes `config check`.

```yaml
roots: ["envs/*/*"]
binary: tofu
version: 1.10.6
forge: forgejo
forge_url: https://git.example.com:3000/acme/infra
gate: always
apply:
  when: merge                 # pull-request: see Apply before merge
waves:
  canary: [envs/dev/core]
drift:
  schedule: "17 4 * * *"
  audit_log: aws:eu-west-1
runtime: forge
reports:
  bucket: acme-terragucci-reports
  prefix: infra
  url: https://reports.example.com
  role: arn:aws:iam::111122223333:role/terragucci-reports
env:
  TF_LOG: WARN
telemetry:
  endpoint: https://otel-collector.example.com:4318
  headers_secret: OTLP_HEADERS
  trace_url: https://grafana.example.com/explore?trace={trace_id}
token_env: FORGE_TOKEN
identity:
  plan: { aws: arn:aws:iam::111122223333:role/terragucci-plan }
  apply: { aws: arn:aws:iam::111122223333:role/terragucci-apply }
parallelism: 8
terragrunt:                   # read in a Terragrunt repo only
  version: 1.2.0
atmos:                        # read in an Atmos repo only
  version: 1.230.1
policy:
  engine: conftest
  path: policy
  override: [github:alice]
modules:
  path: "modules/*"
  publish: git-tags
tips: false
respond:
  drift: attribute
  version-bump: suggest
agent:
  via: forge
  token_env: AGENT_FORGE_TOKEN
  comment: true
review:
  agent: true
decide:
  backend: laya
  url: http://decide:8790
dashboards: true
```

## Keys

| Key | Default | Meaning |
|---|---|---|
| `roots` | detected | globs of root directories. A glob leaves out a directory that a root calls as a local module (`source = "../modules/x"`) and that has no `backend` or `cloud` block of its own; name it by its exact path to keep it, and `config check` says how many it left out. A Terragrunt repo's units are the ones `terragrunt find` lists, so `roots` there is a config error: leave units out with `terragrunt.exclude`. A [Terramate](/terragucci/guides/use-terramate/) repo's roots are its stacks, so `roots`, `synth`, `generate`, `rollouts` and a drift pull request are config errors there; leave a stack out with `.tmskip` |
| `backend_config` | none | a root glob mapped to the `-backend-config` file or files its init takes, relative to the root's directory; see [Backend config, var files and instances](#backend-config-var-files-and-instances) |
| `var_files` | none | a root glob mapped to the `-var-file` file or files its plan takes, relative to the root's directory |
| `instances` | none | a root directory mapped to the names it runs under; each name is a root called `<directory>@<name>` |
| `synth` | none | the command that writes the roots, such as `npx cdktn synth`; the check, plan, apply, tips and drift jobs run it on their checkout before reading them, and a pull request plans only the synthesized roots whose output differs from the base's. With it, `rollouts`, `generate`, and a `drift` schedule under `respond.drift: pull-request` are config errors, since each edits the files the command writes, and the app sets backends, providers and `required_version` through its own constructs; see [Plan CDK Terrain stacks](/terragucci/guides/plan-cdk-terrain-stacks/) |
| `image` | terragucci's image for the binary | the image every job runs in, built `FROM` terragucci's image for the binary so the jobs keep terragucci and the binary; see [Run hooks around a stage](/terragucci/guides/run-steps/#run-the-jobs-in-your-own-image). As a map, `name` is the image, `base` picks which set of terragucci's own images the jobs run in when `name` is not set, and `mirror` says it carries a provider mirror: `true` for the directory [`image recipe`](/terragucci/reference/cli/#image-recipe-and-check-mirror) writes, or the mirror's absolute path. With `mirror`, `tf-check` runs `check-mirror` first and its checkout takes the history |
| `image.base` | `debian` | `debian` or `chainguard`: which of terragucci's two image sets the jobs run in, and the one [`image recipe`](/terragucci/reference/cli/#image-recipe-and-check-mirror) builds `FROM`. The Debian set is `node:22-bookworm-slim` with Node 22 and runs as root. The Chainguard set is built on Chainguard's public images, runs the Node that Wolfi packages (Node 26 when the set was built, not 22), installs its packages with apk, and runs as user 65532, which installs a pinned engine under `$HOME` when it cannot write `TOFU_INSTALL_DIR`. Each release publishes both sets and `init` names the one you pick by its digest; a terragucci release that published only the Debian images refuses `chainguard`. `image: { base: chainguard }` is enough with no `name`; with `name`, the image you built is used as it is and `base` tells `image recipe` which set to start from. See [Run the jobs in a prepared image](/terragucci/guides/run-in-a-prepared-image/#the-two-image-sets) |
| `binary` | detected; see [Defaults with no file](#defaults-with-no-file) | `terraform`, `tofu` or [`choudoufu`](/terragucci/concepts/glossary/#choudoufu) |
| `forge` | read from the project's host | `github`, `gitlab` or `forgejo`, for a host terragucci cannot name |
| `gate` | `on-destructive` | `always`, `on-destructive` or `never`; see [Gate policy](/terragucci/reference/stages/#gate-policy). Under `always` and `on-destructive` a wave also waits when a root of it that changes something read an upstream output that was known only once the upstream applied, so nobody reviewed the plan it applies; under `never` it does not ([Linked roots](/terragucci/concepts/waves-and-approvals/#linked-roots)). `on-destroy` is accepted as an older name for `on-destructive`, the name SQL Yodeler and chant use. `init` writes it into the pipeline as `--gate`, and it is read at base too: each wave takes the stricter of the two, so a change that loosens `gate` applies its own merge under the old gate and the new one from the merge after it, and one that tightens it takes effect on its own merge ([Everything that waits for a person](/terragucci/concepts/waves-and-approvals/#everything-that-waits-for-a-person)) |
| `approval` | `ledger`; with the key unset, `sealed` when [`chant.workspace.json`](/terragucci/concepts/glossary/#chantworkspacejson) lists gates, else `pr-review` when `approval_rules` has a rule (`ledger` with `runtime: prow`) | the approvals that count for a waiting wave: `ledger`, any approval of its digest; `pr-review`, also a review of the merged head; `sealed`, only a sealed one; `prow-labels`, with `runtime: prow` and `prow.plan_before_merge`, also the merged pull request's `lgtm` and `approved` labels when its plan note showed the same plans. Or a map: `mode`, one of the four; `require_signed`, `true` to refuse every unsigned approval on the ledger, `false` when unset. In every mode an approval counts only from someone who had no hand in the change ([Eligible approvers](/terragucci/guides/approve-a-wave/#eligible-approvers)). Read at base; see [Approval modes](/terragucci/guides/approve-a-wave/#approval-modes) |
| `approval_rules` | none | a list of rules, each `roots` (root globs) and optionally `count` (distinct approvers, 1 when unset), `roles` (roles in `.chant/trust.json` at base, not under `approval: ledger`), `not_author` (`true` when unset: at least one approver proven not to be the change's author; `false` lets the author count), `proven` and `name`. An entry can also be a group: `all` or `any` over a list of rules or groups, nested up to three deep. A wave takes every rule its roots match. Not with `apply.point`. Read at base; see [More than one approver](/terragucci/guides/approve-a-wave/#more-than-one-approver) |
| `apply` | `when: merge` | `when`, `merge`, `merge_token_env`, `merge_method` and `requires`; see [Apply before merge](#apply-before-merge). `approval`: `per-wave` or `pull-request`, the plans one approval covers; see [One approval for a merge](#one-approval-for-a-merge). `resume`: the minutes, 5 to 60, between runs of the [resume job](/terragucci/reference/pipeline/#resume-after-an-approval), which applies a waiting wave once its approval is on `chant/lifecycle`; off when unset. `point`: a workspace decision point every wave gate asks instead of waiting for an approval, read at base, with `approval: ledger`; see [A gate that asks a decision point](/terragucci/guides/approve-a-wave/#a-gate-that-asks-a-decision-point). `runtime`: the machine in your own account a merge's waves apply on; off when unset, see [Apply on a runtime](#apply-on-a-runtime) |
| `branches` | none | roots that apply from a branch other than the default, by branch and root glob; see [Apply from other branches](#apply-from-other-branches). `apply.branches` is the earlier spelling, still read |
| `labels` | none | the roots a labelled pull request plans, by label and root glob; see [Plan by label](#plan-by-label) |
| `locks` | `apply` | `locks.when`, when a pull request locks the roots it reaches: `apply`, when `/terragucci apply` decides its head before merge; `plan`, from its first plan (GitHub and Forgejo); see [Plan locks](#plan-locks). `locks: plan` and `locks: apply`, with the value alone, are the earlier spelling, still read |
| `waves` | none | `canary`, a list of roots that go out first, as wave 1; `after`, roots that apply after others they do not read (plain roots; see [Root order](#root-order)); `jobs`, the most jobs one wave's roots or units spread across, 1 when unset (not with `apply.when: pull-request`; see [A wide wave across jobs](/terragucci/concepts/waves-and-approvals/#a-wide-wave-across-jobs)); `compose`, `true` to plan and apply the roots a change reaches as one composed run beside the waves, `false` when unset (plain roots on `tofu` or `terraform`; see [A composed run](#a-composed-run)); `compose_max`, the most roots one composed run covers, a whole number of 2 or more, 10 when unset |
| `notify` | none (off) | the secrets of a Slack (`slack`) or Teams (`teams`) incoming webhook, and `webhook` with `webhook_key` for a signed [`chant.notify/v1`](/terragucci/reference/notify-event/) event; an apply job posts a wave that waits, is refused or fails, and the drift job posts drift to Slack and Teams with a Re-plan button. A message approves nothing; see [Notify a chat channel](/terragucci/guides/notify-a-chat-channel/). `relay_name` (earlier spelling `relay`, still read): the name of [your relay](/terragucci/guides/approve-from-chat/), not a secret, with `relay_key`, the secret holding the key the buttons are signed with; a waiting wave's Slack message then carries Approve and Decline buttons, and its Teams card the reply that approves |
| `cost` | none (off) | a monthly cost estimate per root in the plan note: `true` runs Infracost in the plan job on the key in the secret `INFRACOST_API_KEY`; `key_secret` names another secret, which the plan and wave jobs get as `INFRACOST_API_KEY`, and `command` runs another estimator. `format` is the JSON it prints: `infracost`, the default, or `chant`. `currency` is the three-letter code the amounts are in, when the estimate names none or another. chant prices each root whose plan changes something. Each `tf-apply` wave prices its plans too, for the policy's `input.cost`, chant's record; `approve_above: <amount>`, read at base, makes a wave whose monthly change is over the amount wait for an approval whatever `gate` says ([Estimate the cost of a change](/terragucci/guides/estimate-cost/#hold-a-wave-over-an-amount)) |
| `drift` | `false` (off) | `drift.schedule`, a cron schedule for `tf-drift`; `drift: "<cron>"`, with the schedule alone, is the earlier spelling, still read; see [Drift](/terragucci/reference/stages/#drift). A choudoufu root under live resource markers plans in full ([Live roots](/terragucci/guides/turn-on-drift-checks/#live-roots)) |
| `rollouts` | `false` (off) | a cron schedule for the rollout job, which opens the next wave of each rollout in flight once the last applied; `respond.rollout: off` leaves it out. Written as a map, `schedule` is that cron, `token_env` the secret whose token opens the pull requests (default: the top-level `token_env`), and `watch` is a list of rules that start a rollout when a module or provider has a newer release: each names a `module` or a `provider` glob, `follow` (a list of `patch`, `minor` and `major`; default `patch` and `minor`) and `min_age` (a duration such as `3d`, the age a release reaches before it is picked up). `soak` is a duration such as `24h`, or a map in the words of a stage's [soak](#soaks): `duration`, `checks` (each a `kind` of `drift`, `apply` or `policy`, and `on_fail`) and `overrides` (rules naming a `module` or `provider` glob with their own `duration` or `checks`); `after` and `conditions` are the earlier spelling, still read. The next wave opens once that long has passed since the wave before it merged and the checks pass. A person skips it with the comment `/terragucci skip-soak`; see [Wait between waves](/terragucci/guides/roll-out-a-module-version/#wait-between-waves). `repositories` lists other repositories on this forge whose pins a rollout moves too, by path such as `acme/orders`, and `canary` the ones of them whose roots move in the first wave; see [Move pins in other repositories](/terragucci/guides/roll-out-a-module-version/#move-pins-in-other-repositories). Not in a control repo; see [Roll out a new module version](/terragucci/guides/roll-out-a-module-version/) for its token and the GitLab schedule, and [Start a rollout when a release comes out](/terragucci/guides/roll-out-a-module-version/#start-a-rollout-when-a-release-comes-out) for the rules |
| `templates` | none | apps from templates: `registry`, the registry URL whose release catalog lists the templates (default `modules.registry`'s); `apps`, the path of a requested app's root, with `{name}` in it (default `apps/{name}`); `require`, `signed` (the default: a signed or verified version) or `any`; `token_env`, the secret whose token opens a request's pull request (default: the top-level `token_env`). With it, `init` writes the `request` job in a file of its own; see [`terragucci request`](/terragucci/reference/cli/#request) |
| `comments` | `false` (off) | GitLab only: the cron of the comments schedule, whose pipelines answer `/terragucci` merge request notes; see [Re-plan from a comment](/terragucci/guides/re-plan-from-a-comment/) |
| `gitlab.token` | `unprotected` | GitLab only: `protected` keeps `GITLAB_TOKEN` (or the `token_env` variable, marked Protected and Masked) out of every merge request and branch pipeline, and there is no fmt job; see [the threat model](/terragucci/reference/threat-model/) |
| `runtime` | `forge` | `forge`: every stage runs on the forge's CI. `prow`: the stages run as Prow jobs on a Prow installation in front of a GitHub repository, set up by `prow`; see [Forge CI and Prow](/terragucci/reference/runtimes/) |
| `prow` | none | with `runtime: prow`: `trusted_cluster`, the build cluster of the plan, apply and drift jobs; `service_accounts` with `plan` and `apply`, the pods' Kubernetes service accounts there; `token_secret` with `name` and `key` (default `token`), the Secret holding the GitHub token those jobs post with. Optional: `cluster` (default `default`), where the checks run with no credential; `namespace`; `path` (default `prow/terragucci.yaml`), where init writes the job config; `config_repo`, the repository Prow reads job config from when it is not this one; `plan_before_merge`, a plan presubmit on the trusted cluster; `deck`, Deck's address for job links; see [Prow](/terragucci/reference/runtimes/#prow) |
| `reports` | none: the report is a CI artifact | `bucket` (`s3://<bucket>`, `gs://<bucket>` or `az://<account>/<container>`), `endpoint` (the store's address, for an S3-compatible store, an emulator or a sovereign cloud), `prefix`, `url` (the browser address links use, such as the [front door](/terragucci/guides/keep-reports-in-a-bucket/#5-serve-the-index)) and `role` (an AWS role ARN that writes, `s3://` only); see [Keep reports in a bucket](/terragucci/guides/keep-reports-in-a-bucket/) |
| `version` | the repo's version file, then the one every root pins exactly, else terragucci's default for the binary | the binary's version; as a map of root glob to version, the version each root it matches runs; see [A version per root](#a-version-per-root) |
| `generate` | none (off) | each plain root's `backend.tf`, `providers.tf` and `versions.tf`, which `terragucci generate` writes and `tf-check` holds to: `backend`, `providers`, `required_version` and, for Terragrunt units, `disable_init` for every root, then the same under `dirs` (root path globs) and `roots` (exact root paths); see [Generate backend and provider files](/terragucci/guides/generate-root-files/) |
| `env` | `{}` | environment variables every job gets; values only, never secrets |
| `pass` | none | `secrets` and `vars`: names of CI secrets and variables that the jobs that plan, apply and check drift get as environment variables of the same name, such as `TF_VAR_db_password`; never their values. On GitLab every job has the CI/CD variables already, so the key changes nothing there; see [Secrets and variables](#secrets-and-variables) |
| `secrets` | none | values a root's binary gets from a cloud's secret store, read at job time with the identity the root runs with: a list of entries, each with `roots` (root globs), `from` (`aws`, `gcp` or `azure`) and `values`, a map of variable name to where the value is. Plain roots only; not with `waves.compose` or `ephemeral`; see [From a cloud's secret store](#from-a-clouds-secret-store) |
| `runner` | the forge's: `ubuntu-latest` on GitHub, `docker` on Forgejo, no tags on GitLab | the runner each job runs on: a label, a list of labels, or on GitHub `group` with optional `labels`; or `default`, `plan`, `apply` and `drift`, each one of those. `apply` also takes `require: ephemeral` with optional `labels` and `group`; see [A runner started for the job](#a-runner-started-for-the-job). Written as `runs-on` on GitHub and Forgejo and `tags` on GitLab; see [Runners](#runners) |
| `forge_url` | `https://<host>/<path>` | where a project lives, for a forge on another scheme or port |
| `url` | none | the earlier spelling of `forge_url`, still read |
| `telemetry` | none | `endpoint`, the collector's OTLP/HTTP base URL, which every job gets as `OTEL_EXPORTER_OTLP_ENDPOINT` unless `env` sets that; `headers_secret`, the secret holding `OTEL_EXPORTER_OTLP_HEADERS`; `trace_url`, a trace link with `{trace_id}` |
| `token_env` | `GITHUB_TOKEN`, `GITLAB_TOKEN` or `FORGEJO_TOKEN`, by forge | the forge token `control reconcile`, `rollout` and `respond --mode apply` use |
| `oidc` | none | the earlier spelling of `identity`, still read |
| `identity` | none | `identity.plan.<cloud>` and `identity.apply.<cloud>`, the read-only and the write identity in each cloud: `aws` a role ARN, `gcp` a service account, `azure` a client id. `plan_role` and `apply_role`, `gcp.plan_service_account` and `azure.plan_client_id`, with their `apply_` pairs, say the same. `identity.gcp` holds the workload identity provider, `identity.azure` the tenant and subscription, and `identity.roles` AWS roles by root glob. `identity.ephemeral.<cloud>` is the identity an [ephemeral environment](#ephemeral-environments) applies with, and `identity.apply_trust: separate` says your clouds hold the trust `config identities` prints; see [Cloud roles over OIDC](/terragucci/reference/environment/#cloud-roles-over-oidc) |
| `parallelism` | 3 for GitLab-managed state, else 4 | roots planned at once, and planned and applied at once in a wave, with their inits taking turns on the provider cache; Terragrunt uses `terragrunt.parallelism`. Each root running starts its own providers: with the AWS provider, about 800 MB each, so 4 fit a 7 GB runner and 16 need about 13 GB |
| `terragrunt` | detected | Terragrunt settings: `version`, `exclude`, `parallelism`, `dependents`, `credentials` |
| `atmos` | detected | Atmos settings: `version`, the Atmos release every job installs (default: the one this terragucci release pins). Set only in a repo with `atmos.yaml` at its root, and never beside `terragrunt`; see [Use Atmos](/terragucci/guides/use-atmos/) |
| `policy` | none (off) | `engine` (`conftest` or `opa` for Rego; [`choudoufu`](/terragucci/reference/policy/#typescript-and-policyhcl) for `.policy.hcl` files and `chant` for TypeScript, both experimental), `path` (default `policy`), `namespace`, `input` (`plan` or `hcp`; `hcp` with conftest and opa only), [`source`](/terragucci/reference/policy/#a-shared-policy-source) (`git+https://<host>/<path>@<ref>`), [`override`](/terragucci/reference/policy/#overriding-a-denial) (who may let one denied plan through, read at base; unset, nobody; an entry with `roots`, `who`, `roles` and `rules` names who may for the roots it matches, [scoped overriders](/terragucci/reference/policy/#scoped-overriders)), [`outcomes`](/terragucci/reference/policy/#holding-or-releasing-a-wave) (`[deny]` when unset; `hold` and `allow_unattended` let rules hold a wave or let it apply without an approval, with `engine: opa`, read at base); the [base branch's key](/terragucci/reference/policy/#the-base-branch-decides) decides |
| `sources` | none (off) | `modules` and `providers`, each a list of globs (`*` within a part, `**` across parts): `tf-check`, `tf-plan`, `tf-drift` and each `tf-apply` wave refuse a root before its `init` when a module source or provider address it uses matches none, and the stages that plan check the modules and providers `init` fetched before `plan`, a Terragrunt unit's included. As a map of root glob to such lists with a required `default`, each root takes the first matching glob's lists, and a root the pull request adds takes `default`. `proxies` lists Artifactory (`artifactory: <host>`) or Nexus (`nexus: <url>`) proxies, each with `repo` and optionally `upstream` and a Nexus `host`; a source written through one also matches as its upstream. Read at base; a list left out checks nothing of its kind. See [Allow only listed sources](/terragucci/guides/write-a-policy/#allow-only-listed-sources) |
| `check.pre_commit` | `false` | `true` runs the repo's `.pre-commit-config.yaml` in `tf-check` after its own checks, over the files the change touches, with `PCT_TFPATH` set to `binary` and `terraform_fmt` skipped. `init` mentions it when it finds the file and never turns it on. The job's image needs `pre-commit` and the tools the file names. See [Run your pre-commit hooks in CI](/terragucci/guides/run-pre-commit-hooks/) |
| `modules.path` | `modules/*` | a glob of the directories that hold your modules |
| `modules.publish` | none | an `oci://` registry, `git-tags`, a GitLab module registry (`gitlab` for the project a GitLab CI job runs in, or `gitlab://<host>/<group>/<project>`), an HCP Terraform private registry (`hcp://<organization>`, or `hcp://<host>/<organization>` for Terraform Enterprise), an Artifactory or Nexus hosted repository (`artifactory://<host>/<repository>[/<namespace>]`, `nexus://<host>/<repository>[/<namespace>]`), or a list of them; turns on `tf-publish`; see [Publish to GitLab's module registry](/terragucci/guides/publish-modules/#publish-to-gitlabs-module-registry) and [Publish to HCP Terraform](/terragucci/guides/publish-modules/#publish-to-hcp-terraform) |
| `modules.attest` | none (off) | `true`, or `key` (default `cosign.pub`): sign each release, attest its provenance and SBOM, and record it in the release ledger; see [Attest each release](/terragucci/guides/publish-modules/#attest-each-release). Or `identity: oidc`, with optionally `issuer` and `subject` (together), `trusted_root` (default `.chant/trusted_root.json`), `audience`, `fulcio` and `timestamp`: sign with the publish job's OIDC identity and no key; see [Sign without a key](/terragucci/guides/publish-modules/#sign-without-a-key) |
| `modules.require` | none (off) | `attested`: `tf-check` and `tf-plan` refuse a root that pins a release of a checked source unless it verifies; `tf-plan` reads it at base. terragucci's CI images carry the HCL parser it reads pins with; elsewhere, `npm i -D @cdktn/hcl2json`. See [Require attested releases](/terragucci/guides/publish-modules/#require-attested-releases) |
| `modules.trusted` | none | publishers in other repos that `require` checks: each a `source` (an `oci://` prefix or a git URL), the `key` (a path to their `cosign.pub` in this repo) or an `identity` (`issuer` and `subject` they sign keyless with, and optionally `trusted_root`), and the `ledger` (the git URL whose `chant/lifecycle` holds their release ledger) |
| `modules.test` | `false` (off) | `true`: the binary's `test` runs on each module before a release of it publishes, and a module with no tests, or whose tests fail, is refused; see [Test each release](/terragucci/guides/publish-modules/#test-each-release) |
| `modules.registry` | none | write each release as the module registry protocol's static files: `url` (the `https://` host that serves them), `namespace`, `bucket` (`s3://`, `gs://` or `az://`) or `dir`, and optionally `endpoint`, `prefix`, `namespaces` (a tag prefix to a namespace), `system` (default `generic`), `download` (`tarball`, the default, `git-tags` or `oci`), `edge` (`cloudflare`, `cloudfront`, `pages` or `none`, picked from the bucket or dir when unset) `auth` (`off`, the default, or `token`), `tokens` (where CloudFront's Lambda@Edge reads the accepted tokens with `auth: token`: `zip`, the default, builds them into the function, `ssm` and `secrets-manager` read a parameter or secret at run time), `tokens_name` (the SSM parameter's name or the secret's name or ARN, required for `ssm` and `secrets-manager`), `tokens_region` (the store's region, default `us-east-1`) `providers` (`mirror` serves the lock files' providers as a network mirror under `providers/`) and `catalog` (`on`, the default, writes the release catalog under `catalog/`; `off` writes none, see [Browse the release catalog](/terragucci/guides/publish-modules/#browse-the-release-catalog)); see [Serve a module registry](/terragucci/guides/publish-modules/#serve-a-module-registry) |
| `modules.gitlab_token` | `GITLAB_TOKEN` | the secret a GitHub or Forgejo publish job passes as `GITLAB_TOKEN` when `modules.publish` names a `gitlab://` project; the token needs the `api` scope. On GitLab the job's own CI variables are used |
| `tips` | `true` | advice on pins, lock files and rollout setup, in the report and the dry run |
| `respond` | a response per event | how terragucci answers each pipeline event, and with `commit: true` the comment `/terragucci fmt`, which commits formatting; see [Responses to pipeline events](/terragucci/reference/responses/) |
| `agent` | none | `via` (`forge`), `token_env`, [`comment`](#the-agent-comment), [`drift`](#the-drift-agent), [`alert`, `apply-failed`, `verify-failed` and `schedule`](#agents-from-alerts-failed-applies-and-schedules), and [`wave-refused`](#the-refused-wave-summary) |
| `evidence.identity` | none (nothing signed) | `oidc`: the jobs sign check evidence keyless, from each job's OIDC token. The plan note job signs `plan` and `policy`. Each wave signs `plan:wave-<k>`. A wave that trades cloud credentials signs in its own `apply-wave-<k>-evidence` job. On GitLab the `plan-evidence` job signs in the plan notes pipeline. `init` writes `.chant/trust.json` with the workflow's identity, the ref gate's rule for the default branch and a `pre-push` hook. See [Signed checks](/terragucci/reference/pipeline/#signed-checks) |
| `evidence.audience` | `sigstore` | with `identity`: the OIDC token's audience |
| `evidence.runner_key_secret` | none | the secret (GitHub, Forgejo) or CI/CD variable (GitLab) that holds the runner key, in place of `identity`. `.chant/trust.json` lists its public half under `runners` |
| `evidence.local` | `false` | `true`: `init` names the check hooks under `local.checks` in `.chant/trust.json`. A hook proven on a person's machine is then skipped in CI |
| `atlantis_comments` | `false` (off) | `true`: `atlantis plan` and `atlantis apply` comments work as `/terragucci plan` and `/terragucci apply`, with the same checks; see [Comment forms](/terragucci/guides/re-plan-from-a-comment/#comment-forms) |
| `comment_allow` | none (write access decides) | a map of comment command to a list of logins and `team:<org>/<team>` entries, plus `default` for the commands it does not name; a commenter needs write access and a place on the list. Read from the default branch's `terragucci.yml`, so a pull request cannot add its author. `config check` refuses a list for a command no job reads on the forge: on GitHub and Forgejo, `plan`, `apply` and `agent` (and `lock` and `unlock` under `apply.when: pull-request`) are chant's jobs, which take the list in a terragucci built on chant 0.124.98 or newer; `reject` takes a list on GitHub and Forgejo with `promotion`, and `commit`, for `/terragucci fmt`, on every forge with `respond.commit: true`; see [Limit comments to a team](/terragucci/guides/re-plan-from-a-comment/#limit-comments-to-a-team) |
| `review` | none (off) | `agent`, `command`, `key_secret`, `instructions`, `timeout`: a model reviews each pull request's description against its plan; see [The review](#the-review) |
| `decide` | none | the typed-decision service a few responses may ask; see [The decide block](#the-decide-block) |
| `drift.audit_log` | `aws`, in the `aws` CLI's region | the cloud audit log drift attribution reads, `aws` or `aws:<region>`: CloudTrail in that region |
| `audit_region` | none | the earlier spelling of `drift.audit_log`, with the region alone; still read |
| `audit_log_group` | none | the CloudWatch Logs group a CloudTrail trail delivers the state buckets' S3 data events to, in the region of `drift.audit_log`: `terragucci audit record` reads it to name who wrote a state version no wave or migration recorded ([The writer](/terragucci/reference/audit-trail/#the-writer)). Read by the audit job where it runs, in a control repo per project from its settings over `defaults`; no project's jobs read it |
| `dashboards` | `false` (off) | `true`, or `dir`, `prometheus`, `tempo`, `folder`, `path`, `drift_age`, `wave_wait`, `schedule`; see [Dashboards](/terragucci/reference/observability/#dashboards-and-alerts) |
| `ephemeral` | none (off) | `roots`, root globs each pull request gets a copy of under state keys of its own, `ttl` (`<n>m`, `<n>h` or `<n>d`, default `24h`), `sweep` (minutes between the sweep's runs, 5 to 60, default 30) and `identity` (`plan-then-apply`, the default, or `apply`); read at base; see [Ephemeral environments](#ephemeral-environments) |
| `environments` | none | named environments, each with `roots` (root globs) and the per-environment keys `gate`, `oidc`, `runner`, `parallelism` and `forge_environment`, plus the keys of its stage; a root in no environment takes the top-level values. Each environment's roots apply in jobs of their own. Read at base; see [Environments](#environments) and [Stages](#stages) |
| `promotion` | none (off) | the order a release moves through the environments, first to last: names of `environments`, each once, two or more. `init` writes the roots of those environments as components for [`terragucci promote` and `rollback`](/terragucci/reference/cli/#promote-and-rollback), and `.chant/pipeline.ts` with one stage per name, which `terragucci ci` writes again; see [Promotion](#promotion) and [Stages](#stages) |
| `risk` | none (off) | `approve_above`, a change risk score from 0 to 1 above which a wave needs an approval of its own, whatever its gate says; see [Change risk](#change-risk) |
| `replan_dependents` | none (off) | root names or globs whose dependents are planned again when an output they read comes out changed after an apply; see [Planning dependents again](#planning-dependents-again) |
| `config_sets` | none | shared sets of `config`, `secrets` and `imports` that environments import; see [Config and secret sets](#config-and-secret-sets) |
| `release` | `cut: true` with `promotion` | `cut` (`true` or `false`), `label` (a label, or `auto`, the default) and `first` (the first release's label, `0.1.0` when unset): with `promotion`, a merge cuts a release, which each environment then promotes; `cut: false` turns the cut off. A repo without `promotion` cuts no release; see [Stages](#stages) |
| `promote` | `approval: per-wave` | `approval`, the plans one approval of a promote covers: `per-wave`, `pull-request` or `promotion`; see [Apply from a release](#apply-from-a-release) |
| `recheck` | none | `schedule`, a five-field cron line on which a promotion a soak holds is tried again |
| `own_jobs` | none | jobs of your own that `init` and `reconcile` write into the generated pipeline after terragucci's, as they are: a map of job name to job in the forge's syntax, or the path of a YAML file in the repo that holds one; see [Jobs of your own](#jobs-of-your-own) |

`terragucci config check` rejects a key this table does not list and names the keys it accepts. [Job triggers](/terragucci/concepts/job-triggers/) lists which keys start a scheduled job and the trigger of each job.

## A version per root

A plain root or a Terragrunt unit can run its own OpenTofu or Terraform version, so one wave plans and applies roots on different versions. The first of these that names an exact version picks it:

| Order | Where | Example |
|---|---|---|
| 1 | `version` in `terragucci.yml` as a map, the first glob the root's path matches | `"envs/legacy/*": "1.9.1"` |
| 2 | a `.opentofu-version` (`tofu`) or `.terraform-version` (`terraform`) file in the root | `1.10.6` |
| 3 | an exact `required_version` in the root | `required_version = "1.10.6"` |

```yaml
binary: tofu
version:
  "envs/legacy/*": "1.9.1"
  envs/edge: "1.11.2"
```

[Versions and pins](/terragucci/reference/versions-and-pins/) lists every other version a job runs, and [Upgrade terragucci](/terragucci/guides/upgrade-terragucci/) moves terragucci's own. A root that pins nothing runs the version every job runs. A pin that is that version uses the job's binary as it is. Any other pin is installed in the job for the roots that pin it, checked against the release's SHA256SUMS, once per version, under `TOFU_INSTALL_DIR` by version, so a runner that keeps that directory reuses it. A version file that names no exact version (`latest`, `min-required`) and a `required_version` range pin nothing. `terragucci init` and `terragucci config check` name each root whose `required_version` range excludes the version it would run, with the range and the `version` entry that fixes it: the lowest release in the range for `terraform`, and the range itself for `tofu`, since neither command looks up releases. The [report](/terragucci/reference/report-schema/) names each root's binary, version and pin, and so does the plan note once a root pins.

A map of versions goes in the repo's own `terragucci.yml`, which the jobs read; in a control repo, `version` is one version. Only `tofu` and `terraform` take pins. A Terragrunt unit is pinned the same ways. An exact `terragrunt_version_constraint` in its own `terragrunt.hcl` also pins the Terragrunt release that runs it, and the job installs that release like any other pin. One `run --all` runs one Terragrunt and one binary, so a wave whose units pin different releases runs as one `run --all` per pair of releases. Run `npx terragucci init` again after you add or change a pin, so the check job validates each root with its own version. With [`generate`](/terragucci/guides/generate-root-files/#the-version-each-directory-declares) set, each root's generated `required_version` is the version this map gives it, unless `generate` sets one.

## Backend config, var files and instances

A plain root can take its own `-backend-config` files at init and its own `-var-file` files at plan. Each key is a root glob, and each value is a file or a list of files relative to the root's directory, where the binary runs. Every glob a root matches adds its files, in the order the file lists them.

```yaml
backend_config:
  "envs/aws/*": atlantis.config
  envs/legacy/queue: [backend.hcl, tfbackends/prod.tfbackend]
var_files:
  "envs/aws/*": atlantis.tfvars
```

init runs with `-reconfigure -backend-config=<file>` for each, after any `-backend-config` in `env`. plan runs with `-var-file=<file>` for each, after any in `TF_CLI_ARGS_plan`. An apply applies the plan the root made, so a root planned with a var file applies with it. The root's state address, its locks, drift and the plan digest all read the same files: a key the code leaves as a placeholder and a backend file supplies is read from the file, so the roots that read the state of that root are ordered after it. A pull request that changes one of the files plans the roots that name it, and so does a change to which files a root names. `config check` names a key that matches no root and a file that is not there.

One directory can run as several roots. `instances` maps a root directory to the names it runs under, and each name is a root called `<directory>@<name>`:

```yaml
instances:
  prow-build-cluster: [canary, prod]
backend_config:
  "prow-build-cluster@canary": tfbackends/canary.tfbackend
  "prow-build-cluster@prod": tfbackends/prod.tfbackend
var_files:
  "prow-build-cluster@canary": canary.tfvars
  "prow-build-cluster@prod": prod.tfvars
waves:
  canary: ["prow-build-cluster@canary"]
```

Each instance plans and applies in the directory with its own files and its own state, so the code is written once. A glob that matches the directory alone, such as `prow-build-cluster`, gives its files to every instance, and a glob that matches one instance adds to that one. The instance name is part of the root's name everywhere: in `waves.canary`, `waves.after`, `oidc.roles`, the plan note and the report. A change to a file in the directory reaches every instance of it. Each instance keeps its `init` data in `.terraform/instances/<name>` under the directory, so two instances never share the backend or the modules init recorded. A name is letters, digits, `_`, `.` and `-`, and a directory needs at least two.

An Atmos or Terragrunt repo gives each root its backend and inputs in its own files, so `backend_config` and `var_files` there are a config error, and so is `instances` in a Terragrunt, Atmos or Terramate repo. A composed run (`waves.compose`) and `ephemeral` refuse all three, and `instances` refuses `generate` and `rollouts`, which edit the files its instances share. In a control repo the three keys go in `defaults` or a project's block, and `reconcile` writes them into the project's file.

## Root order

Plain roots apply in waves cut from their `terraform_remote_state` reads. `waves.after` orders roots that read nothing of each other: each key is a root or glob, and its list names the roots or globs it applies after.

```yaml
waves:
  after:
    app: [database]
    database: [network]
```

`network`, `database` and `app` then apply in three waves. The order counts everywhere a read does:

- a pull request that changes `network` plans `database` and `app` too, and its blast radius and locks take them
- each wave waits for the waves before it, behind their gates
- the report lists the order under `roots[].dependencies`

A root it orders but does not read plans on its own, and is never held back for an upstream with no state yet. With two or more [`environments`](#environments), the waves go by environment first and by these reads and `waves.after` inside each ([Waves](/terragucci/concepts/waves-and-approvals/#waves)). A cycle, or a key or root that matches no root, is a config error that names them. A Terragrunt, Atmos or Terramate repo states its order in its own files, so `waves.after` there is a config error naming where. In a control repo, `waves.after` goes in `defaults` or a project's block, and `reconcile` writes it into the project's file.

## A composed run

`waves.compose: true` is opt-in, beside the waves. Without it each root plans and applies in its own run with its own state, in waves, and nothing below happens.

```yaml
waves:
  compose: true
  compose_max: 10
```

With it, the roots a change reaches and every root they read plan as one plan and apply as one apply, each root a module of a temporary root, each keeping its own state. The run happens in the job of the earliest wave its roots are in, under that wave's gate, and later waves no longer list its roots. A root chant leaves out of the run applies in its own wave; when a root of the run reads one, the run happens in the wave after that root's. The waves, their numbers, their gates and the rendered pipeline stay as they were. [A composed run](/terragucci/concepts/waves-and-approvals/#a-composed-run) says how the states are locked, written and kept, and when a change applies in waves instead.

`config check` refuses `waves.compose: true` in a Terragrunt repo, whose units apply through Terragrunt. With `binary: choudoufu` the roots compose as estates, with no state to lock or split ([Composed estates](/terragucci/concepts/waves-and-approvals/#a-composed-run)). With `waves.jobs` above 1 the composed run is one share of its wave; with one apply job per identity its roots must all be in one group, and that group's job applies it.

## One approval for a merge

`apply.approval` sets the plans one approval covers after a merge:

```yaml
apply:
  approval: pull-request
```

| `apply.approval` | One approval covers | A plan that moved after the approval |
|---|---|---|
| `per-wave` (the default) | the plans of one wave | the wave applies nothing and exits 4; approve the new plan |
| `pull-request` | the plans of the pull request, for every wave of its merge | the wave waits at its own gate, exit 3; approve it with `terragucci approve wave-<k>` |

Under `pull-request`, the plan job keeps the change set of its plans in the report as `change-set.json`, and the plan note names the command that approves it, [`terragucci approve pull-request <n> --plan <digest>`](/terragucci/reference/cli/#approve). Each wave still plans again after the merge. It applies when each root's plan is the approved one or makes only changes the approved one holds, and an approval of the wave's own plan counts as well.

[`approval_rules`](/terragucci/guides/approve-a-wave/#more-than-one-approver) and [the rule on eligible approvers](/terragucci/guides/approve-a-wave/#eligible-approvers) judge this approval as they judge a wave's own: with `count: 2`, two people approve the pull request's plans, and an approval by its author is left out. The wave reads the author from the forge with the job's token. When it can't read one, or a rule isn't met, it waits at its own gate and its log says why. `approval: pr-review` ties one review of the pull request to its reviewer and covers every wave too.

`config check` accepts `pull-request` with `apply.when: merge` and `approval: ledger`, and refuses it beside `approval.require_signed`, `apply.point`, `waves.compose: true` and `runtime: prow`. With `approval_rules`, write `approval: ledger` out, since the rules make `pr-review` the default. The wave reads the key at base, so the merge that sets it is still approved wave by wave.

## Apply before merge

```yaml
apply:
  when: pull-request   # default: release with promotion, else merge
  merge: auto          # default: manual
  merge_token_env: MERGE_TOKEN   # the secret the merge is made with
  requires: [approved, mergeable, undiverged, checks]   # the default: all four
```

| Setting | Does | Allowed on |
|---|---|---|
| `when: release` | a merge applies nothing and cuts a release; each environment of `promotion`, the first one included, applies it when a person promotes it there. The default with `promotion`; without `promotion`, `config check`, `init` and `ci` refuse it. See [Apply from a release](#apply-from-a-release) | every forge, plain roots |
| `when: merge` | the default without `promotion`: only merged code applies, and the apply role never meets a pull request's code | every forge |
| `when: pull-request` | a writer's `/terragucci apply [wave-<n>]` on the open pull request applies its head, and its roots stay [locked](/terragucci/guides/apply-before-merge/#locks) until merge or close; after the merge, `terragucci/apply` fails if any root still plans a change | every forge, plain roots and Terragrunt repos, not with `waves.jobs`; each apply identity needs a plan identity beside it, which plans the waves; on GitLab it needs `comments` and `merge_token_env` ([GitLab](#apply-before-merge-on-gitlab)) |
| `merge: manual` | a person merges | `when: pull-request` only; `config check` refuses `merge` without it |
| `merge: auto` | `pr-merge` merges once every wave applied, never after a partial apply | `when: pull-request` only |
| `merge_token_env` | the secret the merge is made with; only `pr-merge`, which runs no pull request code, gets it; on GitLab the `comments` job too, which starts the apply pipeline with it | required on Forgejo with `merge: auto`, and on GitLab with either `merge` |
| `merge_method` | how `merge: auto` merges: `merge`, `squash` or `rebase`; unset, the forge's own default. Name one the repository allows | `merge: auto` only; on GitLab `merge` or `squash` |
| `requires` | the checks an open pull request passes before `/terragucci apply` applies it; see the next table | `when: pull-request` only; with `merge: auto` it must list `approved` |

| `requires` entry | The open pull request needs |
|---|---|
| `approved` | an approval of its head by a reviewer who had no hand in the change ([Eligible approvers](/terragucci/guides/approve-a-wave/#eligible-approvers)) and who neither opened it nor wrote or committed one of its commits, and no reviewer whose last review asks for changes; on GitLab, an approval by a Developer or above after its latest push |
| `mergeable` | the forge to say it merges: no conflicts with the default branch, on GitHub no branch protection blocking it, on GitLab a `detailed_merge_status` of `mergeable` |
| `undiverged` | its head to contain the default branch as it is now |
| `checks` | every status and check on its head to have passed, and at least one to have reported |

A check the forge has not settled, such as a status still running or the forge still working out whether it merges, is read again up to five times, three seconds apart, before it fails. Leaving an entry out drops that check, and `requires: []` drops all four. These stay whatever `requires` lists:

| Always checked | The open pull request needs |
|---|---|
| `terragucci/plan` | to have passed on its head; a policy denial fails it |
| the pipeline file | to be left alone by the change |
| locks | no other open pull request holding a lock on a root it reaches |

### Apply before merge on GitLab

A merge request note starts no pipeline, and a merge request's own pipeline runs its own `.gitlab-ci.yml`. Instead, the `comments` job reads `/terragucci apply`, hands it to chant's decision, and starts the waves' pipeline on the default branch for the decided head.

```yaml
forge: gitlab
comments: "*/5 * * * *"
apply:
  when: pull-request
  merge: auto                               # or manual
  merge_token_env: TERRAGUCCI_MERGE_TOKEN   # required on GitLab
```

| Setting | Why |
|---|---|
| `comments` | the schedule whose job reads the note |
| `merge_token_env` | a CI/CD variable with a token whose role may merge into the default branch: only such a token may start a pipeline there, and with `merge: auto` it merges |
| `forge: gitlab` | needed with `merge: manual`, so `config check` knows the token is not only for merging |

Without `comments` or `merge_token_env`, `config check` and `init` refuse `when: pull-request` on GitLab. [Apply a pull request before it merges](/terragucci/guides/apply-before-merge/) has the variable's settings.

:::caution
On GitHub, `mergeable` reads `mergeable_state: blocked`, so a required status that only the apply posts (such as `terragucci/apply`) blocks every apply. Leave it out of branch protection.
:::

Everything that decides an apply (gate, approval mode, signers, this file) comes from the default branch. [When a comment runs nothing](/terragucci/reference/pipeline/#ignored-comments) lists every check an apply comment must pass.

Unmerged pull request code is planned with the plan role, and runs with the apply role once its wave passed the gate. Forks never apply; require reviews in branch protection. [Pull request code access](/terragucci/reference/pipeline/#pull-request-code-access) lists the reach of that code.

## Apply from other branches

```yaml
branches:
  release: ["envs/prod/*"]
  staging: ["envs/staging/*"]
```

Each key is a branch, and its list holds root globs: a push to `release` applies only the roots under `envs/prod/`. The map routes roots as chant's [`ci.branches`](https://intentius.io/chant/guide/branch-routing/) routes workspace members, with each root's path as the member name, so the globs are chant's: `envs/prod/**` also matches `envs/prod`, and a `*` matches no name that starts with a dot. Waves and their approvals work as on the default branch, and `terragucci approve wave-<n>` approves the waiting wave's plans whichever branch it waits on. `/terragucci apply` on a pull request merged into the default branch also skips every root a glob here matches.

| On a push to | Applies |
|---|---|
| the default branch | every root no branch's glob matches |
| a branch named here | only the roots its globs match |
| any other branch | nothing |

The waves are cut from the roots the branch applies, so a branch's wave 1 holds its first roots in apply order. A wave with nothing to apply on that branch passes without planning.

In a Terragrunt repo the globs match unit paths, such as `release: ["live/prod/**"]`. A push to `release` applies those units in their own dependency layers, each behind its gate, cut from `terragrunt find` as every Terragrunt wave is; a unit there that depends on a unit the default branch applies plans against that unit's applied state.

Drift checks run each root from the branch that applies it, so the difference between the branches is not drift ([Roots another branch applies](/terragucci/guides/turn-on-drift-checks/#roots-another-branch-applies)).

The [resume job](/terragucci/reference/pipeline/#resume-after-an-approval) applies the default branch's waiting waves only. A wave waiting on a branch named here applies when its run runs again: `terragucci approve` re-runs it on GitHub and GitLab, and on Forgejo the branch's next push runs it.

Each root applies from one branch. `config check` refuses a glob listed under two branches, a root or unit that two branches' globs match, and `apply.branches` with `apply.when: pull-request`, where a push applies nothing. The apply job refuses such a root too. Run `npx terragucci init` after a change to the map: the apply jobs carry it. The fmt job never commits to a branch named here.

## Apply on a runtime

```yaml
apply:
  runtime:
    on: fly
    profile: prod
    secrets: [FLY_API_TOKEN]
    issuer: https://oidc.fly.io/acme
```

With `apply.runtime`, each applying job of a merge, of a [pull request before its merge](#apply-before-merge) or of a [promote](#apply-from-a-release) starts a machine in your own account, and the machine applies with the identity of its profile. The job that starts a machine takes no apply identity, and `config check` and `init` warn about an AWS or GCP one that is set for it. With `environments`, the other environments apply in the forge's jobs with their own identities. Unset, the waves apply in the forge's jobs. [Choose where applies run](/terragucci/guides/choose-where-applies-run/) compares the places and has the steps.

| Key | Default | Meaning |
|---|---|---|
| `on` | required | `fly` (a Fly machine), `k8s` (a Kubernetes job) or `aws` (a CodeBuild build). `name` is the earlier spelling, still read |
| `environments` | every environment | the [environments](/terragucci/guides/separate-environments/) whose waves apply on a machine, by name or glob, such as `[prod]`. The others, and the roots in none, apply on the forge's runner |
| `profile` | the runtime's `defaultProfile` | the profile in `chant.config.ts`, under the key `on` gives: the machine's image, place and identity. A map of environment to profile, such as `{ dev: apply-dev, prod: apply-prod }`, gives each environment's roots a machine with an identity of its own; it names every environment the runtime covers, and environments with different identities take different profiles |
| `secrets` | none | the CI secrets the applying jobs alone get to start a machine, each under its own name, such as `FLY_API_TOKEN`. Keep each in the applying jobs' environment: `terragucci-apply`, or the environment's own with `environments`. On GitLab every job has the variables already, so scope the variable to that environment, or to `<environment>-apply` for a promote, and add `GITLAB_TOKEN` for it when waves apply after a merge or in a promote |
| `role` | none | with `aws`: the role the applying jobs take to start the build |
| `issuer` | none | with `fly` and `k8s`: the issuer of the machine's token, `https://oidc.fly.io/<organization>` or the cluster's. `config identities` and `forge check` read it; without it they cannot settle the subject |

Each run starts a machine of its own and ends it with the run, so `runner.apply.require: ephemeral` is accepted beside `apply.runtime` on a forge's hosted runners, with no provisioner. The applying jobs then run no `check-runner`; on runners of your own they keep it. With `environments`, some waves apply on the forge's runner, so `runner.apply.require: ephemeral` needs runners of your own as it does with no runtime.

This applies `prod` on a machine and the rest on the runner:

```yaml
environments:
  dev: { roots: ["envs/dev/*"] }
  prod: { roots: ["envs/prod/*"] }
apply:
  runtime:
    on: fly
    environments: [prod]
    profile: prod
    secrets: [FLY_API_TOKEN]
```

A wave applies in one place. `init` and `config check` refuse a wave that mixes roots of both kinds, and name the wave and its roots. With two or more environments the waves go by environment, so this happens when a root reads the state of a root in a later one. An entry of `environments` that matches no environment is refused too.

With `apply.when: pull-request`, the job that starts the machine runs the default branch's code, and the machine runs the change's approved head. It gets at most a token that reads the repository, `CHANT_GIT_READ_TOKEN`; `config check` refuses a token that writes in `secrets`. [Apply on a machine of your own](/terragucci/guides/apply-before-merge/#apply-on-a-machine-of-your-own) says where the token comes from on each forge.

With `apply.when: release`, an environment outside `environments` keeps its one `promote-<env>` job, which applies. A promote of an environment the runtime covers, such as `prod`, runs these jobs on every forge:

| Job | Work | Holds |
|---|---|---|
| `promote-prod`, `recheck-prod` | checks the release, its soaks and the stage's gate | the environment's plan identity |
| `promote-prod-wave-<n>-wave-<n>-decide` | plans the wave on the release's commit and settles its gate | the environment's plan identity |
| `promote-prod-wave-<n>-wave-<n>-share-1` | starts the machine and waits for it | the start secret, or the `aws` start role |
| `promote-prod-finish` | records the environment's release | the forge's job token |

All but the last run in the environment's forge environment, and on GitLab the job that starts the machine runs in `<environment>-apply`. The plan identity's trust accepts that environment's subject; `config identities` prints it. The machine runs `synth` on the release's commit before it plans. On GitLab, give the pipeline schedule of [`recheck`](/terragucci/reference/config/) the variable `TERRAGUCCI_SCHEDULE` set to `recheck`.

`config check` and `init` take `apply.runtime` with these settings, and refuse it with the ones in the last column:

| Setting | With a machine | Refused |
|---|---|---|
| `apply.when` | `merge`, `pull-request`, `release` | `pull-request` with `environments` |
| Roots | plain roots, committed as they are applied | Terragrunt, Atmos and Terramate, whose units a command lists |
| `synth` | with `apply.when: release` | with `merge` and `pull-request`, where the machine applies the committed roots |
| Identities | one for every root, or one per environment with a map under `profile` | `identity.roles` by glob, and `identity.azure`, which signs in inside each job |
| `apply.resume` | on GitLab | on GitHub and Forgejo, where the resume job applies in the forge |
| Elsewhere | | `ephemeral`, `runtime: prow` and files in `migrations/`, which each apply in a job of the forge |

## Plan by label

```yaml
labels:
  prod: ["envs/prod/**"]
  network: ["envs/*/network"]
```

Each key is a pull request label, and its list holds root globs. A pull request that carries one of these labels plans only the roots its globs match, out of the roots the change reaches. With two of the labels it plans the roots either matches. The plan note names the roots left out.

A label changes the plan alone. The apply plans every root the change reaches, and each wave waits for an approval of the plans it makes. Under `approval: pr-review`, a wave with a root the plan left out waits for an approval of its own.

The labels are the ones the pull request had when the plan started. After you add one, comment `/terragucci plan` or push. `/terragucci plan <root>` plans the root it names, whatever the labels say, and a plan started from the forge's own form plans every root the change reaches.

The map is read from the base branch, so a pull request that edits it plans by the default branch's. The jobs read the labels from the event that started them, and need no token for it. In a Terragrunt repo the globs match unit paths. `labels` does not go with `runtime: prow`, whose jobs are not told the labels.

## Ephemeral environments

```yaml
ephemeral:
  roots: ["envs/preview/*"]
  ttl: 24h
  identity: plan-then-apply
```

Each open pull request gets its own copy of the roots `roots` matches and applies it from its head. A copy's state is the root's own backend with `-pr-<n>` added to the key: `envs/preview/app/terraform.tfstate` becomes `envs/preview/app/terraform-pr-12.tfstate`, and a `gcs` prefix `preview/app` becomes `preview/app-pr-12`. The root keeps its own state, and its own plan and apply waves, as before.

| Event | Result |
|---|---|
| a pull request opens, reopens or gets a push | its copy plans; a plan that changes something waits at gate `pr-env` of op `pr-<n>` for an approval, whatever `gate` says, then applies; the copy expires `ttl` after its last apply |
| the pull request closes or merges | its copy is destroyed: a `plan -destroy` of each root, applied in reverse order, from the commit the copy applied; on GitLab, which starts no pipeline when a merge request closes, at the next sweep |
| `ttl` passes | the sweep destroys the copy the same way, whether the pull request is open or not |

Every apply and destroy is a line in `_pr-envs/records.jsonl` on [`chant/lifecycle`](/terragucci/concepts/glossary/#chantlifecycle), which the [audit trail](/terragucci/reference/audit-trail/) lists as `ephemeral-apply` and `ephemeral-destroy`. The [estate page](/terragucci/guides/see-every-project/) lists each live copy and its expiry when `reports` is set.

`identity` says when a job takes the apply identity:

| Value | Jobs | An approval names |
|---|---|---|
| `plan-then-apply` (default) | `ephemeral-plan` runs the pull request's code with the plan identity. `ephemeral-check` holds no cloud identity and runs none of that code. `ephemeral` starts with the apply identity once the check finds the approval | the head commit with its plan |
| `apply` | `ephemeral` plans and applies with the apply identity | the plan |

The apply identity of these jobs is `identity.ephemeral.<cloud>`. Without it they take your environments' own apply identity, and `forge check` fails ([Ephemeral environments](/terragucci/reference/threat-model/#ephemeral-environments)).

The jobs that run the pull request's code hold no forge token that can write. `ephemeral-record` pushes the record of an apply or a destroy to `chant/lifecycle`, and it runs none of that code; `sweep-record` does the same for the sweep.

The plan identity needs to read the copies' states, at the keys with `-pr-` in them. Under `plan-then-apply` an empty plan starts no apply.

terragucci runs no CLI workspaces, so a copy uses a state key suffix instead. A suffixed key is a separate state, and its lock file and the bucket listing show it by name. A copy works with an `s3`, `azurerm` or `gcs` backend, and a `local` one; a root on another backend or in HCP Terraform (a `cloud` block) fails its job with a config error naming it.

In a Terragrunt repo `roots` names units, and each unit's `remote_state` key must read `get_env("TERRAGUCCI_EPHEMERAL_SUFFIX", "")`, which the job sets to `-pr-<n>`; a unit whose prepared backend does not carry the suffix fails the job with a config error before anything plans. The `terragucci.hcl` that `generate` writes reads it already. With `synth`, the job runs the command in the pull request's checkout before it finds the roots, and again on the applied commit before a destroy. `config check` refuses `ephemeral` on GitLab with `gitlab.token: protected`, where no merge request pipeline holds the token that records the copy. The binary makes no difference: OpenTofu, Terraform and choudoufu each take a copy. The default branch supplies these settings, so a pull request cannot widen `roots` or lengthen `ttl` for its own copy. Run `npx terragucci init` after adding the key: it writes the jobs. [Ephemeral environments per pull request](/terragucci/guides/ephemeral-environments/) walks through it.

## Environments

```yaml
gate: on-destructive
environments:
  prod:
    roots: ["envs/prod/**"]
    gate: always
    oidc: { plan_role: arn:aws:iam::111111111111:role/prod-plan, apply_role: arn:aws:iam::111111111111:role/prod-apply }
    runner: { apply: [self-hosted, prod] }
    parallelism: 2
  dev:
    roots: ["envs/dev/**"]
    gate: never
```

An environment names its roots by glob, and sets only the keys below for them. A root matches at most one environment. A root in no environment takes the top-level `gate`, `oidc`, `runner` and `parallelism`.

| Key | Meaning |
|---|---|
| `roots` | root globs, required; in a Terragrunt repo they match unit paths, and in an Atmos repo instances (`<stack>/<component>`) |
| `gate` | `always`, `on-destructive` or `never` for the environment's roots. A wave is approved as one set digest, so a wave whose roots are in several environments takes the strictest of their gates (`always`, then `on-destructive`, then `never`), and a root in no environment counts with the top-level `gate`. A Terragrunt wave finds its units when it plans, so it takes the strictest of the top-level `gate` and every environment's |
| `oidc` | `plan_role` and `apply_role` (AWS), `gcp` with `plan_service_account` and `apply_service_account`, `azure` with `plan_client_id` and `apply_client_id`. The environment's roots plan and apply with them, as with a pair under `oidc.roles`, `oidc.gcp.roles` or `oidc.azure.roles` for each of its globs. `gcp` and `azure` need the top-level `oidc.gcp` or `oidc.azure`, which give the provider, the tenant and the token. `audience` is the AWS token audience of the environment's apply jobs, over the top-level `oidc.audience` ([Trust per environment](/terragucci/reference/environment/#trust-per-environment)). Not in a Terragrunt repo, where `terragrunt.credentials` sets each unit's roles |
| `runner` | the runner of the environment's apply jobs: one runner (a label, a list of labels, or a GitHub runner group), or `{ apply: <runner> }`. It replaces the top-level `runner.apply` for those jobs. The plan jobs plan every environment's roots, so they keep the top-level runner. Not in a Terragrunt repo |
| `parallelism` | how many of the environment's roots of one layer plan at once. A layer with roots in several environments plans as many at once as the lowest of their values allows. Not in a Terragrunt repo, where `terragrunt.parallelism` sets it |
| `forge_environment` | the forge environment the environment's apply jobs run in, on GitHub (`environment: <name>`) and GitLab (`environment: { name: <name> }`). Default: the environment's name. Forgejo has no environments, so it renders none, and `config check` refuses the key there. Not in a Terragrunt repo |

`terragucci config check` refuses:

- any other key in an environment, naming the environment and the key; `runner.plan` among them, since a plan job plans every environment's roots
- an environment named `default`, `decide` or `share-<n>`, which the apply jobs use for their own
- beside `environments`: `apply.when: pull-request`, `ephemeral`, and on GitHub and Forgejo `apply.resume`, since each applies every wave in one job
- an environment with no `roots`, a glob listed by two environments, and a root of the repo that two environments' globs match, naming both environments and the root
- a root given identities both by its environment and by `oidc.roles`, `oidc.gcp.roles` or `oidc.azure.roles`, naming the root, so each root's identities are set in one place

On Forgejo, `config check` gives the tip [`terragucci-shared-subject`](/terragucci/reference/tips/#terragucci-shared-subject): one ref's jobs carry the same token subject, so a role's trust cannot tell one environment's apply job from another's.

Each environment's roots apply in jobs of their own ([One apply job per identity](/terragucci/concepts/waves-and-approvals/#one-apply-job-per-identity)). The `apply-comment` job applies nothing itself: on a merged pull request it re-runs the waves' jobs of the merge commit's run that did not succeed.

`gate` is read from `terragucci.yml` at base, as `approval` is: a pull request that edits `environments` is gated by the default branch's block, and its own edits take effect once it merges. The plan note gives each wave's environments a column of its own, and the [report](/terragucci/reference/report-schema/) names each root's `environment`; the [estate page](/terragucci/guides/see-every-project/) shows it beside each root's resources. Run `npx terragucci init` after adding or changing an environment: the pipeline has each environment's apply jobs with its roles, runner, forge environment and audience. In a [control repo](/terragucci/concepts/control-repo/), `defaults` and a project can each carry `environments`; they merge by environment name, and a project's keys for an environment replace the defaults' for that environment.

## Promotion

```yaml
environments:
  dev:     { roots: ["envs/dev/**"], gate: never }
  staging: { roots: ["envs/staging/**"] }
  prod:    { roots: ["envs/prod/**"], gate: always }
promotion: [dev, staging, prod]
```

`promotion` lists environments of `environments` in the order a release moves through them. Run `npx terragucci init` after setting it: it lists the same order under `environments` in `chant.config.ts`, and writes `terragucci.component.ts` with each environment's roots, which [`terragucci promote`](/terragucci/reference/cli/#promote-and-rollback) and `rollback` deploy. An environment's `gate` decides whether a promote into it waits for [`terragucci approve release <env>`](/terragucci/reference/cli/#approve), at the stage's gate in `.chant/pipeline.ts`. With `promotion` set, a merge cuts a release and each environment applies it on a promote; `apply: { when: merge }` keeps the apply on merge ([Choose when to apply](/terragucci/guides/choose-when-to-apply/)).

`terragucci config check` refuses a list of fewer than two names, a name listed twice, a name that is not one of `environments`, and `promotion` beside `terragrunt` or `atmos`. `init` refuses it in a Terramate repo, two roots of one environment that make the same component, and an environment whose globs match no root. [`targets`](#apply-from-a-release) names the root when two make the same component. [Promote a release through environments](/terragucci/guides/promote-a-release/) walks through it.

## Stages

With `promotion`, each environment it lists is a stage of chant's pipeline, in that order. `terragucci init` and `terragucci ci` write the declaration to `.chant/pipeline.ts` with chant's helper, and `terragucci ci --check` exits 1 while the committed file differs from the one `terragucci.yml` gives. chant folds the file at each promote and reads the stage keys there, so a pull request that changes them takes effect once it merges.

```yaml
promotion: [dev, staging, prod]
waves:
  canary: ["envs/*/network"]
environments:
  dev:
    roots: ["envs/dev/**"]
    gate: never
    soak:
      duration: 30m
      checks:
        - { kind: http, url: "https://dev.example.com/healthz" }
  staging:
    roots: ["envs/staging/**"]
    risk: { approve_above: 0.5, approval_rules: [{ count: 1, roles: [sre] }] }
  prod:
    roots: ["envs/prod/**"]
    gate: always
    approval: sealed
    approval_rules:
      - any:
          - { count: 2, not_author: true, proven: true }
          - { count: 1, roles: [platform], proven: true }
    freeze:
      - { from: "2026-12-20T00:00:00Z", until: "2027-01-04T00:00:00Z", reason: year-end freeze }
    urgent: { role: oncall }
    on_verify_fail: rollback
```

Each stage's waves are the waves of the committed waves spec (`.chant/op-waves/tf-apply.spec.json`, which `terragucci init` writes) cut to that environment's roots, in the same order. A stage's first wave is its canary when every root in it matches `waves.canary` and the stage's `soak` has a check, so the canary takes no key of its own, and the stage's soak holds every wave after it.

The keys under `environments.<name>` that set the stage are the keys of chant's product vocabulary, passed through as they are written:

| Key | Sets |
|---|---|
| `approval` | the stage's approval mode, in place of `approval` |
| `approval_rules` | the stage's approval rules, in place of `approval_rules`: `count`, `roles`, `not_author`, `proven` (only approvers a seal or a review proves count) and `name`, and `all` or `any` groups of rules, nested up to three deep. `roots` is optional here |
| `hold` | a manual hold: `true`, or a map with `reason`, `until` (an ISO 8601 time) and `description`, which the person who lifts it reads first |
| `freeze` | windows in which no release is promoted into the stage: maps with `from`, `until` and `reason` |
| `failure_tolerance` | the failed runs a wave of many roots lets through before the stage stops: a whole number, or a share such as `10%` |
| `after` | the stages a release applies in before this one opens; the stage before it in `promotion` when unset |
| `queue` | `replace`: a newer release waiting replaces an older one |
| `urgent.role` | the role whose one proven approval passes the stage's gate on [`terragucci promote --urgent`](/terragucci/reference/cli/#promote-and-rollback) |
| `pause_after_rollback` | a rollback of the stage pauses it until `terragucci resume` |
| `on_verify_fail` | `hold` (the default) or `rollback`: a failed verify or soak check holds the stage as applied, or requests the rollback to its previous release, which waits for an approval. The rollback is a deploy of that release through [`terragucci promote`'s components](#promotion), whose `terraform-apply` step records the files of each release, so `chant build` accepts `rollback` there. A merge's waves apply forward, as before |
| `canary` | the canary stage, whose soak holds every stage after it |
| `soak` | `duration`, `checks` and `overrides`, as described in [Soaks](#soaks) |
| `publish`, `reads` | release artifacts the stage publishes once it applied (`{ member, output }` or `{ secret }`), and those of earlier stages its deploy reads (`{ stage, artifact }`). With `control.release: true`, the dispatch to the control repo carries the release digest the applied commit was cut into, as `CHANT_CONTROL_RELEASE`, so a downstream repository reads that release's artifacts with `chant pipeline artifacts read` |
| `hooks.<when>` | commands the stage's waves run at a moment, `<when>` one of `before-observe`, `before-plan`, `after-plan`, `after-gate`, `before-apply` and `after-apply`: a list of hooks, each with `command` (a list of words), `name`, `on_failure` (`fail`, the default, or `approve`, which holds the wave for an approval), `per_run` (once per root) and `targets` (the roots it runs for). The first stage's hooks run in the merge's waves after terragucci's own |
| `agent_steps.<step>` | an agent step: `prompt`, `schema`, `reads`, `command`, `key_secret`, `timeout`, `max_runs` and `max_cost_usd`. It reads the release and answers in the declared shape; it approves nothing and applies nothing |
| `risk` | `approve_above` and `approval_rules` for the stage; see [Change risk](#change-risk) |
| `replan_dependents` | the stage's own list, in place of the top-level one |
| `config`, `secrets`, `imports` | the stage's config and secret set; see [Config and secret sets](#config-and-secret-sets) |

`config check` asks chant about each of these: their words, and with `promotion` the declaration they make, folded as chant folds it. With `apply.when: merge`, the merge's waves take the first stage's risk hold, `replan_dependents`, canary soak and `failure_tolerance` from `.chant/pipeline.ts` at base.

With `apply.when: merge`, the merge applies the first stage, and its last wave then cuts a release with `terragucci release cut`, labelled `release.label` or the next version. When the first stage sets `publish`, the same wave publishes its artifacts for that release. Each later stage takes the release through [`terragucci promote`](/terragucci/reference/cli/#promote-and-rollback). `init` writes `release: { green: "forge-checks" }` into `chant.config.ts`, so the cut waits for the merge commit's checks on the forge and cuts once they pass. `release: { cut: false }` leaves the cut to a person, who runs `chant release cut` as [Promote a release through environments](/terragucci/guides/promote-a-release/) shows.

### Apply from a release

With `promotion` set, `apply.when` defaults to `release`. A merge applies nothing. Its `release-cut` job cuts a release of the merge commit once the commit's checks passed. A promote then applies that release to one environment, wave by wave, from the commit the release was cut from.

```yaml
promotion: [dev, staging, prod]
release:
  first: 1.0.0
promote:
  approval: per-wave
```

Every promote plans again in the environment it applies to. A wave nobody approved waits, and the promote stops with exit 3. A wave whose plan moved since its approval stops the promote with exit 4, and the message names the approved digest and the new one. `promote.approval` sets the plans one approval covers:

| `promote.approval` | One approval covers | A plan that moved after the approval |
|---|---|---|
| `per-wave` (the default) | the plans of one wave | the promote stops at that wave, exit 4; approve the new plan and run the promote again |
| `pull-request` | the plans of one wave, since terragucci records each approval for a wave's plan | the promote stops, exit 4 |
| `promotion` | the plans of every wave in the environment | the promote stops before anything applies, exit 4 |

`promotion` plans every wave before the first one applies. Where a root reads the state of a root in an earlier wave, that state has to exist, so roll the first release out with another value.

`promote.approval` is read with `apply.when: release` alone. With another value, `config check` and `init` print a warning.

A component keeps one name in every environment, such as `envs-network` for `envs/dev/network` and `envs/prod/network`. When two roots of one environment make the same name, name the root the component applies there:

```yaml
environments:
  dev:
    roots: ["envs/dev/**", "sandbox/dev/**"]
    targets: { envs-network: "envs/dev/network" }
```

An environment's promote job runs on `environments.<env>.runner` when it is set, and on `runner.apply` or `runner.default` otherwise.

These settings belong to the waves of a merge: `apply.branches`, `apply.resume`, `waves.jobs` above 1, `control`, `agent.apply-failed` and `runtime: prow`. So do a `migrations/` directory, a root outside every environment in `promotion`, an environment whose roots use more than one cloud identity, and a `.chant/pipeline.ts` you wrote yourself. With one of them and `apply.when` left out, the repo applies on merge, and `init`, `ci` and `config check` print a notice that names it and [the way to releases](/terragucci/guides/choose-when-to-apply/#move-an-existing-repository-to-releases). With `apply.when: release` they refuse it.

On GitHub and Forgejo a comment `/terragucci reject [--stage <stage>] <reason>` on a pull request turns down the release a stage's gate waits on, under the commenter's forge identity where the stage's approval mode takes one; a `sealed` stage answers with the `terragucci reject` line to run with `--sign`. The `reject-comment` job records it. `init` writes that job when `promotion` is set, and its token has `contents: write` for the record on `chant/lifecycle` and `pull-requests: write` for the reply. A GitLab merge request note is answered with the `terragucci reject` line to run. `terragucci pause <env> --reason <text>` stops releases entering a stage, and `terragucci resume <env> --reason <text>` lets them in again.

### Soaks

A stage's `soak` holds the next stage until its checks keep passing for `duration` after the stage's last apply (`0` waits for the checks alone). Each check has a `kind`: `http`, `prometheus`, `cloudwatch-alarm`, `command`, `health`, `drift`, `apply` or `policy`, with that kind's settings beside it, and `on_fail`: `restart` (the default) starts the soak over once the check passes again, `hold` keeps the time already counted. `overrides` give `members` (root names or globs) a `duration` and `checks` of their own. The plan note lists the soaks a change passes through once it merges. A person ends a soak early through its gate.

`rollouts.soak` takes the same words for a module rollout's waves, with the check kinds a rollout reads on its projects: `drift`, `apply` and `policy`. One soak config shape covers both.

### Change risk

chant scores each wave's change set from 0 to 1: destroys, replacements and the environment it reaches each add to the score. `risk.approve_above` at the top level applies to every wave; `environments.<name>.risk` sets a stage's own threshold and the `approval_rules` an over score adds to its gate, such as `{ count: 1, roles: [sre] }`. Above the threshold a wave waits for an approval whatever its gate says. Below it, the gate is as it would be with no `risk`. A low score never lets a wave through: `allow_unattended` from a policy is read as before, and the score has no part in it. The wave's decision records the score with each reason and its weight.

A wave's [policy](/terragucci/guides/write-a-policy/) reads the record as `input.risk`: `score`, `level`, each reason with its `weight` and `contribution`, `approveAbove` and `over`. A `deny` or `hold` rule may use it. An `allow_unattended` rule is read from the input without `input.risk`, so the score adds holds and denials and lets no wave through. The wave's report carries the record as `waves[].risk`, and the plan note shows it in a table of reasons beside the threshold.

`risk.questions` adds questions of your own to the score. The [review](#the-review) of each pull request answers them from 0 (no concern) to 1:

```yaml
review:
  agent: true
risk:
  approve_above: 0.5
  questions:
    - id: data-loss
      text: Could this change lose data that no backup holds?
      weight: 0.6
      approve_above: 0.3
```

| Key | Meaning |
|---|---|
| `id` | the answer's name in the review note and the wave's record: lowercase letters, digits, `-` and `_` |
| `text` | the question the review answers |
| `weight` | how much an answer of 1 adds to the score, from 0 to 1 |
| `approve_above` | optional: an answer above it makes the wave wait for an approval, whatever the score |

A question the review left unanswered counts as 1. The questions are read from the config before the change, so a pull request answers the ones already in force. A wave takes the answers from the review a run of the default branch kept as its artifact; the note shows them for people to read. The waves of a merge and of a [promote](#apply-from-a-release) both count them, on GitHub, GitLab and Forgejo. They need `review.agent: true` and `risk.approve_above`. On GitHub a promote's job then also holds `pull-requests: read` and `actions: read`.

### Planning dependents again

`replan_dependents` names roots whose readers are planned again when an output they read comes out changed after their apply. The plan waits at the gate `pr-apply-replan` and names the upstream root and the outputs that changed; it applies once someone approves it. terragucci writes the list into the waves spec it renders, and chant's wave job runs the step.

### Config and secret sets

Each environment's `config` holds plain values and `secrets` names where each secret is kept: a forge secret's name, or a map with `forge_secret`, `aws_secrets_manager` (with `json_key` and `region`), `gcp_secret_manager` or `azure_key_vault`. `config_sets.<set>` holds shared sets, and `imports` lists the ones an environment takes first, in order. `terragucci ci` writes them to `ci.environmentSets` in `chant.workspace.json`, where chant reads them, and `terragucci ci --check` fails while that differs.

## Runners

```yaml
runner:
  default: [self-hosted, linux]
  apply: [self-hosted, prod]   # the jobs that hold the apply role
```

A job runs on its stage's runner, or `default` when its stage has none; [Runners](/terragucci/reference/pipeline/#runners) lists the jobs in each stage. `runner: self-hosted` puts every job on one label. A list asks for a runner that carries every label in it.

| Forge | `init` writes | Not accepted |
|---|---|---|
| GitHub | `runs-on`: the label, the list, or `group` and `labels` | |
| Forgejo | `runs-on`: the label or the list as given; GitHub's hosted labels, such as `ubuntu-latest`, become `docker` | `group` |
| GitLab | `tags`: the label or the list | `group` |

`runner.apply` on runners of its own keeps the apply role, and the network those runners reach, away from pull request code: [Runners](/terragucci/reference/threat-model/#runners) in the threat model lists the files each runner setup leaves between jobs and who else can run a job on the apply runners. [`apply.runtime`](#apply-on-a-runtime) starts a machine for each apply in place of a runner you keep.

A project's `runner` in a control repo replaces the defaults' whole. Run `npx terragucci init` after a change; [Self-hosted runners](/terragucci/guides/add-to-a-repo/#self-hosted-runners) covers the runner's requirements.

### A runner started for the job

```yaml
runner:
  default: [self-hosted, linux]
  apply:
    require: ephemeral
    labels: [self-hosted, prod]
```

With `require: ephemeral`, every job that applies starts with [`terragucci check-runner`](/terragucci/reference/cli/#check-runner). The provisioner that starts your runners signs a statement naming the job it started each one for. A job with no such statement, or one for another job, exits 9 before it checks out code or trades a token with a cloud. That covers the wave jobs, a release's promote jobs, the ephemeral job and its sweep, and the day-2 action.

It needs runners of your own: `config check` refuses the key with a forge's hosted runners, unless [`apply.runtime`](#apply-on-a-runtime) starts a machine for each apply. `labels` and `group` place the jobs as they do elsewhere in `runner`; with neither, they run on `default`. Set it at the top level, where it covers every environment's apply jobs.

1. Add the provisioner's public key to `.chant/trust.json` and merge that first. For a push, the keys that count are those in the commit the branch was at before it; for any other job, those on the default branch.

   ```json
   {
     "schema": 1,
     "roles": { "runner": ["ci:acme/provisioner"] },
     "runners": [{ "principal": "ci:acme/provisioner", "class": "runner", "key": "ssh-ed25519 AAAA..." }]
   }
   ```

2. Have the provisioner sign for each job it starts a runner for, with the job's ids in `job.json`:

   ```bash
   npx chant ci runner-start sign --key <key file> --principal ci:acme/provisioner --job @job.json -o runner-start.json
   ```

3. Put the file where the job finds it.

   | Forge | Where the statement goes |
   |---|---|
   | GitHub | `/run/chant/runner-start.json` on the runner's host; the job mounts `/run/chant` read-only in its container |
   | Forgejo | the same, with `/run/chant` among the runner's `valid_volumes`, and `RUNNER_NAME` set in the runner's `envs` when the runner does not set it |
   | GitLab | `/run/chant/runner-start.json` in the job's container, through the runner's `volumes`, or its content in `CHANT_RUNNER_START` |

4. Set `require: ephemeral` and run `npx terragucci init`.

The statement says who started the runner and for which job. Starting it clean, and giving it no second job, is the provisioner's part. The check runs in the workflow, so someone who can edit the workflow can take it out: keep the runner group or the protected runners too.

## Secrets and variables

```yaml
pass:
  secrets: [TF_VAR_db_password]
  vars: [TF_VAR_region]
```

Each name reaches the plan, apply and drift jobs as an environment variable of that name, read from `secrets.<name>` or `vars.<name>`; [Secrets and variables you pass](/terragucci/reference/environment/#secrets-and-variables-you-pass) lists the jobs. [Handle secrets](/terragucci/guides/keep-secrets-out-of-notes/) follows a secret from the forge's store to the state. `config check` refuses a value in place of a name, a name listed twice or also set in `env`, and a name the forge or terragucci keeps for itself: one that starts with `GITHUB_`, `GITEA_`, `FORGEJO_`, `TG_` or `TERRAGUCCI_`, and `TF_IN_AUTOMATION` and `TF_INPUT`.

A passed secret reaches every job of its stage. The forges can scope one to an environment instead, and with [`environments`](#environments) each environment's apply jobs run in its forge environment, so a secret of the same name can hold each environment's value:

| Forge | A secret one environment's jobs alone get |
|---|---|
| GitHub | an [environment secret](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments#environment-secrets) of the forge environment, which only the jobs that run in it read |
| GitLab | a [protected variable](https://docs.gitlab.com/ci/variables/#protect-a-cicd-variable) with the forge environment's name as its [environment scope](https://docs.gitlab.com/ci/variables/#environment-scope), which only that environment's jobs on protected refs get |
| Forgejo | none: a repository's [secrets](https://forgejo.org/docs/latest/user/actions/reference/#secrets) reach every workflow run in it |

Plan jobs run in no forge environment, so an environment secret reaches the apply jobs alone; a root that needs the value to plan takes it from a cloud's store.

### From a cloud's secret store

```yaml
identity:
  roles:
    "envs/prod/**": { plan: arn:aws:iam::222222222222:role/prod-plan, apply: arn:aws:iam::222222222222:role/prod-apply }
    "envs/dev/**": { plan: arn:aws:iam::111111111111:role/dev-plan, apply: arn:aws:iam::111111111111:role/dev-apply }
secrets:
  - roots: ["envs/prod/**"]
    from: aws
    values:
      TF_VAR_db_password: prod/app/db#password
  - roots: ["envs/dev/**"]
    from: aws
    values:
      TF_VAR_db_password: dev/app/db#password
```

The stage that runs a root reads each of its values from the store with the identity the root runs with in that job, its plan identity to plan and check drift and its apply identity to apply, and sets each in that root's binary environment alone. No other root, no step and no other job gets it, and the forge holds neither the value nor a copy to keep in sync. A prod root's password is then readable by the prod roles alone, not by every job that can name a forge secret. [Secrets from a cloud's store](/terragucci/reference/environment/#secrets-from-a-clouds-store) has the format each store is read in, and how the values are kept out of the plan, the note, the report and the log.

| `from` | A value's path | Example |
|---|---|---|
| `aws` | a Secrets Manager secret's name or ARN | `prod/app/db` |
| `gcp` | `projects/<project>/secrets/<secret>`, then `/versions/<version>` for one version, `latest` when unset | `projects/acme-prod/secrets/db-password` |
| `azure` | `<vault>/<secret>`, then `/<version>` for one version; the vault a name in Azure's public cloud, or its host | `acme-prod-kv/db-password` |

`#<key>` after a path takes one key of a secret that holds JSON, such as `prod/app/db#password`. A value that cannot be read fails the root with the variable, the path and the identity named. `config check` refuses:

- an entry without `roots`, `from` or `values`, and a path that is not the store's;
- a name `pass` or `env` sets too, a name `pass` refuses, and a name that starts with `AWS_`, `ARM_`, `AZURE_`, `GOOGLE_` or `CLOUDSDK_`, which would replace the root's identity;
- `from: aws` without an AWS role in `oidc` (`plan_role` and `apply_role`, `roles`, or an environment's), `from: gcp` without `oidc.gcp`, and `from: azure` without `oidc.azure`;
- a root that two entries give the same name;
- `secrets` beside `waves.compose` or `ephemeral`, and in a Terragrunt repo, which plan or apply a root without its own binary environment.

`pass.secrets` stays for values kept in the forge. A root can take some values from each, under different names.

## Jobs of your own

`init` writes the whole pipeline file each time it runs, so a job added to that file by hand is gone after the next `init`. Name the job under `own_jobs` and `init` writes it again each time, after its own jobs:

```yaml
own_jobs: ci/own-jobs.yml   # or the jobs themselves, as a map
```

```yaml
# ci/own-jobs.yml
notify-done:
  needs: apply-wave-2
  runs-on: ubuntu-latest
  steps:
    - run: echo "wave 2 applied"
```

| Forge | Where the jobs go |
|---|---|
| GitHub | under `jobs:` in `.github/workflows/terragucci.yml` |
| Forgejo | under `jobs:` in `.forgejo/workflows/terragucci.yml` |
| GitLab | at the top level of `.gitlab/terragucci.yml`, which `.gitlab-ci.yml` includes |

Each job keeps every key and value the file gives it in the forge's own syntax; comments in the file are dropped, and `init` checks only the job's name. A name terragucci gives one of its own jobs is refused, and so is a GitLab keyword such as `variables`. Since they share terragucci's run, `needs` may name a wave's job and an artifact download reads that run's reports. [Run your pre-commit hooks in CI](/terragucci/guides/run-pre-commit-hooks/#a-job-of-your-own) shows a pre-commit job.

## Plan locks

```yaml
locks:
  when: plan   # default: apply
```

| Setting | A pull request locks its roots | Allowed on |
|---|---|---|
| `locks: apply` | when `/terragucci apply` decides its head before merge | every forge |
| `locks: plan` | from its first plan, and again on each push or `/terragucci plan` | GitHub and Forgejo, with either `apply.when`; `init` and `config check` refuse it on GitLab, where no merge request event runs a job from the default branch |

With `locks: plan`, `init` adds the `pr-lock` job ([the generated pipeline](/terragucci/reference/pipeline/#plan-locks)). A second pull request that reaches a locked root gets a failing `terragucci/lock` status, and branch protection can require that status. [Locks](/terragucci/guides/apply-before-merge/#locks) lists the events that take and release a lock.

## A TypeScript file

`terragucci.ts` (`TerragucciConfig`) is folded without running; reading the environment is refused. It needs `npm i -D @intentius/tsad-reference`.

## The terragrunt block

```yaml
terragrunt:
  version: 1.2.0
  exclude: ["live/sandbox/**"]
  parallelism: 16
  dependents: follow
  credentials:
    "live/prod/**": { plan: arn:aws:iam::111:role/plan, apply: arn:aws:iam::111:role/apply }
```

| Key | Default | Meaning |
|---|---|---|
| `version` | the version `terragrunt_version_constraint` pins exactly, or terragucci's | the Terragrunt release the jobs run |
| `exclude` | none | unit globs to leave out; `catalog/**` and `.terragrunt-cache` are always left out |
| `parallelism` | 3 for GitLab-managed state, else 16 | how many units one `run --all` runs at once; each unit running starts its own providers, about 800 MB each with the AWS provider, so 16 need about 13 GB: set 4 on a 7 GB runner |
| `dependents` | `plan` | `plan` previews a changed unit's dependents in the pull request, on the planned outputs of the units they read, provisional and undigested; `follow` leaves them to plan once the units they read have applied |
| `credentials` | none | AWS roles by unit glob; see [Credentials](/terragucci/reference/pipeline/#terragrunt) |

Terragrunt 1.1 or later is required; see [Use Terragrunt](/terragucci/guides/use-terragrunt/).

## The agent comment

`agent.comment` lets a writer ask an agent to change a pull request; GitHub and Forgejo only.

```yaml
agent:
  via: forge
  token_env: AGENT_FORGE_TOKEN
  comment:
    command: claude -p --max-turns "$TG_AGENT_MAX_TURNS"
    key_secret: ANTHROPIC_API_KEY
    max_turns: 30
    timeout: 30
```

`comment: true` takes defaults; `agent.token_env` is the push token's secret name. Set `agent.login` to the forge login that token acts as:

```yaml
agent:
  via: forge
  token_env: AGENT_FORGE_TOKEN
  login: acme-agent
```

No approval by `agent.login` counts, on any pull request, whether the agent touched it or not: a pull request's author can edit the workflow in their own pull request and use the agent's secret to post a review as that account. `terragucci config check` warns when `agent.token_env` is set without `agent.login`, and the wave log and the plan note say the agent's account isn't excluded.

| Key | Default | Meaning |
|---|---|---|
| `command` | Claude Code in print mode | run in the checkout, prompt on stdin |
| `key_secret` | `ANTHROPIC_API_KEY` | the secret holding the model's API key, given to the agent's step alone |
| `max_turns` | 30 | the turn limit, passed to the command as `TG_AGENT_MAX_TURNS` |
| `max_cost_usd` | none | the most the agent may spend, in US dollars, passed to the command as `TG_AGENT_MAX_COST_USD`; [a money limit](/terragucci/guides/send-traces-and-metrics/#a-money-limit) |
| `timeout` | 30 | minutes before the agent's job is stopped |

The agent's jobs get no cloud credentials. On GitLab it needs `comments`, whose job starts the agent's pipeline on the default branch. [The jobs](/terragucci/reference/pipeline/#the-agent-comment).

The agent's commit carries a `Requested-by: <login>` trailer naming who asked, and a `Pushed-by: <login>` trailer naming the user `agent.token_env`'s token acts as, when the forge names one. No approval of the change counts from either ([Eligible approvers](/terragucci/guides/approve-a-wave/#eligible-approvers)).

## The drift agent

`agent.drift` runs an agent when the drift job opens the drift issue, and opens a pull request with its changes; GitHub and Forgejo only. [Have an agent fix drift](/terragucci/guides/agent-fix-drift/) sets it up.

```yaml
drift:
  schedule: "0 6 * * *"
respond:
  drift: off
agent:
  via: forge
  token_env: AGENT_FORGE_TOKEN
  drift:
    key_secret: ANTHROPIC_API_KEY
    max_turns: 30
    timeout: 30
```

Its keys and defaults are `agent.comment`'s, and `drift: true` takes them all; `agent.token_env` is the secret of the token that pushes the branch and opens the pull request. It needs a `drift` schedule, and refuses `respond.drift: pull-request`, since the agent's pull request takes the place of the codified one. Neither drift agent job gets cloud credentials, and `init` refuses `agent.drift` on GitLab. [The jobs](/terragucci/reference/pipeline/#the-drift-agent).

The drift agent's commit carries a `Requested-by: <login>` trailer when a person started the drift run by hand, and a `Pushed-by: <login>` trailer naming the token's user. A review by either doesn't count; on a drift pull request a schedule opened, a review by any other writer does.

## Agents from alerts, failed applies and schedules

`agent.alert`, `agent.apply-failed`, `agent.verify-failed` and `agent.schedule` each write a workflow of chant's agent job that opens a pull request; GitHub and Forgejo only. [Start an agent from an alert, a failed apply or a schedule](/terragucci/guides/agent-start-from-an-alert/) sets them up.

```yaml
agent:
  via: forge
  token_env: AGENT_FORGE_TOKEN
  alert:
    max_cost_usd: 20
    window: 15
  apply-failed: true
  schedule:
    cron: "0 7 * * 1"
    task: Raise each provider and module version pin to the newest release that keeps the plan clean.
```

Each takes the keys of [the agent comment](#the-agent-comment) (`command`, `key_secret`, `max_turns`, `max_cost_usd`, `timeout`) and:

| Key | Default | Meaning |
|---|---|---|
| `window` | 15 | the minutes, from 1 to 1440, in which one member's alerts, failed applies or scheduled runs join one run |
| `relay_key_secret` | `CHANT_RELAY_KEY` | `alert`, `apply-failed` and `verify-failed`: the secret holding the relay key the facts are signed and checked with |
| `cron` | required | `schedule`: when the agent runs, a five-field cron |
| `task` | required | `schedule`: the agent's task on each run, at most 4000 characters |

`alert: true` and `apply-failed: true` take every default. `max_cost_usd` is the most the agent's runs may cost per day. `agent.apply-failed` turns on the apply waves' failed-apply facts and leaves the triage comment as it is. With `apply.when: pull-request` the gate and record jobs of the split waves record the facts. `agent.verify-failed` adds a wave's failing soak checks to the same facts, and `terragucci promote` records a failed verify or soak; with both set, `relay_key_secret` is one secret for the two. [The jobs](/terragucci/reference/pipeline/#agents-from-alerts-failed-applies-and-schedules).

## The refused-wave summary

`respond.wave-refused: summary` puts a model's summary above the diff in the note chant posts when a wave applies nothing because its plans moved after their approval. `agent.wave-refused` sets the model; it needs no `via` or `token_env`, since the note goes out with the wave job's own token. [Have an agent summarize a refused wave](/terragucci/guides/agent-refused-wave/) sets it up.

```yaml
respond:
  wave-refused: summary
agent:
  wave-refused:
    key_secret: ANTHROPIC_API_KEY
    max_runs: 10
    max_cost_usd: 5
```

| Key | Default | Effect |
|---|---|---|
| `command` | chant's review command with `--output-format json` | the model's command line; it reads the prompt on stdin and prints the summary |
| `key_secret` | `ANTHROPIC_API_KEY` | the secret (GitHub, Forgejo) or CI/CD variable (GitLab) holding the model's key, the one secret the command gets |
| `timeout` | 10 | minutes the command may run |
| `max_runs` | none | the most summaries a day |
| `max_cost_usd` | none | the most US dollars the summaries may cost a day |

These are chant's `agent.wave-refused` keys, written into the waves' spec as `waveSummary`, and the wave jobs carry them as `CHANT_WAVE_SUMMARY_*` variables. They are read under `summary` only. The key goes to the jobs that run the default branch's code: each `apply-wave-<k>` after a merge, and with `apply.when: pull-request` each wave's `-gate` and `-record` jobs. A summary that cannot run, fails or is past a limit leaves the diff alone and the note says the summary was skipped. The summary approves nothing and changes no exit code.

## The review

`review.agent` adds two jobs after a pull request's plan. A model compares the title and description with the diff, the plan note and the policy results, then the pipeline posts its review as a note. GitHub and Forgejo only; [Have a model review a pull request](/terragucci/guides/agent-review-a-pull-request/).

```yaml
review:
  agent: true
  command: my-reviewer --stdin
  key_secret: ANTHROPIC_API_KEY
  instructions: .chant/review.md
  timeout: 10
```

| Key | Default | Meaning |
|---|---|---|
| `agent` | `false` | `true` turns the review on; the other keys need it |
| `command` | Claude Code in print mode with no tools | run in the default branch's files with the prompt on stdin; its output is the review |
| `key_secret` | `ANTHROPIC_API_KEY` | the secret holding the model's API key, given to the command's step alone |
| `instructions` | `.chant/review.md` | the instructions file, read from the default branch only. With the key unset, `.terragucci/review.md` is read while `.chant/review.md` is missing there |
| `timeout` | 10 | minutes before the review job is stopped |

Neither review job gets cloud credentials, and the command's step gets no forge token. GitLab runs each review in a default-branch pipeline that the `comments` job starts. With `policy` set, each `tf-apply` wave reads the review's risk as [`input.review`](/terragucci/reference/policy/#review).

## The decide block

Some responses can ask a typed-decision model about free text; with no `decide` block, nothing is asked.

```yaml
decide:
  backend: laya
  url: http://decide:8790
  thresholds: { noul: 0.8, choice: 0.7 }
```

| Key | Default | Meaning |
|---|---|---|
| `backend` | required | `laya` (the `terragucci-decide` image), `von`, `decider` or `jev` |
| `url` | required, except `jev` | the service's base URL; `jev` defaults to `https://api.typesafe.ai` |
| `model` | required, except `laya` | a pinned version such as `jev-1.13.0`; `jev-latest` is refused |
| `token_env` | none, required for `jev` | the bearer token's variable |
| `thresholds` | `noul` 0.8, `choice` 0.7, `score` 0.7 | the probability an answer needs before a response acts on it |

terragucci ignores an answer that is weak or missing or comes from another model. A decision never approves or applies anything and never resolves a gate; the model reads only the redacted report.

## Parameters

None. [`terragucci approve`](/terragucci/reference/cli/#approve) writes approvals to [`chant/lifecycle`](/terragucci/concepts/glossary/#chantlifecycle). A local run can narrow:

```bash
terragucci plan --project github.com/acme/infra --root envs/dev/core
```

A setting that changes the scope of an approval cannot be passed at run time.
