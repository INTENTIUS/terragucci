/**
 * What a rollout asks each project's forge: chant's rollout forge
 * (`@intentius/chant/rollout`) in terragucci's words, with the same `fetch`
 * the rest of terragucci uses, terragucci's drift issue, and `comment_allow`'s
 * `skip-soak` list over who may skip a soak.
 */
import { appliedState as chantAppliedState, rolloutForge, type CommitCheck, type RolloutForge } from "@intentius/chant/rollout";
import type { Fetch, ForgeTarget } from "../forge";
import { productWords } from "../ci-words";
import { openDriftIssues } from "../report/drift";
import { mayRun, teamReads, type CommentAllow, type TeamReads } from "../comment-allow";

export type { CommitCheck, ListedPullRequest, RolloutForge, SoakSkip, WavePullRequest } from "@intentius/chant/rollout";

/**
 * `allow` is the repository's `comment_allow`: its `skip-soak` (or `default`)
 * list narrows who may skip a soak beyond write access. `teams` reads team
 * membership; the default reads the forge with the target's token, or
 * TG_TEAM_TOKEN when the environment has one.
 */
export function fetchForge(fetch: Fetch, t: ForgeTarget, o: { allow?: CommentAllow; teams?: TeamReads; env?: NodeJS.ProcessEnv } = {}): RolloutForge {
  const teams = o.teams ?? teamReads({ kind: t.kind, apiBase: t.apiBase, token: (o.env ?? process.env).TG_TEAM_TOKEN || t.token, ...(t.tokenHeader ? { tokenHeader: t.tokenHeader } : {}) }, fetch);
  const forge = rolloutForge(t, {
    fetch,
    words: productWords(),
    log: (line) => console.error(`terragucci: ${line.replace("is not counted", "not counted")}`),
    ...(o.allow
      ? {
          // The soak stays when the forge cannot say who is on the team: the log names why.
          async maySkip(login: string) {
            const listed = await mayRun(o.allow, "skip-soak", login, teams, "TG_TEAM_TOKEN");
            return listed.ok ? { ok: true as const } : { ok: false as const, reason: listed.reason };
          },
        }
      : {}),
  });
  return {
    ...forge,
    // Each drifted root has an issue of its own, and a soak's drift check holds on any that names one of its roots, so it reads them all.
    async openDriftIssue() {
      const open = await openDriftIssues(t, fetch);
      return open.length > 0 ? { url: open.map((i) => i.url).join(", "), body: open.map((i) => i.body).join("\n") } : undefined;
    },
  };
}

/** Whether a root has applied on a merge commit: its `apply/<root>` check, the `terragucci/apply` status, or every apply job. */
export const appliedState = (checks: readonly CommitCheck[], root: string): CommitCheck["state"] => chantAppliedState(checks, root, productWords());
