/** Which of its two jobs an `audit` line does, and the two forms of `query`: the work itself is audit.test.ts's and query.test.ts's. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tmp } from "./helpers";

const calls = vi.hoisted(() => ({ wrote: [] as Record<string, unknown>[], read: [] as unknown[][], sql: [] as unknown[] }));
vi.mock("../src/audit", async (original) => ({
  ...(await original<typeof import("../src/audit")>()),
  audit: async (_cwd: string, _config: unknown, options: Record<string, unknown>) => {
    calls.wrote.push(options);
    return { unreadable: [], added: [] };
  },
  describeAudit: () => "recorded",
}));
vi.mock("../src/query", async (original) => ({
  ...(await original<typeof import("../src/query")>()),
  readTable: async (_config: unknown, table: string, options: Record<string, unknown>) => {
    calls.read.push([table, options.where, options.since]);
    return { table };
  },
  describeTable: () => "rows",
  query: async (_config: unknown, sql: string) => {
    calls.sql.push(sql);
    return { sql };
  },
  describeQuery: () => "rows",
}));

import { main } from "../src/cli";

/** chant's line, from its alias table. */
const NOTICE = "terragucci: 'audit' is now 'audit record': it builds and stores the record. To print a table, name it first, such as audit approvals";
const SQL_NOTICE = `terragucci: 'query "<sql>"' is now 'query --sql "<sql>"'`;

async function run(...argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const cwd = process.cwd();
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  process.chdir(tmp());
  try {
    return { code: await main(argv), out, err };
  } finally {
    process.chdir(cwd);
    log.mockRestore();
    error.mockRestore();
  }
}

beforeEach(() => {
  calls.wrote.length = calls.read.length = calls.sql.length = 0;
});

describe("terragucci audit", () => {
  it.each([
    ["the scheduled job's line", []],
    ["the check", ["--check"]],
    ["a directory", ["--out", "trail"]],
    ["a link's life", ["--link-hours", "1"]],
    ["a bucket", ["--bucket", "s3://reports", "--bucket-endpoint", "http://localhost:4566", "--bucket-prefix", "tg"]],
    ["a writer's flag beside a reader's", ["--check", "--since", "7d"]],
  ])("an older line writes as before, with one notice: %s", async (_, flags) => {
    const r = await run("audit", ...flags);
    expect(r).toEqual({ code: 0, out: ["recorded"], err: [NOTICE] });
    expect(calls.read).toEqual([]);
    const older = calls.wrote.splice(0);
    expect(older).toHaveLength(1);
    expect(await run("audit", "record", ...flags)).toEqual({ code: 0, out: ["recorded"], err: [] });
    expect(calls.wrote).toEqual(older);
  });

  it("reads the trail and writes nothing when the line asks for a read", async () => {
    expect(await run("audit", "--where", "kind=approval", "--where", "who~ana", "--since", "7d")).toEqual({ code: 0, out: ["rows"], err: [] });
    const json = await run("audit", "--json");
    expect(JSON.parse(json.out[0]!)).toMatchObject({ command: "audit", results: { table: "audit" } });
    expect(calls.read).toEqual([["audit", ["kind=approval", "who~ana"], "7d"], ["audit", undefined, undefined]]);
    expect(calls.wrote).toEqual([]);
  });

  it("prints a table named first, in terragucci's words or the ledger's own, and writes nothing", async () => {
    expect(await run("audit", "approvals", "--since", "7d")).toEqual({ code: 0, out: ["rows"], err: [] });
    for (const table of ["applies", "runs", "ephemeral", "history"]) await run("audit", table);
    expect(calls.read.map((r) => r[0])).toEqual(["gates", "applies", "runs", "pr_envs", "history"]);
    expect(calls.read[0]).toEqual(["gates", undefined, "7d"]);
    expect(calls.wrote).toEqual([]);
  });

  it("refuses a writer's flag beside a table, --json on the writer, and a second word", async () => {
    expect((await run("audit", "approvals", "--check")).err).toEqual(["terragucci: audit does not take --check"]);
    expect((await run("audit", "record", "--json")).code).toBe(1);
    expect((await run("audit", "record", "approvals")).code).toBe(1);
    expect((await run("audit", "approvals", "runs")).code).toBe(1);
    expect(calls.wrote).toEqual([]);
    expect(calls.read).toEqual([]);
  });
});

describe("terragucci query", () => {
  it("runs one statement with --sql, and reads one on its own as that, with one notice", async () => {
    expect(await run("query", "--sql", "SELECT * FROM audit")).toEqual({ code: 0, out: ["rows"], err: [] });
    expect(await run("query", "SELECT * FROM audit")).toEqual({ code: 0, out: ["rows"], err: [SQL_NOTICE] });
    expect(calls.sql).toEqual(["SELECT * FROM audit", "SELECT * FROM audit"]);
    expect(calls.read).toEqual([]);
  });

  it("reads one table with its filters, the reports bucket's flags beside them", async () => {
    expect(await run("query", "gates", "--where", "op=tf-apply", "--where=gate=wave-1", "--bucket", "s3://reports", "--json")).toMatchObject({ code: 0, err: [] });
    expect(calls.read).toEqual([["gates", ["op=tf-apply", "gate=wave-1"], undefined]]);
  });

  it("refuses a table or a filter beside the statement, two tables, none, and a flag it does not have", async () => {
    expect((await run("query", "audit", "--sql", "SELECT 1")).err).toEqual(["terragucci: query takes a table or --sql, and this line has both: audit"]);
    expect((await run("query", "--sql", "SELECT 1", "--since", "7d")).err).toEqual(["terragucci: --since filters a table; put the condition in the --sql statement"]);
    expect((await run("query", "gates", "runs")).err).toEqual(["terragucci: query reads one table, and this line names gates, runs"]);
    expect((await run("query", "--sql", " ")).err[0]).toMatch(/^terragucci: --sql takes a statement/);
    expect((await run("query")).err[0]).toMatch(/^terragucci: query takes a table/);
    expect((await run("query", "gates", "--wher", "op=x")).code).toBe(1);
    expect((await run("query", "gates", "--limit")).err).toEqual(["terragucci: query does not take --limit"]);
    expect(calls.sql).toEqual([]);
    expect(calls.read).toEqual([]);
  });
});
