import { describe, expect, it } from "vitest";
import { acceptedRootsOf, adoptedRootsOf, appliedRootsOf, createsOf, firstPlanLines, firstPlanRoots, readLookalikes, splitComposedPlan, unreadableRoots } from "../src/first-plan";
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
  const entry = { address: "aws_vpc.main", type: "aws_vpc", live_id: "vpc-0abc", display_name: "", basis: "matched_attributes", matched_on: [{ attribute: "cidr_block", value: "10.0.0.0/16" }, { attribute: "region", value: "us-east-1" }], marker_estate: "demo", marker_address: "aws_vpc.main", adopt_command: "choudoufu live-import aws_vpc.main vpc-0abc", post_create_marker: false };
  it("reads the engine's shape: address, type, live id, the matched attributes and the adoption command", () => {
    expect(readLookalikes(plan([["create"]], { live_lookalikes: [entry] }))).toEqual([{ address: "aws_vpc.main", live_type: "aws_vpc", live_id: "vpc-0abc", matched_on: "cidr_block=10.0.0.0/16, region=us-east-1", adopt: "choudoufu live-import aws_vpc.main vpc-0abc" }]);
  });
  it("says what a single_unowned or controller_held basis means when no attribute matched", () => {
    const got = readLookalikes({ live_lookalikes: [{ address: "a.b", basis: "single_unowned" }, { address: "c.d", basis: "controller_held", held_by: "eks" }, { address: "e.f", basis: "controller_held" }] });
    expect(got.map((l) => l.matched_on)).toEqual(["the only unowned object of its type", "held by eks", "held by a controller"]);
  });
  it("tolerates missing fields and drops an entry with no address or that is not an object", () => {
    const got = readLookalikes({ live_lookalikes: [{ address: "c.d" }, { live_id: "x" }, "junk", { address: "e.f", matched_on: "not-a-list" }] });
    expect(got).toEqual([{ address: "c.d" }, { address: "e.f" }]);
  });
  it("is empty without the key", () => {
    expect(readLookalikes(plan([["create"]]))).toEqual([]);
  });
});

describe("a composed wave's plan", () => {
  const modules = new Map([["net", "net"], ["app", "app"]]);
  const composed = {
    resource_changes: [
      { address: "module.net.aws_vpc.main", change: { actions: ["create"] } },
      { address: "module.app.aws_instance.web[0]", change: { actions: ["no-op"] } },
      { address: "module.app.module.inner.aws_s3_bucket.b", change: { actions: ["create"] } },
    ],
    live_lookalikes: [{ address: "module.net.aws_vpc.main", live_id: "vpc-1" }],
  };
  it("splits into each member root's own creates and lookalikes by module address", () => {
    const parts = splitComposedPlan(composed, modules);
    expect(parts.map((p) => [p.root, createsOf(p.plan), readLookalikes(p.plan).map((l) => l.live_id)])).toEqual([
      ["net", ["module.net.aws_vpc.main"], ["vpc-1"]],
      ["app", ["module.app.module.inner.aws_s3_bucket.b"], []],
    ]);
  });
  it("holds a member with no accepted plan that creates, and lets one that has an accepted plan through", () => {
    const parts = splitComposedPlan(composed, modules);
    expect(firstPlanRoots(parts, new Set(["app"])).map((f) => f.root)).toEqual(["net"]);
    expect(firstPlanRoots(parts, new Set()).map((f) => f.root)).toEqual(["app", "net"]);
    expect(firstPlanRoots(parts, new Set(["app", "net"]))).toEqual([]);
  });
  it("gives a create under no member's module to every member, so it holds", () => {
    const parts = splitComposedPlan({ resource_changes: [{ address: "aws_s3_bucket.loose", change: { actions: ["create"] } }] }, modules);
    expect(firstPlanRoots(parts, new Set()).map((f) => f.root)).toEqual(["app", "net"]);
  });
  it("holds a member whose plan could not be read, and says so", () => {
    const [f] = unreadableRoots(["net", "app"], new Set(["app"]));
    expect(f).toEqual({ root: "net", creates: [] });
    expect(firstPlanLines(f!)).toEqual(["net: no accepted plan yet, and what its plan creates could not be read"]);
  });
  it("reads a composed-apply record as an accepted plan", () => {
    const line = JSON.stringify({ version: 1, kind: "accepted-plan", op: "tf-apply", root: "net", via: "composed-apply", migration: "compose:wave-1", timestamp: "t" });
    expect([...acceptedRootsOf(line)]).toEqual(["net"]);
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
    const [f] = firstPlanRoots([{ root: "net", plan: plan([["create"]], { live_lookalikes: [{ address: "aws_s3_bucket.b0", type: "aws_s3_bucket", live_id: "orders", matched_on: [{ attribute: "bucket", value: "orders" }], adopt_command: "adopt-it" }] }) }], new Set());
    expect(firstPlanLines(f!)).toEqual([
      "net: no accepted plan yet, and its plan creates 1 resource: aws_s3_bucket.b0",
      "net: aws_s3_bucket.b0 may duplicate the live aws_s3_bucket orders (matched on bucket=orders); adopt it with adopt-it",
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
