/**
 * The terragucci command.
 *
 *   terragucci init [--forge f] [--binary b] [--gate never|on-destructive|always] [--approval ledger|pr-review|sealed] [--signer <principal>] [--no-bucket-check] [--force] [--dry-run]
 *   terragucci import atlantis|digger|spacelift|env0 [<file>] [--forge f] [--apply-when merge|pull-request] [--force] [--dry-run]
 *   terragucci import terragrunt-scale [<dir>] [--force] [--dry-run]
 *   terragucci import hcp|otf|scalr [--hostname h] [--organization o] [--environment e] [--repo owner/name] [--forge f] [--force] [--dry-run]
 *   terragucci control init [--forge github|gitlab|forgejo] [--config <file>] [--dry-run] [--force]   write the control repo's job that runs a member's dependents when the member's pipeline dispatches to it
 *   terragucci control import|put <project>|put defaults|retire <project>|list   the control repo's projects and defaults, as chant's entries on its chant/lifecycle (earlier: control records import|put|defaults|retire|list)
 *   terragucci control reconcile --config <file> [--mode dry-run|apply] [--project <key>]   (earlier: reconcile)
 *   terragucci generate [--check] [--dry-run] [--config <file>]
 *   terragucci estate [--config <file>] [--out <dir>] [--link-hours <n>] [--bucket <url>] [--bucket-endpoint <url>] [--bucket-prefix <p>]
 *   terragucci audit <table> [--where <field><op><value>]... [--since <time>] [--at <rev>] [--json] [--config <file>] [--bucket <url>] [--bucket-endpoint <url>] [--bucket-prefix <p>]   (a table of the audit trail: approvals, applies, runs or ephemeral, or any of query's; with a filter or --json and no table, the stored record; `audit` with neither is read as `audit record`)
 *   terragucci audit record [--check] [--config <file>] [--out <dir>] [--link-hours <n>] [--bucket <url>] [--bucket-endpoint <url>] [--bucket-prefix <p>]
 *   terragucci plan [--root <glob>] [--project <key>] [--config <file>]
 *   terragucci release publish [--dry-run] [--config <file>]   (earlier: publish)
  terragucci verify-release <module> <version> [--config <file>]
  terragucci modules [list | show <module>] [--registry <url>] [--json] [--config <file>]   (the modules in the registry's release catalog, read with the token Terraform would send; show: one module's versions, status and consumers)
  terragucci modules deprecate|yank|restore <module> <version> [--reason <text>] [--use <version>] [--config <file>]   (mark a published version on the release ledger and write the catalog again: deprecate gives its roots a tip, yank has modules.require refuse it, restore undoes either; the version stays installable)
  terragucci modules adopt <dir> [--source <address>] [--version <v>] [--root <dir>] [--dry-run] [--mode dry-run|apply] [--config <file>]   (move a local module to the source it is published at, caller by caller, as a rollout whose plans show no changes; the module has to be published already; --dry-run lists the callers and the waves and asks no forge)
  terragucci modules consumers [--check] [--config <file>]   (write consumers.json, the registry module versions this repo's roots pin, which a publisher's catalog joins across the control repo; --check fails when the file differs)
 *   terragucci verify-release <module> <version> [--config <file>]
 *   terragucci modules [list | show <module>] [--registry <url>] [--json] [--config <file>]
 *   terragucci modules deprecate|yank|restore <module> <version> [--reason <text>] [--use <version>] [--config <file>]
 *   terragucci modules adopt <dir> [--source <address>] [--version <v>] [--root <dir>] [--dry-run] [--mode dry-run|apply] [--config <file>]
 *   terragucci modules consumers [--check] [--config <file>]
 *   terragucci templates [list | show <template>] [--registry <url>] [--json] [--config <file>]   (the templates in the release catalog: each with the versions a request may name, their attestation, kind and form fields; read only)
 *   terragucci templates apps [--template <t>] [--ref <ref>] [--registry <url>] [--json] [--config <file>]   (the apps under templates.apps: each with its template, version, add-ons and the action blocks its modules declare; read only)
 *   terragucci request <template> --name <app> [--app <app>] [--version <v>] [--input <k>=<v>]... [--inputs-file <f.json>] [--via form|mcp|cli] [--requested-by <who>] [--claimed-by <who>] [--registry <url>] [--dry-run] [--json] [--config <file>]   (open a pull request that adds an app's root from a template, or with --app one add-on's module call to that app's root)
 *   terragucci plan --out <dir>|drift [--root <glob>] [--project <key>] [--config <file>] [--out <dir>] [--report-url <url>] [--layers <a,b;c>] [--binary <b>] [--bucket <url>] [--bucket-endpoint <url>] [--bucket-prefix <p>] [--bucket-url <url>] [--terragrunt] [--base <ref>] [--forge github|forgejo|gitlab] [--parallelism <n>] [--no-cost]
 *   terragucci apply --wave <n> --layers <a,b;c> [--canary <globs>] [--binary <b>] [--gate always|on-destructive|never] [--approval ledger|pr-review|sealed] [--config <file>] [--parallelism <n>] [--terragrunt [--rest]] [--base <ref>] [--shares <n> [--share <s>] [--decided <file>]] [--branches <branch>=<globs>[;...] [--branch <name>]] [--groups <group>=<globs>[;...] [--group <name>]] [--on-held wait|refuse] [--stand-down]
 *   terragucci run wave --spec <file> --wave <k> [--render-spec] [--base <ref>] [--phase plan|gate|apply|record] [--decide | --share <i> | --group <name> [--share <i>]]   (one job of chant's Op waves pipeline, terragucci's hooks in process)
 *   terragucci waves-spec [--at <rev>] [--spec <file>] [--config <file>] [--own-run-jobs <name,...>]   (the tf-apply spec at a commit, which chant's renderSpec runs)
 *   terragucci check-root <dir> [--binary <b>] [--config <file>] [--base <ref>] [--config <file>] [--base <ref>]
 *   terragucci check-policy [--config <file>] [--base <ref>]
 *   terragucci ci [--force]   (write the CI files again from terragucci.yml, as init does: the workflows, the files they read, and .chant/pipeline.ts with promotion)
 *   terragucci ci --check   (exit 1 when the committed .chant/pipeline.ts is stale)
 *   terragucci reject <op> <gate> --plan <digest> --reason <text> [--sign [<key>]]   (turn down the release a stage's gate waits on: chant's reject)
 *   terragucci pause <env> --reason <text> | terragucci resume <env> --reason <text>   (stop or let in releases entering a stage: chant's stage pause and resume)
 *   terragucci release ... | terragucci pipeline ...   (chant's release and pipeline commands; the merge's last wave runs release cut and pipeline artifacts publish with promotion)
 *   terragucci check [--base <ref>] [--output <dir>] [--summary <file>] [<target>...]   (tf-check's last step: chant's `ci check`, the ci.hooks.check hooks chant.workspace.json names at base)
 *   terragucci ci evidence sign ...   (chant's `ci evidence sign`, which the jobs run with `evidence` set)
 *   terragucci workspace ref-gate ...   (chant's ref gate, which the pre-push hook init writes runs)
 *   terragucci check-mirror [--config <file>] [--platform <os_arch>]
 *   terragucci image recipe [--out <dir>] [--from <image>] [--binary <b>] [--platform <os/arch>[,...]] [--config <file>]
 *   terragucci registry edge [--out <dir>] [--origin <url>] [--config <file>]
 *   terragucci check-sources <dir>|--units [--config <file>] [--base <ref>]
 *   terragucci check-pins [--config <file>] [--base <ref>]
 *   terragucci check-job --forge github|gitlab|forgejo --environment <name> --branches <b>[,<b>...] [--forge-environment <name>] [--runner-tags <t>[,<t>...]] [--self-hosted]   (an environment's apply job: stop unless it runs in its forge environment, on its branch and runner; run by the generated pipeline)
 *   terragucci check-runner   (runner.apply.require: ephemeral: stop an apply job whose runner was not started for it; run by the generated pipeline)
 *   terragucci install tofu|terraform|terragrunt|choudoufu|infracost|cosign|atmos|terramate <version>   (Linux builds, for a CI job)
 *   terragucci atmos write   (write each Atmos instance to <stack>/<component> from atmos describe stacks; run by the generated pipeline)
 *   terragucci terramate generate   (fail on stale Terramate generated code, then write each stack's order and inputs beside it; run by the generated pipeline)
  terragucci binary <root> [--binary <b>] [--config <file>]   (internal: the binary a root runs, run by the generated pipeline)
 *   terragucci binary <root> [--binary <b>] [--config <file>]   (print the binary a root runs, installing the version it pins; run by the generated pipeline)
 *   terragucci auth-provider   (Terragrunt's auth-provider-cmd, run by the generated pipeline)
 *   terragucci rollout <module> [<version>] [--from v] [--apply] [--config <file>]   (earlier: --mode dry-run|apply)
 *   terragucci rollout --provider <address> <version> [--from v] [--apply]
 *   terragucci pin modules [--providers] | pin providers [--root <dir>] [--dry-run] [--mode dry-run|apply] [--no-init] [--lookup] [--config <file>]
 *   terragucci profiles --config <file>
 *   terragucci config check [--config <file>]
 *   terragucci config identities [--env <name>] [--config <file>] [--project <host/path>] [--forge <f>] [--repo <owner/name>] [--default-branch <b>] [--owner-id <id>] [--repo-id <id>] [--no-roots]
 *   terragucci forge check [--config <file>] [--project <host/path>] [--forge <f>] [--repo <owner/name>] [--default-branch <b>] [--owner-id <id>] [--repo-id <id>] [--no-roots] [--require-clouds]   (the identities contract next to the live forge and cloud setup; read-only)
  terragucci approve [wave-<k> | <migration>] [--plan <digest>] [--sign [<key>]] [--actor <name>] [--dry-run] [--no-resume]
 *   terragucci approve [wave-<k> | <migration>] [--plan <digest>] [--sign [<key>]] [--actor <name>] [--dry-run] [--no-resume]   (approve a waiting wave's or migration's digest on chant/lifecycle, then start its apply again with your token)
 *   terragucci approve pull-request <n> --plan <digest> [--report <dir>] [--sign [<key>]] [--actor <name>] [--dry-run]   (under apply.approval: pull-request, approve a pull request's plans for every wave of its merge)
 *   terragucci approve export|unlock <root> --plan <digest> [--sign [<key>]] [--actor <name>] [--dry-run]   (approve a state export request, or the release of a state lock)
 *   terragucci approve ephemeral <pr> --plan <digest> [--sign [<key>]] [--actor <name>] [--dry-run]   (approve a pull request's ephemeral copy)
 *   terragucci approve action <root> --plan <digest> [--sign [<key>]] [--actor <name>] [--dry-run]   (approve a day-2 action's request; the requester's own approval never counts)
 *   terragucci approve release <env> [--plan <digest>] [--sign [<key>]] [--actor <name>] [--dry-run]   (approve the release gate a promote or rollback of <env> waits at)
 *   terragucci promote --to <env> [--release <label>] [--from <env>] [--allow-skip] [--checkout-release] [--urgent --reason <text>] [--dry-run] [--json]   (deploy a release to the next environment of promotion: chant's components promote)
 *   terragucci rollback <env> --release <label> [--dry-run] [--json]   (deploy an earlier release to <env>: chant's components rollback)
 *   terragucci action <root> <address> [--json] [--actor <name>] [--binary <b>] [--config <file>]   (run one Terraform action block of a root under a gated request: exit 3 while it waits, 0 once it ran, 1 on a refusal or a failed run; see action.ts)
 *   terragucci action --decide --layers <a,b;c> --out <file> [--forge forgejo]   (read a `/terragucci action` comment or the action workflow's dispatch; run by the generated action workflow)
 *   terragucci action --from <file> [--forge forgejo]   (run the action the decision names and reply on its pull request; run by the generated action workflow)
 *   terragucci action --resume [--dry-run] [--out <file>]   (run each action whose approval now stands, as the person who asked; run by the resume job)
 *   terragucci migrate revert <migration>   (write the migration that puts back the states an applied migration wrote)
 *   terragucci state unlock <root> [--binary <b>] [--config <file>] [--actor <name>]   (release a state lock no live run holds, once its approval stands; see unlock.ts)
 *   terragucci ephemeral prepare|up|check|down|sweep|record [--pr <n>] [--head <sha>] [--reason closed|expired] [--base <ref>]   (a pull request's copy of the ephemeral roots; see ephemeral.ts)
 *   terragucci state export <root> [--version <id>] [--out <file>] [--actor <name>]   (ask for one version of a root's state, and once someone else approved it, download it to this machine)
 *   terragucci override <root> --rule <id> [--rule <id>] --reason <text> [--sign [<key>]] [--actor <name>] [--dry-run]   (override a policy denial of one plan, recorded on chant/lifecycle)
 *   terragucci respond <event> [--mode dry-run|apply] [event flags]
 *   terragucci comment --layers <a,b;c> --out <file> [--forge forgejo] [--agent off|on]   (read a `/terragucci plan [root]` comment; run by the generated pipeline)
 *   terragucci comment --forge gitlab --poll --layers <a,b;c> [--when merge|pull-request] [--requires <list>|none] [--waves <n>] [--agent on] [--review] [--commit]  (answer the `/terragucci` merge request notes since the last polls; run by the comments schedule's job)
 *   terragucci comment --agent run --out <file> --prompt <file> [--policy-dir <dir>] [--forge forgejo|gitlab]   (read a `/terragucci agent <ask>` comment)
 *   terragucci comment --agent push --change <dir> [--policy-dir <dir>] [--forge gitlab]   (push the agent's change to the pull request's head branch)
 *   terragucci pr-lock --layers <a,b;c> [--forge github|forgejo] [--when merge|pull-request] [--terragrunt]   (locks: plan: lock the roots a pull request's head reaches, or release them; run by the generated pipeline)
 *   terragucci pr-lock --layers <a,b;c> [--forge github|forgejo] [--when merge|pull-request] [--terragrunt]
 *   terragucci reach --layers <a,b;c> [--terragrunt]   (print the roots the change from BASE_SHA to HEAD_SHA reaches, one a line: chant's reach line before merge)
 *   terragucci approval-status [--forge github|forgejo] [--report <dir>] [--agent-login <login>]   (post terragucci/approval on a pull request's head, with approval: pr-review; run by the generated pipeline)
 *   terragucci post status|reply|stale <args> [--forge github|gitlab|forgejo]   (say something on a pull request or commit through chant's forge client; the generated pipeline's tg function runs it)
 *   terragucci plan-handoff --report <dir> [--env <env>] [--exit <code>]   (write the plan note hand-off chant's note job posts, from the plan report; the plan verb's last line)
 *   terragucci plan-note --forge github|forgejo --report <dir> --notices <file> [--agent-login <login>]   (write the plan note's notice of whose review does not count; run by chant's plan-note job before it posts)
 *   terragucci components pr-post ...   (chant's note job, in terragucci's words)
 *   terragucci review prompt --report <dir> [--instructions <path>] [--forge gitlab]   (fetch the plan report of the pull request's run and write the review's prompt from the pull request, its plan and the default branch's instructions; run by the review workflow's review job)
 *   terragucci review post --dir <dir> [--forge gitlab]   (post the review as a note on the pull request; run by the review-note job)
 *   terragucci notify waiting|refused|failed --wave <n> [--outcome <file>] [--outcome-json <file>] [--report <dir>]   (post a wave's outcome to the chat webhooks notify: names; run by the generated pipeline)
 *   terragucci notify drift [--report <dir>]   (post the drift job's findings to Slack and Teams, with a Re-plan button; run by the generated pipeline)
 *   terragucci notify unrecorded [--audit <dir>]   (post the state versions no wave or migration recorded that the audit run added to Slack and Teams; run after terragucci audit record)
 *   terragucci notify relay [--port <n>]   (serve the Approve and Decline buttons of Slack and Teams messages, in your own cloud; settings from the environment; earlier: relay)
 *   terragucci drift-agent prompt --report <dir> --out <file> [--policy-dir <dir>]   (write the drift agent's prompt from the drift job's report and issue.json; run by the generated pipeline)
 *   terragucci drift-agent show --report <dir>   (print what drifted, state against live, from the drift job's report; run by the generated drift script with agent.drift, so chant's drift agent reads it)
 *   terragucci drift-agent push --change <dir> [--forge github|forgejo] [--policy-dir <dir>]   (open a pull request with the drift agent's change, unless it touches a guarded path, and say so on the drift issue; run by the generated pipeline)
 *   terragucci query <table> [--where <field><op><value>]... [--since <time>] [--at <rev>] [--config <file>] [--bucket <url>] [--bucket-endpoint <url>] [--bucket-prefix <p>] [--json]   (one table, filtered: chant's ledgers on chant/lifecycle (resources, snapshots, runs, gates, deploys, releases, cuts) or the reports bucket's (inventory, versions, changes, history, audit, edges); --sql "<sql>" runs one statement over the bucket's tables)
 *   terragucci view [--export <dir> [--publish]] [--reports <src>] [--project <host/path>] [--port <n>] [--no-open] [--config <file>]   (run the behold BEHOLD_PIN names with npx over the reports bucket: serve and open the browser, or export a static view; read-only)
 *   terragucci mcp [--config <file>] [--bucket <url>] [--bucket-endpoint <url>] [--bucket-prefix <p>] [--propose]   (an MCP server on stdio over what terragucci wrote to the reports bucket and the repo, read-only, and the templates in the release catalog; with --propose it also pushes a branch, opens a pull request, asks for an app or add-on from a template and reads the plan; credentials from the environment)
 *   terragucci guard check "<command line>" [--json]   (whether the guard lets a command line run: exit 0 when it does, 1 when it refuses; see guard.ts)
 *   terragucci guard install [--config <file>] [--dir <dir>] [--no-hook]   (write wrappers for the binaries and a Claude Code hook that refuse an apply in a pipeline root; see guard.ts)
 *
 * `--json` on init, control, plan, drift, rollout, config check, config identities, forge check, guard check, query, audit, modules, templates and request prints one envelope
 * (see envelope.ts) instead of text.
 *
 * Exit codes, from chant's table (envelope.ts EXIT_HELP): 0 done; 1 one or
 * more projects or roots failed, or a usage or config error; 2 drift found;
 * 3 waiting on an approval; 4 a wave's plans changed after its approval, so
 * it applied nothing; 5 to 9 as the help lists them.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CHANT_EXIT } from "@intentius/chant/exit-codes";
import { configureOtlp, runChantInProcess } from "@intentius/chant/ci-product";
import { runWave } from "./run-wave";
import { printWavesSpec } from "./waves-spec";
import { actorOf } from "@intentius/chant/actor";
import { planFile, writePlannedFiles } from "@intentius/chant/planned-files";
import { productAliases, rewriteProductArgv, type ProductNameAlias } from "@intentius/chant/product/contract";
import { productDefault } from "@intentius/chant/product/defaults";
import { parseProductQuery, type ProductQuery } from "@intentius/chant/product/query";
import { commitWords, productWords, TERRAGUCCI_WORDS } from "./ci-words";
import { environmentRootProblems, withEnvironmentRoles } from "./environments";
import { secretRootProblems } from "./root-secrets";
import { applyGroups } from "./cloud-identity";
import { SHARED_SUBJECT_TIP, sharedSubjectTip } from "./environment-tips";
import { runCheckJob, type JobExpectation } from "./check-job";
import { checkRunner } from "./check-runner";
import { environmentTips, planApplyRunnerTip } from "./environment-tips";
import { agentLoginWarning, applyWhenOf, configWarnings, APPLY_REQUIRES, APPLY_WHEN, APPROVALS, BINARIES, checkMode, ConfigError, FORGES, findConfig, forgeFromHost, GATES, imageBase, imageMirror, loadConfig, normalizeGate, parseProjectKey, resolveProject, resolveRepo, responseTo, type ApplyRequire, type ApplyWhen, type Approval, type Binary, type ForgeName, type Gate, type GateName, type ProjectSettings, type TerragucciConfig } from "./config";
import { ownedByChant, parseLine as parse, unknownFlags } from "./command-line";
import { configDirectory } from "./config-lookup";
import { configSchemaProblems } from "./config-schema";
import { checkoutApproval, type ApprovalMode } from "./approval";
import { decideComment, writeDecision } from "./comment";
import { commentAllowAt } from "./comment-allow";
import { originForge } from "./remote";
import { describeAction, noActionReply, readActionDecision, resumeActions, runAction } from "./action";
import { jobReads, poster } from "./forge";
import { pollGitLabComments } from "./comment-gitlab";
import { postGitLabReview, pushGitLabAgentChange, readGitLabAgentAsk, writeGitLabReviewPrompt } from "./gitlab-agent";
import { approvalStatus, reviewForge as reviewForgeOf } from "./review";
import { writePlanNoteNotices } from "./plan-note";
import { pipelineCommand } from "./pipeline";
import { noteTraceUrl, writePlanHandoff } from "./plan-handoff";
import { forgePost, statusSent } from "./forge-post";
import { approve, approveGate, approvePullRequest, approveRelease, isGateKeyword, overrideDenial } from "./approve";
import { releasePipeline, runRelease } from "./release-run";
import { delivery, deliveryChange, pipelineRoots } from "./delivery";
import { promoteAgentFactsEnv, releaseApproval, releaseArgv, releaseRefusal, releaseWords, stageRollbackArgv } from "./promotion";
import { decidePlanLock, reached } from "./comment-apply";
import { pushAgentChange, writePrompt } from "./agent-comment";
import { checkCostLimit, recordOutcome, recordPushOutcome, AGENT_FEATURES, type AgentFeature, type AgentRunRecord } from "./agent-record";
import { detectForge as detectPrForge } from "@intentius/chant/pr-forge";
import { applyTrustText, applyTrustWarnings } from "./apply-trust";
import { movedDefaults, movedNotices, printMoved } from "./moved-defaults";
import { artifactBytes, defaultBranchQuestions, fetchPlanReport, postReview, reviewSubject, writeReviewPrompt, REVIEW_INSTRUCTIONS } from "./review-agent";
import { addressWarnings, detectForge, findRoots, modulesLeftOut, type WavesAfter } from "./detect";
import { rootConfigOf, rootsInputProblems } from "./root-config";
import { atmosInstances, atmosWrite, describeStacks, detectAtmos, instanceStates } from "./atmos";
import { terramateWrite } from "./terramate";
import { credentialWarnings, stateAccess, type StateAccess } from "./state-access";
import { envelope, ENVELOPE_COMMANDS, EXIT_HELP, type Envelope } from "./envelope";
import { describeCiFiles, describeInit, init, initJson } from "./init";
import { describeImport, importConfig, IMPORT_SOURCES, type ImportSource } from "./import";
import { readScalr } from "./import/scalr";
import { readTfe } from "./import/tfe";
import { describeWorkspaceImport, importWorkspaces, PLATFORM_SOURCES, type PlatformSource } from "./import/workspaces";
import { checkGenerated, describeGenerate, planGenerate } from "./generate";
import { assertLinux, install, type Tool } from "./install";
import { describeBinary, RootBinaries } from "./pins";
import { plan } from "./plan";
import { describeChecks, describePublish, findModules, publish, verifyPublished } from "./publish";
import { describeReconcile, reconcile } from "./reconcile";
import { chantControlPipelineFile } from "./control-repo";
import { configFromEntries, hasControlEntries, importControlConfigAt, LEDGER_PATH, putEntryAt, readEntriesAt, retireEntryAt } from "./control-records";
import { parseYAMLDocument } from "@intentius/chant/yaml";
import { MARKER, REPORT_DIR } from "./render";
import { describeEstate, estate } from "./estate";
import { registrySources } from "./rollout/releases";
import { audit, describeAudit } from "./audit";
import { RenderError } from "./render";
import { applyWave, applyWaves, branchRootProblems, parseBranches, parseGroups } from "./apply";
import { mixedWaveProblems } from "./apply-runtime";
import { checkPolicyTests, checkRoot, checkSourcesResult, checkUnitPins, emitCheck } from "./check";
import { ciBaseRef } from "@intentius/chant/ci-base";
import { checkMirror, describeRecipe, planRecipe } from "./image-recipe";
import { sourceChecker } from "./sources";
import { describeEdge, planEdge } from "./publish/edge";
import { describeCatalog, describeComponent, findComponent, readCatalog } from "./publish/catalog";
import { describeTemplate, describeTemplates, findTemplate, listTemplates, readTemplatesCatalog, request as requestApp, REQUEST_VIA, templatesSettings, type RequestVia } from "./templates";
import { checkoutFiles, commitFiles } from "@intentius/chant/template-request";
import { describeApps, listApps } from "./template-apps";
import { describeStatus, setReleaseStatus, STATUS_WORDS, type StatusWord } from "./publish/status";
import { PROJECT_CONSUMERS, projectConsumersDocument } from "./publish/consumers";
import { pinChecker } from "./publish/require";
import { authProviderOutput, detectTerragrunt, walkUnits } from "./terragrunt";
import { detectShape } from "./shape";
import { conflictNotes, jobVersionOf, rangeConflicts } from "./version-range";
import { formatTree } from "./fmt";
import { configIdentities, describeForgeCheck, describeIdentities, forgeCheck, forgeCheckExit } from "./identities";
import type { Fetch } from "./forge";
import { renderText } from "./report/views";
import { parseLayers, runStage } from "./report/stage";
import { migrationPipelineProblems, runMigrations, writeRevert } from "./migrate";
import { settingsProblems, unreadSettings } from "./settings-check";
import { exportState } from "./export";
import { StoreError } from "@intentius/chant/object-store";
import { StateSourceError } from "@intentius/chant-lexicon-terraform/state";
import { describeRollout, rollout, rolloutArgs, rolloutExit } from "./rollout";
import { adoptArgs, adoptExit, adoptModule, describeAdopt } from "./modules-adopt";
import { describePins, pinExit, pinModules, pinModulesArgs } from "./pin-modules";
import { respond } from "./respond";
import { driftNotice, notify, notifyDrift, notifyUnrecorded, NOTIFY_EVENTS, readOutcome, unrecordedNotice, waveNotice, type WaveEvent } from "./notify";
import { startRelay } from "./relay-host";
import { mcp } from "./mcp";
import { checkGuard, describeGuard, writeGuard } from "./guard";
import { describeQuery, describeTable, query, readTable, type QueryOptions } from "./query";
import { driftStarter, pushDriftChange, showDrift, writeDriftPrompt } from "./drift-agent";
import { parseImport } from "./respond/drift";
import { unlockState } from "./unlock";
import { ephemeralCheck, ephemeralDown, ephemeralPrepare, ephemeralRecord, ephemeralSweep, ephemeralUp } from "./ephemeral";
import { publishTarget, repoRoot, view, viewProject, viewReports, viewSource } from "./view";

export const USAGE = `usage:
  terragucci init [--forge github|gitlab|forgejo] [--binary tofu|terraform|choudoufu] [--gate never|on-destructive|always] [--approval ledger|pr-review|sealed] [--signer <principal>] [--no-bucket-check] [--force] [--dry-run]
  terragucci import atlantis|digger|spacelift|env0 [<file>] [--forge github|gitlab|forgejo] [--apply-when merge|pull-request] [--force] [--dry-run]
  terragucci import terragrunt-scale [<dir>] [--force] [--dry-run]
  terragucci import hcp|otf|scalr [--hostname <host>] [--organization <org>] [--environment <env>] [--repo owner/name] [--forge github|gitlab|forgejo] [--force] [--dry-run]
  terragucci control init [--forge github|gitlab|forgejo] [--config <file>] [--dry-run] [--force]   write the control repo's own pipeline, which runs a project's dependents once the project applied
  terragucci control put <host/owner/name>|defaults --settings <file|-> [--estate <name>[,<name>...]] [--dry-run]   write one project's settings, or the defaults, as an entry on the control repo's chant/lifecycle
  terragucci control import [--config <file>] [--dry-run]   write a config file's projects and defaults as entries
  terragucci control retire <host/owner/name> [--dry-run]   retire a project's entry
  terragucci control list   the active entries
  terragucci control reconcile [--config <file>] [--apply] [--project <host/path>]   each project's pipeline from its settings; --apply opens a pull request in each one that changes
  terragucci generate [--check] [--dry-run] [--config <file>]
  terragucci estate [--config <file>] [--out <dir>] [--link-hours <n>] [--bucket <url>] [--bucket-endpoint <url>] [--bucket-prefix <p>]
  terragucci audit <table> [--where <field><op><value>]... [--since <time>] [--at <rev>] [--config <file>] [--bucket <url>] [--bucket-endpoint <url>] [--bucket-prefix <p>] [--json]   a table of the audit trail: approvals, applies, runs or ephemeral; with a filter or --json and no table, the stored record's entries
  terragucci audit record [--check] [--config <file>] [--out <dir>] [--link-hours <n>] [--bucket <url>] [--bucket-endpoint <url>] [--bucket-prefix <p>]   build the audit record and store it in the reports bucket
  terragucci plan [--root <glob>] [--project <host/path>] [--config <file>]   plan the roots on this machine and print each one's counts
  terragucci plan --out <dir> [--root <glob>] [--project <host/path>] [--config <file>] [--report-url <url>] [--layers <a,b;c>] [--binary <b>] [--bucket <url>] [--bucket-endpoint <url>] [--bucket-prefix <p>] [--bucket-url <url>] [--terragrunt] [--base <ref>] [--forge github|forgejo|gitlab] [--parallelism <n>] [--no-cost]   plan the roots a change reaches and write the report
  terragucci apply --wave <n> --layers <a,b;c> [--canary <globs>] [--binary <b>] [--gate always|on-destructive|never] [--approval ledger|pr-review|sealed] [--config <file>] [--parallelism <n>] [--terragrunt [--rest]] [--base <ref>] [--shares <n> [--share <s>] [--decided <file>]] [--branches <branch>=<globs>[;...] [--branch <name>]] [--groups <group>=<globs>[;...] [--group <name>]] [--on-held wait|refuse] [--stand-down]   apply one wave behind its gate
  terragucci drift [the flags of plan --out]   read every root against the cloud and keep the drift issue
  terragucci check [--base <ref>] [--output <dir>] [--summary <file>] [<target>...]   run the check hooks chant.workspace.json names at the base commit
  terragucci release publish [--dry-run] [--config <file>]   publish the modules this repo holds, and the catalog that lists them
  terragucci modules [list | show <module>] [--registry <url>] [--json] [--config <file>]   the modules in the registry's release catalog, with their versions, status and consumers
  terragucci modules deprecate|yank|restore <module> <version> [--reason <text>] [--use <version>] [--config <file>]   mark a published version on the release ledger and write the catalog again
  terragucci modules adopt <dir> [--source <address>] [--version <v>] [--root <dir>] [--dry-run] [--mode dry-run|apply] [--config <file>]   move a local module's callers to the source it is published at, as a rollout
  terragucci modules consumers [--check] [--config <file>]   write consumers.json, the module versions this repo's roots pin
  terragucci run wave --spec <file> --wave <k> [--render-spec] [--base <ref>] [--phase plan|gate|apply|record] [--decide | --share <i> | --group <name> [--share <i>]]   one job of chant's Op waves pipeline, with terragucci's hooks in this process; chant's other run wave lines pass through
  terragucci waves-spec [--at <rev>] [--spec <file>] [--config <file>] [--own-run-jobs <name,...>]   print the tf-apply spec at a commit (default CHANT_WAVES_SPEC_AT, else HEAD), or nothing when the commit has none
  terragucci templates [list | show <template>] [--registry <url>] [--json] [--config <file>]   the templates in the release catalog, with the versions a request may name and their form fields; read only
  terragucci templates apps [--template <t>] [--ref <ref>] [--registry <url>] [--json] [--config <file>]   the apps made from templates, with their versions, add-ons and actions; read only
  terragucci request <template> --name <app> [--app <app>] [--version <v>] [--input <k>=<v>]... [--inputs-file <f.json>] [--via form|mcp|cli] [--requested-by <who>] [--claimed-by <who>] [--registry <url>] [--dry-run] [--json] [--config <file>]   open a pull request that adds the app's root from the template, or with --app an add-on to that app
  terragucci rollout <module> [<version>] [--from <version>] [--apply] [--config <file>]   one step of a rollout; --apply opens the pull requests that are due, and without it nothing is written
  terragucci rollout --provider <address> <version> [--from <version>] [--apply]
  terragucci pin modules [--providers] | pin providers [--root <dir>] [--dry-run] [--mode dry-run|apply] [--no-init] [--lookup] [--config <file>]   (rewrite each module call's, and with --providers or pin providers each required_providers entry's, version constraint to the exact version its root runs, adding a missing version, as a rollout whose plans show no changes; --dry-run prints the table only)
  terragucci check-root <dir> [--binary <b>] [--config <file>] [--base <ref>]
  terragucci check-policy [--config <file>] [--base <ref>]
  terragucci check-mirror [--config <file>] [--platform <os_arch>]   (image.mirror: the prepared image's provider mirror covers every lock file; a gap warns once, then fails)
  terragucci image recipe [--out <dir>] [--from <image>] [--binary <b>] [--platform <os/arch>[,...]] [--config <file>]   (write a Dockerfile, CLI config and build script for an image FROM terragucci's with a provider mirror; you build and push it)
  terragucci registry edge [--out <dir>] [--origin <url>] [--config <file>]   (write the edge function modules.registry.edge names, with its deploy config; you deploy it to your CDN)
  terragucci check-sources <dir>|--units [--config <file>] [--base <ref>]   (a root's module and provider sources under sources, before its init; --units: each Terragrunt unit's)
  terragucci check-pins [--config <file>] [--base <ref>]   (Terragrunt: each unit's module pin under modules.require)
  terragucci check-job --forge github|gitlab|forgejo --environment <name> --branches <b>[,<b>...] [--forge-environment <name>] [--runner-tags <t>[,<t>...]] [--self-hosted]   (an environment's apply job: stop unless it runs in its forge environment, on its branch and runner; run by the generated pipeline)
  terragucci check-runner   (runner.apply.require: ephemeral: stop an apply job whose runner was not started for it; run by the generated pipeline)
  terragucci install tofu|terraform|terragrunt|choudoufu|infracost|cosign <version>   (Linux builds, for a CI job)
  terragucci binary <root> [--binary <b>] [--config <file>]   (internal: the binary a root runs, run by the generated pipeline)
  terragucci auth-provider   (internal: Terragrunt's auth-provider-cmd, run by the generated pipeline)
  terragucci profiles --config <file>
  terragucci config check [--config <file>]
  terragucci config identities [--env <name>] [--config <file>] [--project <host/path>] [--forge github|gitlab|forgejo] [--repo <owner/name>] [--default-branch <branch>] [--owner-id <id>] [--repo-id <id>] [--no-roots]   (per environment and stage: roots, runner, forge environment, cloud identities, the OIDC subject and audience each job presents, and the trust each cloud needs)
  terragucci forge check [--config <file>] [--project <host/path>] [--forge github|gitlab|forgejo] [--repo <owner/name>] [--default-branch <branch>] [--owner-id <id>] [--repo-id <id>] [--no-roots] [--require-clouds]   (compare that contract with the live forge environments, runners, protections and cloud trusts, read-only; exit 1 on a mismatch)
  terragucci comment --layers <a,b;c> --out <file> [--forge github|forgejo] [--agent off|on]
  terragucci comment --forge gitlab --poll --layers <a,b;c> [--when merge|pull-request] [--requires <list>|none] [--waves <n>] [--agent on] [--review] [--commit]
  terragucci comment --agent run --out <file> --prompt <file> [--policy-dir <dir>] [--forge github|forgejo|gitlab]
  terragucci comment --agent push --change <dir> [--policy-dir <dir>] [--forge github|forgejo|gitlab]
  terragucci approval-status [--forge github|forgejo] [--report <dir>] [--agent-login <login>]
  terragucci post status|reply|stale <args> [--forge github|gitlab|forgejo]
  terragucci plan-handoff --report <dir> [--env <env>] [--exit <code>]
  terragucci plan-note --forge github|forgejo --report <dir> --notices <file> [--agent-login <login>]
  terragucci review prompt --report <dir> [--instructions <path>] [--forge gitlab]
  terragucci review post --dir <dir> [--forge gitlab]
  terragucci notify waiting|refused|failed --wave <n> [--outcome <file>] [--outcome-json <file>] [--report <dir>]
  terragucci notify drift [--report <dir>]
  terragucci notify unrecorded [--audit <dir>]
  terragucci notify relay [--port <n>]   serve Slack and Teams Approve and Decline clicks through chant's relay; settings from TERRAGUCCI_RELAY_* and CHANT_RELAY_KEY in the environment
  terragucci drift-agent prompt --report <dir> --out <file> [--policy-dir <dir>]
  terragucci drift-agent show --report <dir>
  terragucci drift-agent push --change <dir> [--forge github|forgejo] [--policy-dir <dir>]
  terragucci query <table> [--where <field><op><value>]... [--since <time>] [--at <rev>] [--config <file>] [--bucket <url>] [--bucket-endpoint <url>] [--bucket-prefix <p>] [--json]   one table's rows, filtered: resources, snapshots, runs, gates, deploys, releases or cuts from chant/lifecycle, or inventory, versions, changes, history, audit or edges from the reports bucket
  terragucci query --sql "<sql>" [--config <file>] [--bucket <url>] [--bucket-endpoint <url>] [--bucket-prefix <p>] [--json]   one SQL statement over the reports bucket's tables
  terragucci view [--export <dir> [--publish]] [--reports <dir|s3://<bucket>/<prefix>|https://...>] [--project <host/path>] [--port <n>] [--no-open] [--config <file>]   the repo's roots as one graph in behold, marked from the reports bucket, on your machine
  terragucci mcp [--config <file>] [--bucket <url>] [--bucket-endpoint <url>] [--bucket-prefix <p>] [--propose]   an MCP server on stdio: the estate, reports, state versions, audit trail, DORA figures and templates, read-only; with --propose, push a branch, open a pull request and request from a template too; credentials from the environment
  terragucci guard check "<command line>"   say whether the agent guard lets a command line run (exit 1 when it refuses)
  terragucci guard install [--config <file>] [--dir <dir>] [--no-hook]   refuse apply, destroy and -auto-approve in this repo's pipeline roots, for a coding agent's shell
  terragucci approve [wave-<k> | <migration>] [--plan <digest>] [--sign [<key>]] [--actor <name>] [--dry-run] [--no-resume]
  terragucci approve pull-request <n> --plan <digest> [--report <dir>] [--sign [<key>]] [--actor <name>] [--dry-run]   approve a pull request's plans for every wave of its merge
  terragucci approve export <root> --plan <digest> [--sign [<key>]] [--actor <name>] [--dry-run]   approve a state export request
  terragucci approve unlock <root> --plan <digest> [--sign [<key>]] [--actor <name>] [--dry-run]   approve releasing a state lock
  terragucci approve ephemeral <pr> --plan <digest> [--sign [<key>]] [--actor <name>] [--dry-run]   approve a pull request's ephemeral copy
  terragucci approve action <root> --plan <digest> [--sign [<key>]] [--actor <name>] [--dry-run]   approve a day-2 action's request
  terragucci approve release <env> [--plan <digest>] [--sign [<key>]] [--actor <name>] [--dry-run]   approve the release gate a promote or rollback of <env> waits at
  terragucci promote --to <env> [--release <label>] [--from <env>] [--allow-skip] [--checkout-release] [--urgent --reason <text>] [--dry-run] [--json]   deploy a release to the next environment of promotion; --checkout-release runs it on the release's commit and returns the checkout; --urgent passes the stage's gate on its urgent rule
  terragucci rollback <env> --release <label> [--dry-run] [--json]   deploy an earlier release to <env>
    (export, unlock, action and ephemeral are keywords only with a root or pull request after them; terragucci approve <migration> alone approves a migration of that name)
  terragucci override <root> --rule <id> [--rule <id>] --reason <text> [--sign [<key>]] [--actor <name>] [--dry-run]
  terragucci ci [--force]   write the CI files again from terragucci.yml, as init does
  terragucci ci --check   exit 1 when the committed .chant/pipeline.ts is stale
  terragucci reject <op> <gate> --plan <digest> --reason <text> [--sign [<key>]]   turn down the release a stage's gate waits on
  terragucci pause <env> --reason <text>   stop releases entering a stage; terragucci resume <env> --reason <text> lets them in again
  terragucci release cut <label|auto> --yes | terragucci pipeline artifacts publish --stage <env>   (run by the merge's last wave with promotion: chant's release cut and artifacts publish)
  terragucci migrate revert <migration>
  terragucci state unlock <root> [--binary <b>] [--config <file>] [--actor <name>]
  terragucci action <root> <address> [--json] [--actor <name>] [--binary <b>] [--config <file>]   run one Terraform action block under a gated request (exit 3 while it waits)
  terragucci action --decide --layers <a,b;c> --out <file> [--forge forgejo] | --from <file> [--forge forgejo] | --resume [--dry-run] [--out <file>]   (run by the generated action workflow and resume job)
  terragucci ephemeral prepare --out <file> [--pr <n> [--head <sha>]] [--base <ref>] [--config <file>]   (run by the generated pipeline)
  terragucci ephemeral up --pr <n> [--head <sha>] [--plan-only] [--report <file>] [--prepared <file>] [--outcome <file>] [--base <ref>] [--binary <b>] [--config <file>]
  terragucci ephemeral check --pr <n> --head <sha> --report <file> --out <file> [--base <ref>] [--config <file>]
  terragucci ephemeral down --pr <n> --reason closed|expired [--prepared <file>] [--outcome <file>] [--base <ref>] [--binary <b>] [--config <file>]
  terragucci ephemeral sweep [--prepared <file>] [--outcome <file>] [--base <ref>] [--binary <b>] [--config <file>]
  terragucci ephemeral record --outcome <file> [--pr <n> --head <sha>] [--base <ref>] [--config <file>]
  terragucci state export <root> [--version <id>] [--out <file>] [--actor <name>]
  terragucci respond plan|wave-refused|apply-failed|drift|tips|publish|rollout|version-bump|description [--mode dry-run|apply] [flags]
  terragucci fmt [--binary <b>] [--terragrunt]   format the working tree (run by chant's commit job after a check finds formatting)
  terragucci respond rollout [--mode dry-run|apply]   continue every rollout in flight

${EXIT_HELP}

init, control, plan, drift, rollout, respond, config check, config identities, forge check, guard check, query, audit, modules, templates and request take --json: one envelope on stdout.

Docs: https://intentius.io/terragucci/`;

/** `--approval`: one of APPROVALS, or undefined when not given. */
/** The checkout's `waves.after`, for plain roots; undefined when there is none or the config cannot be read (the plan job says why). */
/** What the lock decisions read of the checkout's shape: `waves.after`, and whether a command writes the roots (`synth`). */
async function lockShapeAt(cwd: string): Promise<{ after?: WavesAfter; synth?: true }> {
  try {
    const path = findConfig(cwd);
    if (!path) return {};
    const shape = detectShape(cwd, resolveRepo(await loadConfig(path)));
    return { ...(shape.after ? { after: shape.after } : {}), ...(shape.kind === "synth" ? { synth: true as const } : {}) };
  } catch {
    return {};
  }
}

