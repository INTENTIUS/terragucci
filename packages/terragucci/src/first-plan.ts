/**
 * The first-plan hold: a root that has never had an accepted plan holds
 * every wave that would create anything in it, under every gate setting,
 * until a person approves that wave's digest. A root brought under choudoufu
 * with nothing marked plans a create for each live resource it has not
 * adopted, and applying that plan makes duplicates.
 *
 * An accepted plan is one of:
 *
 *   an apply   a wave of `tf-apply` that applied the root. chant's run
 *              ledger on `chant/lifecycle` (`<env>/runs__tf-apply.jsonl`)
 *              keeps each job's `wave.applied` targets, whatever the gate was.
 *   a no-change plan after an adoption migration
 *              the root's plan changed nothing once a migration with
 *              `change: adopt` had applied to it. A wave records it as one
 *              line in `_gates/tf-apply/accepted.jsonl`, since a plan that
 *              changes nothing leaves no apply to find.
 *
 * Everything here reads text and plan documents. The git reads are in
 * ./apply.ts (`acceptedRoots`).
 */

/** Where the waves record a no-change plan after an adoption migration, beside the ledger and out of chant's sight. */
export const ACCEPTED_PATH = "_gates/tf-apply/accepted.jsonl";

/** The hold reason a wave gives, as the report and the wave's log say it. */
export const FIRST_PLAN_REASON = "first plan of this root creates resources";

/** One live object the engine says a planned create may duplicate (`live_lookalikes`). Every field but the address may be missing. */
export interface Lookalike {
  address: string;
  live_type?: string;
  live_id?: string;
  matched_on?: string;
  adopt?: string;
}

/** A root with no accepted plan whose plan creates something. */
export interface FirstPlanRoot {
  root: string;
  /** The addresses its plan creates (a replace creates too), sorted. */
  creates: string[];
  lookalikes?: Lookalike[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The addresses a plan creates, including the create half of a replace. */
export function createsOf(plan: unknown): string[] {
  const changes = isObject(plan) && Array.isArray(plan.resource_changes) ? plan.resource_changes : [];
  const out: string[] = [];
  for (const c of changes) {
    if (!isObject(c) || typeof c.address !== "string") continue;
    const actions = isObject(c.change) && Array.isArray(c.change.actions) ? c.change.actions : [];
    if (actions.includes("create")) out.push(c.address);
  }
  return [...new Set(out)].sort();
}

const text = (v: unknown): string | undefined => {
  if (typeof v === "string" && v !== "") return v;
  if (typeof v === "number") return String(v);
  if (Array.isArray(v)) {
    const parts = v.map(text).filter((x): x is string => x !== undefined);
    return parts.length ? parts.join(", ") : undefined;
  }
  return undefined;
};

const firstText = (o: Record<string, unknown>, keys: string[]): string | undefined => {
  for (const k of keys) {
    const t = text(o[k]);
    if (t !== undefined) return t;
  }
  return undefined;
};

/**
 * The plan's top-level `live_lookalikes` array, which choudoufu writes: one
 * entry per planned create that may duplicate a live object. The key's field
 * names are read by the first spelling present, and an entry with no address
 * is dropped, so a plan without the key, or with fewer fields, reads as less
 * evidence and never as an error. This is the one place that knows the shape.
 */
export function readLookalikes(plan: unknown): Lookalike[] {
  const list = isObject(plan) && Array.isArray(plan.live_lookalikes) ? plan.live_lookalikes : [];
  const out: Lookalike[] = [];
  for (const e of list) {
    if (!isObject(e)) continue;
    const live = isObject(e.live) ? e.live : isObject(e.match) ? e.match : {};
    const address = firstText(e, ["address", "planned_address", "resource_address", "resource"]);
    if (address === undefined) continue;
    const live_type = firstText(e, ["live_type", "object_type", "type"]) ?? firstText(live, ["type", "object_type"]);
    const live_id = firstText(e, ["live_id", "object_id", "id"]) ?? firstText(live, ["id", "object_id"]);
    const matched_on = firstText(e, ["matched_on", "matched", "match_on", "on", "reason"]);
    const adopt = firstText(e, ["adopt", "adoption_command", "adopt_command", "command"]);
    out.push({ address, ...(live_type ? { live_type } : {}), ...(live_id ? { live_id } : {}), ...(matched_on ? { matched_on } : {}), ...(adopt ? { adopt } : {}) });
  }
  return out;
}

/** The roots among `plans` that have no accepted plan and whose plan creates something, by root. */
export function firstPlanRoots(plans: readonly { root: string; plan: unknown }[], accepted: ReadonlySet<string>): FirstPlanRoot[] {
  const out: FirstPlanRoot[] = [];
  for (const p of plans) {
    if (accepted.has(p.root)) continue;
    const creates = createsOf(p.plan);
    if (creates.length === 0) continue;
    const lookalikes = readLookalikes(p.plan);
    out.push({ root: p.root, creates, ...(lookalikes.length ? { lookalikes } : {}) });
  }
  return out.sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : 0));
}

