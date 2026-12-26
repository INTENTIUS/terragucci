/**
 * The waves of a rollout are chant's (`planRolloutWaves`): every project's
 * canaries, then roots pinned to a yanked version, then each project's
 * dependency order. terragucci's part is `waves.canary`, whose globs it
 * matches as it matches every other root glob.
 */
import { planRolloutWaves, type ProjectRoots, type RolloutWave } from "@intentius/chant/rollout/waves";
import { globMatch } from "../detect";

/** The roots that `waves.canary` names. */
export const canaryRoots = (roots: readonly string[], globs: readonly string[]): string[] => roots.filter((r) => globs.some((g) => globMatch(g, r)));

/** The waves across one project or many, with each project's `canary` as globs. */
export const planWaves = (projects: readonly ProjectRoots[]): RolloutWave[] => planRolloutWaves(projects.map((p) => ({ ...p, canary: canaryRoots(p.roots, p.canary) })));
