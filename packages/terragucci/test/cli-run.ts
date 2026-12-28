/** One command line through the CLI's own entry, from `dir`: its exit code, stdout and stderr. `seen` is called with each stderr line as it is printed. */
import { vi } from "vitest";
import { main } from "../src/cli";

export async function cli(dir: string, argv: string[], seen: (line: string) => void = () => {}): Promise<{ code: number; out: string; err: string }> {
  const cwd = process.cwd();
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    err.push(a.join(" "));
    seen(a.join(" "));
  });
  process.chdir(dir);
  try {
    return { code: await main(argv), out: out.join("\n"), err: err.join("\n") };
  } finally {
    process.chdir(cwd);
    log.mockRestore();
    error.mockRestore();
  }
}
