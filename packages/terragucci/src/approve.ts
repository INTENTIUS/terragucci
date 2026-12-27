/**
 * `terragucci approve [wave-<k>]`: approve a waiting wave from a checkout,
 * without copying its digest by hand.
 *
 * It fetches `chant/lifecycle`, finds the waves waiting (each gate's newest
 * pending fact with no approval of its digest after it), prints what the
 * chosen wave will do from the report it kept beside the ledger, and runs
 * `chant approve tf-apply wave-<k> --plan <digest>`, with `--sign` under
 * `approval: sealed`. With one wave waiting it needs no argument. It binds
 * the digest the wave planned, so it approves those plans and no others.
 * `--plan <digest>` pins the digest a person read (in a chat message, a plan
 * note or a report): approve runs only when a wave waits for exactly that
 * digest, and otherwise exits 1 naming the digest waiting, so plans that
 * moved since are never approved in their place. `--dry-run` prints the
 * command and runs nothing.
 *
 * `terragucci override <root> --rule <id>... --reason <text>` does the same
 * for a root the policy denied in a `tf-apply` wave (./override.ts): it finds
 * the denial the wave recorded, checks the rules named are exactly the rules
 * that denied the plan, and runs chant's override gate command, `chant
 * approve policy-override <root> --rule <id>... --reason <reason>`, with
 * `--sign` under `approval: sealed`.
 *
 * `terragucci approve <migration>` approves a state migration that wave 1
 * waits on (./migrate.ts): `chant approve tf-migrate <name> --plan <digest>`,
 * with what the migration moves from the plan record it kept. With one gate
 * waiting, wave or migration, it needs no argument, and `--plan` finds a
 * migration by its digest as it finds a wave. Then it resumes wave 1.
 *
 * `terragucci approve action <root> --plan <digest>` approves a day-2
 * action's request (./action.ts): chant's `tf-action` gate of
 * `<root>:<address>`, found by the root and the digest. An approval by the
 * person who asked is refused before chant runs.
 *
 * `terragucci approve export|unlock <root> --plan <digest>` and
 * `terragucci approve ephemeral <pr> --plan <digest>` approve the other gates
 * a person answers: a state export request (./export.ts), the release of a
 * state lock (./unlock.ts) and a pull request's ephemeral copy
 * (./ephemeral.ts). Each but the copy checks that the gate's newest request
 * waits for that digest, then runs `chant approve <op> <gate> --plan
 * <digest>`. The copy runs `chant approve pr-<n> pr-env --plan <digest>`. The
 * keyword form needs the root or pull request after it, so a migration named
 * export, unlock or ephemeral is still approved by `terragucci approve
 * <migration>` alone.
 *
 * chant runs from the @intentius/chant package terragucci depends on, so
 * installing terragucci is enough (chantCommand).
 *
 * A person runs either, at a shell: chant refuses a gate approval made over
 * MCP or ACP, whatever wraps it.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { samePlanDigest } from "@intentius/chant/lifecycle/plan-digest";
import { APPLY_OP, LEDGER_READ_REF, readLedger, runOf, storedReport, waveGate, type GateLedger } from "./apply";
import { PIPELINE_FILE } from "@intentius/chant/pipeline";
import { OVERRIDE_LEDGER, OVERRIDE_OP, recordedDenials, sortedRules } from "./override";
import { declaredHardMandatory, governingPolicy, planEngineHardWhy, resolvePolicySettings } from "./report/policy";
import { checkoutApproval } from "./approval";
import { reportRuleLine } from "./approval";
import type { ReportApprovalRule } from "./report/schema";
import { ConfigError, findConfig, loadConfig, resolveRepo, type Approval } from "./config";
import type { Fetch } from "./forge";
import { pullRequestApproval } from "./approve-pull-request";
import { originOf, resumeAfterApproval } from "./resume";
import { keptPath, MIGRATE_LEDGER, MIGRATE_OP } from "./migrate";
import { gatedRequestAttachmentPath } from "@intentius/chant/lifecycle/gated-request";
import { EXPORT_LEDGER, EXPORT_OP } from "./export";
import { UNLOCK_LEDGER, UNLOCK_OP } from "./unlock";
import { ACTION_LEDGER, ACTION_OP, approveActionArgs } from "./action";
import { ephemeralOp } from "./ephemeral";
import { PR_ENV_GATE } from "@intentius/chant/components/pr-environment";
import { chantCommand } from "@intentius/chant/chant-install";
import type { GateRunLocator } from "@intentius/chant/gate-resume-run";

export interface WaitingWave {
  wave: number;
  digest: string;
  since: string;
  expiresAt: string;
  description?: string;
  /** The run or pipeline that waited, and the commit it planned, when the pending fact names them. */
  runId?: string;
  commit?: string;
  /** Where chant recorded the job that waits, which a resume starts again. */
  resume?: GateRunLocator;
  /** The decision point question the wave waits on, when its gate asks one (./point-gate.ts): an answer passes it, not an approval. */
  question?: string;
  /** Where each `approval_rules` entry the wave takes stood when it last ran. */
  rules?: ReportApprovalRule[];
}

const at = (iso: string): number => new Date(iso).getTime();

