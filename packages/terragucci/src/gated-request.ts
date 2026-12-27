/**
 * The state operations outside waves on chant (terragucci#1282, chant#4618):
 * a lock release, a state export and a standalone migration ask, spend and
 * finish chant's gated request (chant#4551) through the terraform lexicon's
 * `state-ops`, `state-export` and `state-unlock` (chant#4618, #4804), and run
 * the binary through its fixed operations. The `done.jsonl` lines older
 * releases wrote stay readable; nothing writes them.
 *
 * What changes with chant's gate, by its ruling: chant computes the digest
 * over the request (so a request pending at the switch is asked again), and
 * the requester's own approval never counts, for a lock release and a
 * migration too. The ops and the gates are the same as before (`tf-unlock`,
 * `tf-state-export`, `tf-migrate`, gate the root or the migration), so
 * `terragucci approve unlock|export|migrate` approves them.
 */
import { spawnSync } from "node:child_process";
import * as gatedRequestLib from "@intentius/chant/lifecycle/gated-request";
import * as stateOpsLib from "@intentius/chant-lexicon-terraform/state-ops";
import * as actionOpsLib from "@intentius/chant-lexicon-terraform/action-ops";
import type { ChantGatedStateOpResult, ChantRootRun, ChantStateOps } from "./chant-next";
import type { ApprovalRule } from "./approval";
import type { GatedRequestRules } from "@intentius/chant/lifecycle/gated-request";

/** The terraform lexicon's state operations (chant#4618), its day-2 action (chant#4653) and chant's gated requests (chant#4551). */
export const stateOps: ChantStateOps = { ...gatedRequestLib, ...stateOpsLib, ...actionOpsLib };
export type { ChantGatedStateOpResult, ChantStateOps };

/**
 * The rules a request is decided by: the mode at base and `approval_rules` as
 * chant's quorum. chant hands the quorum to the gate it judges every wave
 * with, `all` and `any` groups too, and its type names the rules alone.
 */
export function requestRules(rule: Pick<ApprovalRule, "mode" | "approvalRules">): GatedRequestRules {
  return { mode: rule.mode as GatedRequestRules["mode"], ...(rule.approvalRules?.length ? { quorum: rule.approvalRules as GatedRequestRules["quorum"] } : {}) };
}

/** terragucci's synchronous exec, as the lexicon's operations take one. */
export function asyncExec(exec: (binary: string, args: string[], dir: string, env: NodeJS.ProcessEnv) => { status: number; stdout?: string; out: string }): NonNullable<ChantRootRun["exec"]> {
  return async (binary, args, dir, env) => {
    const r = exec(binary, args, dir, env);
    return { code: r.status, stdout: r.stdout ?? r.out, out: r.out };
  };
}

/** The last lines of a binary's output, from a lexicon operation's error. */
export const opMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Bring this checkout's `chant/lifecycle` up to origin's, fast-forward only,
 * before a request that carries an attachment. chant stores the attachment
 * on the local branch before it fetches (requestGate writes it, then
 * evaluateGate reads the ledger), so on a branch behind origin, as it is
 * once someone approved from another clone, the attachment's commit would
 * sit beside origin's history and chant then refuses the ledger as
 * diverged. A branch that is absent, ahead or diverged is left for chant to
 * judge, as before.
 */
export function syncLocalLedger(repo: string): void {
  spawnSync("git", ["fetch", "-q", "origin", "chant/lifecycle:chant/lifecycle"], { cwd: repo, encoding: "utf-8", stdio: "ignore" });
}
