/**
 * terragucci's words for chant's product pipeline (chant#4550,
 * terragucci#1282): the names terragucci shows people, which chant fills into
 * its own statuses, comment grammar, approve lines and note.
 *
 * Every name is the one terragucci has always used, so branch protection that
 * requires `terragucci/plan`, comments written `/terragucci apply wave-2`, and
 * the approvals already on `_gates/tf-apply.jsonl` under `wave-<k>` keep
 * counting across the switch.
 *
 * chant reads these through `@intentius/chant/ci-product`.
 */
import { assertProductWords, CI_PRODUCT_COMMANDS, productStatusContext, type CiProductCommand, type CiProductWords } from "@intentius/chant/ci-product-words";

/** ./comment.ts ATLANTIS_COMMENTS_ENV, written out so comment.ts can import this file without a cycle. */
const ATLANTIS_COMMENTS_ENV = "TG_ATLANTIS_COMMENTS";

/** The op the waves record under: their gates stay `tf-apply` / `wave-<k>`. Kept in step with ./chant-waves.ts WAVES_OP. */
const WAVES_OP = "tf-apply";

/** The words, in the shape of chant's `CiProductWordsInput`. */
export const TERRAGUCCI_WORDS = {
  product: "terragucci",
  noun: ["root", "roots"] as [string, string],
  // `reject` (chant#5354): `/terragucci reject [--stage <stage>] <reason>` turns down the release a stage's gate waits on.
  commands: { plan: "plan", apply: "apply", lock: "lock", unlock: "unlock", agent: "agent", reject: "reject" } as Record<string, "plan" | "apply" | "lock" | "unlock" | "agent" | "reject">,
  // atlantis_comments: true sets TG_ATLANTIS_COMMENTS=1 on every job, and only then do these read as terragucci's.
  aliases: [
    { from: "atlantis plan", command: "plan" as const, when: ATLANTIS_COMMENTS_ENV },
    { from: "atlantis apply", command: "apply" as const, when: ATLANTIS_COMMENTS_ENV },
  ],
  approve: "terragucci approve {gate} --plan {digest} {sign}",
  // The plan note's line for a denial a listed approver may override (chant#4810), as ../override.ts overrideCommand writes it.
  override: 'terragucci override {target} --rule {rule} --reason "<why>" {sign}',
  // The reject line a comment answers with where it cannot record the rejection itself (a sealed stage), as `terragucci reject` takes it.
  reject: "terragucci reject {op} {gate} --plan {digest} --reason {reason} {sign}",
  op: WAVES_OP,
  gateName: "wave-{k}",
  approval: "per-wave" as const,
  adoptMarkers: ["<!-- terragucci:waves -->"],
  bin: "npx --no-install terragucci",
  // chant#4610: the source and header prefix terragucci's webhooks have always carried. The wave label is every product's.
  notify: {
    source: "terragucci",
    wave: "wave {k} ({name}) of {spec}",
    headers: "x-terragucci",
    // chant#4818: the labels of the Slack and Teams messages, and the drift notice's Re-plan button.
    message: {
      targets: "Roots",
      noTargets: "see the run",
      reason: "Outcome",
      again: "run the wave again",
      wave: "Wave",
      teamsReport: false,
      rerun: { label: "Re-plan", action: "terragucci-replan", block: "terragucci-drift" },
    },
  },
};

/** The word `respond.commit: true` answers: `/terragucci fmt` (./render-commit.ts). */
export const COMMIT_WORD = "fmt";

/**
 * TERRAGUCCI_WORDS plus {@link COMMIT_WORD}, for the commit comment's own
 * jobs and for the GitLab poll that starts them. TERRAGUCCI_WORDS leaves it
 * out, since chant refuses a word no job of the pipeline answers.
 */
export function commitWords() {
  const commands: Record<string, CiProductCommand> = { ...TERRAGUCCI_WORDS.commands, [COMMIT_WORD]: "commit" };
  return { ...TERRAGUCCI_WORDS, commands };
}

let checked: CiProductWords | undefined;

/** TERRAGUCCI_WORDS with every slot filled, as chant's `assertProductWords` checks them. */
export function productWords(): CiProductWords {
  return (checked ??= assertProductWords(TERRAGUCCI_WORDS));
}

/** The words the GitLab poll reads notes with when `respond.commit` is on: `action` and `fmt` beside TERRAGUCCI_WORDS. */
export function commitProductWords(): CiProductWords {
  const words = commitWords();
  return assertProductWords({ ...words, commands: { ...words.commands, action: "action" } });
}

let withAction: CiProductWords | null | undefined;

/**
 * The words a comment is read with: TERRAGUCCI_WORDS plus `action`
 * (`/terragucci action <root> <address>`, terragucci#1310) when the installed
 * chant's grammar has the command (chant#4653). Null on a chant without it:
 * ./comment.ts then reads the action form itself.
 *
 * The pipeline's words stay TERRAGUCCI_WORDS. chant's product pipeline
 * refuses a word mapped onto `action` with no job for it, and the action runs
 * in a workflow of terragucci's own (./render.ts actionWorkflow), so `action`
 * is left out of the words the pipeline is written with.
 */
export function commentProductWords(): CiProductWords | null {
  if (withAction !== undefined) return withAction;
  const commands = CI_PRODUCT_COMMANDS as readonly string[];
  withAction = commands.includes("action") ? assertProductWords({ ...TERRAGUCCI_WORDS, commands: { ...TERRAGUCCI_WORDS.commands, action: "action" } }) : null;
  return withAction;
}

/**
 * terragucci's status context for a stage: `terragucci/plan`,
 * `terragucci/apply`, `terragucci/lock`, named by chant's
 * `productStatusContext` from TERRAGUCCI_WORDS.
 */
export function terragucciStatus(stage: "plan" | "apply" | "lock" | "approval" | "control"): string {
  return productStatusContext(productWords(), stage);
}
