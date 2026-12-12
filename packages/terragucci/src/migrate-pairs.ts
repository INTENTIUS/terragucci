/**
 * Estate roots with no state to read are adopted from a pairs file (`pairs
 * v1`, choudoufu's `live-import -ids=FILE`): one line per resource, its
 * address and the id of the live object. This file holds
 *
 *   - `terragucci migrate pair <name>`: for every estate root, the pairing of
 *     its declared resources with the newest local listing
 *     (`choudoufu live-import -pair-out=FILE -index-store=DIR -json`), the
 *     pairs file beside the root, and `migrations/<name>.yml`;
 *   - `--prove`: `live-import -ids=FILE` without `-approve` per root, which
 *     prints the marker writes an approval would make and writes nothing to
 *     the cloud;
 *   - what a migration file's `pairs:` entries check before the engine runs
 *     (the files are there, no id is paired in two roots), and the plan
 *     note's lines for a `pairs:` migration.
 *
 * choudoufu writes and merges each pairs file (a re-run keeps its hand and
 * log lines); terragucci never edits one. The listing stays on the machine
 * that ran the pairing: a pipeline needs the committed files and nothing else.
 *
 * Each reader of a document another tool prints (`readPairingReport`,
 * `readDryRun`) takes what it finds and ignores what it does not know.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isEstateBinary } from "@intentius/chant-lexicon-terraform/estate-migration";
import { estateOf, liveRoots } from "@intentius/chant-lexicon-terraform/live-roots";
import { lastLines, type BinaryExec } from "@intentius/chant-lexicon-terraform/state";
import { ConfigError } from "./config";
import { findRoots } from "./detect";
import { runBinary } from "./binary-env";
import { instanceEstate, instanceRoot, instancesOf, rootInputsEnv, rootPath, splitRoot } from "./root-config";

/** One `pairs:` entry of a migration file: an estate root and its committed pairs file, relative to the repo. */
export interface PairsRoot {
  root: string;
  file: string;
}

/** One line of a pairs file. */
export interface PairLine {
  address: string;
  id: string;
  from?: string;
}

// ── the pairs file ───────────────────────────────────────────────────────

/** The repo-relative path of a root's pairs file: `<root>/pairs.jsonl`, or `<dir>/<instance>.pairs.jsonl` for an instance of a directory. */
export function pairsFileOf(repo: string, root: string): string {
  const { dir, instance } = splitRoot(repo, root);
  const name = instance ? `${instance}.pairs.jsonl` : "pairs.jsonl";
  return dir === "." || dir === "" ? name : `${dir}/${name}`;
}

/** The lines of a pairs file's text: JSON Lines after the `{"pairs":"v1"}` header. A line that is not JSON with an address and an id is skipped here; choudoufu refuses it when it reads the file. */
export function readPairLines(text: string): PairLine[] {
  const out: PairLine[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      if (typeof o.address === "string" && typeof o.id === "string") out.push({ address: o.address, id: o.id, ...(typeof o.from === "string" ? { from: o.from } : {}) });
    } catch {
      /* not a pair line */
    }
  }
  return out;
}

/** The resource type of an address: `module.a.aws_vpc.pool[0]` is `aws_vpc`. */
export function typeOfAddress(address: string): string {
  const bare = address.replace(/\[[^\]]*\]/g, "");
  return /(?:^|\.)([A-Za-z][\w-]*)\.[^.]+$/.exec(bare)?.[1] ?? bare;
}

/** What the pairs files of one migration's roots refuse: an id that more than one root pairs, naming both roots and addresses, so one approval cannot pair one object twice. */
export function duplicateIdProblems(files: readonly { root: string; file: string; pairs: readonly PairLine[] }[]): string[] {
  const seen = new Map<string, { root: string; file: string; address: string }>();
  const out: string[] = [];
  for (const f of files) {
    for (const p of f.pairs) {
      // The engine refuses a repeat per resource type: the key is the type and the id.
      const key = `${typeOfAddress(p.address)}\u0000${p.id}`;
      const first = seen.get(key);
      if (first && first.root !== f.root) out.push(`id ${p.id} is paired twice: ${first.address} in ${first.root} (${first.file}) and ${p.address} in ${f.root} (${f.file}); one object has one owner`);
      else if (!first) seen.set(key, { root: f.root, file: f.file, address: p.address });
    }
  }
  return out;
}

