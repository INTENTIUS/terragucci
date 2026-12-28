/**
 * The defaults that moved: one line for each default that changed what
 * terragucci does with this repository's config, and the setting that keeps
 * the one before. The texts are chant's (`noticesBeforeWriting`), the same in
 * every product. `config check` lists them (movedDefaults); a command that
 * writes a repo's pipeline says them, and a change of delivery with them,
 * before it writes (movedNotices).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { agentGuardSettings, CLAUDE_SETTINGS_LOCAL, CLAUDE_SETTINGS_SHARED } from "@intentius/chant/agent-guard";
import { noticesBeforeWriting } from "@intentius/chant/product/defaults";
import { productWords } from "./ci-words";
import type { ProjectSettings, TerragucciConfig } from "./config";
import { deliveryChange, type DeliveryChange } from "./delivery";
import { detectForge } from "./detect";
import { PROW_JOBS_PATH } from "./prow-config";
import { PIPELINE_PATHS } from "./render";

/**
 * One notice per moved default, each once. `config` is as the person wrote
 * it: chant reads a default from a key left out, and a control repo's
 * projects one at a time over the shared settings, naming them.
 */
export function movedDefaults(repo: string, config: TerragucciConfig): string[] {
  // The guard's notices are for one written before its settings file moved: writing it again, in the shared file, answers them.
  const hooks = agentGuardSettings(repo, "terragucci");
  const guard = hooks.includes(CLAUDE_SETTINGS_LOCAL) && !hooks.includes(CLAUDE_SETTINGS_SHARED);
  const forge = detectForge(repo)?.value;
  return noticesBeforeWriting(config as Record<string, unknown>, { words: productWords(), guard, ...(forge ? { forge } : {}) });
}

/** What changes for a repo whose pipeline is written again. */
export interface MovedNotices {
  /** Each moved default once, then the change of delivery, then the apply identities' trust. */
  lines: string[];
  delivery?: DeliveryChange;
  /** The apply identities' trust, as `lines` ends with it. */
  trust?: string;
}

/**
 * What a command that writes `repo`'s pipeline says before it writes. A repo
 * with no pipeline committed has run nothing under the earlier defaults, so
 * nothing moved for it. `own` holds the settings as the config has them, and
 * `delivered` the ones the repo delivers with (./delivery.ts); `control` when
 * they are a control repo's for this project. `trust` is the notice of the
 * apply identities' trust (./apply-trust.ts), the last line.
 */
export function movedNotices(repo: string, own: ProjectSettings, delivered: ProjectSettings, o: { control?: boolean; trust?: string } = {}): MovedNotices {
  const written = [...Object.values(PIPELINE_PATHS), own.prow?.path ?? PROW_JOBS_PATH].some((p) => existsSync(join(repo, p)));
  const change = deliveryChange(repo, delivered, o);
  return {
    lines: [...(written ? movedDefaults(repo, { ...own, ...(delivered.apply ? { apply: delivered.apply } : {}) }) : []), ...(change?.lines ?? []), ...(o.trust !== undefined ? [o.trust] : [])],
    ...(change ? { delivery: change } : {}),
    ...(o.trust !== undefined ? { trust: o.trust } : {}),
  };
}

/** The notices as the lines a command prints on stderr, under `as`: each names terragucci once, and a line that goes on from the one above keeps its indent. */
export function printMoved(lines: readonly string[], as = "terragucci"): void {
  for (const l of lines) console.error(l.startsWith("  ") ? l : `${as}: ${l.replace(/^terragucci: /, "")}`);
}