/** The waves waiting: each gate's newest pending fact whose digest no approval at or after it names. Lowest wave first. */
export function waitingWaves(ledger: GateLedger): WaitingWave[] {
  const newest = new Map<string, GateLedger["pending"][number]>();
  for (const p of ledger.pending) {
    const before = newest.get(p.gate);
    if (/^wave-\d+$/.test(p.gate) && p.planDigest && (!before || at(p.timestamp) >= at(before.timestamp))) newest.set(p.gate, p);
  }
  const out: WaitingWave[] = [];
  for (const [gate, p] of newest) {
    const answered = ledger.resolutions.some((r) => r.gate === gate && r.planDigest === p.planDigest && at(r.timestamp) >= at(p.timestamp));
    if (answered) continue;
    out.push({ wave: Number(gate.slice(5)), digest: p.planDigest!, since: p.timestamp, expiresAt: p.expiresAt, ...(p.description ? { description: p.description } : {}), ...(runOf(p) ? { runId: runOf(p) } : {}), ...(p.commit ? { commit: p.commit } : {}), ...(p.resume ? { resume: p.resume } : {}), ...(p.answer?.id ? { question: p.answer.id } : {}), ...(p.approval_rules?.length ? { rules: p.approval_rules } : {}) });
  }
  return out.sort((a, b) => a.wave - b.wave);
}

/** What the wave's kept report says it will do: its roots, and every destroy and replacement by name. */
export function describeStored(text: string | undefined): string[] {
  if (!text) return ["  (the wave kept no report of its plans; read them in its job's log or report)"];
  try {
    const r = JSON.parse(text) as { roots?: { path: string }[]; named?: { root: string; address?: string; action: string }[]; totals?: Record<string, number> };
    const lines = [`  roots: ${(r.roots ?? []).map((x) => x.path).join(", ") || "none"}`];
    const named = (r.named ?? []).filter((n) => n.action === "delete" || n.action === "replace");
    for (const n of named) lines.push(`  ${n.action === "delete" ? "destroys" : "replaces"} ${n.root}${n.address ? `: ${n.address}` : ""}`);
    if (named.length === 0) lines.push("  destroys and replaces nothing");
    return lines;
  } catch {
    return ["  (the wave's kept report could not be read)"];
  }
}