/** The problems with a migration's `pairs:` files, read from the repo: a file that is not there, and an id two roots pair. */
export function pairsProblems(repo: string, pairs: readonly PairsRoot[]): string[] {
  const out: string[] = [];
  const read: { root: string; file: string; pairs: PairLine[] }[] = [];
  for (const p of pairs) {
    const path = join(repo, p.file);
    if (!existsSync(path)) {
      out.push(`${p.root}: its pairs file ${p.file} is not in the repo; run terragucci migrate pair, and commit the file`);
      continue;
    }
    read.push({ root: p.root, file: p.file, pairs: readPairLines(readFileSync(path, "utf-8")) });
  }
  return [...out, ...duplicateIdProblems(read)];
}

// ── the pairing report (choudoufu live-import -pair-out ... -json) ────────

export interface PairingEntry {
  address?: string;
  type?: string;
  id?: string;
  reason?: string;
  /** `ambiguous` and `unmatched`: the listed objects that could settle it. */
  candidates: { id?: string; native_id?: string; name?: string; line?: string }[];
  /** `not_listed`: the addresses of the declared type. */
  addresses?: string[];
  /** `unclaimed`: the listed object. */
  node?: string;
  listed_type?: string;
  native_id?: string;
  name?: string;
  owner?: string;
}

/** The five groups the pairing prints per root, and the counts it reports. */
export interface PairingReport {
  paired: PairingEntry[];
  ambiguous: PairingEntry[];
  unmatched: PairingEntry[];
  unclaimed: PairingEntry[];
  not_listed: PairingEntry[];
  kept: number;
  declared?: number;
}

const GROUPS = ["paired", "ambiguous", "unmatched", "unclaimed", "not_listed"] as const;
const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** A pairing report, read defensively: a missing group is empty, a field it does not know is dropped. */
export function readPairingReport(doc: unknown): PairingReport {
  const o = doc && typeof doc === "object" ? (doc as Record<string, unknown>) : {};
  const group = (k: string): PairingEntry[] =>
    (Array.isArray(o[k]) ? (o[k] as unknown[]) : []).map((e): PairingEntry => {
      const x = e && typeof e === "object" ? (e as Record<string, unknown>) : {};
      const candidates = (Array.isArray(x.candidates) ? (x.candidates as unknown[]) : []).map((c) => {
        const y = c && typeof c === "object" ? (c as Record<string, unknown>) : {};
        return { ...(text(y.id) ? { id: text(y.id) } : {}), ...(text(y.native_id) ? { native_id: text(y.native_id) } : {}), ...(text(y.name) ? { name: text(y.name) } : {}), ...(text(y.line) ? { line: text(y.line) } : {}) };
      });
      return {
        ...(text(x.address) ? { address: text(x.address) } : {}),
        ...(text(x.type) ? { type: text(x.type) } : {}),
        ...(text(x.id) ? { id: text(x.id) } : {}),
        ...(text(x.reason) ? { reason: text(x.reason) } : {}),
        ...(text(x.node) ? { node: text(x.node) } : {}),
        ...(text(x.listed_type) ? { listed_type: text(x.listed_type) } : {}),
        ...(text(x.native_id) ? { native_id: text(x.native_id) } : {}),
        ...(text(x.name) ? { name: text(x.name) } : {}),
        ...(text(x.owner) ? { owner: text(x.owner) } : {}),
        ...(Array.isArray(x.addresses) ? { addresses: x.addresses.filter((a): a is string => typeof a === "string") } : {}),
        candidates,
      };
    });
  const counts = o.counts && typeof o.counts === "object" ? (o.counts as Record<string, unknown>) : {};
  return {
    paired: group("paired"),
    ambiguous: group("ambiguous"),
    unmatched: group("unmatched"),
    unclaimed: group("unclaimed"),
    not_listed: group("not_listed"),
    kept: Array.isArray(o.kept) ? o.kept.length : 0,
    ...(typeof counts.declared === "number" ? { declared: counts.declared } : {}),
  };
}