/** init's `--gate`: a gate policy, its older name read as the policy; undefined when not given. */
function gateFlag(v: string | undefined): Gate | undefined {
  if (v === undefined) return undefined;
  const gate = normalizeGate(v);
  if (!gate) throw new ConfigError(`--gate must be one of ${GATES.join(", ")}`);
  return gate;
}

function approvalFlag(v: string | undefined): Approval | undefined {
  if (v !== undefined && !(APPROVALS as readonly string[]).includes(v)) throw new ConfigError(`--approval must be one of ${APPROVALS.join(", ")}`);
  return v as Approval | undefined;
}

/** `--requires`: a comma-separated list of APPLY_REQUIRES, or none; undefined when not given. */
function requiresOf(v: string | undefined, cmd: string): ApplyRequire[] | undefined {
  const list = v === undefined ? undefined : v === "none" ? [] : v.split(",");
  if (list?.some((r) => !(APPLY_REQUIRES as readonly string[]).includes(r))) throw new ConfigError(`${cmd}'s --requires is a comma-separated list of ${APPLY_REQUIRES.join(", ")}, or none`);
  return list as ApplyRequire[] | undefined;
}

/** `--parallelism`: a whole number of 1 or more. */
function parallelismFlag(v: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new ConfigError(`--parallelism is ${JSON.stringify(v)}; use a whole number of 1 or more`);
  return n;
}

