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

import { AUDIT_RECORD_NOTICE, main } from "../src/cli";

const NOTICE = `terragucci: ${AUDIT_RECORD_NOTICE}`;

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

  it("refuses --json on the writer, and a second word it has no command for", async () => {
    expect((await run("audit", "record", "--json")).code).toBe(1);
    expect((await run("audit", "list")).code).toBe(1);
    expect(calls.wrote).toEqual([]);
  });
});

describe("terragucci query --sql", () => {
  it("runs one statement, with the flag or on its own, and prints no notice", async () => {
    expect(await run("query", "--sql", "SELECT * FROM audit")).toEqual({ code: 0, out: ["rows"], err: [] });
    expect(await run("query", "SELECT * FROM audit")).toEqual({ code: 0, out: ["rows"], err: [] });
    expect(calls.sql).toEqual(["SELECT * FROM audit", "SELECT * FROM audit"]);
    expect(calls.read).toEqual([]);
  });

  it("refuses a table or a filter beside the statement", async () => {
    expect((await run("query", "audit", "--sql", "SELECT 1")).err).toEqual(["terragucci: query --sql takes one statement and no table"]);
    expect((await run("query", "--sql", "SELECT 1", "--since", "7d")).err).toEqual(["terragucci: --since filters a table; with --sql, put it in the statement"]);
    expect(calls.sql).toEqual([]);
  });
});