/** The lines `migrate pair` prints for one root: the five groups, each entry with its reason. */
export function pairingLines(root: string, estate: string | undefined, file: string, r: PairingReport): string[] {
  const n = (g: readonly unknown[]): number => g.length;
  const lines = [`${root}${estate ? ` (estate ${estate})` : ""}: ${n(r.paired)} paired, ${n(r.ambiguous)} with more than one candidate, ${n(r.unmatched)} with no counterpart, ${n(r.unclaimed)} listed and claimed by no block, ${n(r.not_listed)} declared types the listing did not cover; wrote ${file}`];
  const section = (title: string, g: readonly PairingEntry[], one: (e: PairingEntry) => string[]): void => {
    if (g.length === 0) return;
    lines.push(`  ${title} (${g.length})`);
    for (const e of g) lines.push(...one(e).map((l) => `    ${l}`));
  };
  const candidates = (e: PairingEntry): string[] => e.candidates.map((c) => `candidate ${c.id ?? c.native_id ?? "?"}${c.name ? ` (${c.name})` : ""}${c.line ? `; to take it, add this line to ${file}: ${c.line}` : ""}`);
  section("paired", r.paired, (e) => [`${e.address}  ${e.id}`]);
  section("more than one candidate", r.ambiguous, (e) => [`${e.address}: ${e.reason ?? "more than one listed object fits"}`, ...candidates(e).map((l) => `  ${l}`)]);
  section("no counterpart", r.unmatched, (e) => [`${e.address}: ${e.reason ?? "no listed object fits"}`, ...candidates(e).map((l) => `  ${l}`)]);
  section("listed and claimed by no block", r.unclaimed, (e) => [`${e.listed_type ?? e.type ?? "?"} ${e.id ?? e.native_id ?? e.node ?? "?"}${e.name ? ` (${e.name})` : ""}${e.owner ? ` owned by ${e.owner}` : ""}: ${e.reason ?? "no declared instance matches"}`]);
  section("declared types the listing did not cover", r.not_listed, (e) => [`${e.type ?? "?"} (${(e.addresses ?? []).join(", ")}): ${e.reason ?? "the listing did not cover this type"}`]);
  if (r.kept > 0) lines.push(`  kept ${r.kept} hand or log line${r.kept === 1 ? "" : "s"} as written`);
  return lines;
}

// ── the dry run (choudoufu live-import -ids=FILE, no -approve) ───────────

export interface DryRunEntry {
  address: string;
  type?: string;
  id?: string;
  from?: string;
  /** VERIFIED, DRIFTED and so on; `REFUSED` or `MISSING` for a pair that cannot be adopted. */
  status: string;
  reason?: string;
  tags: Record<string, string>;
}

export interface DryRun {
  entries: DryRunEntry[];
  plan: { create: string[]; update: string[]; delete: string[]; replace: string[] };
  /** Whether the plan holds the bar: no create, destroy or replace. */
  bar: boolean;
  /** Why it does not, as the engine says it. */
  barReason?: string;
  /** The plan could not run: its error. */
  planError?: string;
}

const addressesOf = (v: unknown): string[] => (Array.isArray(v) ? v.map((a) => (typeof a === "string" ? a : text((a as Record<string, unknown> | null)?.address) ?? "")).filter(Boolean) : []);

