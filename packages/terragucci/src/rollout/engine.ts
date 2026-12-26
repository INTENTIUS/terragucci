/**
 * How a Terraform or Terragrunt root pins a module or a provider, as the
 * `PinEngine` chant's rollout moves it with (`@intentius/chant/rollout`).
 *
 * - A module: the pin of each call (./pins.ts), or, for `terragucci modules
 *   adopt`, the local path of each call (./adopt.ts).
 * - A provider: the lock file's entry (./lock.ts). The binary writes a lock
 *   file, so it runs in `relock`, which a dry run leaves out.
 * - A provider from a constraint (`terragucci pin modules`): the root's
 *   `required_providers` entries (./range.ts). The lock file already holds the
 *   version.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { Hcl2Json } from "@intentius/chant/terraform/parse";
import type { PinEngine, PinMoveResult, PinUse } from "@intentius/chant/rollout";
import { adoptCalls, LOCAL_FROM, moveAdopted, type AdoptTarget } from "./adopt";
import { LOCK_FILE, lockedProvider, moveLock, readLock, type Locker } from "./lock";
import { atRange, isRange, moduleCalls, movePins, type ModuleCall } from "./pins";
import { pinProviderRange, providerEntries, UNVERSIONED } from "./range";

/** A root's calls of the module, each at the version it is pinned at, or with why no one version can be read. */
function moduleUses(calls: readonly ModuleCall[], from: string | undefined, to: string): PinUse[] {
  // A `from` that is a constraint: a call whose `version` reads it counts as pinned at it.
  const at = (c: ModuleCall, v: string) => c.version === v || c.pin.pin === v || (v === from && atRange(c, from));
  return calls.map((c) => {
    if (at(c, to)) return { version: to };
    if (from !== undefined && at(c, from)) return { version: from };
    return c.version === null ? { version: null, reason: `${c.file} ${c.call}: ${c.pin.unpinned}` } : { version: c.version };
  });
}

/** A root's calls of a local module being adopted: at the local path (`LOCAL_FROM`), or at a version of the published source. */
async function adoptUses(dir: string, root: string, target: AdoptTarget, to: string, parser: Hcl2Json): Promise<PinUse[]> {
  const found = await adoptCalls(dir, root, target, parser);
  const refused = (why: string): PinUse[] => [{ version: null, reason: `cannot adopt: ${why}` }];
  const unreadable = found.filter((c) => c.unreadable);
  if (unreadable.length > 0) return refused(unreadable.map((c) => `${c.file} ${c.call}: ${c.unreadable}`).join("; "));
  if (!found.some((c) => c.local)) return found.map((c) => ({ version: c.version! }));
  const others = [...new Set(found.filter((c) => !c.local && c.version !== to).map((c) => c.version!))];
  if (others.length > 0) return refused(`its calls are at the local path and at ${others.join(", ")}`);
  // The edit is tried on each file, so a call it cannot place is refused now and not after earlier waves merged.
  const moved = await moveAdopted(dir, root, target, to, parser);
  return "refused" in moved ? refused(moved.refused) : found.map((c) => ({ version: c.local ? LOCAL_FROM : c.version! }));
}

/** A root's provider version, from its lock file. A root that declares the provider with no lock file is refused. */
function lockUses(dir: string, root: string, name: string): PinUse[] {
  const lock = join(dir, root, LOCK_FILE);
  if (existsSync(lock)) {
    const entry = lockedProvider(readLock(readFileSync(lock, "utf-8")), name);
    return entry ? [{ version: entry.version }] : [];
  }
  const source = name.split("/").slice(-2).join("/").toLowerCase();
  const uses = readdirSync(join(dir, root))
    .filter((f) => f.endsWith(".tf"))
    .some((f) => readFileSync(join(dir, root, f), "utf-8").toLowerCase().includes(`"${source}"`));
  return uses ? [{ version: null, reason: `it has no ${LOCK_FILE}, so init picks the ${source} version and the diff cannot show it` }] : [];
}

/** Move a provider's `required_providers` entries in one root from a constraint to an exact version. */
async function moveProviderRange(dir: string, root: string, name: string, from: string, to: string, parser: Hcl2Json): Promise<PinMoveResult> {
  const edits = new Map<string, string>();
  for (const file of new Set((await providerEntries(dir, root, name, parser)).map((e) => e.file))) {
    const result = await pinProviderRange(readFileSync(join(dir, file), "utf-8"), file, { provider: name, from, to }, parser);
    const refused = result.calls.find((c) => c.outcome === "refused");
    if (refused) return { refused: `${file} ${refused.call}: ${refused.reason}` };
    if (result.calls.length > 0) edits.set(file, result.content);
  }
  return { edits };
}

export interface EngineOptions {
  kind: "module" | "provider";
  /** Set for a module, and for a provider that moves from a constraint. */
  parser?: Hcl2Json;
  /** The registry addresses a module named by its path is published at. */
  aliases?: string[];
  /** The module is a local directory, and each call moves to the source it is published at. */
  adopt?: AdoptTarget;
  /** Writes a root's lock file, by the checkout it is in. */
  locker(dir: string): Locker;
}

/** The files a provider's move changes in a root, named without running the binary. */
export const lockFileOf = (root: string): string => (root === "." ? LOCK_FILE : posix.join(root, LOCK_FILE));

export function terraformEngine(o: EngineOptions): PinEngine {
  const parser = (): Hcl2Json => {
    if (!o.parser) throw new Error("reading pins in .tf files needs the HCL parser");
    return o.parser;
  };
  if (o.adopt) {
    const target = o.adopt;
    return {
      find: (dir, root, _subject, move) => adoptUses(dir, root, target, move.to, parser()),
      edit: (dir, root, move) => moveAdopted(dir, root, target, move.to, parser()),
    };
  }
  if (o.kind === "module") {
    const calls = (dir: string, root: string, name: string) => moduleCalls(dir, root, name, parser(), o.aliases);
    return {
      find: async (dir, root, { name }, move) => moduleUses(await calls(dir, root, name), move.from, move.to),
      edit: async (dir, root, move) => movePins(dir, await calls(dir, root, move.name), move.from, move.to, parser()),
    };
  }
  return {
    async find(dir, root, { name }, move) {
      const { from, to } = move;
      if (!isRange(from)) return lockUses(dir, root, name);
      const at = (v: string | undefined, want: string) => (want === UNVERSIONED ? v === undefined : v === want || v?.replace(/^=\s*/, "") === want);
      return (await providerEntries(dir, root, name, parser())).map((e) => ({ version: at(e.version, to) ? to : at(e.version, from) ? from : (e.version ?? UNVERSIONED) }));
    },
    edit: async (dir, root, move) => (isRange(move.from) ? moveProviderRange(dir, root, move.name, move.from, move.to, parser()) : { edits: new Map() }),
    async relock(dir, root, move) {
      if (isRange(move.from)) return [];
      const moved = moveLock(dir, root, move.name, move.from, move.to, o.locker(dir));
      if ("refused" in moved) throw new Error(moved.refused);
      return [...moved.edits.keys()];
    },
  };
}
