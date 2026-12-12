import { describe, expect, it } from "vitest";
import { acceptedRootsOf, adoptedRootsOf, appliedRootsOf, createsOf, firstPlanLines, firstPlanRoots, readLookalikes } from "../src/first-plan";
import { firstPlanBlock } from "../src/report/views";
import type { Report } from "../src/report/schema";

const plan = (actions: string[][], extra: Record<string, unknown> = {}) => ({
  resource_changes: actions.map((a, i) => ({ address: `aws_s3_bucket.b${i}`, change: { actions: a } })),
  ...extra,
});

describe("what a plan creates", () => {
  it("lists a create and the create half of a replace, not an update, a no-op or a read", () => {
    expect(createsOf(plan([["create"], ["delete", "create"], ["update"], ["no-op"], ["read"]]))).toEqual(["aws_s3_bucket.b0", "aws_s3_bucket.b1"]);
  });
  it("reads a plan with no changes, or no plan, as no creates", () => {
    expect(createsOf({})).toEqual([]);
    expect(createsOf(undefined)).toEqual([]);
  });
});

describe("live_lookalikes", () => {
  it("reads the planned address, the live object's type and id, what matched and the adoption command", () => {
    const got = readLookalikes(plan([["create"]], { live_lookalikes: [{ address: "aws_s3_bucket.b0", live_type: "aws_s3_bucket", live_id: "orders", matched_on: "name", adopt: "choudoufu live-import aws_s3_bucket.b0 orders" }] }));
    expect(got).toEqual([{ address: "aws_s3_bucket.b0", live_type: "aws_s3_bucket", live_id: "orders", matched_on: "name", adopt: "choudoufu live-import aws_s3_bucket.b0 orders" }]);
  });
  it("tolerates other spellings, a missing field, a list of matches, and drops an entry with no address", () => {
    const got = readLookalikes({ live_lookalikes: [{ address: "a.b", live: { type: "t", id: 7 }, matched_on: ["name", "region"] }, { address: "c.d" }, { id: "x" }, "junk"] });
    expect(got).toEqual([{ address: "a.b", live_type: "t", live_id: "7", matched_on: "name, region" }, { address: "c.d" }]);
  });
  it("is empty without the key", () => {
    expect(readLookalikes(plan([["create"]]))).toEqual([]);
  });
});

describe("firstPlanRoots", () => {
  const plans = [
    { root: "net", plan: plan([["create"]]) },
    { root: "app", plan: plan([["create"]]) },
    { root: "idle", plan: plan([["no-op"]]) },
  ];
  it("lists the roots with no accepted plan whose plan creates, with the creates", () => {
    expect(firstPlanRoots(plans, new Set(["app"]))).toEqual([{ root: "net", creates: ["aws_s3_bucket.b0"] }]);
  });
  it("lists nothing once every creating root has an accepted plan", () => {
    expect(firstPlanRoots(plans, new Set(["net", "app"]))).toEqual([]);
  });
  it("carries the plan's lookalikes beside the creates, in the log lines", () => {
    const [f] = firstPlanRoots([{ root: "net", plan: plan([["create"]], { live_lookalikes: [{ address: "aws_s3_bucket.b0", live_type: "aws_s3_bucket", live_id: "orders", matched_on: "name", adopt: "adopt-it" }] }) }], new Set());
    expect(firstPlanLines(f!)).toEqual([
      "net: no accepted plan yet, and its plan creates 1 resource: aws_s3_bucket.b0",
      "net: aws_s3_bucket.b0 may duplicate the live aws_s3_bucket orders (matched on name); adopt it with adopt-it",
    ]);
  });
});

describe("what counts as an accepted plan", () => {
  it("a root a tf-apply wave applied, from chant's run ledger, whatever the gate was", () => {
    const text = [
      JSON.stringify({ op: "tf-apply", wave: { applied: ["net", "app"] } }),
      JSON.stringify({ op: "tf-apply", wave: { applied: [] } }),
      JSON.stringify({ op: "other", wave: { applied: ["nope"] } }),
      "not json",
    ].join("\n");
    expect([...appliedRootsOf([text])].sort()).toEqual(["app", "net"]);
  });
  it("a no-change plan recorded after an adoption migration", () => {
    const line = (root: string) => JSON.stringify({ version: 1, kind: "accepted-plan", op: "tf-apply", root, via: "no-change-after-adoption", migration: "m1", timestamp: "t" });
    expect([...acceptedRootsOf(`${line("net")}\n${line("app")}\nbroken\n`)].sort()).toEqual(["app", "net"]);
  });
  it("the roots an adoption migration applied to, by its newest line, and no root of a move or a failed run", () => {
    const hist = [
      { gate: "adopt-net", result: "applied", change: "adopt", roots: [{ root: "net" }] },
      { gate: "adopt-app", result: "failed", change: "adopt", roots: [{ root: "app" }] },
      { gate: "move-x", result: "applied", change: "moves", roots: [{ root: "x" }] },
      { gate: "adopt-db", result: "applied", change: "adopt", roots: [{ root: "db" }] },
      { gate: "adopt-db", result: "failed", change: "adopt", roots: [{ root: "db" }] },
    ].map((l) => JSON.stringify({ version: 1, kind: "migration", op: "tf-migrate", timestamp: "t", ...l })).join("\n");
    expect([...adoptedRootsOf(hist)]).toEqual([["net", "adopt-net"]]);
  });
});

describe("the plan note", () => {
  const report = { waves: [{ number: 1, roots: ["net"], first_plan: [{ root: "net", creates: ["aws_s3_bucket.b0", "aws_s3_bucket.b1"], lookalikes: [{ address: "aws_s3_bucket.b0", live_type: "aws_s3_bucket", live_id: "orders", matched_on: "name", adopt: "adopt-it" }] }] }] } as unknown as Report;
  it("names the root, says it has no accepted plan, lists its creates and, beside them, the lookalikes", () => {
    const text = firstPlanBlock(report)!;
    expect(text).toContain("no accepted plan yet");
    expect(text).toContain("`net` (wave 1) creates 2 resources: `aws_s3_bucket.b0`, `aws_s3_bucket.b1`");
    expect(text).toContain("`aws_s3_bucket.b0` may duplicate the live `aws_s3_bucket` `orders`, matched on name; adopt it with `adopt-it`");
  });
  it("has no block when no wave holds a first plan", () => {
    expect(firstPlanBlock({ waves: [{ number: 1, roots: ["net"] }] } as unknown as Report)).toBeUndefined();
  });
});