/** The dry run's JSON document, read defensively: entries under `pairs`, `entries` or `resources`, the plan under `plan` or `plan_summary`, as counts or address lists. */
export function readDryRun(doc: unknown): DryRun {
  const o = doc && typeof doc === "object" ? (doc as Record<string, unknown>) : {};
  const list = (["pairs", "entries", "resources"].map((k) => o[k]).find(Array.isArray) as unknown[] | undefined) ?? [];
  const entries = list.map((e): DryRunEntry => {
    const x = e && typeof e === "object" ? (e as Record<string, unknown>) : {};
    const tags: Record<string, string> = {};
    if (x.tags && typeof x.tags === "object" && !Array.isArray(x.tags)) for (const [k, v] of Object.entries(x.tags as Record<string, unknown>)) tags[k] = String(v);
    return { address: text(x.address) ?? "?", ...(text(x.type) ? { type: text(x.type) } : {}), ...(text(x.id) ? { id: text(x.id) } : {}), ...(text(x.from) ? { from: text(x.from) } : {}), status: text(x.status) ?? "", ...(text(x.reason) ? { reason: text(x.reason) } : {}), tags };
  });
  const p = (o.plan ?? o.plan_summary) && typeof (o.plan ?? o.plan_summary) === "object" ? ((o.plan ?? o.plan_summary) as Record<string, unknown>) : {};
  const of = (k: string): string[] => addressesOf(p[k] ?? p[`${k}_addresses`] ?? p[`${k}s`]);
  const plan = { create: of("create"), update: of("update"), delete: of("delete"), replace: of("replace") };
  // A plan given as counts only: a placeholder per change keeps the numbers.
  for (const k of ["create", "update", "delete", "replace"] as const) {
    const c = p[k];
    if (plan[k].length === 0 && typeof c === "number") plan[k] = Array.from({ length: c }, () => "?");
  }
  const said = [o.bar_holds, o.bar_met, (o.bar && typeof o.bar === "object" ? (o.bar as Record<string, unknown>).holds : o.bar)].find((v) => typeof v === "boolean") as boolean | undefined;
  return { entries, plan, bar: said ?? plan.create.length + plan.delete.length + plan.replace.length === 0, ...(text(o.bar_reason) ? { barReason: text(o.bar_reason) } : {}), ...(text(p.error) ? { planError: text(p.error) } : {}) };
}

/** The lines `--prove` prints for one root: the tags each pair would get, each refused or missing pair with its reason, and the plan. */
export function proveLines(root: string, estate: string, run: DryRun): string[] {
  const lines = [`${root} (estate ${estate}): live-import -ids without -approve; nothing is written to the cloud`];
  const bad = (e: DryRunEntry): boolean => e.status === "REFUSED" || e.status === "MISSING";
  for (const e of run.entries.filter((x) => !bad(x))) {
    const tags = Object.entries(e.tags).map(([k, v]) => `${k}=${v}`).join(", ");
    lines.push(`  would tag ${e.address}${e.id ? ` (${e.id})` : ""}${tags ? `: ${tags}` : ""}`);
  }
  for (const e of run.entries.filter(bad)) lines.push(`  ${e.status.toLowerCase()} ${e.address}${e.id ? ` (${e.id})` : ""}: ${e.reason ?? "no reason given"}`);
  const n = (k: keyof DryRun["plan"]): number => run.plan[k].length;
  lines.push(`  plan: ${n("create")} to create, ${n("update")} to update in place, ${n("delete")} to destroy, ${n("replace")} to replace; ${run.bar ? "the bar holds: no create, destroy or replace" : "the bar does not hold: no create, destroy or replace is allowed"}`);
  if (run.planError) lines.push(`  the plan did not run: ${run.planError}`);
  if (!run.bar && run.barReason) lines.push(`  ${run.barReason}`);
  for (const k of ["create", "delete", "replace", "update"] as const) if (run.plan[k].length > 0 && run.plan[k].some((a) => a !== "?")) lines.push(`    ${k}: ${run.plan[k].join(", ")}`);
  return lines;
}

// ── the plan note ────────────────────────────────────────────────────────

const REFUSAL = /^(.+?): (refused|missing), (.*)$/s;

/**
 * The plan note's lines for a `pairs:` migration: per root how many instances
 * verified, each refused or missing pair with its reason, and the digest.
 * Refusals come from the proof's changes (`<address>: refused, <reason>`);
 * a refused or missing stamp the proof gave no reason for is listed too.
 */
