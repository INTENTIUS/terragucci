import { describe, expect, it } from "vitest";
import { ConfigError, FORGES, supportedForge } from "../src/config";
import { supportedTarget } from "../src/forge";
import { chantControlTarget, resolveControl } from "../src/control-repo";

// chant addresses more forges than terragucci runs on; the kind chant hands over is narrowed in one place and anything else is refused.

describe("supportedForge", () => {
  it("passes the forges terragucci runs on", () => {
    for (const forge of FORGES) expect(supportedForge(forge)).toBe(forge);
  });

  it("refuses a forge terragucci does not run on, naming it", () => {
    expect(() => supportedForge("azure-devops")).toThrow(ConfigError);
    expect(() => supportedForge("azure-devops")).toThrow(/does not run on azure-devops; it supports github, gitlab, forgejo/);
  });
});

describe("supportedTarget", () => {
  const target = { kind: "forgejo", apiBase: "https://git.example/api/v1", repo: "o/r", host: "git.example", token: "t", tokenSource: "TG_TOKEN" };

  it("keeps a target on a supported forge as it is", () => {
    expect(supportedTarget(target as never)).toEqual(target);
  });

  it("refuses a target on another forge", () => {
    expect(() => supportedTarget({ ...target, kind: "azure-devops" } as never)).toThrow(/terragucci does not run on azure-devops/);
  });
});

describe("chantControlTarget", () => {
  it("resolves a control repo on a supported forge", () => {
    const c = resolveControl({ repo: "github.com/o/control", op: "terragucci" } as never, "member");
    expect(chantControlTarget(c).forge).toBe("github");
  });
});