export interface ApproveOptions {
  /** `wave-<k>` or `<k>`. Default: the one wave waiting, or with `plan` the one waiting for that digest. */
  wave?: string;
  /** `--plan <digest>`: approve only a wave waiting for this digest. */
  plan?: string;
  /** `--sign [key]`: true for chant's own key lookup. Default: `--sign` under approval: sealed. */
  sign?: string | true;
  actor?: string;
  dryRun?: boolean;
  /** The chant executable. Default: the bin of the installed @intentius/chant package, else chant from node_modules/.bin, then the path. */
  chant?: string;
  /** `--no-resume`: approve only, and leave the wave to the resume job or a re-run. Default: resume it with the approver's token. */
  resume?: boolean;
  /** The forge calls of the resume. Default: fetch. */
  fetch?: Fetch;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

/**
 * Find the wave, say what it does, and run chant approve for its digest.
 * Returns chant's exit code (0 for a dry run), or 1 with no command when
 * `plan` names a digest no wave waits for.
 */
export async function approve(repo: string, o: ApproveOptions = {}): Promise<{ code: number; command: string; wave?: WaitingWave; migration?: WaitingMigration }> {
  const log = o.log ?? ((l: string) => console.log(l));
  const waiting = waitingWaves(readLedger(repo));
  // A state migration waits inside wave 1 on a gate of its own; it is approved the same way, by name or by digest.
  const migrations = waitingMigrations(readLedger(repo, MIGRATE_LEDGER));
  const named = o.wave !== undefined && !/^(?:wave-)?\d+$/.test(o.wave) ? o.wave : undefined;
  if (named !== undefined) {
    const m = migrations.find((x) => x.migration === named);
    if (!m) throw new ConfigError(`no migration ${named} waits for an approval${migrations.length ? `; waiting: ${migrations.map((x) => x.migration).join(", ")}` : ""}`);
    if (o.plan !== undefined && !samePlanDigest(m.digest, o.plan.trim())) {
      log(`not approved: migration ${named} waits for ${m.digest}, not ${o.plan.trim()}. The states moved since that digest; read the new proof, then approve its digest`);
      return { code: 1, command: "" };
    }
    return approveMigration(repo, m, o, log);
  }
  if (o.plan !== undefined && o.wave === undefined) {
    const m = migrations.find((x) => samePlanDigest(x.digest, o.plan!.trim()));
    if (m) return approveMigration(repo, m, o, log);
  }
  if (o.plan === undefined && o.wave === undefined && waiting.length + migrations.length === 1 && migrations.length === 1) return approveMigration(repo, migrations[0]!, o, log);
  if (o.plan === undefined && o.wave === undefined && waiting.length + migrations.length > 1 && migrations.length > 0) {
    throw new ConfigError(`${waiting.length + migrations.length} gates wait (${[...waiting.map((w) => waveGate(w.wave)), ...migrations.map((m) => `migration ${m.migration}`)].join(", ")}); name one: terragucci approve wave-<k> or terragucci approve <migration>`);
  }
  let chosen: WaitingWave | undefined;
  if (o.plan !== undefined) {
    const plan = o.plan.trim();
    if (!/^\S+$/.test(plan)) throw new ConfigError("--plan takes the digest to approve, such as jcs1-sha256:...");
    const k = o.wave === undefined ? undefined : Number(/^(?:wave-)?(\d+)$/.exec(o.wave)?.[1]);
    if (k !== undefined && (!Number.isInteger(k) || k < 1)) throw new ConfigError(`approve takes a wave as wave-<k> or <k>, not ${JSON.stringify(o.wave)}`);
    const candidates = k === undefined ? waiting : waiting.filter((w) => w.wave === k);
    chosen = candidates.find((w) => samePlanDigest(w.digest, plan));
    if (!chosen) {
      const what = k === undefined ? "no wave" : waveGate(k);
      const now = candidates.length > 0 ? `; waiting: ${candidates.map((w) => `${waveGate(w.wave)} for ${w.digest}`).join(", ")}` : k === undefined ? ": no wave waits for an approval" : " is not waiting";
      log(`not approved: ${what} waits for ${plan}${now}. The plans moved since that digest, or were approved and applied; read the waiting plans, then approve their digest`);
      return { code: 1, command: "" };
    }
  } else if (o.wave !== undefined) {
    const k = Number(/^(?:wave-)?(\d+)$/.exec(o.wave)?.[1]);
    if (!Number.isInteger(k) || k < 1) throw new ConfigError(`approve takes a wave as wave-<k> or <k>, not ${JSON.stringify(o.wave)}`);
    chosen = waiting.find((w) => w.wave === k);
    if (!chosen) throw new ConfigError(`${waveGate(k)} is not waiting${waiting.length ? `; waiting: ${waiting.map((w) => waveGate(w.wave)).join(", ")}` : ": no wave waits for an approval"}`);
  } else if (waiting.length === 1) {
    chosen = waiting[0];
  } else if (waiting.length === 0) {
    throw new ConfigError("no wave waits for an approval on chant/lifecycle");
  } else {
    throw new ConfigError(`${waiting.length} waves wait (${waiting.map((w) => waveGate(w.wave)).join(", ")}); name one: terragucci approve wave-<k>`);
  }
  const wave = chosen!;
  const configPath = findConfig(repo);
  const mode: Approval = checkoutApproval(repo, configPath ? await loadConfig(configPath) : {})?.mode ?? "ledger";
  log(`${waveGate(wave.wave)} waits for an approval of ${wave.digest}${wave.description ? ` (${wave.description})` : ""}, since ${wave.since}`);
  for (const l of describeStored(storedReport(repo, wave.wave, wave.digest))) log(l);
  // approval_rules: how many approvals the wave had and who it still needs, as it said when it last ran.
  for (const r of wave.rules ?? []) log(`  approval_rules when it last ran: ${reportRuleLine(r)}`);
  if (at(wave.expiresAt) < Date.now()) log(`  its pending fact expired at ${wave.expiresAt}; the approval still counts if the next run plans the same digest`);
  const sign = o.sign ?? (mode === "sealed" ? true : undefined);
  const args = ["approve", "tf-apply", waveGate(wave.wave), "--plan", wave.digest, ...(o.actor ? ["--actor", o.actor] : []), ...(sign === undefined ? [] : sign === true ? ["--sign"] : ["--sign", sign])];
  const command = `chant ${args.join(" ")}`;
  if (o.dryRun) {
    log(`would run: ${command}`);
    return { code: 0, command, wave };
  }
  const code = runChant(repo, args, command, o, log);
  if (code === 0) {
    log(`approved ${waveGate(wave.wave)}`);
    const config = configPath ? await loadConfig(configPath) : {};
    const url = spawnSync("git", ["remote", "get-url", "origin"], { cwd: repo, encoding: "utf-8" }).stdout?.trim() ?? "";
    const origin = originOf(url, typeof (config as { forge?: unknown }).forge === "string" ? (config as { forge: string }).forge : undefined);
    if (o.resume === false) log("not resumed (--no-resume): run its job again, comment /terragucci apply, or let the resume job apply it");
    else if (!origin) log("not resumed from here: the origin's host does not say which forge it is and terragucci.yml names none; run its job again, or comment /terragucci apply");
    else log(await resumeAfterApproval({ origin, wave, ...(o.env ? { env: o.env } : {}), ...(o.fetch ? { fetch: o.fetch } : {}) }));
  }
  return { code, command, wave };
}

/** A state migration waiting for an approval of its digest. */
export interface WaitingMigration {
  migration: string;
  digest: string;
  since: string;
  expiresAt: string;
  description?: string;
  runId?: string;
  commit?: string;
  /** Where chant recorded wave 1's job, which waits on the migration. */
  resume?: GateRunLocator;
}

/** The migrations waiting: each migration gate's newest pending fact whose digest no approval at or after it names. By name. */
export function waitingMigrations(ledger: GateLedger): WaitingMigration[] {
  const newest = new Map<string, GateLedger["pending"][number]>();
  for (const p of ledger.pending) {
    const before = newest.get(p.gate);
    if (p.planDigest && (!before || at(p.timestamp) >= at(before.timestamp))) newest.set(p.gate, p);
  }
  const out: WaitingMigration[] = [];
  for (const [gate, p] of newest) {
    if (ledger.resolutions.some((r) => r.gate === gate && samePlanDigest(r.planDigest, p.planDigest) && at(r.timestamp) >= at(p.timestamp))) continue;
    out.push({ migration: gate, digest: p.planDigest!, since: p.timestamp, expiresAt: p.expiresAt, ...(p.description ? { description: p.description } : {}), ...(runOf(p) ? { runId: runOf(p) } : {}), ...(p.commit ? { commit: p.commit } : {}), ...(p.resume ? { resume: p.resume } : {}) });
  }
  return out.sort((a, b) => (a.migration < b.migration ? -1 : 1));
}

/** What a waiting migration's kept plan record says it does: its moves, and each root's state before. */
export function describeMigration(text: string | undefined): string[] {
  if (!text) return ["  (the migration kept no plan record; read its proof in wave 1's log)"];
  try {
    const r = JSON.parse(text) as { change?: string; moves?: { from: string; to: string; addresses: string[] }[]; retags?: { address: string; from_estate: string; to_estate: string; live_id: string }[]; stamps?: { root: string; estate: string; status: string }[]; roots?: { root: string; location?: string; source?: { location?: string; version_id?: string }; before?: { version_id?: string; digest?: string | null } }[] };
    if (r.change === "retag") return [...(r.retags ?? []).map((t) => `  retags ${t.address} (${t.live_id}) from estate ${t.from_estate} to estate ${t.to_estate}`), "  every change each root planned is one the retag removes"];
    if (r.change === "adopt") return [...(r.roots ?? []).map((x) => `  adopts ${x.source?.location ?? "the state"}${x.source?.version_id ? ` at version ${x.source.version_id}` : ""} into ${x.location ?? x.root}, ${(r.stamps ?? []).filter((s) => s.root === x.root).length} resource instances`), "  every resource verified against the live system"];
    const lines = (r.moves ?? []).map((m) => `  moves ${m.addresses.join(", ")} from ${m.from} to ${m.to}`);
    for (const x of r.roots ?? []) lines.push(`  ${x.root}: ${x.location ?? "state"}${x.before?.version_id ? ` at version ${x.before.version_id}` : ""}${x.before?.digest ? "" : ", no state yet"}`);
    // chant's gated migration keeps each root's plan alone (chant issue 4806): an estate root's location is its estate.
    const estates = !r.change && (r.roots ?? []).length > 0 && (r.roots ?? []).every((x) => x.location?.startsWith("estate "));
    lines.push(estates ? "  every root's proof showed no change the migration does not account for" : "  every root planned with no change against its new state");
    return lines;
  } catch {
    return ["  (the migration's plan record could not be read)"];
  }
}

/** Approve a waiting migration's digest with chant, then resume wave 1, which runs it. */
async function approveMigration(repo: string, m: WaitingMigration, o: ApproveOptions, log: (line: string) => void): Promise<{ code: number; command: string; migration: WaitingMigration }> {
  const configPath = findConfig(repo);
  const config = configPath ? await loadConfig(configPath) : {};
  const mode: Approval = checkoutApproval(repo, config)?.mode ?? "ledger";
  log(`migration ${m.migration} waits for an approval of ${m.digest}${m.description ? ` (${m.description})` : ""}, since ${m.since}`);
  const show = (path: string) => spawnSync("git", ["show", `${LEDGER_READ_REF}:${path}`], { cwd: repo, encoding: "utf-8" });
  let kept = show(keptPath(m.migration, m.digest));
  // chant keeps the proof as the request's attachment (chant#4551, #4623) when it records the gate.
  if (kept.status !== 0) {
    const at = gatedRequestAttachmentPath(MIGRATE_OP, m.digest);
    kept = show(`${at.dir}/${at.file}`);
  }
  for (const l of describeMigration(kept.status === 0 ? kept.stdout : undefined)) log(l);
  if (at(m.expiresAt) < Date.now()) log(`  its pending fact expired at ${m.expiresAt}; the approval still counts if wave 1 proves the same digest`);
  const sign = o.sign ?? (mode === "sealed" ? true : undefined);
  const args = ["approve", MIGRATE_OP, m.migration, "--plan", m.digest, ...(o.actor ? ["--actor", o.actor] : []), ...(sign === undefined ? [] : sign === true ? ["--sign"] : ["--sign", sign])];
  const command = `chant ${args.join(" ")}`;
  if (o.dryRun) {
    log(`would run: ${command}`);
    return { code: 0, command, migration: m };
  }
  const code = runChant(repo, args, command, o, log);
  if (code === 0) {
    log(`approved migration ${m.migration}`);
    const url = spawnSync("git", ["remote", "get-url", "origin"], { cwd: repo, encoding: "utf-8" }).stdout?.trim() ?? "";
    const origin = originOf(url, typeof (config as { forge?: unknown }).forge === "string" ? (config as { forge: string }).forge : undefined);
    if (o.resume === false) log("not resumed (--no-resume): run wave 1 again, comment /terragucci apply, or let the resume job run it");
    else if (!origin) log("not resumed from here: the origin's host does not say which forge it is and terragucci.yml names none; run wave 1 again, or comment /terragucci apply");
    else log(await resumeAfterApproval({ origin, wave: { wave: 1, ...(m.runId ? { runId: m.runId } : {}), ...(m.commit ? { commit: m.commit } : {}), ...(m.resume ? { resume: m.resume } : {}) }, ...(o.env ? { env: o.env } : {}), ...(o.fetch ? { fetch: o.fetch } : {}) }));
  }
  return { code, command, migration: m };
}

/** Run chant with `args` from the repo, node_modules/.bin first on the path. Returns its exit code. */
function runChant(repo: string, args: string[], command: string, o: { chant?: string; env?: NodeJS.ProcessEnv }, log: (line: string) => void): number {
  log(`running: ${command}`);
  const env = o.env ?? process.env;
  // terragucci reads who may override from policy.override at base, so chant does not look for .chant/overriders (chant#3824).
  const overriders = args[1] === OVERRIDE_OP ? { CHANT_OVERRIDERS_FROM: "policy.override in terragucci.yml" } : {};
  const r = spawnSync(chantCommand({ ...(o.chant ? { chant: o.chant } : {}), from: [repo] }), args, { cwd: repo, stdio: "inherit", env: { ...env, ...overriders, PATH: [join(repo, "node_modules", ".bin"), env.PATH ?? ""].join(delimiter) } });
  if (r.error) throw new ConfigError(`could not record the approval (${r.error.message}): the @intentius/chant package that @intentius/terragucci installs with itself is missing; install terragucci again with npm i -D @intentius/terragucci`);
  return r.status ?? 1;
}

/** Shell quoting for the command line printed. */
const quote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

export interface OverrideOptions extends Omit<ApproveOptions, "wave"> {
  /** The root the policy denied. */
  root: string;
  /** The ids of the rules overridden: exactly the rules that denied its plan. */
  rules: string[];
  /** Why, kept on the ledger beside the override. */
  reason: string;
  /** The ref the policy is read from, as tf-apply reads it. Default: TG_BASE, else the checkout. */
  base?: string;
}

/** Find the root's recorded denial, check the rules, and run chant approve for its override digest. Returns chant's exit code (0 for a dry run). */
export async function overrideDenial(repo: string, o: OverrideOptions): Promise<{ code: number; command: string }> {
  const log = o.log ?? ((l: string) => console.log(l));
  if (!o.root) throw new ConfigError("override takes the root the policy denied: terragucci override <root> --rule <id> --reason <text>");
  const rules = sortedRules(o.rules);
  if (rules.length === 0) throw new ConfigError("override names each rule it overrides with --rule <id>");
  if (!o.reason.trim()) throw new ConfigError("override needs --reason <text>: why this plan goes out although the policy denies it");
  // A hard-mandatory rule is not overridable by anyone, so it is refused before the ledger is read. The policy is the one
  // the plan and the apply check with: the resolved settings, the key and directory at the base (TG_BASE), or policy.source
  // at its pinned ref (terragucci#1589).
  const configFile = findConfig(repo);
  const settings = resolveRepo(configFile ? await loadConfig(configFile) : {});
  const base = o.base ?? (process.env.TG_BASE || undefined);
  const governing = await governingPolicy(repo, settings.policy, base, configFile ? { config: resolve(repo, configFile) } : {});
  const its = rules.length === 1 ? "it" : "them";
  const isAre = rules.length === 1 ? "is" : "are";
  // engine chant and choudoufu report no enforcement level, so every denial they give is hard (terragucci#1583).
  const why = planEngineHardWhy(governing.policy?.engine);
  if (why) {
    throw new ConfigError(`${rules.join(", ")} ${isAre} hard-mandatory: ${why}, and no override, whoever policy.override lists, can pass a denial by ${its}. Change the plan until the policy passes, or change the policy in a reviewed pull request`);
  }
  let hardMandatory = new Set<string>();
  if (governing.policy) {
    const resolved = await resolvePolicySettings(repo, governing.policy, base, governing.trust);
    try {
      // A policy that cannot be read cannot say which rules are hard-mandatory, so nothing is written.
      if (resolved.error) throw new ConfigError(`the policy could not be read (${resolved.error}), so terragucci cannot tell whether ${rules.join(", ")} ${isAre} hard-mandatory, and writes no override`);
      hardMandatory = declaredHardMandatory(resolved.dir);
    } finally {
      resolved.cleanup();
    }
  }
  const hardAsked = rules.filter((r) => hardMandatory.has(r));
  if (hardAsked.length > 0) {
    throw new ConfigError(`${hardAsked.join(", ")} ${hardAsked.length === 1 ? "is" : "are"} hard-mandatory: no override, whoever policy.override lists, can pass a denial by ${hardAsked.length === 1 ? "it" : "them"}. Change the plan until the policy passes, or change the rule's level in a reviewed pull request`);
  }
  const denials = recordedDenials(readLedger(repo, OVERRIDE_LEDGER));
  const denial = denials.find((d) => d.gate === o.root);
  if (!denial) {
    throw new ConfigError(`no denial of ${o.root} is recorded on chant/lifecycle${denials.length ? `; denied: ${denials.map((d) => d.gate).join(", ")}` : ""}. A tf-apply wave records one when the policy denies the root and policy.override in the config at base names who may override it`);
  }
  const denied = sortedRules(denial.rules ?? []);
  if (denied.join("\n") !== rules.join("\n")) {
    throw new ConfigError(`${o.root} was denied by ${denied.join(", ") || "no rule it named"}; an override names exactly those rules, and --rule gave ${rules.join(", ")}`);
  }
  const configPath = findConfig(repo);
  const mode: Approval = checkoutApproval(repo, configPath ? await loadConfig(configPath) : {})?.mode ?? "ledger";
  const plan = denial.plan || denial.members?.[0]?.planDigest;
  log(`${o.root}: its plan${plan ? ` ${plan}` : ""} was denied by ${denied.join(", ")}, since ${denial.timestamp}`);
  log(`  the override binds the root, that plan and those rules: ${denial.planDigest}`);
  if (at(denial.expiresAt) < Date.now()) log(`  the denial's pending fact expired at ${denial.expiresAt}; the override still counts if the next run plans the same digest`);
  const sign = o.sign ?? (mode === "sealed" ? true : undefined);
  const args = ["approve", OVERRIDE_OP, o.root, ...rules.flatMap((r) => ["--rule", r]), "--reason", o.reason.trim(), ...(o.actor ? ["--actor", o.actor] : []), ...(sign === undefined ? [] : sign === true ? ["--sign"] : ["--sign", sign])];
  const command = `chant ${args.map(quote).join(" ")}`;
  if (o.dryRun) {
    log(`would run: ${command}`);
    return { code: 0, command };
  }
  const code = runChant(repo, args, command, o, log);
  if (code === 0) log(`overrode the denial of ${o.root}; run its wave again and it applies this plan, if policy.override at base lists you`);
  return { code, command };
}

/**
 * Approve a pull request's ephemeral copy: chant's gate `pr-env` of op
 * `pr-<n>`, for the digest the ephemeral job printed. chant's pr-env keeps no
 * pending fact, so the digest is approved as given; the job applies only
 * the plans it binds.
 */
async function approveCopy(repo: string, op: string, plan: string, o: GateApproveOptions, log: (l: string) => void): Promise<{ code: number; command: string }> {
  const configPath = findConfig(repo);
  const mode: Approval = checkoutApproval(repo, configPath ? await loadConfig(configPath) : {})?.mode ?? "ledger";
  const sign = o.sign ?? (mode === "sealed" ? true : undefined);
  const args = ["approve", op, PR_ENV_GATE, "--plan", plan, ...(o.actor ? ["--actor", o.actor] : []), ...(sign === undefined ? [] : sign === true ? ["--sign"] : ["--sign", sign])];
  const command = `chant ${args.map(quote).join(" ")}`;
  if (o.dryRun) {
    log(`would run: ${command}`);
    return { code: 0, command };
  }
  const code = runChant(repo, args, command, o, log);
  if (code === 0) log(`approved the ephemeral copy of ${op}; ${GATE_KEYWORDS.ephemeral.next()}`);
  return { code, command };
}

/**
 * `terragucci approve pull-request <n> --plan <digest>`, under
 * `apply.approval: pull-request`: one approval of the pull request's plans,
 * which every wave of its merge it covers applies under
 * (./approve-pull-request.ts).
 */
export async function approvePullRequest(repo: string, o: Omit<ApproveOptions, "wave" | "resume"> & { target: string; report?: string }): Promise<{ code: number; command: string }> {
  const log = o.log ?? ((l: string) => console.log(l));
  const configPath = findConfig(repo);
  const config = configPath ? await loadConfig(configPath) : {};
  const url = spawnSync("git", ["remote", "get-url", "origin"], { cwd: repo, encoding: "utf-8" }).stdout?.trim() ?? "";
  const origin = originOf(url, typeof (config as { forge?: unknown }).forge === "string" ? (config as { forge: string }).forge : undefined);
  const found = await pullRequestApproval(repo, { target: o.target, ...(o.plan !== undefined ? { plan: o.plan } : {}), ...(o.report !== undefined ? { report: o.report } : {}), config, ...(origin ? { origin } : {}), ...(o.env ? { env: o.env } : {}), ...(o.fetch ? { fetch: o.fetch } : {}), log }, o.dryRun === true);
  if (!found.args) return { code: 1, command: "" };
  // A rule that leaves out the author counts signed approvals alone.
  const args = [...found.args, ...(o.actor ? ["--actor", o.actor] : []), ...(o.sign === undefined ? [] : o.sign === true ? ["--sign"] : ["--sign", o.sign])];
  const command = `chant ${args.map(quote).join(" ")}`;
  if (o.dryRun) {
    log(`would run: ${command}`);
    return { code: 0, command };
  }
  const code = runChant(repo, args, command, o, log);
  if (code === 0) log(`approved the plans of pull request ${found.pr}: merge it, or run a wave that already waits again`);
  return { code, command };
}

/** The gates `terragucci approve <keyword> <target>` answers besides waves, migrations and overrides. */
export const GATE_KEYWORDS = {
  export: { op: EXPORT_OP, ledger: EXPORT_LEDGER, what: "the state export of", next: (t: string) => `the person who asked runs terragucci state export ${t} again to download it` },
  unlock: { op: UNLOCK_OP, ledger: UNLOCK_LEDGER, what: "releasing the state lock of", next: (t: string) => `run terragucci state unlock ${t} again to release it` },
  // The gate is `<root>:<address>`, found by the root and the digest (./action.ts approveActionArgs).
  action: { op: ACTION_OP, ledger: ACTION_LEDGER, what: "the action of", next: (t: string) => `the resume job runs it, or the person who asked runs terragucci action ${t} <address> again` },
  // The op and ledger are per pull request: pr-<n>, and _gates/pr-<n>.jsonl (approveCopy).
  ephemeral: { op: "pr-<n>", ledger: "_gates/pr-<n>.jsonl", what: "the ephemeral copy of", next: () => "run the pull request's ephemeral job again, or push to it" },
} as const;
export type GateKeyword = keyof typeof GATE_KEYWORDS;

/** Whether approve's arguments are the keyword form: export, unlock, action or ephemeral followed by its root or pull request. */
export const isGateKeyword = (args: string[]): args is [GateKeyword, string, ...string[]] => args.length >= 2 && Object.hasOwn(GATE_KEYWORDS, args[0]!) && args[1] !== "";

export interface GateApproveOptions extends Omit<ApproveOptions, "wave" | "resume" | "fetch"> {
  kind: GateKeyword;
  /** The root (export, unlock) or the pull request, `<n>` or `pr-<n>` (ephemeral). */
  target: string;
}

/**
 * Approve a state export, a lock release or a pull request's copy: check the
 * gate's newest request waits for `plan`, then run chant approve for it.
 * Returns chant's exit code (0 for a dry run), or 1 with no command when the
 * request waiting is for another digest or there is none.
 */
export async function approveGate(repo: string, o: GateApproveOptions): Promise<{ code: number; command: string }> {
  const log = o.log ?? ((l: string) => console.log(l));
  const g = GATE_KEYWORDS[o.kind];
  const usage = o.kind === "ephemeral" ? "terragucci approve ephemeral <pr> --plan <digest>" : `terragucci approve ${o.kind} <root> --plan <digest>`;
  let gate = o.target;
  if (o.kind === "ephemeral") {
    const pr = Number(/^(?:pr-)?(\d+)$/.exec(o.target)?.[1]);
    if (!Number.isInteger(pr) || pr < 1) throw new ConfigError(`approve ephemeral takes the pull request's number, not ${JSON.stringify(o.target)}: ${usage}`);
    gate = ephemeralOp(pr);
  }
  const plan = o.plan?.trim();
  if (!plan || !/^\S+$/.test(plan)) throw new ConfigError(`approve ${o.kind} needs --plan <digest>, the digest its request printed: ${usage}`);
  if (o.kind === "ephemeral") return approveCopy(repo, gate, plan, o, log);
  if (o.kind === "action") {
    const found = await approveActionArgs(repo, { root: o.target, plan, ...(o.sign !== undefined ? { sign: o.sign } : {}), ...(o.actor ? { actor: o.actor } : {}), ...(o.dryRun ? { dryRun: true } : {}), ...(o.env ? { env: o.env } : {}), log });
    if (found.code !== 0 || !found.args) return { code: found.code, command: "" };
    const command = `chant ${found.args.map(quote).join(" ")}`;
    if (o.dryRun) {
      log(`would run: ${command}`);
      return { code: 0, command };
    }
    const code = runChant(repo, found.args, command, o, log);
    if (code === 0) log(`approved the action ${found.gate}; ${found.next}`);
    return { code, command };
  }
  const ledger = readLedger(repo, g.ledger);
  // Each person's export request stands on its own, so any request for the root may be the one; a lock or a copy waits only for its newest digest.
  const requests = ledger.pending.filter((p) => p.gate === gate && p.planDigest).sort((a, b) => at(b.timestamp) - at(a.timestamp));
  const newest = (o.kind === "export" ? requests.find((p) => samePlanDigest(p.planDigest, plan)) : undefined) ?? requests[0];
  if (!newest) {
    log(`not approved: nothing waits for an approval of ${g.what} ${gate} on chant/lifecycle`);
    return { code: 1, command: "" };
  }
  if (!samePlanDigest(newest.planDigest, plan)) {
    log(`not approved: ${g.what} ${gate} waits for ${newest.planDigest}, not ${plan}. What it asks moved since that digest; read the new request, then approve its digest`);
    return { code: 1, command: "" };
  }
  const configPath = findConfig(repo);
  const mode: Approval = checkoutApproval(repo, configPath ? await loadConfig(configPath) : {})?.mode ?? "ledger";
  log(`${g.what} ${gate} waits for an approval of ${newest.planDigest}${newest.description ? ` (${newest.description})` : ""}, since ${newest.timestamp}`);
  if (at(newest.expiresAt) < Date.now()) log(`  its pending fact expired at ${newest.expiresAt}`);
  const sign = o.sign ?? (mode === "sealed" ? true : undefined);
  const args = ["approve", g.op, gate, "--plan", newest.planDigest!, ...(o.actor ? ["--actor", o.actor] : []), ...(sign === undefined ? [] : sign === true ? ["--sign"] : ["--sign", sign])];
  const command = `chant ${args.map(quote).join(" ")}`;
  if (o.dryRun) {
    log(`would run: ${command}`);
    return { code: 0, command };
  }
  const code = runChant(repo, args, command, o, log);
  if (code === 0) log(`approved ${g.what} ${gate}; ${g.next(o.target)}`);
  return { code, command };
}

/**
 * The pipeline stage gate of `environment` that waits (chant#5324): with
 * `.chant/pipeline.ts`, a promote into a stage stops first at the stage's
 * gate, recorded under op `tf-apply` with the stage's name as the gate, and
 * prints `terragucci approve release <env>` for it (terragucci#1532). The
 * newest pending fact of that gate in that environment, when no approval of
 * its digest at or after it answers it, or with `plan` the fact of that
 * digest. Undefined when the repo has no pipeline or the gate stands open.
 */
export function waitingStageGate(ledger: GateLedger, environment: string, plan?: string): { digest: string } | undefined {
  const facts = ledger.pending
    .filter((p) => p.gate === environment && p.planDigest && (p.environment === undefined || p.environment === environment))
    .sort((a, b) => at(b.timestamp) - at(a.timestamp));
  const newest = plan !== undefined ? facts.find((p) => samePlanDigest(p.planDigest, plan)) : facts[0];
  if (!newest) return undefined;
  const answered = ledger.resolutions.some((r) => r.gate === environment && samePlanDigest(r.planDigest, newest.planDigest) && at(r.timestamp) >= at(newest.timestamp));
  return answered ? undefined : { digest: newest.planDigest! };
}

/**
 * The wave gate of `environment` a promote waits at under `apply.when:
 * release`: chant keeps a stage's wave gates, `tf-apply-<env>-wave-<k>`, on
 * the ledger of the stage's own op, `tf-apply-<env>`. The newest one waiting, or with `plan` the one waiting
 * for that digest.
 */
export function waitingStageWave(ledger: GateLedger, environment: string, plan?: string): { gate: string; digest: string } | undefined {
  const own = new RegExp(`^${APPLY_OP}-${environment}-wave-\\d+$`);
  const newest = new Map<string, GateLedger["pending"][number]>();
  for (const p of ledger.pending) {
    const before = newest.get(p.gate);
    if (own.test(p.gate) && p.planDigest && (!before || at(p.timestamp) >= at(before.timestamp))) newest.set(p.gate, p);
  }
  const waiting = [...newest.values()]
    .filter((p) => !ledger.resolutions.some((r) => r.gate === p.gate && samePlanDigest(r.planDigest, p.planDigest) && at(r.timestamp) >= at(p.timestamp)))
    .filter((p) => plan === undefined || samePlanDigest(p.planDigest, plan))
    .sort((a, b) => at(b.timestamp) - at(a.timestamp));
  return waiting[0] ? { gate: waiting[0].gate, digest: waiting[0].planDigest! } : undefined;
}

/**
 * `terragucci approve release <env> [--plan <digest>]`: approve the gate a
 * `terragucci promote` or `rollback` stopped at (./promotion.ts). With
 * `.chant/pipeline.ts`, a promote or rollback stops at the environment's
 * stage gate, its one approval, and while that gate waits this approves it:
 * `chant approve tf-apply <env> --env <env>`. Under `apply.when: release`
 * each wave of the environment may wait at a gate of its own for its plans,
 * and this approves the one that waits, for the digest it planned:
 * `chant approve tf-apply-<env> tf-apply-<env>-wave-<k> --plan <digest>`. Beside a pipeline the repo
 * wrote itself, the components keep a gate of their own, and otherwise this
 * approves the components' release gate:
 * each component of the environment waits at a gate named after it, and
 * chant's release gate binds that gate to the release, the environment and
 * the change set the promote planned: `chant approve release <env> --env
 * <env>`. With `--plan` it approves that digest only. Run the same promote
 * or rollback again afterwards.
 */
export async function approveRelease(repo: string, o: Omit<ApproveOptions, "wave" | "resume" | "fetch"> & { environment: string }): Promise<{ code: number; command: string }> {
  const log = o.log ?? ((l: string) => console.log(l));
  if (!/^[a-z0-9_-]+$/.test(o.environment)) throw new ConfigError(`approve release takes an environment's name, not ${JSON.stringify(o.environment)}: terragucci approve release <env> [--plan <digest>]`);
  const plan = o.plan?.trim();
  if (o.plan !== undefined && !plan) throw new ConfigError("--plan takes the digest the promote printed: terragucci approve release <env> --plan <digest>");
  const configPath = findConfig(repo);
  const mode: Approval = checkoutApproval(repo, configPath ? await loadConfig(configPath) : {})?.mode ?? "ledger";
  const sign = o.sign ?? (mode === "sealed" ? true : undefined);
  const stage = existsSync(join(repo, PIPELINE_FILE)) ? waitingStageGate(readLedger(repo), o.environment, plan) : undefined;
  const wave = stage || !existsSync(join(repo, PIPELINE_FILE)) ? undefined : waitingStageWave(readLedger(repo, `_gates/${APPLY_OP}-${o.environment}.jsonl`), o.environment, plan);
  const op = stage ? APPLY_OP : wave ? `${APPLY_OP}-${o.environment}` : "release";
  const what = wave ? [wave.gate, "--plan", wave.digest] : [o.environment, "--env", o.environment, ...(plan ? ["--plan", plan] : [])];
  const args = ["approve", op, ...what, ...(o.actor ? ["--actor", o.actor] : []), ...(sign === undefined ? [] : sign === true ? ["--sign"] : ["--sign", sign])];
  const command = `chant ${args.map(quote).join(" ")}`;
  if (wave) log(`${wave.gate} waits for an approval of ${wave.digest}`);
  if (stage) log(`${o.environment}'s stage gate waits for an approval of ${stage.digest}`);
  if (o.dryRun) {
    log(`would run: ${command}`);
    return { code: 0, command };
  }
  const code = runChant(repo, args, command, o, log);
  if (code === 0) log(`approved the ${stage ? "stage" : wave ? "wave" : "release"} gate of ${o.environment}; run the same terragucci promote or rollback again`);
  return { code, command };
}