export function pairsNoteLines(record: { name: string; digest: string; roots: readonly { root: string; proof: { changes: readonly string[] } }[]; stamps?: readonly { root: string; address: string; status: string }[] }): string[] {
  const lines = [`migration ${record.name} adopts ${record.roots.length === 1 ? "one root" : `${record.roots.length} roots`} from pairs files`];
  for (const r of record.roots) {
    const own = (record.stamps ?? []).filter((s) => s.root === r.root);
    const failed = new Map<string, string>();
    for (const c of r.proof.changes) {
      const m = REFUSAL.exec(c);
      failed.set(m ? m[1]! : c, m ? `${m[2]}, ${m[3]}` : "refused");
    }
    for (const s of own) if ((s.status === "REFUSED" || s.status === "MISSING") && !failed.has(s.address)) failed.set(s.address, s.status.toLowerCase());
    const verified = own.filter((s) => s.status !== "REFUSED" && s.status !== "MISSING").length;
    lines.push(`${r.root}: ${verified} verified${failed.size > 0 ? `, ${failed.size} refused or missing` : ""}`);
    for (const [address, why] of failed) lines.push(`  ${address}: ${why}`);
  }
  lines.push(`digest ${record.digest}`);
  return lines;
}

// ── migrate pair ─────────────────────────────────────────────────────────

/** The index store the pairing reads, as behold names it: `BEHOLD_INDEX_DIR`, else `$XDG_DATA_HOME/behold/index`, else `~/.local/share/behold/index`. */
export function defaultIndexStore(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  if (env.BEHOLD_INDEX_DIR) return env.BEHOLD_INDEX_DIR;
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "behold", "index");
}

/** Every estate root of the repo, an instance of a directory as `<dir>@<name>`. */
export function estateRoots(repo: string): string[] {
  const dirs = liveRoots(repo, findRoots(repo));
  return dirs.flatMap((d) => {
    const names = instancesOf(repo, d);
    return names.length > 0 ? names.map((n) => instanceRoot(d, n)) : [d];
  });
}

export interface PairOptions {
  binary: string;
  env?: NodeJS.ProcessEnv;
  exec?: BinaryExec;
  /** `--index-store`; default {@link defaultIndexStore}. */
  indexStore?: string;
  /** `--prove`: run the dry run per root once the files are written. */
  prove?: boolean;
  log?: (line: string) => void;
}

/** What `migrate pair` did: its exit code, the migration file it wrote (none when it refused), and each root's pairs file. */
export interface PairResult {
  code: number;
  file?: string;
  roots: { root: string; file: string; report: PairingReport }[];
}

/** The migration file's text for `entries`. */
export function pairsMigrationText(name: string, entries: readonly PairsRoot[]): string {
  return [
    `# Written by terragucci migrate pair ${name}. Each pairs file is choudoufu's: run the command again to refresh it, or edit it by hand.`,
    "# The approval of this migration binds the bytes of every pairs file named here.",
    "pairs:",
    ...entries.flatMap((e) => [`  - root: ${e.root}`, `    file: ${e.file}`]),
    "",
  ].join("\n");
}

/** The JSON document a command printed, whatever else it printed around it. */
function jsonOf(out: string): unknown {
  try {
    return JSON.parse(out);
  } catch {
    const from = out.indexOf("{");
    const to = out.lastIndexOf("}");
    if (from < 0 || to < from) return undefined;
    try {
      return JSON.parse(out.slice(from, to + 1));
    } catch {
      return undefined;
    }
  }
}

/**
 * `terragucci migrate pair <name>`: pair every estate root with the newest
 * local listing, leave each root's pairs file beside it and write
 * `migrations/<name>.yml`. An id that two roots pair refuses the migration
 * file (the pairs files stay, since choudoufu owns them). With `prove`, each
 * root's `live-import -ids` runs without `-approve` and its marker writes are
 * printed; a refused or missing pair, or a plan that breaks the bar, is exit 1.
 */