function wholeFlag(name: string, v: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new ConfigError(`--${name} is ${JSON.stringify(v)}; use a whole number of 1 or more`);
  return n;
}

function onHeldFlag(v: string): "wait" | "refuse" {
  if (v !== "wait" && v !== "refuse") throw new ConfigError("--on-held must be wait or refuse");
  return v;
}

/** The review.agent run's record: the review note was posted (or not), by the review command's model. Never fails the post. */
async function recordReview(cwd: string, dir: string, forge: "github" | "forgejo" | "gitlab", posted: { posted: boolean; reason: string }): Promise<void> {
  await recordOutcome({ feature: "review.agent", cwd, change: dir, forge, env: process.env, result: posted.posted ? "posted" : "failed", reason: posted.reason }, { ledger: existsSync(join(cwd, ".git")) });
}

/** A control repo's config: the entries on its chant/lifecycle when it has them, else its config file. Both is refused, so a project has one place. */
async function controlConfig(cwd: string, flagPath: string | undefined): Promise<TerragucciConfig | undefined> {
  const path = flagPath ?? findConfig(cwd);
  if (flagPath === undefined && (await hasControlEntries(cwd))) {
    if (path) throw new ConfigError(`${cwd} keeps its projects as entries (${LEDGER_PATH}) and also has ${basename(path)}; keep one, and move the file's projects into entries with \`terragucci control import\``);
    return configFromEntries(await readEntriesAt(cwd));
  }
  return path ? loadConfig(resolve(path)) : undefined;
}

