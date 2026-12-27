/**
 * The `--json` contract. Every command that takes `--json` prints exactly one
 * JSON object on stdout and nothing else; progress and tool output stay off
 * stdout. chant writes the object (`@intentius/chant/product/envelope`), and
 * `schema` changes only when a field is removed or changes meaning.
 */
import { CHANT_EXIT, type ChantExitName } from "@intentius/chant/exit-codes";
import { envelope as chantEnvelope, PRODUCT_ENVELOPE_NAMES, type ENVELOPE_SCHEMA, type EnvelopeNames, type EnvelopeStatus } from "@intentius/chant/product/envelope";

/** The envelope every product on chant prints, with terragucci's earlier `exit` kept beside `exitCode`. */
const NAMES: EnvelopeNames = { ...PRODUCT_ENVELOPE_NAMES, exit: "both" };

/** The commands that take `--json`. */
export const ENVELOPE_COMMANDS = ["init", "control", "plan", "drift", "config", "forge", "guard", "rollout", "respond", "query", "audit", "modules", "templates", "request"];

/** chant's name for the exit code, with `done` written `ok`. */
export type ExitClass = Exclude<EnvelopeStatus, "done">;

/** What each of chant's codes means in terragucci, for the help text. A code chant adds fails the typecheck here. */
const EXIT_MEANINGS: Record<ChantExitName, string> = {
  done: "done",
  failed: "one or more projects or roots failed, or a usage or config error",
  drift: "drift found",
  waiting: "waiting on an approval or on a rollout's pull request",
  moved: "a wave's plans changed after its approval, so the moved roots were not applied",
  held: "another run holds a resource or lock the command needs",
  superseded: "a newer push applies instead",
  denied: "the policy denied the plan and no override counts",
  declined: "a decision point was answered with an answer the gate does not pass on",
  misplaced: "check-job refused: the job runs where its environment's apply is not set to run, or check-runner refused: the job's runner was not started for it",
};

/** The help text's exit codes: every code in chant's table. */
export const EXIT_HELP = `Exit codes: ${Object.entries(CHANT_EXIT)
  .map(([name, code]) => `${code} ${EXIT_MEANINGS[name as ChantExitName]}`)
  .join("; ")}.`;

export interface Envelope {
  schema: typeof ENVELOPE_SCHEMA;
  command: string;
  /** Whether the command exited 0. */
  ok: boolean;
  /** The process exit code, from chant's table (`CHANT_EXIT`); a usage or config error is 1. */
  exitCode: number;
  /** `exitCode` under the name it had first. */
  exit: number;
  status: ExitClass;
  /** The command's result; null when it could not run. */
  results: unknown;
  /** Why it could not run, when `results` is null. */
  error?: string;
}

/** The envelope for `command`. A code outside chant's table has the status `failed`. */
export function envelope(command: string, exit: number, results: unknown, error?: string): Envelope {
  const e = chantEnvelope(command, exit, results, { names: NAMES, ...(error !== undefined ? { error } : {}) }) as unknown as Envelope;
  return e.status === undefined ? { ...e, status: "failed" } : e;
}
