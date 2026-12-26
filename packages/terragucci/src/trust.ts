/**
 * `.chant/trust.json` for terragucci.yml's `evidence` key (terragucci issue
 * 1413), as `terragucci init` plans it. chant reads the file at base and
 * plans every piece of it (`@intentius/chant/product/trust-plan`); terragucci
 * names what goes in:
 *
 *   refs      the ref gate's rule for the default branch, from chant's
 *             `refGateInitPlan` (`@intentius/chant/ref-gate-init`): the
 *             `plan` and `policy` checks the plan note job signs, and the
 *             `pre-push` hook in this clone
 *   keyless   with `evidence.identity: oidc`, the workflow's identity on the
 *             default branch (`ciRunnerIdentity`, `withRunnerIdentity`)
 *   local     with `evidence.local: true`, the check hooks by name under
 *             `local.checks`, so a hook proven on a person's machine is
 *             skipped in CI
 *
 * A file already there is merged into: a rule, an identity or a local check
 * it has is kept as it is. Without `evidence` init plans no trust file.
 *
 * The rule names no check hook: the check job's hooks are not signed by a
 * runner (terragucci's check job is its own; chant's check evidence job comes
 * with chant's check job, chant issue 5066), so a rule that named one would
 * refuse every push.
 */
import { execFileSync } from "node:child_process";
import type { PipelineEvidence } from "@intentius/chant/ci-evidence-jobs";
import type { PlannedFile } from "@intentius/chant/planned-files";
import { trustPlan as chantTrustPlan, type TrustNote } from "@intentius/chant/product/trust-plan";
import { TRUST_CONFIG_PATH } from "@intentius/chant/workspace/trust/policy";
import type { ForgeName } from "./config";
import { remoteRepository } from "./remote";

export const TRUST_FILE = TRUST_CONFIG_PATH;

/** The command the ref gate's refusal names for the plan's checks. */
export const PLAN_EVIDENCE_COMMAND = "/terragucci plan on the pull request";

/** The workflow file whose jobs sign, as the forge's certificate names it. */
export function signingWorkflow(forge: ForgeName): string {
  return forge === "gitlab" ? ".gitlab-ci.yml" : forge === "forgejo" ? ".forgejo/workflows/terragucci.yml" : ".github/workflows/terragucci.yml";
}

export interface TrustInput {
  forge: ForgeName;
  evidence: PipelineEvidence;
  /** `evidence.local`. */
  local: boolean;
  /** The check hooks by name, as `terragucci ci check` runs them. */
  hooks: string[];
  /** A self-hosted forge's base URL (`url` in terragucci.yml). */
  server?: string;
}

export interface TrustPlan {
  files: PlannedFile[];
  notes: string[];
}

function git(repo: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", repo, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The default branch: origin's HEAD, else the branch checked out, else main. */
export function defaultBranchOf(repo: string): string {
  const head = git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (head) return head.replace(/^origin\//, "");
  return git(repo, ["symbolic-ref", "--short", "HEAD"]) ?? "main";
}

/** A note of chant's under the setting it is about; one that names the setting itself stays as it is. */
function noteLine({ kind, text }: TrustNote): string {
  if (kind === "no-hooks" || kind === "no-checkout") return text;
  return `${kind === "local-keys" ? "evidence.local" : "evidence"}: ${text}`;
}

/**
 * The trust file and the `pre-push` hook for `input`, planned in `repo`.
 * Throws when the result is not a trust config chant reads.
 */
export function trustPlan(repo: string, input: TrustInput): TrustPlan {
  const repository = remoteRepository(git(repo, ["remote", "get-url", "origin"]))?.path;
  const plan = chantTrustPlan(repo, {
    ...input,
    ...(repository ? { repository } : {}),
    branch: defaultBranchOf(repo),
    workflow: signingWorkflow(input.forge),
    workflowName: "terragucci",
    config: "terragucci.yml",
    checks: ["plan", "policy"].map((check) => ({ check, command: PLAN_EVIDENCE_COMMAND })),
    chant: "terragucci",
    gate: "first",
    withoutGate: "stop",
    reformat: false,
  });
  return { files: plan.files, notes: plan.notes.map(noteLine) };
}
