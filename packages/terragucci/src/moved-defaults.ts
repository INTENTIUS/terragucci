/**
 * The defaults that moved, as `config check` says them: one line for each
 * default that changed what terragucci does with this repository's config,
 * and the setting that keeps the one before. The texts are chant's
 * (`movedProductDefaults`), the same in every product.
 */
import { agentGuardSettings, CLAUDE_SETTINGS_LOCAL, CLAUDE_SETTINGS_SHARED } from "@intentius/chant/agent-guard";
import { movedProductDefaults } from "@intentius/chant/product/defaults";
import { productWords } from "./ci-words";
import type { ProjectSettings, TerragucciConfig } from "./config";
import { detectForge } from "./detect";

/** The ids that never moved on a Prow flow: its approvals are the ledger's whatever the rules ask. */
const NOT_ON_PROW = new Set(["stage.approval source with rules"]);

/** One notice per moved default, each once; a control repo's projects are read with the shared settings under them. */
export function movedDefaults(repo: string, config: TerragucciConfig): string[] {
  const { projects, defaults, ...own } = config;
  const each: ProjectSettings[] = projects ? Object.values(projects).map((p) => ({ ...defaults, ...p })) : [own];
  // The guard's notices are for one written before its settings file moved: writing it again, in the shared file, answers them.
  const hooks = agentGuardSettings(repo, "terragucci");
  const guard = hooks.includes(CLAUDE_SETTINGS_LOCAL) && !hooks.includes(CLAUDE_SETTINGS_SHARED);
  const out = new Set<string>();
  for (const settings of each) {
    const forge = settings.forge ?? detectForge(repo)?.value;
    for (const m of movedProductDefaults(settings as Record<string, unknown>, { words: productWords(), guard, ...(forge ? { forge } : {}) })) {
      if (settings.runtime === "prow" && NOT_ON_PROW.has(m.id)) continue;
      out.add(m.notice);
    }
  }
  return [...out];
}