/** The roots the run ledger's records of `tf-apply` waves say applied: each record's `wave.applied`. Malformed lines are skipped. */
export function appliedRootsOf(runLedgerTexts: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const t of runLedgerTexts) {
    for (const line of t.split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as { op?: unknown; wave?: { applied?: unknown } };
        if (r.op !== "tf-apply" || !Array.isArray(r.wave?.applied)) continue;
        for (const a of r.wave!.applied as unknown[]) if (typeof a === "string") out.add(a);
      } catch {
        continue;
      }
    }
  }
  return out;
}

/** What `accepted.jsonl` records for a root: a plan that changed nothing after an adoption migration applied. */
export interface AcceptedRecord {
  version: 1;
  kind: "accepted-plan";
  op: "tf-apply";
  root: string;
  via: "no-change-after-adoption";
  migration: string;
  planDigest?: string;
  commit?: string;
  timestamp: string;
}

/** The roots an `accepted.jsonl` file names. Malformed lines are skipped. */
export function acceptedRootsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<AcceptedRecord>;
      if (r.version === 1 && r.kind === "accepted-plan" && typeof r.root === "string") out.add(r.root);
    } catch {
      continue;
    }
  }
  return out;
}

/**
 * The roots an adoption migration applied to, each with the migration's name,
 * from a migration history (`migrationHistory`, one JSON line per run). The
 * newest line of a migration wins.
 */
export function adoptedRootsOf(history: string): Map<string, string> {
  const last = new Map<string, { result?: string; change?: string | null; roots: string[] }>();
  for (const line of history.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as { gate?: unknown; result?: unknown; change?: unknown; roots?: unknown };
      if (typeof r.gate !== "string") continue;
      const roots = Array.isArray(r.roots) ? r.roots.map((x) => (isObject(x) && typeof x.root === "string" ? x.root : "")).filter(Boolean) : [];
      last.set(r.gate, { ...(typeof r.result === "string" ? { result: r.result } : {}), change: typeof r.change === "string" ? r.change : null, roots });
    } catch {
      continue;
    }
  }
  const out = new Map<string, string>();
  for (const [name, m] of last) if (m.result === "applied" && m.change === "adopt") for (const r of m.roots) if (!out.has(r)) out.set(r, name);
  return out;
}

/** The log lines of one root of a held wave: the root, that it has no accepted plan yet, and what its plan creates. */
export function firstPlanLines(f: FirstPlanRoot): string[] {
  const lines = [`${f.root}: no accepted plan yet, and its plan creates ${f.creates.length === 1 ? "1 resource" : `${f.creates.length} resources`}: ${f.creates.join(", ")}`];
  for (const l of f.lookalikes ?? []) lines.push(`${f.root}: ${lookalikeText(l)}`);
  return lines;
}

/** One lookalike as a sentence: the planned address, the live object it may duplicate, what matched, and the adoption command. */
export function lookalikeText(l: Lookalike): string {
  const live = l.live_type || l.live_id ? ` the live ${[l.live_type, l.live_id].filter(Boolean).join(" ")}` : " a live object";
  return `${l.address} may duplicate${live}${l.matched_on ? ` (matched on ${l.matched_on})` : ""}${l.adopt ? `; adopt it with ${l.adopt}` : ""}`;
}