export async function migratePair(repo: string, name: string, o: PairOptions): Promise<PairResult> {
  const log = o.log ?? ((l: string) => console.log(l));
  const exec = o.exec ?? runBinary;
  const env = o.env ?? process.env;
  if (!/^[a-z0-9][a-z0-9._-]{0,99}$/.test(name)) throw new ConfigError(`${name} is not a gate name: lower-case letters, digits, dots, dashes and underscores`);
  if (!isEstateBinary(o.binary)) throw new ConfigError(`migrate pair runs choudoufu, which reads the listing and writes the pairs files; the binary here is ${o.binary}`);
  const target = join(repo, "migrations", `${name}.yml`);
  if (existsSync(target) && !readFileSync(target, "utf-8").startsWith("# Written by terragucci migrate pair")) throw new ConfigError(`migrations/${name}.yml is there already and was not written by migrate pair`);
  const roots = estateRoots(repo);
  if (roots.length === 0) throw new ConfigError("no root of this repository has a live block or an estate file; terragucci init --binary choudoufu writes one");
  const store = resolve(o.indexStore ?? defaultIndexStore(env));
  if (!existsSync(store)) throw new ConfigError(`the index store ${store} is not there; run behold index first, or name another with --index-store`);
  const result: PairResult = { code: 0, roots: [] };
  const estates = new Map<string, string>();
  const entries: PairsRoot[] = [];
  for (const root of roots) {
    const dir = rootPath(repo, root);
    const estate = instanceEstate(repo, root) ?? estateOf(dir, o.binary).estate;
    if (estate) estates.set(root, estate);
    const init = await exec(o.binary, ["init", "-input=false", "-no-color"], dir, rootInputsEnv(repo, root, env, false));
    if (init.code !== 0) throw new ConfigError(`init in ${root} failed: ${lastLines(init.out)}`);
    const file = pairsFileOf(repo, root);
    const abs = join(repo, file);
    const ran = await exec(o.binary, ["live-import", "-no-color", `-pair-out=${abs}`, `-index-store=${store}`, ...(estate ? [`-estate=${estate}`] : []), "-json"], dir, rootInputsEnv(repo, root, env));
    if (ran.code !== 0) throw new ConfigError(`the pairing of ${root} failed: ${lastLines(ran.out)}`);
    const doc = jsonOf(ran.stdout) ?? (existsSync(`${abs}.report.json`) ? jsonOf(readFileSync(`${abs}.report.json`, "utf-8")) : undefined);
    if (doc === undefined) throw new ConfigError(`the pairing of ${root} printed no report`);
    if (!existsSync(abs)) throw new ConfigError(`the pairing of ${root} wrote no pairs file at ${file}`);
    const report = readPairingReport(doc);
    for (const l of pairingLines(root, estate, file, report)) log(l);
    result.roots.push({ root, file, report });
    entries.push({ root, file });
  }
  const problems = duplicateIdProblems(entries.map((e) => ({ ...e, pairs: readPairLines(readFileSync(join(repo, e.file), "utf-8")) })));
  if (problems.length > 0) {
    for (const p of problems) log(`refused: ${p}`);
    log(`${name}: no migration file was written; settle the lines above in the pairs files and run it again`);
    return { ...result, code: 1 };
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, pairsMigrationText(name, entries));
  result.file = `migrations/${name}.yml`;
  log(`wrote ${result.file}: ${entries.length} root${entries.length === 1 ? "" : "s"} adopted from pairs files`);
  if (!o.prove) return result;
  for (const e of entries) {
    const estate = estates.get(e.root);
    if (!estate) throw new ConfigError(`${e.root}: no estate name is written for it, so the dry run cannot name one; give its live block or estate file an estate`);
    const dir = rootPath(repo, e.root);
    const ran = await exec(o.binary, ["live-import", "-no-color", `-ids=${isAbsolute(e.file) ? e.file : join(repo, e.file)}`, `-estate=${estate}`, "-json"], dir, rootInputsEnv(repo, e.root, env));
    const doc = jsonOf(ran.stdout);
    // A refusal of the whole file (a malformed line, an address twice) exits nonzero with no document.
    if (doc === undefined) {
      log(`${e.root}: the dry run failed: ${lastLines(ran.out)}`);
      result.code = 1;
      continue;
    }
    const run = readDryRun(doc);
    for (const l of proveLines(e.root, estate, run)) log(l);
    if (!run.bar || run.entries.some((x) => x.status === "REFUSED" || x.status === "MISSING") || ran.code !== 0) result.code = 1;
  }
  return result;
}