async function controlRecords(cwd: string, args: string[], flags: Record<string, string | true>, json: boolean, emit: (e: Envelope) => number): Promise<number> {
  const dryRun = flags["dry-run"] === true;
  const settingsOf = (): ProjectSettings => {
    const f = str(flags, "settings");
    if (!f) throw new ConfigError("--settings <file|-> is needed: the settings as YAML or JSON");
    const text = readFileSync(f === "-" ? 0 : resolve(cwd, f), "utf-8");
    const v = text.trim() === "" ? {} : parseYAMLDocument(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new ConfigError("--settings must hold a mapping of settings");
    return v as ProjectSettings;
  };
  const done = (command: string, results: unknown, text: string): number => {
    if (json) return emit(envelope(command, 0, results));
    console.log(text);
    return 0;
  };
  const verb = args[0];
  if (verb === "import") {
    const path = str(flags, "config") ?? findConfig(cwd);
    if (!path) throw new ConfigError("import needs the control repo's terragucci.yml, or --config <file>");
    const r = await importControlConfigAt(cwd, await loadConfig(resolve(path)), dryRun);
    return done("control import", r, r.map((x) => `${x.entry}: ${x.status}${x.path ? ` (${x.path})` : ""}`).join("\n") + (dryRun ? "\n(dry run, nothing written)" : `\nThe entries are on chant/lifecycle (${LEDGER_PATH}): push it with \`git push origin chant/lifecycle\`, then delete ${basename(path)} so the repo keeps its projects in one place.`));
  }
  if (verb === "put") {
    if (!args[1]) throw new ConfigError("usage: terragucci control put <host/owner/name>|defaults --settings <file|-> [--estate a,b]");
    const project = args[1] === "defaults" ? undefined : args[1];
    const estate = str(flags, "estate");
    const r = await putEntryAt(cwd, { entry: project ? "project" : "defaults",...(project ? { project } : {}), settings: settingsOf(), ...(estate !== undefined ? { estates: estate.split(",").map((e) => e.trim()).filter(Boolean) } : {}) }, dryRun);
    return done("control put", r, `${project ?? "defaults"}: ${r.status}${r.path ? ` (${r.path})` : ""}${dryRun ? " (dry run, nothing written)" : ""}`);
  }
  if (verb === "retire") {
    if (!args[1]) throw new ConfigError("usage: terragucci control retire <host/owner/name>");
    const r = await retireEntryAt(cwd, args[1], dryRun);
    return done("control retire", r, `${args[1]}: retired (${r.path})${dryRun ? " (dry run, nothing written)" : ""}`);
  }
  if (verb === "list") {
    const entries = await readEntriesAt(cwd);
    return done("control list", entries.map(({ at: _at, by: _by, ...e }) => e), entries.map((e) => `${e.id}  ${e.project ?? "defaults"}${e.estates.length ? `  estates: ${e.estates.join(", ")}` : ""}`).join("\n") || "no active entries");
  }
  throw new ConfigError(CONTROL_USAGE);
}

/** `control reconcile`: every project's pipeline from the control repo's settings, as a pull request in each one that changes with `--apply`. */
async function controlReconcile(cwd: string, flags: Record<string, string | true>, json: boolean, emit: (e: Envelope) => number): Promise<number> {
  const config = await controlConfig(cwd, str(flags, "config"));
  if (!config) throw new ConfigError("control reconcile needs --config <file>");
  const mode = flags.apply === true ? "apply" : checkMode(str(flags, "mode") ?? "dry-run");
  const outcomes = await reconcile(config, { mode, project: str(flags, "project"), announce: (key, lines) => printMoved(lines, `terragucci: ${key}`) });
  const code = outcomes.some((o) => o.status === "failed") ? 1 : 0;
  if (json) return emit(envelope("control reconcile", code, { mode, projects: outcomes }));
  console.log(describeReconcile(outcomes, mode));
  return code;
}

const CONTROL_USAGE = "usage: terragucci control init [--forge github|gitlab|forgejo] [--dry-run], or control put <project>|defaults, import, retire <project>, list or reconcile";

/** The command a JSON output names when the command could not run: with its second word where it has one. */
function envelopeCommand(cmd: string, args: string[]): string {
  if (cmd === "config") return args[0] === "identities" ? "config identities" : "config check";
  if (cmd === "forge") return "forge check";
  if (cmd === "guard") return args[0] === "install" ? "guard install" : "guard check";
  return cmd === "control" && args[0] ? `control ${args[0]}` : cmd;
}

/**
 * The older spellings terragucci reads, from chant's alias table: `relay`,
 * `reconcile`, `publish` and `control records …`. The entry for the defaults
 * was a command of terragucci's own, and is `control put defaults`. On
 * `config identities`, `--project` names a control repo's project and `--env`
 * one environment, so neither is read as the other.
 */
const OLDER_NAMES: readonly ProductNameAlias[] = [
  ...productAliases("terragucci", productWords()).filter((a) => !(a.command === "config identities" && a.old === "--project")),
  { id: "command.control put", kind: "command", old: "control records defaults", name: "control put defaults" },
  { id: "command.publish", kind: "command", old: "publish", name: "release publish" },
];

/** The commands `stage <name>` was before each had a name of its own. */
const STAGE_COMMANDS: Readonly<Record<string, string>> = { "tf-plan": "plan", "tf-apply": "apply", "tf-drift": "drift" };

/**
 * `stage tf-plan|tf-apply|tf-drift` as the command it is now, and the line
 * that says so. `stage tf-plan` always wrote the report, and `plan` writes one
 * when the line has a flag of the report's, so `--out` goes on it.
 */
function olderStage(typed: string[]): { argv: string[]; notices: string[] } {
  const at = typed[0] === "stage" ? typed.findIndex((a) => Object.hasOwn(STAGE_COMMANDS, a)) : -1;
  if (at < 0) return { argv: typed, notices: [] };
  const stage = typed[at]!;
  const now = STAGE_COMMANDS[stage]!;
  const rest = typed.slice(1).filter((_, i) => i !== at - 1);
  const report = now === "plan" && !rest.some((a) => a === "--out" || a.startsWith("--out="));
  return { argv: [now, ...rest, ...(report ? ["--out", REPORT_DIR] : [])], notices: [`'stage ${stage}' is now '${now}${now === "plan" ? " --out <dir>" : ""}'`] };
}

/** The tables `audit <table>` prints in terragucci's words, by chant's ledger table. Any other table of `query` passes as written. */
const AUDIT_TABLES: Readonly<Record<string, string>> = { approvals: "gates", ephemeral: "pr_envs" };

/** The query flags that take a value beside chant's own. */
const QUERY_VALUE_FLAGS = ["--config", "--bucket", "--bucket-endpoint", "--bucket-prefix"];

/** The binary terragucci.yml names, when it names one and can be read. */
async function configBinary(cwd: string): Promise<string | undefined> {
  try {
    const path = findConfig(cwd);
    return path ? resolveRepo(await loadConfig(path)).binary : undefined;
  } catch {
    return undefined;
  }
}

function str(flags: Record<string, string | true>, k: string): string | undefined {
  const v = flags[k];
  if (v === true) throw new ConfigError(`--${k} needs a value`);
  return v;
}

/** The validation stack's profiles a config needs: floci and one per forge it names. */
export function profilesFor(config: TerragucciConfig, repo?: string): string[] {
  const out = new Set<string>(["aws"]);
  const projects = config.projects
    ? Object.entries(config.projects).map(([key, s]) => ({ host: parseProjectKey(key).host, s: { ...config.defaults, ...s } }))
    : [{ host: undefined, s: config as ProjectSettings }];
  for (const { host, s } of projects) {
    const forge = s.forge ?? (host ? forgeFromHost(host) : repo ? detectForge(repo)?.value : undefined);
    if (forge) out.add(forge);
  }
  return [...out];
}

/** The commit a ref names in the checkout, or undefined. */
function gitRevParse(dir: string, ref: string): string | undefined {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** A usage or config error exits 1 under chant's table (chant#4553, ruling C). */
const USAGE_EXIT = CHANT_EXIT.failed;

/** One command line, run from the directory of the config it uses (./config-lookup.ts). */
export async function main(typed: string[]): Promise<number> {
  const older = olderStage(typed);
  const { argv, notices } = rewriteProductArgv(older.argv, OLDER_NAMES);
  for (const n of [...older.notices, ...notices]) console.error(`terragucci: ${n}`);
  const shell = process.cwd();
  let at;
  try {
    at = configDirectory(argv, shell);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    const { cmd, flags, args } = parse(argv);
    if (flags.json === true) console.log(JSON.stringify(envelope(envelopeCommand(cmd, args), USAGE_EXIT, null, e.message), null, 2));
    else console.error(`terragucci: ${e.message}`);
    return USAGE_EXIT;
  }
  if (!at) return run(argv);
  console.error(at.notice);
  process.chdir(at.dir);
  try {
    return await run(at.argv);
  } finally {
    process.chdir(shell);
  }
}

async function run(argv: string[]): Promise<number> {
  try {
    return await runLine(argv);
  } catch (e) {
    // chant's parser refuses a flag no command of chant's takes, on a line it reads whole.
    if (!(e instanceof Error && e.message.startsWith("Unknown flag: ") && ownedByChant(parse(argv)))) throw e;
    console.error(`terragucci: ${argv[0]} does not take ${e.message.split("\n", 1)[0]!.slice("Unknown flag: ".length)}`);
    return USAGE_EXIT;
  }
}

async function runLine(argv: string[]): Promise<number> {
  const { cmd, flags, args, repeated } = parse(argv);
  const cwd = process.cwd();
  const json = flags.json === true;
  const emit = (e: Envelope): number => {
    console.log(JSON.stringify(e, null, 2));
    return e.exit;
  };
  /** The config and the reports bucket `query` and `audit` read. */
  const readerOf = async (): Promise<{ config: TerragucciConfig; reports: Pick<QueryOptions, "reports"> }> => {
    const path = str(flags, "config") ?? findConfig(cwd);
    const bucket = str(flags, "bucket");
    const reports = bucket ? { reports: { bucket, ...(str(flags, "bucket-endpoint") ? { endpoint: str(flags, "bucket-endpoint") } : {}), ...(str(flags, "bucket-prefix") ? { prefix: str(flags, "bucket-prefix") } : {}) } } : {};
    return { config: path ? await loadConfig(resolve(path)) : {}, reports };
  };
  /** What a `query` line asks for, read by chant's parser; `audit <table>` takes the same line. */
  const queryOf = (line: readonly string[]): ProductQuery => {
    const q = parseProductQuery(line, { valueFlags: QUERY_VALUE_FLAGS });
    if ("error" in q) throw new ConfigError(q.error);
    const stray = q.rest.find((a) => a.startsWith("--") && a !== "--json" && !QUERY_VALUE_FLAGS.includes(a.split("=")[0]!));
    if (stray !== undefined) throw new ConfigError(`${cmd} does not take ${stray}`);
    return q;
  };
  /** One table's rows, filtered by `--where`, `--since` and `--at`, printed as text or the envelope. */
  const readRows = async ({ table, where, since, at }: Extract<ProductQuery, { form: "table" }>): Promise<number> => {
    const { config, reports } = await readerOf();
    const result = await readTable(config, table, { ...reports, cwd, ...(where.length ? { where } : {}), ...(since !== undefined ? { since } : {}), ...(at !== undefined ? { at } : {}) });
    if (json) return emit(envelope(cmd, 0, result));
    console.log(describeTable(result));
    return 0;
  };
  try {
    // `action --json` prints the action's own object (action.ts ActionJson), which behold and scripts read.
    // `run wave --json` is chant's own: it prints the wave's result, as `promote` and `rollback` print chant's plan and run.
    // `release` and `pipeline` are chant's too: the release cut compiles each environment as `<release.bin> release compile --json` (chant#5474).
    const chantJson = ["action", "run", "promote", "rollback", "release", "pipeline"];
    if (json && !ENVELOPE_COMMANDS.includes(cmd) && !chantJson.includes(cmd)) throw new ConfigError(`--json is not available on ${cmd || "help"}`);
    if (flags.help === true && !ownedByChant({ cmd, args })) {
      console.log(USAGE);
      return 0;
    }
    const unknown = unknownFlags({ cmd, args, flags });
    if (unknown !== undefined) throw new ConfigError(unknown);
    switch (cmd) {
      case "init": {
        const forge = str(flags, "forge");
        const binary = str(flags, "binary");
        if (forge && !FORGES.includes(forge as ForgeName)) throw new ConfigError(`--forge must be one of ${FORGES.join(", ")}`);
        if (binary && !BINARIES.includes(binary as Binary)) throw new ConfigError(`--binary must be one of ${BINARIES.join(", ")}`);
        const approval = approvalFlag(str(flags, "approval"));
        const gate = gateFlag(str(flags, "gate"));
        const signer = str(flags, "signer");
        const result = await init(cwd, { forge: forge as ForgeName, binary: binary as Binary, ...(gate ? { gate } : {}), ...(approval ? { approval } : {}), ...(signer ? { signer } : {}), ...(flags["no-bucket-check"] === true ? { bucketCheck: false } : {}), force: flags.force === true, dryRun: flags["dry-run"] === true, announce: (lines) => printMoved(lines) });
        if (json) return emit(envelope("init", 0, initJson(cwd, result, flags["dry-run"] === true)));
        console.log(describeInit(cwd, result, flags["dry-run"] === true));
        if (flags["dry-run"] === true) console.log("dry run: nothing was written");
        return 0;
      }
      case "import": {
        const [source, file, extra] = args;
        if (PLATFORM_SOURCES.includes(source as PlatformSource)) {
          if (file !== undefined) throw new ConfigError(`import ${source} reads the platform's API, not a file: give --hostname${source === "scalr" ? "" : " and --organization"}`);
          const forge = str(flags, "forge");
          if (forge && !FORGES.includes(forge as ForgeName)) throw new ConfigError(`--forge must be one of ${FORGES.join(", ")}`);
          const hostname = str(flags, "hostname") ?? (source === "hcp" ? "app.terraform.io" : undefined);
          if (!hostname || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d+)?$/i.test(hostname)) throw new ConfigError(`import ${source} needs --hostname, the host name of ${source === "scalr" ? "the Scalr account, such as acme.scalr.io" : "the OTF server"}`);
          const org = str(flags, "organization");
          if (source !== "scalr" && !org) throw new ConfigError(`import ${source} needs --organization, the organization whose workspaces it reads`);
          if (source === "scalr" && org) throw new ConfigError("import scalr reads the account the host names; --environment narrows it to one environment");
          const environment = str(flags, "environment");
          if (source !== "scalr" && environment) throw new ConfigError(`--environment is Scalr's; import ${source} reads one --organization`);
          const repoFlag = str(flags, "repo");
          if (repoFlag !== undefined && !/^[^/\s]+(\/[^/\s]+)+$/.test(repoFlag)) throw new ConfigError("--repo must be the repo as the VCS connection names it, owner/name");
          const result = await importWorkspaces(cwd, () => (source === "scalr" ? readScalr(hostname, environment, process.env) : readTfe(source as "hcp" | "otf", hostname, org!, process.env)), {
            ...(repoFlag ? { repo: repoFlag } : {}),
            ...(forge ? { forge: forge as ForgeName } : {}),
            force: flags.force === true,
            dryRun: flags["dry-run"] === true,
          });
          console.log(describeWorkspaceImport(result));
          return 0;
        }
        if (!IMPORT_SOURCES.includes(source as ImportSource)) throw new ConfigError(`import reads ${IMPORT_SOURCES.join(", ")}: \`terragucci import atlantis [atlantis.yaml]\`, \`terragucci import digger [digger.yml]\`, \`terragucci import terragrunt-scale [.gruntwork]\`, \`terragucci import spacelift [.spacelift/config.yml]\` or \`terragucci import env0 [env0-discovery.yml]\``);
        if (extra !== undefined) throw new ConfigError("import reads one file");
        const forge = str(flags, "forge");
        if (forge && !FORGES.includes(forge as ForgeName)) throw new ConfigError(`--forge must be one of ${FORGES.join(", ")}`);
        const when = str(flags, "apply-when");
        const timings = APPLY_WHEN.filter((w) => w !== "release");
        if (when && !timings.includes(when as (typeof timings)[number])) throw new ConfigError(`--apply-when must be one of ${timings.join(", ")}`);
        const result = importConfig(cwd, source as ImportSource, {
          ...(file ? { file } : {}),
          ...(forge ? { forge: forge as ForgeName } : {}),
          ...(when ? { applyWhen: when as ApplyWhen } : {}),
          force: flags.force === true,
          dryRun: flags["dry-run"] === true,
        });
        console.log(describeImport(result));
        return 0;
      }
      case "generate": {
        // Each root's backend, provider and version files from terragucci.yml's generate key; --check is tf-check's step.
        const path = str(flags, "config") ?? findConfig(cwd);
        const settings = resolveRepo(path ? await loadConfig(resolve(path)) : {});
        if (flags.check === true) {
          const result = checkGenerated(cwd, settings);
          emitCheck(cwd, result);
          return result.ok ? 0 : 1;
        }
        const plan = planGenerate(cwd, settings);
        if (plan.foreign.length) throw new ConfigError(plan.foreign.join("; "));
        const dryRun = flags["dry-run"] === true;
        if (!dryRun) writePlannedFiles(plan.files);
        console.log(describeGenerate(cwd, plan, dryRun));
        return 0;
      }
      case "estate": {
        const path = str(flags, "config") ?? findConfig(cwd);
        const hours = str(flags, "link-hours");
        const linkSeconds = hours === undefined ? undefined : Math.round(Number(hours) * 3600);
        if (hours !== undefined && !(Number(hours) > 0)) throw new ConfigError(`--link-hours is ${JSON.stringify(hours)}; use a number of hours, up to 168`);
        const bucket = str(flags, "bucket");
        const result = await estate(cwd, (await controlConfig(cwd, str(flags, "config"))) ?? {}, {
          ...(str(flags, "out") ? { out: str(flags, "out") } : {}),
          ...(linkSeconds !== undefined ? { linkSeconds } : {}),
          releases: registrySources(),
          ...(bucket ? { reports: { bucket, ...(str(flags, "bucket-endpoint") ? { endpoint: str(flags, "bucket-endpoint") } : {}), ...(str(flags, "bucket-prefix") ? { prefix: str(flags, "bucket-prefix") } : {}) } } : {}),
        });
        console.log(describeEstate(result, cwd));
        return result.unreadable.length ? 1 : 0;
      }
      case "audit": {
        // chant's alias table has read an older line that writes as `audit record`, so `audit` here prints: a table, or the stored record.
        if (args[0] !== "record") {
          const q = queryOf(args[0] === undefined ? ["audit", ...argv.slice(1)] : argv.slice(1));
          if (q.form === "sql") throw new ConfigError('audit prints a table; a statement goes to query --sql "<sql>"');
          return await readRows({ ...q, table: AUDIT_TABLES[q.table] ?? q.table });
        }
        if (args.length > 1) throw new ConfigError("audit record takes no arguments: audit record [--check] [--out <dir>]");
        if (json) throw new ConfigError("--json is not available on audit record; query audit --json reads the stored record");
        const hours = str(flags, "link-hours");
        const linkSeconds = hours === undefined ? undefined : Math.round(Number(hours) * 3600);
        if (hours !== undefined && !(Number(hours) > 0)) throw new ConfigError(`--link-hours is ${JSON.stringify(hours)}; use a number of hours, up to 168`);
        const bucket = str(flags, "bucket");
        const check = flags.check === true;
        const result = await audit(cwd, (await controlConfig(cwd, str(flags, "config"))) ?? {}, {
          ...(check ? { check } : {}),
          ...(str(flags, "out") ? { out: str(flags, "out") } : {}),
          ...(linkSeconds !== undefined ? { linkSeconds } : {}),
          ...(bucket ? { reports: { bucket, ...(str(flags, "bucket-endpoint") ? { endpoint: str(flags, "bucket-endpoint") } : {}), ...(str(flags, "bucket-prefix") ? { prefix: str(flags, "bucket-prefix") } : {}) } } : {}),
        });
        console.log(describeAudit(result, cwd, check));
        return result.unreadable.length || (check && result.added.length) ? 1 : 0;
      }
      case "apply": {
        if (args.length > 0) throw new ConfigError("apply takes no arguments: terragucci apply --wave <n> --layers <a,b;c>");
        const layers = str(flags, "layers");
        if (!layers || !str(flags, "wave")) throw new ConfigError("apply needs --wave <n> and --layers <a,b;c>");
        return await applyWave(cwd, {
          wave: Number(str(flags, "wave")),
          layers: parseLayers(layers),
          canary: (str(flags, "canary") ?? "").split(",").filter(Boolean),
          binary: str(flags, "binary") ?? "tofu",
          gate: (str(flags, "gate") ?? "on-destructive") as GateName,
          ...(str(flags, "approval") ? { approval: approvalFlag(str(flags, "approval")) } : {}),
          ...(str(flags, "config") ? { config: str(flags, "config") } : {}),
          ...(str(flags, "parallelism") ? { parallelism: parallelismFlag(str(flags, "parallelism")!) } : {}),
          ...(flags.terragrunt === true ? { terragrunt: true } : {}),
          ...(flags.rest === true ? { rest: true } : {}),
          ...(str(flags, "base") ? { base: str(flags, "base") } : {}),
          ...(str(flags, "shares") ? { shares: wholeFlag("shares", str(flags, "shares")!) } : {}),
          ...(str(flags, "share") ? { share: wholeFlag("share", str(flags, "share")!) } : {}),
          ...(str(flags, "decided") ? { decided: str(flags, "decided") } : {}),
          ...(str(flags, "branches") ? { branches: parseBranches(str(flags, "branches")!) } : {}),
          ...(str(flags, "branch") ? { branch: str(flags, "branch") } : {}),
          ...(str(flags, "groups") ? { groups: parseGroups(str(flags, "groups")!) } : {}),
          ...(str(flags, "group") ? { group: str(flags, "group") } : {}),
          ...(str(flags, "on-held") ? { onHeld: onHeldFlag(str(flags, "on-held")!) } : {}),
          ...(flags["stand-down"] === true ? { standDown: true } : {}),
          ...(str(flags, "after") ? { after: str(flags, "after") } : {}),
        });
      }
      case "plan":
      case "drift": {
        if (args.length > 0) throw new ConfigError(`${cmd} takes no arguments: --root <glob> narrows it to the roots a glob matches`);
        // A plan with none of the report's flags prints each root's counts and writes nothing.
        if (cmd === "plan" && Object.keys(flags).every((k) => ["root", "project", "config", "json"].includes(k))) {
          const results = await plan(cwd, { root: str(flags, "root"), project: str(flags, "project"), config: str(flags, "config") }, json ? () => {} : console.log);
          const code = results.every((r) => r.ok) ? 0 : 1;
          return json ? emit(envelope("plan", code, { roots: results })) : code;
        }
        const stage = cmd === "plan" ? "tf-plan" : "tf-drift";
        const result = await runStage(stage, cwd, {
          root: str(flags, "root"), project: str(flags, "project"), config: str(flags, "config"),
          out: str(flags, "out"), reportUrl: str(flags, "report-url"),
          ...(str(flags, "layers") ? { layers: parseLayers(str(flags, "layers")!) } : {}),
          ...(str(flags, "binary") ? { binary: str(flags, "binary") } : {}),
          ...(str(flags, "forge") ? { forge: str(flags, "forge") as ForgeName } : {}),
          ...(str(flags, "canary") ? { canary: str(flags, "canary")!.split(",").filter(Boolean) } : {}),
          ...(flags.terragrunt === true ? { terragrunt: true } : {}),
          ...(flags["no-cost"] === true ? { noCost: true } : {}),
          ...(str(flags, "base") ? { base: str(flags, "base") } : {}),
          ...(str(flags, "parallelism") ? { parallelism: parallelismFlag(str(flags, "parallelism")!) } : {}),
          ...(str(flags, "bucket")
            ? { reports: { bucket: str(flags, "bucket")!, ...(str(flags, "bucket-endpoint") ? { endpoint: str(flags, "bucket-endpoint") } : {}), ...(str(flags, "bucket-prefix") ? { prefix: str(flags, "bucket-prefix") } : {}), ...(str(flags, "bucket-url") ? { url: str(flags, "bucket-url") } : {}) } }
            : {}),
        }, json ? () => {} : console.error);
        // Drift found is chant's `drift` code; a root that could not be read is a failure whatever the rest found.
        let code: number = result.failed ? CHANT_EXIT.failed : result.drifted.length > 0 ? productDefault<number>("exit.drift", "terragucci")! : CHANT_EXIT.done;
        // A pull request's plan proves each state migration it carries, read only (./migrate.ts).
        if (cmd === "plan") {
          const migrations = await runMigrations(cwd, { binary: str(flags, "binary") ?? result.report.run.binary ?? "tofu", planOnly: true, log: json ? console.error : console.log });
          if (migrations.code !== 0) code = 1;
        }
        const files = { html: `${result.dir}/report.html`, json: `${result.dir}/report.json`, note: `${result.dir}/note.md` };
        if (json) return emit(envelope(cmd, code, { stage, change_set: result.report.change_set, files, uploaded: result.uploaded ?? null, ...(result.issue ? { issue: result.issue } : {}) }));
        console.log(renderText(result.report));
        console.log(`report: ${relative(cwd, files.html) || files.html}`);
        if (result.uploaded) console.log(`copied to the bucket under ${result.uploaded.prefix}; index rewritten at ${result.uploaded.indexes.join(" and ")}`);
        if (result.report.run.report_url) console.log(`served at ${result.report.run.report_url}`);
        if (result.report.run.trace_id) console.log(`trace: ${result.report.run.trace_url ?? result.report.run.trace_id}`);
        return code;
      }
      case "check": {
        // tf-check's last step (chant issue 4914): chant's check stage, `ci.hooks.check` read at base, in terragucci's words.
        const rest = argv.slice(argv.indexOf("check") + 1);
        const base = rest.some((a) => a === "--base" || a.startsWith("--base=")) ? [] : ["--base", ciBaseRef(process.env, { base: process.env.TG_BASE, defaultBranch: process.env.TG_BRANCH }) ?? "HEAD"];
        return runChantInProcess(["ci", "check", ...rest, ...base], TERRAGUCCI_WORDS);
      }
      case "stage":
        throw new ConfigError("stage was the older spelling of three commands: terragucci plan, terragucci apply and terragucci drift");
      case "check-root": {
        // tf-check's per-root step: validate's diagnostics, and choudoufu's live-check for a choudoufu root.
        const dir = args[0];
        if (!dir) throw new ConfigError("usage: terragucci check-root <dir> [--binary <b>] [--config <file>] [--base <ref>]");
        const path = str(flags, "config") ?? findConfig(cwd);
        const settings = resolveRepo(path ? await loadConfig(resolve(path)) : {});
        const pins = await pinChecker(cwd, settings.modules, ciBaseRef(process.env, { base: str(flags, "base") ?? process.env.TG_BASE, defaultBranch: process.env.TG_BRANCH }), path ? { config: resolve(path) } : {});
        const result = await checkRoot(str(flags, "binary") ?? "tofu", dir, cwd, { ...(pins ? { pins } : {}), tips: settings.tips });
        emitCheck(cwd, result);
        return result.ok ? 0 : 1;
      }
      case "check-sources": {
        // tf-check's step before each root's init, when `sources:` is set: the root's module and provider sources against the list at base.
        // --units: a Terragrunt repo's check job, before its validate fetches anything: every unit's terraform source and what it reads.
        const units = flags.units === true;
        const dir = args[0];
        if (units === Boolean(dir)) throw new ConfigError("usage: terragucci check-sources <dir>|--units [--config <file>] [--base <ref>]");
        const path = str(flags, "config") ?? findConfig(cwd);
        const settings = resolveRepo(path ? await loadConfig(resolve(path)) : {});
        const check = await sourceChecker(cwd, settings.sources, ciBaseRef(process.env, { base: str(flags, "base") ?? process.env.TG_BASE, defaultBranch: process.env.TG_BRANCH }), path ? { config: resolve(path) } : {}, { afterInit: false });
        if (!check) return 0;
        const dirs = units ? walkUnits(cwd, settings.terragrunt?.exclude).map((u) => u.path) : [dir!];
        const results = [];
        for (const d of dirs) results.push(checkSourcesResult(d, await check.before(d)));
        const result = { ok: results.every((r) => r.ok), log: results.flatMap((r) => r.log), report: results.flatMap((r) => r.report) };
        emitCheck(cwd, result);
        return result.ok ? 0 : 1;
      }
      case "check-job": {
        // The first lines of an environment's apply job: stop it unless it runs where the environment's apply is set to run.
        const forge = str(flags, "forge");
        const environment = str(flags, "environment");
        const branches = flags.branches === undefined ? undefined : str(flags, "branches");
        if (!forge || !FORGES.includes(forge as ForgeName) || !environment || branches === undefined) {
          throw new ConfigError("usage: terragucci check-job --forge github|gitlab|forgejo --environment <name> --branches <b>[,<b>...] [--forge-environment <name>] [--runner-tags <t>[,<t>...]] [--self-hosted]");
        }
        const list = (v: string | undefined): string[] => (v ?? "").split(",").map((x) => x.trim()).filter((x) => x !== "");
        const expect: JobExpectation = {
          forge: forge as ForgeName,
          environment,
          branches: list(branches),
          ...(str(flags, "forge-environment") ? { forgeEnvironment: str(flags, "forge-environment") } : {}),
          ...(str(flags, "runner-tags") ? { runnerTags: list(str(flags, "runner-tags")) } : {}),
          ...(flags["self-hosted"] === true ? { selfHosted: true } : {}),
        };
        // chant core's apply-job guard (chant#4624).
        const told = await runCheckJob(expect);
        for (const l of told.out) console.log(l);
        for (const l of told.err) console.error(l);
        // A refusal exits 9 (`misplaced`, chant#4624).
        return told.ok ? 0 : CHANT_EXIT.misplaced;
      }
      case "check-runner": {
        // runner.apply.require: ephemeral: an apply job's first line stops it on a runner that was not started for it.
        if (args.length > 0) throw new ConfigError("usage: terragucci check-runner");
        const told = checkRunner();
        for (const l of told.lines) (told.ok ? console.log : console.error)(l);
        return told.ok ? 0 : CHANT_EXIT.misplaced;
      }
      case "check-pins": {
        // tf-check's pin step in a Terragrunt repo: each unit's terraform source, as check-root checks a root's module calls.
        const path = str(flags, "config") ?? findConfig(cwd);
        const settings = resolveRepo(path ? await loadConfig(resolve(path)) : {});
        const pins = await pinChecker(cwd, settings.modules, ciBaseRef(process.env, { base: str(flags, "base") ?? process.env.TG_BASE, defaultBranch: process.env.TG_BRANCH }), path ? { config: resolve(path) } : {});
        if (!pins) return 0;
        const result = await checkUnitPins(walkUnits(cwd, settings.terragrunt?.exclude).map((u) => u.path), pins);
        emitCheck(cwd, result);
        return result.ok ? 0 : 1;
      }
      case "check-mirror": {
        // tf-check's first step when image.mirror is set: the prepared image's provider mirror against every lock file.
        const path = str(flags, "config") ?? findConfig(cwd);
        const settings = resolveRepo(path ? await loadConfig(resolve(path)) : {});
        const mirror = imageMirror(settings.image);
        if (!mirror) return 0;
        const result = checkMirror(cwd, mirror, str(flags, "platform") ? { platform: str(flags, "platform") } : {});
        emitCheck(cwd, result);
        return result.ok ? 0 : 1;
      }
      case "image": {
        // The files for a prepared image the customer builds FROM terragucci's, in their own CI and registry.
        if (args[0] !== "recipe") throw new ConfigError("usage: terragucci image recipe [--out <dir>] [--from <image>] [--binary <b>] [--platform <os/arch>[,...]] [--config <file>]");
        const path = str(flags, "config") ?? findConfig(cwd);
        const settings = resolveRepo(path ? await loadConfig(resolve(path)) : {});
        const binary = str(flags, "binary") ?? settings.binary ?? "tofu";
        if (!BINARIES.includes(binary as Binary)) throw new ConfigError(`--binary must be one of ${BINARIES.join(", ")}`);
        const out = str(flags, "out") ?? "image";
        let recipe;
        try {
          recipe = planRecipe(cwd, {
            binary: binary as Binary,
            terragrunt: settings.terragrunt !== undefined || existsSync(resolve(cwd, "root.hcl")) || existsSync(resolve(cwd, "terragrunt.hcl")),
            base: imageBase(settings.image),
            ...(str(flags, "from") ? { from: str(flags, "from") } : {}),
            ...(str(flags, "platform") ? { platforms: str(flags, "platform")!.split(",").map((p) => p.trim()).filter(Boolean) } : {}),
            ...(imageMirror(settings.image) ? { mirror: imageMirror(settings.image) } : {}),
          });
        } catch (e) {
          throw new ConfigError((e as Error).message);
        }
        const dir = resolve(cwd, out);
        writePlannedFiles(recipe.files.map((f) => planFile(resolve(dir, f.path), f.content, f.mode ? { mode: f.mode } : {})));
        console.log(describeRecipe(recipe, relative(cwd, dir) || "."));
        return 0;
      }
      case "registry": {
        // The edge function in front of a bucket-hosted module registry (./publish/edge.ts); the user deploys it.
        if (args[0] !== "edge") throw new ConfigError("usage: terragucci registry edge [--out <dir>] [--origin <url>] [--config <file>]");
        const path = str(flags, "config") ?? findConfig(cwd);
        const settings = resolveRepo(path ? await loadConfig(resolve(path)) : {});
        const reg = settings.modules?.registry;
        if (!reg) throw new ConfigError("registry edge writes the function for modules.registry, which is not set");
        const plan = planEdge(reg, { ...(str(flags, "origin") ? { origin: str(flags, "origin") } : {}) });
        const out = str(flags, "out") ?? "registry-edge";
        const dir = resolve(cwd, out);
        // The bundles are bytes and the configs text; chant's planned files carry both.
        writePlannedFiles(plan.files.map((f) => planFile(resolve(dir, f.path), f.content)));
        console.log(describeEdge(plan, relative(cwd, dir) || "."));
        return 0;
      }
      case "check-policy": {
        // tf-check's policy step: the policy's own tests, when `policy:` is set.
        const result = await checkPolicyTests(cwd, { ...(str(flags, "config") ? { config: str(flags, "config") } : {}), ...(str(flags, "base") ? { base: str(flags, "base") } : {}) });
        emitCheck(cwd, result);
        return result.ok ? 0 : 1;
      }
      case "atmos": {
        // An Atmos repo's synth: every job writes the instances before it reads them.
        if (args[0] !== "write") throw new ConfigError("usage: terragucci atmos write");
        for (const line of await atmosWrite(cwd)) console.log(line);
        return 0;
      }
      case "terramate": {
        // A Terramate repo's prepare (../shape.ts): every job checks the generated code and writes each stack's edges.
        if (args[0] !== "generate") throw new ConfigError("usage: terragucci terramate generate");
        for (const line of await terramateWrite(cwd)) console.log(line);
        return 0;
      }
      case "auth-provider": {
        // Terragrunt runs this in each unit's directory and reads the credentials it prints.
        console.log(JSON.stringify(authProviderOutput(cwd, process.env)));
        return 0;
      }
      case "binary": {
        // tf-check's per-root step, when roots pin their own version: the binary the root runs, installed when the job's is not it.
        const root = args[0];
        if (!root) throw new ConfigError("usage: terragucci binary <root> [--binary <b>] [--config <file>]");
        const path = str(flags, "config") ?? findConfig(cwd);
        const settings = resolveRepo(path ? await loadConfig(resolve(path)) : {});
        const binaries = new RootBinaries(cwd, str(flags, "binary") ?? settings.binary ?? "tofu", settings.version);
        const b = await binaries.resolve(root);
        console.error(`${root}: ${describeBinary(b)}`);
        console.log(b.path);
        return 0;
      }
      case "install": {
        const [tool, version] = args;
        if (!tool || !version || !["tofu", "terraform", "terragrunt", "choudoufu", "infracost", "cosign", "atmos", "terramate"].includes(tool)) {
          throw new ConfigError("usage: terragucci install tofu|terraform|terragrunt|choudoufu|infracost|cosign|atmos|terramate <version>");
        }
        assertLinux();
        console.log(await install(tool as Tool, version));
        return 0;
      }
      case "modules": {
        // The release catalog publish writes beside the registry (./publish/catalog.ts), read as a consumer reads it.
        const [sub = "list", name] = args;
        if (sub === "consumers") {
          // This project's consumers.json (./publish/consumers.ts), which a publisher joins across the control repo (chant#4600).
          const path = str(flags, "config") ?? findConfig(cwd);
          const settings = resolveRepo(path ? await loadConfig(resolve(path)) : {});
          const moduleDirs = settings.modules?.path ? findModules(cwd, settings.modules.path).map((m) => m.rel) : [];
          const doc = await projectConsumersDocument(cwd, { ...(settings.roots ? { roots: settings.roots } : {}), skip: moduleDirs });
          if (!doc && flags.check === true) {
            // The check job runs it in every repo with control: on a chant without the scan there is nothing to hold the file to.
            console.log(`${PROJECT_CONSUMERS} is not checked: the installed chant has no consumer scan`);
            return 0;
          }
          if (!doc) throw new ConfigError("terragucci modules consumers writes chant's consumers document (chant#4600) from the terraform lexicon's scan (chant#4599), which the installed chant does not carry; it needs a chant release that does");
          const file = join(cwd, PROJECT_CONSUMERS);
          const held = existsSync(file) ? readFileSync(file, "utf-8") : undefined;
          if (flags.check === true) {
            if (held === doc.text) {
              console.log(`${PROJECT_CONSUMERS} matches the roots' module pins`);
              return 0;
            }
            console.log(`${PROJECT_CONSUMERS} ${held === undefined ? "is not written" : "differs from the roots' module pins"}; run terragucci modules consumers and commit it`);
            return 1;
          }
          if (held !== doc.text) writeFileSync(file, doc.text);
          console.log(`${PROJECT_CONSUMERS}: ${doc.consumers.length} module version${doc.consumers.length === 1 ? "" : "s"} pinned${held === doc.text ? ", unchanged" : ""}`);
          return 0;
        }
        if (sub === "adopt") {
          // A local module moved to the source it is published at, caller by caller, as a rollout (./modules-adopt.ts).
          const { dir, options } = adoptArgs(args.slice(1), flags);
          const result = await adoptModule(cwd, dir, options);
          const code = adoptExit(result);
          if (json) return emit(envelope("modules", code, result));
          console.log(describeAdopt(result));
          return code;
        }
        if (sub in STATUS_WORDS) {
          // A status record on the ledger (./publish/status.ts); anyone who can publish may set one.
          const [, module, version] = args;
          if (!module || !version) throw new ConfigError(`usage: terragucci modules ${sub} <module> <version> ${sub === "restore" ? "[--reason <text>]" : "--reason <text>"} [--use <version>] [--config <file>]`);
          const path = str(flags, "config") ?? findConfig(cwd);
          const settings = resolveRepo(path ? await loadConfig(resolve(path)) : {});
          const result = await setReleaseStatus(cwd, settings, { word: sub as StatusWord, module, version, ...(str(flags, "reason") ? { reason: str(flags, "reason") } : {}), ...(str(flags, "use") ? { use: str(flags, "use") } : {}) });
          console.log(describeStatus(result));
          return 0;
        }
        if (!["list", "show"].includes(sub) || (sub === "show" && !name)) throw new ConfigError("usage: terragucci modules [list | show <module> | adopt <dir> | deprecate|yank|restore <module> <version>] [--registry <url>] [--json] [--config <file>]");
        const registry = str(flags, "registry");
        const path = str(flags, "config") ?? findConfig(cwd);
        const settings = registry ? undefined : resolveRepo(path ? await loadConfig(resolve(path)) : {}).modules?.registry;
        const catalog = await readCatalog({ ...(registry ? { registry } : {}), ...(settings ? { settings } : {}), repo: cwd });
        if (sub === "list") {
          if (json) return emit(envelope("modules", 0, catalog));
          console.log(describeCatalog(catalog));
          return 0;
        }
        const component = findComponent(catalog, name!);
        if (!component) throw new ConfigError(`the catalog lists no module ${name}; terragucci modules list names them`);
        if (json) return emit(envelope("modules", 0, component));
        console.log(describeComponent(component));
        return 0;
      }
      case "templates": {
        // The templates in the release catalog (./templates.ts): read only, and on any chant.
        const [sub = "list", name] = args;
        if (!["list", "show", "apps"].includes(sub) || (sub === "show" && !name) || (sub === "apps" && name)) throw new ConfigError("usage: terragucci templates [list | show <template> | apps [--template <t>] [--ref <ref>]] [--registry <url>] [--json] [--config <file>]");
        const path = str(flags, "config") ?? findConfig(cwd);
        const settings = resolveRepo(path ? await loadConfig(resolve(path)) : {});
        const registry = str(flags, "registry");
        if (sub === "apps") {
          // The apps' roots (./template-apps.ts): the checkout's, or one commit's with --ref. The catalog names templates and actions when it can be read.
          const ref = str(flags, "ref");
          let tree = checkoutFiles(cwd);
          if (ref) {
            const commit = gitRevParse(cwd, ref);
            if (!commit) throw new ConfigError(`--ref ${ref} names no commit in this repository`);
            tree = commitFiles(cwd, commit);
          }
          let catalog;
          try {
            catalog = await readTemplatesCatalog(cwd, settings, registry ? { registry } : {});
          } catch (e) {
            console.error(`terragucci: the release catalog could not be read (${(e as Error).message.split("\n", 1)[0]}), so templates are named by source and no actions are listed`);
          }
          const filter = str(flags, "template");
          const t = templatesSettings(settings);
          const rows = await listApps(tree, t.apps, catalog, t.require, filter);
          if (json) return emit(envelope("templates", 0, rows));
          console.log(describeApps(rows));
          return 0;
        }
        const rows = listTemplates(await readTemplatesCatalog(cwd, settings, registry ? { registry } : {}), templatesSettings(settings).require);
        if (sub === "list") {
          if (json) return emit(envelope("templates", 0, rows));
          console.log(describeTemplates(rows));
          return 0;
        }
        const row = findTemplate(rows, name!);
        if (!row) throw new ConfigError(`the catalog lists no template ${name} with a version a request may name; terragucci templates list names them`);
        if (json) return emit(envelope("templates", 0, row));
        console.log(describeTemplate(row));
        return 0;
      }
      case "request": {
        // An app's root from a template, as a pull request (./templates.ts); a refusal exits 1 and pushes nothing.
        const [template] = args;
        const name = str(flags, "name");
        if (!template || !name || args.length > 1) throw new ConfigError("usage: terragucci request <template> --name <app> [--app <app>] [--version <v>] [--input <k>=<v>]... [--inputs-file <f.json>] [--via form|mcp|cli] [--requested-by <who>] [--claimed-by <who>] [--dry-run] [--json] [--config <file>]");
        const app = str(flags, "app");
        if (flags.app === true || app === "") throw new ConfigError("--app needs the name of the app the add-on goes into");
        const claimedBy = str(flags, "claimed-by");
        const via = (str(flags, "via") ?? "cli") as RequestVia;
        if (!(REQUEST_VIA as readonly string[]).includes(via)) throw new ConfigError(`--via must be one of ${REQUEST_VIA.join(", ")}`);
        const rawInputs: Record<string, string> = {};
        for (const kv of repeated.input ?? []) {
          const eq = kv.indexOf("=");
          if (eq < 1) throw new ConfigError(`--input ${JSON.stringify(kv)} is not <name>=<value>`);
          rawInputs[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
        if (flags.input === true) throw new ConfigError("--input needs <name>=<value>");
        let inputs: Record<string, unknown> | undefined;
        const file = str(flags, "inputs-file");
        if (file) {
          let v: unknown;
          try {
            v = JSON.parse(readFileSync(file === "-" ? 0 : resolve(cwd, file), "utf-8"));
          } catch (e) {
            throw new ConfigError(`--inputs-file ${file} is not JSON (${(e as Error).message})`);
          }
          if (!v || typeof v !== "object" || Array.isArray(v)) throw new ConfigError(`--inputs-file ${file} must hold one JSON object, the inputs by name`);
          inputs = v as Record<string, unknown>;
        }
        const path = str(flags, "config") ?? findConfig(cwd);
        const settings = resolveRepo(path ? await loadConfig(resolve(path)) : {});
        const requestedBy = str(flags, "requested-by") || actorOf({ triggering: true, repo: cwd, gitKeys: ["user.email", "user.name"] });
        const version = str(flags, "version");
        const registry = str(flags, "registry");
        const r = await requestApp({ cwd, settings, template, name, ...(app ? { app } : {}), ...(claimedBy ? { claimedBy } : {}), ...(version ? { version } : {}), ...(inputs ? { inputs } : {}), rawInputs, via, requestedBy, dryRun: flags["dry-run"] === true, ...(registry ? { registry } : {}) });
        if (!r.ok) {
          if (json) return emit(envelope("request", 1, { code: r.code, refusals: r.refusals }, r.refusals.map((x) => x.reason).join("; ")));
          for (const x of r.refusals) console.error(`terragucci: refused (${x.code}): ${x.reason}`);
          return 1;
        }
        if (r.dryRun) {
          if (json) return emit(envelope("request", 0, { branch: r.branch, files: r.files }));
          console.log([`would open a pull request from ${r.branch} adding:`, ...r.files.map((f) => `  ${f}`), "(dry run, nothing pushed)"].join("\n"));
          return 0;
        }
        const out = { branch: r.branch, files: r.files, title: r.title, pull_request: r.pull_request, url: r.url, existing: r.existing };
        if (json) return emit(envelope("request", 0, out));
        console.log(`${r.existing ? "already open" : "opened"}: ${r.title}${r.url ? ` ${r.url}` : ` (#${r.pull_request})`}`);
        return 0;
      }
      case "verify-release": {
        const [module, version] = args;
        if (!module || !version) throw new ConfigError("usage: terragucci verify-release <module> <version> [--config <file>]");
        const path = str(flags, "config") ?? findConfig(cwd);
        const checks = await verifyPublished(cwd, resolveRepo(path ? await loadConfig(resolve(path)) : {}), module, version);
        console.log(describeChecks(checks));
        return checks.every((c) => c.verified) ? 0 : 1;
      }
      case "respond": {
        const event = args[0] ?? "";
        const path = str(flags, "config") ?? findConfig(cwd);
        // With a module named, the response is that rollout's next step; with none, respond() continues every rollout in flight.
        if (event === "rollout" && (args.length > 1 || flags.provider !== undefined)) {
          const config = path ? await loadConfig(resolve(path)) : {};
          if (responseTo(config.projects ? resolveRepo(config.defaults ?? {}) : resolveRepo(config), "rollout") !== "off") return main(["rollout", ...argv.slice(argv.indexOf("rollout") + 1)]);
        }
        const s = (k: string) => str(flags, k);
        const log = s("log");
        const result = await respond(event, cwd, {
          ...Object.fromEntries(["config", "project", "base", "out", "report", "approved", "current", "root", "binary", "branch", "module", "version", "title", "description", "since", "attributions"].map((k) => [k, s(k)])),
          mode: (s("mode") ?? "dry-run") as "dry-run",
          ...(s("wave") ? { wave: Number(s("wave")) } : {}),
          ...(log ? { log: readFileSync(log === "-" ? 0 : resolve(cwd, log), "utf-8") } : {}),
          ...(s("platform") ? { platforms: s("platform")!.split(",") } : {}),
          imports: argv.flatMap((a, i) => (a === "--import" ? [argv[i + 1] ?? ""] : a.startsWith("--import=") ? [a.slice(9)] : [])).map(parseImport),
        });
        if (json) return emit(envelope("respond", result.exit ?? 0, result));
        console.log(result.text);
        return result.exit ?? 0;
      }
      case "comment": {
        const layers = str(flags, "layers");
        const out = str(flags, "out");
        const forge = str(flags, "forge") ?? "github";
        const agent = str(flags, "agent") ?? "off";
        const policyDir = str(flags, "policy-dir") ?? "policy";
        if (!["off", "on", "chant", "run", "push"].includes(agent)) throw new ConfigError("comment's --agent is off, on, chant, run or push");
        // GitLab's agent pipeline: the agent job reads the ask, and agent-push lands the change (gitlab-agent.ts).
        if (forge === "gitlab" && agent === "run" && flags.poll !== true) {
          const out = str(flags, "out");
          const prompt = str(flags, "prompt");
          if (!out || !prompt) throw new ConfigError("comment --forge gitlab --agent run needs --out <file> and --prompt <file>");
          const decision = await readGitLabAgentAsk(jobReads("gitlab", process.env, fetch), process.env);
          writeDecision(resolve(cwd, out), decision);
          if (decision.go && decision.ask) writePrompt(resolve(cwd, prompt), { ask: decision.ask, pr: decision.pr!, head: decision.head!, user: decision.user!, policyDir, what: `merge request !${decision.pr}` });
          if (decision.fail) {
            console.error(`terragucci comment: failed, no agent: ${decision.reason}`);
            return 1;
          }
          console.log(`terragucci comment: ${decision.go ? "" : "no agent: "}${decision.reason}`);
          return 0;
        }
        if (forge === "gitlab" && agent === "push" && flags.poll !== true) {
          const change = str(flags, "change");
          if (!change) throw new ConfigError("comment --agent push needs --change <dir>");
          const pushed = await pushGitLabAgentChange({ change: resolve(cwd, change), policyDir });
          await recordPushOutcome({ feature: "agent.comment", cwd, change: resolve(cwd, change), forge: "gitlab", env: process.env, ok: pushed.pushed, ...(pushed.fail ? { fail: true } : {}), ...(pushed.stopped ? { stopped: true } : {}), ...(pushed.requestedBy ? { requestedBy: pushed.requestedBy } : {}), reason: pushed.reason, ...(pushed.commit ? { commit: pushed.commit } : {}) });
          console.log(`terragucci comment: ${pushed.pushed ? "" : "nothing pushed: "}${pushed.reason}`);
          return pushed.fail ? 1 : 0;
        }
        if (flags.poll === true || forge === "gitlab") {
          // GitLab: no event file, so the comments schedule's job polls the merge requests' notes.
          if (forge !== "gitlab" || flags.poll !== true) throw new ConfigError("comment --poll is GitLab's: run it as comment --forge gitlab --poll --layers <a,b;c>");
          if (!layers) throw new ConfigError("comment --forge gitlab --poll needs --layers <a,b;c>");
          const when = str(flags, "when") ?? "merge";
          if (when !== "merge" && when !== "pull-request") throw new ConfigError("comment's --when is merge or pull-request");
          const requires = requiresOf(str(flags, "requires"), "comment");
          if (agent !== "off" && agent !== "on" && agent !== "chant") throw new ConfigError("comment --forge gitlab --poll's --agent is off, on or chant");
          const waves = str(flags, "waves") !== undefined ? wholeFlag("waves", str(flags, "waves")!) : undefined;
          const allow = await commentAllowAt(cwd);
          const poll = await pollGitLabComments({ layers: parseLayers(layers), ...(allow ? { allow } : {}), ...(waves !== undefined ? { waves } : {}), when, ...(requires ? { requires } : {}), ...(agent === "on" ? { agent: true } : agent === "chant" ? { agent: "chant" as const } : {}), ...(flags.review === true ? { review: true } : {}), ...(flags.commit === true ? { commit: true } : {}) });
          for (const r of poll.reviews ?? []) console.log(`terragucci comment: !${r.mr} review: ${r.reason}`);
          for (const n of poll.outcomes) console.log(`terragucci comment: !${n.mr} note ${n.note}: ${n.ran ? "" : "nothing run: "}${n.reason}`);
          if (poll.outcomes.length === 0 && !poll.fail) console.log("terragucci comment: no new /terragucci notes");
          if (poll.fail) console.error(`terragucci comment: failed: ${poll.fail}`);
          return poll.fail || poll.outcomes.some((n) => n.fail) || (poll.reviews ?? []).some((r) => r.fail) ? 1 : 0;
        }
        if (agent === "push") {
          const change = str(flags, "change");
          if (!change) throw new ConfigError("comment --agent push needs --change <dir>");
          const pushed = await pushAgentChange({ change: resolve(cwd, change), policyDir });
          await recordPushOutcome({ feature: "agent.comment", cwd, change: resolve(cwd, change), forge: detectPrForge(process.env) === "forgejo" ? "forgejo" : "github", env: process.env, ok: pushed.pushed, ...(pushed.fail ? { fail: true } : {}), ...(pushed.stopped ? { stopped: true } : {}), ...(pushed.requestedBy ? { requestedBy: pushed.requestedBy } : {}), reason: pushed.reason, ...(pushed.commit ? { commit: pushed.commit } : {}) });
          console.log(`terragucci comment: ${pushed.pushed ? "" : "nothing pushed: "}${pushed.reason}`);
          return pushed.fail ? 1 : 0;
        }
        const prompt = str(flags, "prompt");
        if (agent === "run" ? !out || !prompt : !layers || !out) throw new ConfigError(agent === "run" ? "comment --agent run needs --out <file> and --prompt <file>" : "comment needs --layers <a,b;c> and --out <file>");
        if (forge !== "github" && forge !== "forgejo") throw new ConfigError("comment's --forge is github or forgejo");
        const allow = await commentAllowAt(cwd);
        const decision = await decideComment({ layers: layers ? parseLayers(layers) : [], forge, ...(allow ? { allow } : {}), agent: agent as "off" | "on" | "run", noAction: noActionReply(await configBinary(cwd)) });
        writeDecision(resolve(cwd, out!), decision);
        if (decision.go && decision.ask && prompt) writePrompt(resolve(cwd, prompt), { ask: decision.ask, pr: decision.pr!, head: decision.head!, user: decision.user!, policyDir });
        if (decision.fail) {
          console.error(`terragucci comment: failed, no re-plan: ${decision.reason}`);
          return 1;
        }
        console.log(`terragucci comment: ${decision.go ? "" : agent === "run" ? "no agent: " : "no re-plan: "}${decision.reason}`);
        return 0;
      }
      case "reach": {
        // chant's reach line (the product plan's `reach`): the roots (units, instances) the change from BASE_SHA to HEAD_SHA
        // reaches, one a line, read from git as data. chant takes their locks at stage apply when it decides a head before merge.
        const layers = str(flags, "layers");
        const from = process.env.BASE_SHA;
        const to = process.env.HEAD_SHA;
        if (!layers || !from || !to) throw new ConfigError("reach needs --layers <a,b;c>, and BASE_SHA and HEAD_SHA in the environment");
        const { after, synth } = flags.terragrunt === true ? {} : await lockShapeAt(cwd);
        const git = (a: string[]) => spawnSync("git", a, { cwd, encoding: "utf-8" }) as ReturnType<Parameters<typeof reached>[1]>;
        const r = reached(cwd, git, from, to, parseLayers(layers), { ...(flags.terragrunt === true ? { terragrunt: true } : {}), ...(after ? { after } : {}), ...(synth ? { synth: true } : {}) });
        if (r.every) console.error(`terragucci reach: every ${r.kind}: ${r.every}`);
        for (const u of r.units) console.log(u);
        return 0;
      }
      case "pr-lock": {
        const layers = str(flags, "layers");
        const forge = str(flags, "forge") ?? "github";
        const when = str(flags, "when") ?? "merge";
        if (!layers) throw new ConfigError("pr-lock needs --layers <a,b;c>");
        if (forge !== "github" && forge !== "forgejo") throw new ConfigError("pr-lock's --forge is github or forgejo");
        if (when !== "merge" && when !== "pull-request") throw new ConfigError("pr-lock's --when is merge or pull-request");
        const { synth } = flags.terragrunt === true ? {} : await lockShapeAt(cwd);
        const allow = await commentAllowAt(cwd);
        const decision = await decidePlanLock({ layers: parseLayers(layers), forge, when, ...(allow ? { allow } : {}), ...(synth ? { synth } : {}), ...(flags.terragrunt === true ? { terragrunt: true } : {}) });
        if (decision.fail) {
          console.error(`terragucci pr-lock: failed: ${decision.reason}`);
          return 1;
        }
        console.log(`terragucci pr-lock: ${decision.reason}`);
        return 0;
      }
      case "approve": {
        const sign = flags.sign === true ? true : str(flags, "sign");
        const plan = flags.plan === true ? "" : str(flags, "plan");
        if (args[0] === "release") {
          if (args.length !== 2 || !args[1]) throw new ConfigError("approve release takes one environment: terragucci approve release <env> [--plan <digest>]");
          const done = await approveRelease(cwd, { environment: args[1], ...(plan !== undefined ? { plan } : {}), ...(sign !== undefined ? { sign } : {}), ...(str(flags, "actor") ? { actor: str(flags, "actor") } : {}), dryRun: flags["dry-run"] === true });
          return done.code;
        }
        if (args[0] === "pull-request" && args.length > 1) {
          if (args.length !== 2) throw new ConfigError("approve pull-request takes one pull request: terragucci approve pull-request <n> --plan <digest> [--report <dir>] [--sign [<key>]]");
          const report = str(flags, "report");
          const done = await approvePullRequest(cwd, { target: args[1]!, ...(plan !== undefined ? { plan } : {}), ...(report !== undefined ? { report: resolve(cwd, report) } : {}), ...(sign !== undefined ? { sign } : {}), ...(str(flags, "actor") ? { actor: str(flags, "actor") } : {}), dryRun: flags["dry-run"] === true });
          return done.code;
        }
        if (isGateKeyword(args)) {
          if (args.length > 2) throw new ConfigError(`approve ${args[0]} takes one ${args[0] === "ephemeral" ? "pull request" : "root"}, not ${args.slice(1).join(" ")}`);
          const done = await approveGate(cwd, { kind: args[0], target: args[1], ...(plan !== undefined ? { plan } : {}), ...(sign !== undefined ? { sign } : {}), ...(str(flags, "actor") ? { actor: str(flags, "actor") } : {}), dryRun: flags["dry-run"] === true });
          return done.code;
        }
        const done = await approve(cwd, { ...(flags["no-resume"] === true ? { resume: false } : {}), ...(args[0] ? { wave: args[0] } : {}), ...(plan !== undefined ? { plan } : {}), ...(sign !== undefined ? { sign } : {}), ...(str(flags, "actor") ? { actor: str(flags, "actor") } : {}), dryRun: flags["dry-run"] === true });
        return done.code;
      }
      case "override": {
        const sign = flags.sign === true ? true : str(flags, "sign");
        // --rule may be given more than once, or as a comma-separated list.
        const rules = argv.flatMap((a, i) => (a === "--rule" ? [argv[i + 1] ?? ""] : a.startsWith("--rule=") ? [a.slice(7)] : [])).flatMap((r) => r.split(","));
        if (rules.some((r) => r === "" || r.startsWith("--"))) throw new ConfigError("--rule needs a rule id, such as main.deny_public_bucket");
        const done = await overrideDenial(cwd, { root: args[0] ?? "", rules, reason: str(flags, "reason") ?? "", ...(sign !== undefined ? { sign } : {}), ...(str(flags, "actor") ? { actor: str(flags, "actor") } : {}), dryRun: flags["dry-run"] === true });
        return done.code;
      }
      case "state": {
        if (args[0] === "unlock") {
          if (!args[1] || args.length > 2) throw new ConfigError("state unlock takes one root: state unlock <root>");
          const done = await unlockState(cwd, args[1], { ...(str(flags, "binary") ? { binary: str(flags, "binary") } : {}), ...(str(flags, "config") ? { config: str(flags, "config") } : {}), ...(str(flags, "actor") ? { actor: str(flags, "actor") } : {}), log: (l) => console.log(`terragucci state unlock: ${l}`) });
          return done.code;
        }
        if (args[0] !== "export" || !args[1]) throw new ConfigError("state takes: state export <root> [--version <id>] [--out <file>] [--actor <name>], or state unlock <root>");
        const done = await exportState(cwd, {
          root: args[1],
          ...(str(flags, "version") ? { version: str(flags, "version") } : {}),
          ...(str(flags, "out") ? { out: str(flags, "out") } : {}),
          ...(str(flags, "actor") ? { actor: str(flags, "actor") } : {}),
          ...(str(flags, "binary") ? { binary: str(flags, "binary") } : {}),
          ...(str(flags, "config") ? { config: str(flags, "config") } : {}),
        });
        return done.code;
      }
      case "migrate": {
        if (args[0] !== "revert" || !args[1]) throw new ConfigError("migrate takes: migrate revert <migration>");
        const file = writeRevert(cwd, args[1]);
        console.log(`wrote ${file}: it puts back each state ${args[1]} wrote, to the version it recorded before`);
        console.log(`revert the code of ${args[1]} in the same change; the plan job proves the revert and wave 1 waits for its approval`);
        return 0;
      }
      case "action": {
        const forge = str(flags, "forge") ?? "github";
        if (forge !== "github" && forge !== "forgejo") throw new ConfigError("action's --forge is github or forgejo");
        if (flags.decide === true) {
          // The action workflow's first step: who asked and what, before any credential (comment.ts, action: "run").
          const layers = str(flags, "layers");
          const out = str(flags, "out");
          if (!layers || !out) throw new ConfigError("action --decide needs --layers <a,b;c> and --out <file>");
          const allow = await commentAllowAt(cwd);
          const decision = await decideComment({ layers: parseLayers(layers), forge, ...(allow ? { allow } : {}), action: "run" });
          writeDecision(resolve(cwd, out), decision);
          if (decision.fail) {
            console.error(`terragucci action: failed, nothing runs: ${decision.reason}`);
            return 1;
          }
          console.log(`terragucci action: ${decision.go ? "" : "nothing runs: "}${decision.reason}`);
          return 0;
        }
        if (flags.resume === true) {
          const done = await resumeActions(cwd, { dryRun: flags["dry-run"] === true, log: (l) => console.log(`terragucci action: ${l}`) });
          const out = str(flags, "out");
          if (out) writeFileSync(resolve(cwd, out), done.actions.map((a) => `${a.root} ${a.address}\n`).join(""));
          return done.code;
        }
        const from = str(flags, "from");
        let root = args[0];
        let address = args[1];
        let actor = str(flags, "actor");
        let pr: number | undefined;
        if (from) {
          const d = readActionDecision(resolve(cwd, from));
          if (!d.go || !d.root || !d.address) {
            console.log(`terragucci action: nothing runs: ${d.reason}`);
            return 0;
          }
          ({ root, address } = d);
          actor = d.user ?? actor;
          pr = d.pr;
        } else if (args.length !== 2) throw new ConfigError("action takes a root and an action address: action <root> <address>");
        const done = await runAction(cwd, { root: root!, address: address!, ...(actor ? { actor } : {}), ...(str(flags, "binary") ? { binary: str(flags, "binary") } : {}), ...(str(flags, "config") ? { config: str(flags, "config") } : {}) });
        const said = describeAction(done.json);
        if (json) console.log(JSON.stringify(done.json));
        else console.log(`terragucci action: ${said}`);
        if (pr !== undefined) {
          try {
            await poster(forge, process.env).addComment(pr, `terragucci: ${said}`);
          } catch (e) {
            console.error(`terragucci action: could not reply on pull request ${pr}: ${(e as Error).message}`);
          }
        }
        return done.code;
      }
      case "ephemeral": {
        const sub = args[0];
        const common = { ...(str(flags, "binary") ? { binary: str(flags, "binary") } : {}), ...(str(flags, "config") ? { config: str(flags, "config") } : {}), ...(str(flags, "base") ? { base: str(flags, "base") } : {}), ...(str(flags, "actor") ? { actor: str(flags, "actor") } : {}), ...(str(flags, "prepared") ? { prepared: str(flags, "prepared") } : {}), ...(str(flags, "outcome") ? { outcome: str(flags, "outcome") } : {}), log: (l: string) => console.log(`terragucci ephemeral: ${l}`) };
        if (sub === "sweep") return await ephemeralSweep(cwd, common);
        if (sub === "prepare" || sub === "record") {
          const which = { ...(str(flags, "pr") ? { pr: wholeFlag("pr", str(flags, "pr")!) } : {}), ...(str(flags, "head") ? { head: str(flags, "head") } : {}) };
          if (sub === "record") {
            if (!common.outcome) throw new ConfigError("ephemeral record takes --outcome <file>");
            return await ephemeralRecord(cwd, { ...common, ...which, outcome: common.outcome });
          }
          const out = str(flags, "out");
          if (!out) throw new ConfigError("ephemeral prepare takes --out <file>");
          return await ephemeralPrepare(cwd, { ...common, ...which, out });
        }
        if (sub !== "up" && sub !== "check" && sub !== "down") throw new ConfigError("ephemeral takes prepare, up, check, down, sweep or record");
        const pr = wholeFlag("pr", str(flags, "pr") ?? "");
        const head = str(flags, "head");
        const report = str(flags, "report");
        if (sub === "up") return await ephemeralUp(cwd, { ...common, pr, ...(head ? { head } : {}), ...(flags["plan-only"] ? { planOnly: true } : {}), ...(report ? { report } : {}) });
        if (sub === "check") {
          const out = str(flags, "out");
          if (!head || !report || !out) throw new ConfigError("ephemeral check takes --head <sha>, --report <file> and --out <file>");
          return await ephemeralCheck(cwd, { ...common, pr, head, report, out });
        }
        const reason = str(flags, "reason");
        if (reason !== "closed" && reason !== "expired") throw new ConfigError("ephemeral down takes --reason closed or --reason expired");
        return await ephemeralDown(cwd, { ...common, pr, reason });
      }
      case "notify": {
        if (args[0] === "relay") {
          const port = Number(str(flags, "port") ?? process.env.PORT ?? 8080);
          if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError("terragucci notify relay --port takes a port number");
          // chant's relay serves until the process is stopped.
          return await startRelay({ port });
        }
        if (args[0] === "drift") {
          for (const line of await notifyDrift(driftNotice(resolve(cwd, str(flags, "report") ?? "terragucci-report")))) console.log(`terragucci notify: ${line}`);
          return 0;
        }
        if (args[0] === "unrecorded") {
          for (const line of await notifyUnrecorded(unrecordedNotice(resolve(cwd, str(flags, "audit") ?? "terragucci-audit")))) console.log(`terragucci notify: ${line}`);
          return 0;
        }
        const event = args[0] as WaveEvent;
        if (!(NOTIFY_EVENTS as readonly string[]).includes(event)) throw new ConfigError(`terragucci notify takes one of ${[...NOTIFY_EVENTS, "drift", "unrecorded", "relay"].join(", ")}`);
        const wave = Number(str(flags, "wave"));
        if (!Number.isInteger(wave) || wave < 1) throw new ConfigError("terragucci notify needs --wave <n>");
        const file = str(flags, "outcome");
        const outcome = file && existsSync(resolve(cwd, file)) ? readFileSync(resolve(cwd, file), "utf-8") : undefined;
        const jsonFile = str(flags, "outcome-json");
        const result = jsonFile ? readOutcome(resolve(cwd, jsonFile)) : undefined;
        const report = str(flags, "report");
        for (const line of await notify(waveNotice(event, wave, { ...(outcome ? { outcome } : {}), ...(result ? { result } : {}), reportDir: resolve(cwd, report ?? "terragucci-report") }))) console.log(`terragucci notify: ${line}`);
        return 0;
      }
      case "drift-agent": {
        const sub = args[0];
        const policyDir = str(flags, "policy-dir") ?? "policy";
        if (sub === "prompt") {
          const report = str(flags, "report");
          const out = str(flags, "out");
          if (!report || !out) throw new ConfigError("drift-agent prompt needs --report <dir> and --out <file>");
          const w = writeDriftPrompt({ report: resolve(cwd, report), out: resolve(cwd, out), policyDir });
          console.log(`terragucci drift-agent: wrote the prompt for drift issue #${w.issue}, ${w.roots} root${w.roots === 1 ? "" : "s"} drifted`);
          return 0;
        }
        if (sub === "show") {
          const report = str(flags, "report");
          if (!report) throw new ConfigError("drift-agent show needs --report <dir>");
          process.stdout.write(showDrift(resolve(cwd, report)));
          return 0;
        }
        if (sub === "push") {
          const change = str(flags, "change");
          if (!change) throw new ConfigError("drift-agent push needs --change <dir>");
          const forge = str(flags, "forge") ?? "github";
          if (forge !== "github" && forge !== "forgejo") throw new ConfigError("drift-agent push's --forge is github or forgejo");
          const r = await pushDriftChange({ change: resolve(cwd, change), policyDir, forge });
          await recordPushOutcome({ feature: "agent.drift", cwd, change: resolve(cwd, change), forge, env: process.env, ok: r.opened, ...(r.fail ? { fail: true } : {}), ...(r.stopped ? { stopped: true } : {}), ...(driftStarter(process.env) ? { requestedBy: driftStarter(process.env)! } : {}), reason: r.reason, ...(r.commit ? { commit: r.commit } : {}), ...(r.pullRequest ? { pullRequest: r.pullRequest } : {}) });
          console.log(`terragucci drift-agent: ${r.reason}`);
          return r.fail ? 1 : 0;
        }
        throw new ConfigError("drift-agent is drift-agent prompt, drift-agent show or drift-agent push");
      }
      case "query": {
        const q = queryOf(argv.slice(1));
        if (q.form === "table") return await readRows(q);
        const { config, reports } = await readerOf();
        const result = await query(config, q.sql, reports);
        if (json) return emit(envelope("query", 0, result));
        console.log(describeQuery(result));
        return 0;
      }
      case "mcp": {
        // stdout is the protocol's: nothing else is printed there.
        const path = str(flags, "config") ?? findConfig(cwd);
        const bucket = str(flags, "bucket");
        await mcp({
          cwd,
          config: path ? await loadConfig(resolve(path)) : {},
          ...(bucket ? { reports: { bucket, ...(str(flags, "bucket-endpoint") ? { endpoint: str(flags, "bucket-endpoint") } : {}), ...(str(flags, "bucket-prefix") ? { prefix: str(flags, "bucket-prefix") } : {}) } } : {}),
          ...(flags.propose === true ? { propose: true } : {}),
        });
        return 0;
      }
      case "guard": {
        const usage = 'usage: terragucci guard install [--config <file>] [--dir <dir>] [--no-hook], or terragucci guard check "<command line>"';
        if (args[0] !== "install" && args[0] !== "check") throw new ConfigError(usage);
        const root = repoRoot(cwd);
        const path = args[0] === "install" ? (str(flags, "config") ?? findConfig(root)) : findConfig(root);
        const config = path ? await loadConfig(resolve(path)) : {};
        if (config.projects && Object.keys(config.projects).length > 0) throw new ConfigError(`terragucci guard ${args[0]} is for a repo's own roots; a control repo has none`);
        if (args[0] === "check") {
          // The words as typed: a flag in the command line is the command's own. One word is a whole command line, quoted.
          const typedLine = argv.slice(argv.indexOf("check") + 1).filter((a, i) => !(i === 0 && a === "--"));
          const words = json ? typedLine.filter((a) => a !== "--json") : typedLine;
          const line = words.length === 1 ? words[0]! : words.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`)).join(" ");
          if (!line.trim()) throw new ConfigError(usage);
          const refused = checkGuard({ repo: root, settings: resolveRepo(config), cwd }, line);
          const code = refused ? CHANT_EXIT.failed : 0;
          if (json) return emit(envelope("guard check", code, { command: line, refused: refused ? { command: refused.what, ...(refused.where ? { root: refused.where } : {}), message: refused.message } : null }));
          console.log(refused ? refused.message : `terragucci guard: ${line} runs`);
          return code;
        }
        if (json) throw new ConfigError("--json is not available on guard install");
        if (args.length > 1) throw new ConfigError(usage);
        const dir = str(flags, "dir");
        console.log(describeGuard(writeGuard({ repo: root, settings: resolveRepo(config), ...(dir ? { dir } : {}), ...(flags["no-hook"] === true ? { noHook: true } : {}) })));
        return 0;
      }
      case "view": {
        // behold over the reports bucket, run with npx at the version BEHOLD_PIN names; read-only.
        if (args.length) throw new ConfigError("view takes no arguments: terragucci view [--export <dir> [--publish]] [--reports <dir|s3://<bucket>/<prefix>|https://...>] [--project <host/path>] [--port <n>] [--no-open]");
        const out = str(flags, "export");
        if (flags.publish === true && out === undefined) throw new ConfigError("--publish uploads the exported view; give --export <dir> too");
        const port = str(flags, "port") === undefined ? undefined : Number(str(flags, "port"));
        if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new ConfigError("terragucci view --port takes a port number");
        if (port !== undefined && out !== undefined) throw new ConfigError("--port is for serving; --export writes files and serves nothing");
        const root = repoRoot(cwd);
        const reportsFlag = str(flags, "reports");
        const project = str(flags, "project") ?? viewProject(root, process.env);
        const path = reportsFlag === undefined ? (str(flags, "config") ?? findConfig(cwd) ?? (root !== cwd ? findConfig(root) : undefined)) : undefined;
        const source = viewSource(reportsFlag === undefined ? viewReports(path ? await loadConfig(resolve(path)) : {}, project) : undefined, reportsFlag, cwd);
        if (flags.publish === true) publishTarget(source);
        return await view(
          { root, source, project, ...(port !== undefined ? { port } : {}), open: flags["no-open"] !== true, ...(out !== undefined ? { export: resolve(cwd, out), publish: flags.publish === true } : {}) },
        );
      }
      case "post": {
        const forge = str(flags, "forge") ?? process.env.TG_FORGE ?? "github";
        if (forge !== "github" && forge !== "gitlab" && forge !== "forgejo") throw new ConfigError("post's --forge is github, gitlab or forgejo");
        if (args[0] === "sent") {
          console.log((await statusSent(args[1] ?? "", { forge })) ? "1" : "0");
          return 0;
        }
        const said = await forgePost(args[0] ?? "", args.slice(1), { forge });
        if (said) console.log(said);
        return 0;
      }
      case "plan-note": {
        const forge = str(flags, "forge") ?? "github";
        if (forge !== "github" && forge !== "forgejo") throw new ConfigError("plan-note's --forge is github or forgejo");
        const report = str(flags, "report") ?? "terragucci-report";
        const notices = str(flags, "notices");
        if (!notices) throw new ConfigError("plan-note needs --notices <file>, the file chant's note job adds under the note's counts");
        const said = await writePlanNoteNotices({ forge, report: resolve(cwd, report), notices, ...(str(flags, "agent-login") ? { agentLogin: str(flags, "agent-login") } : {}) });
        for (const line of said) console.log(line);
        return 0;
      }
      case "plan-handoff": {
        // The plan verb's last line (./render.ts planVerbScript): the plan note hand-off chant's note job posts.
        const report = str(flags, "report") ?? "terragucci-report";
        const exit = Number(str(flags, "exit") ?? "0");
        const r = writePlanHandoff({ report: resolve(cwd, report), env: str(flags, "env") ?? "default", exit: Number.isInteger(exit) ? exit : 1 });
        console.error(r.said);
        return r.code;
      }
      case "waves-spec": {
        // chant's wave jobs (renderSpec, chant issue 4982) run this with CHANT_WAVES_SPEC_AT set, and read the tf-apply spec at that commit from what it prints.
        // --own-run-jobs names the jobs of the run the release cut counts (terragucci#1531), which the workflow wrote in.
        const own = (str(flags, "own-run-jobs") ?? "").split(",").map((j) => j.trim()).filter(Boolean);
        return printWavesSpec(cwd, { ...(str(flags, "at") ? { at: str(flags, "at") } : {}), ...(str(flags, "spec") ? { specFile: str(flags, "spec") } : {}), ...(str(flags, "config") ? { config: str(flags, "config") } : {}), ...(own.length ? { ownRunJobs: own } : {}) });
      }
      case "run": {
        // chant's Op waves jobs run `terragucci run wave ...`: chant's wave runner in this process, with terragucci's words and its wave hook.
        // chant's resume job runs `terragucci run resume --op tf-apply`: chant's resume, answered in terragucci's words.
        if (args[0] === "resume") return runChantInProcess(["run", "resume", ...argv.slice(argv.indexOf("resume") + 1)], TERRAGUCCI_WORDS);
        if (args[0] !== "wave") throw new ConfigError("usage: terragucci run wave --spec <file> --wave <k> [--render-spec] [--base <ref>] [--phase plan|gate|apply|record] [--decide | --share <i> | --group <name> [--share <i>]], or another line of chant's run wave");
        return runWave(cwd, argv.slice(argv.indexOf("wave") + 1));
      }
      case "promote":
      case "rollback": {
        // chant's components promote and rollback (./promotion.ts), in terragucci's words, with the release gate's approve line.
        const verb = cmd as "promote" | "rollback";
        const chantArgv = releaseArgv(verb, { args, flags });
        const refused = releaseRefusal(cwd);
        if (refused) throw new ConfigError(`${verb}: ${refused}`);
        const path = findConfig(cwd);
        const settings = path ? resolveRepo(await loadConfig(resolve(path))) : {};
        // apply.when: release: the promote runs the stage's waves, with terragucci's hook (./release-run.ts).
        const released = releasePipeline(cwd);
        if (released) {
          if (verb === "promote") Object.assign(process.env, promoteAgentFactsEnv(settings, process.env));
          return await runRelease(cwd, chantArgv, released);
        }
        if (flags["checkout-release"] !== undefined) throw new ConfigError("promote: --checkout-release is for apply.when: release, where a promote runs an environment's waves on the files checked out");
        // One approval per stage: the stage's gate in .chant/pipeline.ts when the components carry none, else the components' release gate.
        const env = verb === "promote" ? chantArgv[3]! : chantArgv[2]!;
        const approval = releaseApproval(cwd, env, settings);
        if ("refused" in approval) throw new ConfigError(`${verb}: ${approval.refused}`);
        // agent.verify-failed (chant#5339): the promote records a failed verify or soak as a fact for the agent.
        if (verb === "promote") Object.assign(process.env, promoteAgentFactsEnv(settings, process.env));
        if (verb === "rollback" && approval.via === "stage") {
          const release = chantArgv[4]!;
          const code = await runChantInProcess(stageRollbackArgv(chantArgv), releaseWords(TERRAGUCCI_WORDS));
          // pause_after_rollback: chant's rollback pauses the stage; a rollback through the stage's gate pauses it here.
          if (code !== 0 || !approval.pauseAfterRollback || flags["dry-run"] === true) return code;
          return runChantInProcess(["stage", "pause", env, "--reason", `rolled back to release ${release}`], TERRAGUCCI_WORDS);
        }
        return runChantInProcess(chantArgv, releaseWords(TERRAGUCCI_WORDS));
      }
      case "components": {
        // chant's note job runs `pr-post` through terragucci's bin (the product plan's words), answered in terragucci's words.
        const line = ["components", ...argv.slice(argv.indexOf("components") + 1)];
        if (args[0] === "pr-post") configureOtlp({ prefix: TERRAGUCCI_WORDS.product, ...(await noteTraceUrl(cwd)) });
        // The generated promote jobs run `terragucci components promote` (./render-release.ts).
        const released = args[0] === "promote" ? releasePipeline(cwd) : undefined;
        return released ? await runRelease(cwd, line, released) : runChantInProcess(line, TERRAGUCCI_WORDS);
      }
      case "fmt": {
        // chant's commit job (chant#4749) runs this after a check finds formatting, and commits what it changed.
        const binary = str(flags, "binary") ?? "terraform";
        const listed = formatTree({ binary, cwd, ...(flags.terragrunt === true ? { terragrunt: true } : {}) });
        console.log(listed.length ? `terragucci fmt: ${binary} formatted ${listed.join(", ")}` : `terragucci fmt: ${binary} found nothing to format`);
        return 0;
      }
      case "commit": {
        // chant's commit job (chant#4722, #4749): its jobs run `terragucci commit prepare|run|land`, which chant answers in terragucci's words.
        const sub = args[0];
        if (sub !== "prepare" && sub !== "run" && sub !== "land") throw new ConfigError("commit is prepare, run or land, the steps of chant's commit job");
        return runChantInProcess(["commit", ...argv.slice(argv.indexOf("commit") + 1)], commitWords());
      }
      case "ci": {
        const rest = argv.slice(argv.indexOf("ci") + 1);
        // evidence (terragucci issue 1413): the signing lines chant's plan note, plan-evidence and wave evidence jobs run.
        // merge-request-job: GitLab's jobs of the default branch start the merge request's own pipeline, whose jobs run its code.
        if (args[0] === "evidence" || args[0] === "merge-request-job") return runChantInProcess(["ci", ...rest], TERRAGUCCI_WORDS);
        // The CI files init writes, and `.chant/pipeline.ts` with them (./pipeline.ts), which `--check` compares.
        if (args.length === 0) {
          const path = str(flags, "config") ?? findConfig(cwd);
          if (!path) throw new ConfigError("terragucci ci writes the CI files from terragucci.yml, and there is none here; run terragucci init first");
          const own = await loadConfig(resolve(path));
          const delivered = delivery(cwd, resolveRepo(own), pipelineRoots(cwd));
          if (delivered.problems.length) throw new ConfigError(delivered.problems.join("; "), delivered.problems);
          // What keeps the repo on merge, and what changes with these settings: said before a file is written or checked. A check changes no default.
          for (const l of delivered.kept) console.log(`terragucci ci: ${l}`);
          const forge = delivered.settings.forge ?? detectForge(cwd)?.value;
          const trust = flags.check === true || !forge ? undefined : applyTrustText(delivered.settings, pipelineRoots(cwd) ?? null, { file: relative(cwd, resolve(path)) || path, repoDir: cwd, forge });
          const moved = movedNotices(cwd, own, delivered.settings, trust !== undefined ? { trust } : {});
          printMoved(flags.check === true ? (moved.delivery?.lines ?? []) : moved.lines, "terragucci ci");
          const code = pipelineCommand(cwd, delivered.settings, { check: flags.check === true });
          if (flags.check === true || code !== 0) return code;
          // init reads the repository's own config, so a file --config names elsewhere writes the declaration alone.
          const found = findConfig(cwd);
          if (found === undefined || resolve(found) !== resolve(path)) {
            console.log(`terragucci ci: the workflows come from the repository's own terragucci.yml, so --config ${path} wrote none`);
            return 0;
          }
          for (const l of describeCiFiles(cwd, await init(cwd, { bucketCheck: false, force: flags.force === true }))) console.log(`terragucci ci: ${l}`);
          return 0;
        }
        throw new ConfigError("usage: terragucci ci [--check], or terragucci ci evidence sign ...");
      }
      case "reject": {
        // chant's reject (#5354): turn down the release a stage's gate waits on, in terragucci's words.
        return runChantInProcess(["reject", ...argv.slice(argv.indexOf("reject") + 1)], TERRAGUCCI_WORDS);
      }
      case "release":
      case "pipeline": {
        // `release publish` is terragucci's: the modules this repo holds, and the catalog that lists them.
        if (cmd === "release" && args[0] === "publish") {
          if (json) throw new ConfigError("--json is not available on release publish");
          const path = str(flags, "config") ?? findConfig(cwd);
          const settings = resolveRepo(path ? await loadConfig(resolve(path)) : {});
          const results = await publish(cwd, settings, { dryRun: flags["dry-run"] === true });
          console.log(describePublish(results));
          // A release modules.test refused fails the job, once every other module has published.
          return results.some((r) => r.status === "refused") ? 1 : 0;
        }
        // chant's release cut and pipeline artifacts (chant#5324, #5356): the merge path's last wave cuts the release
        // each later stage promotes, and publishes the first stage's artifacts, as `release.bin` names terragucci.
        return runChantInProcess([cmd, ...argv.slice(argv.indexOf(cmd) + 1)], TERRAGUCCI_WORDS);
      }
      case "pause":
      case "resume": {
        // chant's stage pause and resume (#5355): `terragucci pause <env> --reason <text>`.
        return runChantInProcess(["stage", cmd, ...argv.slice(argv.indexOf(cmd) + 1)], TERRAGUCCI_WORDS);
      }
      case "workspace": {
        // The ref gate's pre-push hook init writes with evidence set (./trust.ts): chant's `workspace ref-gate`.
        if (args[0] !== "ref-gate") throw new ConfigError("usage: terragucci workspace ref-gate pre-push|status|install ...");
        return runChantInProcess(["workspace", ...argv.slice(argv.indexOf("workspace") + 1)], TERRAGUCCI_WORDS);
      }
      case "agent": {
        const sub = args[0];
        const dir = str(flags, "dir");
        // chant's agent job (chant#4616): its generated jobs run `terragucci agent prepare|run|land`, which chant answers in terragucci's words.
        if (sub === "prepare" || sub === "run" || sub === "land") {
          return runChantInProcess(["agent", ...argv.slice(argv.indexOf("agent") + 1)], TERRAGUCCI_WORDS);
        }
        if (sub === "check-cost") {
          if (!dir) throw new ConfigError("agent check-cost needs --dir <dir>");
          const limit = Number(process.env.TG_AGENT_MAX_COST_USD);
          if (!(limit > 0)) {
            console.log("terragucci agent: TG_AGENT_MAX_COST_USD is not set, so there is no money limit");
            return 0;
          }
          const r = checkCostLimit(resolve(cwd, dir), limit);
          console.log(r.over ? `terragucci agent: the agent reported $${r.usd!.toFixed(4)}, above the limit of $${limit}; nothing will be pushed` : r.usd === undefined ? `terragucci agent: the agent reported no cost, so the limit of $${limit} was not checked` : `terragucci agent: the agent reported $${r.usd.toFixed(4)}, within the limit of $${limit}`);
          return 0;
        }
        if (sub === "record") {
          // The refused-wave summary job and any other model step a project adds: one record of the run, from the job's usage.json and prompt.sha256.
          const feature = str(flags, "feature") as AgentFeature | undefined;
          if (!dir || !feature || !(AGENT_FEATURES as readonly string[]).includes(feature)) throw new ConfigError(`agent record needs --dir <dir> and --feature ${AGENT_FEATURES.join("|")}`);
          const forge = str(flags, "forge") ?? "github";
          if (forge !== "github" && forge !== "forgejo" && forge !== "gitlab") throw new ConfigError("agent record's --forge is github, forgejo or gitlab");
          const result = (str(flags, "result") ?? "summarized") as AgentRunRecord["result"];
          if (!["posted", "summarized", "failed"].includes(result)) throw new ConfigError("agent record's --result is posted, summarized or failed");
          const at = resolve(cwd, dir);
          await recordOutcome({ feature, cwd, change: at, forge, env: process.env, result, reason: str(flags, "reason") ?? `${feature} ${result}` }, { ledger: existsSync(join(cwd, ".git")) });
          return 0;
        }
        throw new ConfigError("agent is agent check-cost --dir <dir> or agent record --feature <feature> --dir <dir>");
      }
      case "review": {
        const sub = args[0];
        const reviewForge = str(flags, "forge");
        if (reviewForge !== undefined && !["github", "forgejo", "gitlab"].includes(reviewForge)) throw new ConfigError("review's --forge is github, forgejo or gitlab");
        if (sub === "prompt" && reviewForge === "gitlab") {
          // GitLab's review pipeline names the merge request and head in its variables (gitlab-agent.ts).
          const report = resolve(cwd, str(flags, "report") ?? "terragucci-report");
          const { written: w, report: said } = await writeGitLabReviewPrompt({ report, instructions: str(flags, "instructions") ?? REVIEW_INSTRUCTIONS });
          console.log(`terragucci review: ${said}`);
          console.log(`terragucci review: wrote the prompt for merge request !${w.pr} at ${w.head.slice(0, 8)}; instructions: ${w.instructions === "default" ? "the default branch's" : "none on the default branch"}${w.changed ? ", which this merge request changes" : ""}`);
          return 0;
        }
        if (sub === "post" && reviewForge === "gitlab") {
          const dir = str(flags, "dir");
          if (!dir) throw new ConfigError("review post needs --dir <dir>");
          const at = resolve(cwd, dir);
          const posted = await postGitLabReview({ dir: at, read: (name) => (existsSync(join(at, name)) ? readFileSync(join(at, name), "utf-8") : "") });
          console.log(`terragucci review: ${posted.reason}`);
          await recordReview(cwd, at, "gitlab", posted);
          return posted.posted ? 0 : 1;
        }
        if (sub === "prompt") {
          const report = resolve(cwd, str(flags, "report") ?? "terragucci-report");
          // The review workflow's event names the pull request; its plan report comes from the pipeline's run of the head.
          let event: unknown;
          try {
            event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf-8"));
          } catch (e) {
            throw new ConfigError(`review prompt reads the pull request from the event file, and could not (${(e as Error).message})`);
          }
          const f = reviewForgeOf(reviewForge === "forgejo" || (reviewForge === undefined && (process.env.GITEA_ACTIONS === "true" || process.env.FORGEJO_ACTIONS === "true")) ? "forgejo" : "github", process.env);
          const { subject, run } = await reviewSubject(event, f);
          console.log(`terragucci review: ${await fetchPlanReport(f, artifactBytes(process.env), subject, run, report)}`);
          const w = writeReviewPrompt({ report, instructions: str(flags, "instructions") ?? REVIEW_INSTRUCTIONS, pull: subject, questions: await defaultBranchQuestions(cwd) });
          console.log(`terragucci review: wrote the prompt for pull request ${w.pr} at ${w.head.slice(0, 8)}; instructions: ${w.instructions === "default" ? "the default branch's" : "none on the default branch"}${w.changed ? ", which this pull request changes" : ""}`);
          return 0;
        }
        if (sub === "post") {
          const dir = str(flags, "dir");
          if (!dir) throw new ConfigError("review post needs --dir <dir>");
          const posted = await postReview({ dir: resolve(cwd, dir) });
          console.log(`terragucci review: ${posted.reason}`);
          await recordReview(cwd, resolve(cwd, dir), detectPrForge(process.env) === "forgejo" ? "forgejo" : "github", posted);
          return 0;
        }
        throw new ConfigError("review is review prompt --report <dir> [--instructions <path>] or review post --dir <dir>");
      }
      case "approval-status": {
        const forge = str(flags, "forge") ?? "github";
        if (forge !== "github" && forge !== "forgejo") throw new ConfigError("approval-status's --forge is github or forgejo");
        const report = str(flags, "report");
        const agentLogin = str(flags, "agent-login");
        const posted = await approvalStatus({ forge, ...(report ? { report: resolve(cwd, report) } : {}), ...(agentLogin ? { agentLogin } : {}), log: (l) => console.log(`terragucci approval-status: ${l}`) });
        console.log(`terragucci approval-status: ${posted.state}: ${posted.description}`);
        return 0;
      }
      case "control": {
        // The control repo's pipeline: the job a member's dispatch starts, which runs that member's dependents (./control-repo.ts).
        // Awaited here, so a config error is caught below and printed as one line.
        if (args[0] === "reconcile") return await controlReconcile(cwd, flags, json, emit);
        if (args[0] !== "init") return await controlRecords(cwd, args, flags, json, emit);
        const cfg = await controlConfig(cwd, str(flags, "config"));
        if (!cfg?.projects || Object.keys(cfg.projects).length === 0) throw new ConfigError("control init needs a control repo that lists projects, in terragucci.yml or in records");
        const forge = (str(flags, "forge") as ForgeName | undefined) ?? cfg.forge ?? originForge(cwd)?.forge;
        if (!forge || !(FORGES as readonly string[]).includes(forge)) throw new ConfigError("control init cannot tell which forge this repo is on; pass --forge github|gitlab|forgejo");
        // The forge lexicon's control pipeline in terragucci's words when the installed chant has it (chant#4568).
        const pipeline = chantControlPipelineFile(forge);
        const file = join(cwd, pipeline.path);
        if (existsSync(file) && !readFileSync(file, "utf-8").startsWith(MARKER) && flags.force !== true) throw new ConfigError(`${pipeline.path} exists and terragucci did not write it; pass --force to replace it`);
        const planned = planFile(file, pipeline.content);
        const status = planned.status;
        if (flags["dry-run"] !== true) writePlannedFiles([planned]);
        if (json) return emit(envelope("control init", 0, { path: pipeline.path, status, notes: pipeline.notes }));
        console.log([`${pipeline.path}: ${status}${flags["dry-run"] === true ? " (dry run, nothing written)" : ""}`, ...pipeline.notes.map((n) => `  ${n}`)].join("\n"));
        return 0;
      }
      case "rollout": {
        const result = await rollout(cwd, rolloutArgs(args, flags, (l) => console.error(`terragucci: ${l}`)));
        const code = rolloutExit(result);
        if (json) return emit(envelope("rollout", code, result));
        console.log(describeRollout(result));
        return code;
      }
      case "pin": {
        const result = await pinModules(cwd, pinModulesArgs(args, flags));
        const code = pinExit(result);
        if (json) return emit(envelope("pin", code, result));
        console.log(describePins(result));
        return code;
      }
      case "profiles": {
        const path = str(flags, "config") ?? findConfig(cwd);
        console.log(profilesFor(path ? await loadConfig(resolve(path)) : {}, path ? undefined : cwd).join(" "));
        return 0;
      }
      case "config": {
        if (args[0] === "identities") {
          const path = str(flags, "config") ?? findConfig(cwd);
          if (!path) throw new ConfigError("no terragucci config here; pass --config <file>");
          const result = await configIdentities(resolve(path), relative(cwd, resolve(path)) || path, {
            ...(str(flags, "project") ? { project: str(flags, "project") } : {}),
            ...(str(flags, "env") ? { env: str(flags, "env") } : {}),
            ...(str(flags, "forge") ? { forge: str(flags, "forge") } : {}),
            ...(str(flags, "repo") ? { repo: str(flags, "repo") } : {}),
            ...(str(flags, "default-branch") ? { defaultBranch: str(flags, "default-branch") } : {}),
            ...(str(flags, "owner-id") ? { ownerId: str(flags, "owner-id") } : {}),
            ...(str(flags, "repo-id") ? { repoId: str(flags, "repo-id") } : {}),
            noRoots: flags["no-roots"] === true,
          });
          if (json) return emit(envelope("config identities", 0, result));
          console.log(describeIdentities(result));
          return 0;
        }
        if (args[0] !== "check") throw new ConfigError("usage: terragucci config check|identities [--config <file>] [--json]");
        const path = str(flags, "config") ?? findConfig(cwd);
        if (!path) throw new ConfigError("no terragucci config here; pass --config <file>");
        let problems: string[] = [];
        let warnings: string[] = [];
        // `apply` of a repo something keeps on merge, with apply.when: merge set (./delivery.ts).
        let keptApply: ProjectSettings["apply"];
        const tips: { rule: string; message: string }[] = [];
        let access: StateAccess | undefined;
        let approval: ApprovalMode | undefined;
        try {
          const config = await loadConfig(resolve(path), "check");
          // What passed config.ts must pass the published schema too, so an editor never flags a config that checks.
          const schema = configSchemaProblems(config);
          if (schema.length) throw new ConfigError(`${path} does not match terragucci.schema.json`, schema.map((p) => `${p} (terragucci.schema.json)`));
          // Which state each role reaches, read from the roots' code, and a warning for each that reaches another environment's.
          const repoDir = dirname(resolve(path));
          // The shape detection finds in the repo refuses what init would: the same table, worded for that shape.
          const shape = config.projects ? undefined : detectShape(repoDir, resolveRepo(config));
          if (shape) problems.push(...shape.problems("config"));
          // The check init makes before it writes, with the forge it would write for (./settings-check.ts).
          if (shape) problems.push(...settingsProblems(config, { forge: config.forge ?? detectForge(repoDir)?.value, repo: { dir: repoDir, kind: shape.kind } }).filter((p) => !problems.includes(p)));
          // A root in two environments, or given identities by its environment and by a glob-keyed setting both, read from the roots found.
          // A control repo's environments are whole once each project's are merged over the defaults': check each project merged.
          for (const key of Object.keys(config.projects ?? {})) {
            try {
              const settings = resolveProject(config, key);
              warnings.push(...unreadSettings(settings).map((l) => `projects["${key}"]: ${l}`));
              problems.push(...settingsProblems(settings, { forge: settings.forge ?? forgeFromHost(parseProjectKey(key).host), where: `projects["${key}"]` }));
            } catch (e) {
              if (!(e instanceof ConfigError)) throw e;
              problems.push(...(e.problems ?? [e.message]));
            }
          }
          if (shape && problems.length === 0 && config.environments) {
            const found =
              shape.kind === "terragrunt" ? walkUnits(repoDir, config.terragrunt?.exclude).map((u) => u.path)
                : shape.kind === "atmos" ? atmosInstances(await describeStacks(repoDir)).map((i) => i.path)
                  : findRoots(repoDir, config.roots);
            problems.push(...environmentRootProblems(found, config));
          }
          // apply.runtime.environments: a merge's wave applies on a machine or in the forge's jobs as a whole.
          if (shape && problems.length === 0 && config.apply?.runtime?.environments && applyWhenOf(config) !== "release" && shape.kind === "roots") {
            problems.push(...mixedWaveProblems(config, applyWaves((await shape.discover()).layers, config.waves?.canary), "config"));
          }
          // A root two secrets entries give the same variable, read from the roots found (a Terragrunt repo refuses secrets).
          if (shape && problems.length === 0 && config.secrets && shape.kind !== "terragrunt") {
            const found = shape.kind === "atmos" ? atmosInstances(await describeStacks(repoDir)).map((i) => i.path) : findRoots(repoDir, config.roots);
            problems.push(...secretRootProblems(found, config.secrets));
          }
          // A root two apply.branches branches match, read from the roots or units found.
          if (shape && problems.length === 0 && config.apply?.branches) {
            const found = shape.kind === "terragrunt" ? walkUnits(repoDir, config.terragrunt?.exclude).map((u) => u.path) : shape.kind === "atmos" ? [] : findRoots(repoDir, config.roots);
            problems.push(...branchRootProblems(found, config.apply.branches));
          }
          // The roots backend_config, var_files and instances name, and the files they give each, read from the roots found.
          if (shape && problems.length === 0 && (config.backend_config || config.var_files || config.instances) && shape.engine === "per-root" && shape.kind !== "atmos") {
            problems.push(...rootsInputProblems(repoDir, rootConfigOf(repoDir), findRoots(repoDir, config.roots), shape.kind === "synth"));
          }
          // Each cloud whose identities are given by root glob: AWS roles, GCP service accounts, Azure clients, and each environment's.
          const oidc = withEnvironmentRoles(config.oidc, config.environments);
          const clouds = !oidc ? [] : (["aws", "gcp", "azure"] as const).filter((c) => (c === "aws" ? oidc.roles : oidc[c]?.roles));
          if (shape && problems.length === 0 && oidc && clouds.length > 0 && (shape.kind === "atmos" || shape.engine === "per-root")) {
            // An Atmos repo's roots are its instances, <stack>/<component>, so a glob such as prod/* gives a stack its roles.
            const instances = shape.kind === "atmos" ? atmosInstances(await describeStacks(repoDir)) : undefined;
            const roots = instances ? instances.map((i) => i.path) : findRoots(repoDir, config.roots);
            const known = instances ? { ...instanceStates(instances), via: "!terraform.state" } : undefined;
            const each = clouds.map((c) => stateAccess(repoDir, roots, oidc, known, c));
            access = { roles: each.flatMap((a) => a.roles), warnings: each.flatMap((a) => a.warnings) };
            warnings = access.warnings;
          }
          // A state the roots' code does not address can't order a reader after its writer: say which.
          if (shape && problems.length === 0 && shape.engine === "per-root" && shape.kind !== "atmos") warnings.push(...addressWarnings(repoDir, findRoots(repoDir, config.roots)));
          // A roots glob keeps out the directories a root calls as local modules; say how many.
          if (shape && problems.length === 0 && config.roots && shape.engine === "per-root" && shape.kind !== "atmos" && shape.kind !== "terragrunt") {
            const left = modulesLeftOut(repoDir, config.roots);
            if (left.length > 0) warnings.push(`roots left out ${left.length} matched ${left.length === 1 ? "directory" : "directories"} that a root calls as a local module: ${left.join(", ")}; name one by its exact path to plan it as a root`);
          }
          // A root whose required_version range excludes the version its job runs, with the version entry that fixes it.
          if (shape && problems.length === 0 && !config.projects && shape.engine === "per-root" && shape.kind !== "atmos" && shape.kind !== "terragrunt") {
            const found = findRoots(repoDir, config.roots);
            const binary = config.binary ?? shape.binary(found).value;
            warnings.push(...conflictNotes(rangeConflicts(repoDir, found, binary, config.version, jobVersionOf(repoDir, binary, config.version))));
          }
          if (!config.projects && config.terragrunt?.credentials) warnings.push(...credentialWarnings(config.terragrunt.credentials));
          // One apply job per identity: groups whose jobs carry the same token subject get a tip, never a warning.
          // Only a config that can split into groups looks for its roots, and a tip never fails the check.
          const groupable = Boolean(config.environments || config.oidc?.roles || config.oidc?.gcp?.roles || config.oidc?.azure?.roles);
          if (shape && problems.length === 0 && shape.kind !== "terragrunt" && groupable) {
            try {
              const roots = shape.kind === "atmos" ? atmosInstances(await describeStacks(repoDir)).map((i) => i.path) : findRoots(repoDir, config.roots);
              const forge = config.forge ?? detectForge(repoDir)?.value;
              const groups = applyGroups(config, roots);
              const tip = sharedSubjectTip(groups, forge);
              if (tip) tips.push({ rule: SHARED_SUBJECT_TIP, message: tip });
              // Runners, apply identities and audiences two environments share (./environment-tips.ts).
              tips.push(...environmentTips(groups, config, forge));
            } catch {
              // The roots could not be listed (no Atmos on the path): no tip.
            }
          }
          // Plan and apply jobs on one self-hosted runner: a tip, read from runner alone, with or without groups.
          if (problems.length === 0) {
            const tip = planApplyRunnerTip(config, config.forge ?? detectForge(repoDir)?.value);
            if (tip) tips.push(tip);
          }
          // Each earlier spelling of a key in chant's vocabulary, named with its key.
          for (const w of configWarnings(config)) if (!warnings.includes(w)) warnings.push(w);
          // agent.token_env without agent.login: the agent's account can approve a change (./involved.ts).
          for (const agent of [config.agent, ...Object.values(config.projects ?? {}).map((p) => (p as { agent?: typeof config.agent }).agent)]) {
            const w = agentLoginWarning(agent);
            if (w && !warnings.includes(w)) warnings.push(w);
          }
          // apply.when: release: what a release cannot carry, and whether the committed workflows deliver another way.
          if (!config.projects) {
            const plain = shape && problems.length === 0 && shape.kind !== "terragrunt" && shape.kind !== "atmos";
            const delivered = delivery(repoDir, resolveRepo(config), plain ? findRoots(repoDir, config.roots) : undefined);
            problems.push(...delivered.problems);
            if (delivered.kept.length > 0) keptApply = delivered.settings.apply;
            const change = deliveryChange(repoDir, delivered.settings);
            warnings.push(...[...delivered.kept, ...(change?.lines ?? [])].map((l) => l.trim()), ...unreadSettings(delivered.settings));
          }
          // Each default that moved for this repository's config, with the setting that keeps the one before. A repo kept on merge is read as one that says so.
          for (const n of movedDefaults(repoDir, { ...config, ...(keptApply ? { apply: keptApply } : {}) })) if (!warnings.includes(n)) warnings.push(n);
          // The trust each apply identity needs, until identity.apply_trust confirms it.
          if (problems.length === 0) warnings.push(...applyTrustWarnings(config, repoDir, relative(cwd, resolve(path)) || path, shape && shape.engine === "per-root" && shape.kind !== "atmos" && shape.kind !== "terragrunt" ? findRoots(repoDir, config.roots) : null, shape?.kind === "terragrunt"));
          // The approval mode this checkout holds, and where it comes from; a wave reads it at base.
          approval = checkoutApproval(dirname(resolve(path)), config);
          // Migrations need a generated pipeline whose apply jobs may write chant/lifecycle.
          problems.push(...migrationPipelineProblems(dirname(resolve(path))));
        } catch (e) {
          if (!(e instanceof ConfigError)) throw e;
          problems = e.problems ?? [e.message];
        }
        const file = relative(cwd, resolve(path)) || path;
        if (json) return emit(envelope("config check", problems.length ? USAGE_EXIT : 0, { file, ok: problems.length === 0, problems, ...(warnings.length ? { warnings } : {}), ...(tips.length && problems.length === 0 ? { tips } : {}), ...(access && problems.length === 0 ? { state_access: access.roles } : {}), ...(approval && problems.length === 0 ? { approval } : {}) }));
        if (problems.length === 0) {
          console.log(`${file}: ok`);
          if (approval) console.log(`approval: ${approval.mode} (${approval.source})${approval.note ? `\nnote: ${approval.note}` : ""}`);
          if (access) {
            console.log("state access:");
            for (const r of access.roles) console.log(`  ${r.role} (${r.cloud ? `${r.cloud}, ` : ""}${r.stage}, ${r.environment}): ${r.states.length ? r.states.join(", ") : "no state named in code"}${r.reads.length ? `; reads ${r.reads.join(", ")}` : ""}`);
          }
          for (const t of tips) console.log(`tip (${t.rule}): ${t.message}`);
        } else console.error(`${file}: ${problems.length} problem(s)\n  ${problems.join("\n  ")}`);
        if (warnings.length) console.error(`${file}: ${warnings.length} warning(s)\n  ${warnings.join("\n  ")}`);
        // A config with problems is a config error: 1 under chant's table (chant#4553, ruling C), 2 before it.
        return problems.length ? USAGE_EXIT : 0;
      }
      case "forge": {
        if (args[0] !== "check") throw new ConfigError("usage: terragucci forge check [--config <file>] [--json]");
        const path = str(flags, "config") ?? findConfig(cwd);
        if (!path) throw new ConfigError("no terragucci config here; pass --config <file>");
        const result = await forgeCheck(
          resolve(path),
          relative(cwd, resolve(path)) || path,
          {
            ...(str(flags, "project") ? { project: str(flags, "project") } : {}),
            ...(str(flags, "forge") ? { forge: str(flags, "forge") } : {}),
            ...(str(flags, "repo") ? { repo: str(flags, "repo") } : {}),
            ...(str(flags, "default-branch") ? { defaultBranch: str(flags, "default-branch") } : {}),
            ...(str(flags, "owner-id") ? { ownerId: str(flags, "owner-id") } : {}),
            ...(str(flags, "repo-id") ? { repoId: str(flags, "repo-id") } : {}),
            noRoots: flags["no-roots"] === true,
            requireClouds: flags["require-clouds"] === true,
          },
          { fetch: globalThis.fetch, env: process.env },
        );
        const code = forgeCheckExit(result);
        if (json) return emit(envelope("forge check", code, result));
        console.log(describeForgeCheck(result));
        return code;
      }
      case "":
      case "help":
      case "--help":
        console.log(USAGE);
        return cmd === "" ? USAGE_EXIT : 0;
      default:
        console.error(`unknown command "${cmd}"\n\n${USAGE}`);
        return USAGE_EXIT;
    }
  } catch (e) {
    if (e instanceof ConfigError || e instanceof RenderError || e instanceof StoreError || e instanceof StateSourceError) {
      if (json) return emit(envelope(envelopeCommand(cmd, args), USAGE_EXIT, null, e.message));
      console.error(`terragucci: ${e.message}`);
      return USAGE_EXIT;
    }
    throw e;
  }
}

/** Run when this file is the program, however it was reached (npm links bins through symlinks). */
function isEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) {
  // Exit once stdout and stderr have flushed: on a pipe, writes are queued, and
  // exiting straight away cuts the output off at 64 KB.
  main(process.argv.slice(2)).then((code) => {
    process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
  });
}
