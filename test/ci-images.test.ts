// The terragucci bundle leaves chant core external (scripts/chant-external.mjs) and imports
// it from the installed @intentius/chant at run time. A CI image that carries only the
// bundle and chant's wave runtime stops at `Cannot find package '@intentius/chant'` on the
// first terragucci call of every job. These hold each image to installing the package.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ciImageBase } from "@intentius/chant/ci-image";
import { CHAINGUARD_NODE, CHANT_CHAINGUARD_NODE } from "../images/stages";

const root = join(__dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "packages/terragucci/package.json"), "utf8"));
const chant: string = pkg.dependencies["@intentius/chant"];

describe.each(["tofu", "terraform", "terragrunt", "choudoufu"])("images/Dockerfile.%s", (name) => {
  const dockerfile = readFileSync(join(root, "images", `Dockerfile.${name}`), "utf8");
  const npmInstall = dockerfile.split("\n").find((l) => l.includes("npm install --prefix /usr/local"));

  it("installs the chant package the bundle imports, at the release the package pins", () => {
    expect(npmInstall).toBeDefined();
    expect(npmInstall).toContain(` @intentius/chant@${chant} `);
  });

  it("installs the HCL parser in the same npm install, which would otherwise prune it", () => {
    expect(npmInstall).toContain("@cdktn/hcl2json@");
  });

  it("takes the wave runtime from the same chant release", () => {
    expect(dockerfile).toMatch(new RegExp(`npm pack --silent .*@intentius/chant@${chant.replace(/\./g, "\\.")}(;| )`));
  });
});

describe("the Chainguard set's node base (CVE-2026-143945)", () => {
  it.each(["tofu", "terraform", "terragrunt", "choudoufu"])("builds the %s image on this repository's node digest", (name) => {
    expect(readFileSync(join(root, "images", `Dockerfile.${name}Chainguard`), "utf8")).toContain(`\nFROM ${CHAINGUARD_NODE}\n`);
  });

  it("stands in for the digest the pinned chant still carries", () => {
    // When this fails, chant's pin has moved: if it carries nodejs-26 26.15.1-r0 or later, pass `base` to
    // productImageStages as given in images/stages.ts again and delete CHAINGUARD_NODE and CHANT_CHAINGUARD_NODE.
    expect(ciImageBase("chainguard").node).toBe(`cgr.dev/chainguard/node:latest-dev@${CHANT_CHAINGUARD_NODE}`);
  });
});

// GHSA-ghv9-86vm-4v8m: cross-spawn before 7.1.0. The release scan blocks it in an image and in the package's SBOM.
describe("cross-spawn before 7.1.0 (GHSA-ghv9-86vm-4v8m)", () => {
  it.each(["tofu", "terraform", "terragrunt", "choudoufu"])("the Debian %s image moves its npm past the one that bundles it", (name) => {
    const lines = readFileSync(join(root, "images", `Dockerfile.${name}`), "utf8").split("\n");
    const at = lines.findIndex((l) => /^RUN npm install -g .*npm@1[1-9]\./.test(l));
    expect(at, "no step moves npm to 11 or later").toBeGreaterThan(-1);
    // After every step that installs with the image's npm, so nothing later brings the old one back.
    expect(at).toBeGreaterThan(lines.findIndex((l) => l.includes("npm pack --silent")));
  });

  it("is not in the lockfile", () => {
    const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as { packages: Record<string, { version?: string }> };
    const old = Object.entries(lock.packages)
      .filter(([path]) => path.endsWith("node_modules/cross-spawn"))
      .filter(([, p]) => { const [major, minor] = (p.version ?? "0.0").split(".").map(Number); return major < 7 || (major === 7 && minor < 1); })
      .map(([path, p]) => `${path}@${p.version}`);
    expect(old).toEqual([]);
  });
});
