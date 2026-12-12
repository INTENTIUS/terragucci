import { spawnSync } from "node:child_process";

/**
 * Whether `base` is the empty tree in `repo`'s object format. chant gives it
 * as the base of a commit with no parent: nothing was reviewed before that
 * commit, so every file is absent at its base and every rule read there falls
 * back to its absent case.
 */
export function isEmptyTree(repo: string, base: string): boolean {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(base)) return false;
  return spawnSync("git", ["-C", repo, "hash-object", "-t", "tree", "--stdin"], { encoding: "utf-8", input: "" }).stdout?.trim() === base;
}
