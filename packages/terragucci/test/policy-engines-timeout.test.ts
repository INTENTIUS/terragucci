// terragucci#1588: conftest and opa run under the time limit chant and
// choudoufu have. A stub on PATH stands in for each engine: it answers the
// version probe, and hangs on a check, with a child of its own that hangs too.
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkPlans, PLAN_ENGINE_TIMEOUT_MS } from "../src/report/policy";
import { tmp, write } from "./helpers";

const REGO = 'package main\n\ndeny contains "x" if { false }\n';

/** A stub engine named `name` in a fresh directory: `probe` answers, anything else hangs and writes its pids to `pids`. */
function stub(name: string, pids: string, hangOnProbe = false): string {
  const bin = tmp();
  const hang = `sleep 600 &\necho "$$ $!" > ${JSON.stringify(pids)}\nwait\n`;
  const probe = name === "opa" ? "version" : "--version";
  write(bin, { [name]: `#!/bin/sh\nif [ "$1" = "${probe}" ]; then\n${hangOnProbe ? hang : `  echo "${name} 0.0.0"\n  exit 0\n`}fi\n${hang}` });
  chmodSync(join(bin, name), 0o755);
  return bin;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Every pid the stub wrote, once it wrote them. */
const pidsIn = (file: string): number[] => (existsSync(file) ? readFileSync(file, "utf-8").trim().split(/\s+/).map(Number) : []);

const PATH = process.env.PATH;
afterEach(() => {
  process.env.PATH = PATH;
});

async function hung(engine: "conftest" | "opa", hangOnProbe = false) {
  const pids = join(tmp(), "pids");
  process.env.PATH = `${stub(engine, pids, hangOnProbe)}:${PATH}`;
  const repo = write(tmp(), { "policy/p.rego": REGO });
  const lines: string[] = [];
  const started = Date.now();
  const out = await checkPlans(repo, { engine, path: "policy" }, [{ path: "a", plan: {} }, { path: "b", plan: {} }], undefined, {}, { timeoutMs: 3000 }, (l) => lines.push(l));
  const took = Date.now() - started;
  // The stub wrote its pids before the limit (3s, so a loaded machine starts it in time), and the limit killed its whole
  // process group: the stub and the child it started are gone.
  const left = pidsIn(pids);
  expect(left).toHaveLength(2);
  await new Promise((r) => setTimeout(r, 100));
  expect(left.filter(alive)).toEqual([]);
  return { out, took, lines };
}

describe("the time limit, for conftest and opa", () => {
  it("is the one chant and choudoufu have", () => {
    expect(PLAN_ENGINE_TIMEOUT_MS).toBe(180_000);
  });

  for (const engine of ["conftest", "opa"] as const) {
    it(`kills a ${engine} that hangs on a check, fails each root naming the engine, and leaves no process running`, async () => {
      const { out, took } = await hung(engine);
      for (const root of ["a", "b"]) expect(out.failed.get(root)).toBe(`policy could not be checked, so the root fails: ${engine} did not finish within 3s, so terragucci stopped it`);
      expect(took).toBeLessThan(20_000);
    }, 30_000);

    it(`kills a ${engine} on the path that hangs on its version probe, fails every root, and downloads nothing`, async () => {
      const { out } = await hung(engine, true);
      const probe = engine === "opa" ? "opa version" : "conftest --version";
      for (const root of ["a", "b"]) expect(out.failed.get(root)).toBe(`policy could not be checked, so the root fails: engine: ${engine} cannot run: \`${probe}\` did not finish within 3s, so terragucci stopped it`);
    }, 30_000);
  }
});
