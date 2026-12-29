/**
 * What the two sets of CI images share: the engines and the stages of one image on a base. images/images.ts declares the
 * Debian set and images/chainguard.ts the Chainguard set, so neither file passes chant's limit on declarations in one file.
 */
import { ciImageBase, productImageStages, type CiImageTool } from "@intentius/chant/ci-image";
import pkg from "../packages/terragucci/package.json" with { type: "json" };
import { TOOL_VERSIONS, type ImageBase } from "../packages/terragucci/src/images";

/**
 * Each engine with its pinned version, written out so no lookup computes a key. chant checks each against the sums it
 * records (CI_TOOL_SHA256).
 */
export const ENGINES = {
  tofu: { tool: "tofu", version: TOOL_VERSIONS.tofu },
  terraform: { tool: "terraform", version: TOOL_VERSIONS.terraform },
  terragrunt: { tool: "terragrunt", version: TOOL_VERSIONS.terragrunt },
  choudoufu: { tool: "choudoufu", version: TOOL_VERSIONS.choudoufu },
} satisfies Record<string, CiImageTool>;

/**
 * The Chainguard set's node base: `latest-dev` as of 2026-12-28, with nodejs-26 26.15.1-r0. The pinned chant's own
 * digest ({@link CHANT_CHAINGUARD_NODE}) carries 26.13.1-r1, which has CVE-2026-143945. `chant release images --repin`
 * on this file moves it.
 */
export const CHAINGUARD_NODE = "cgr.dev/chainguard/node:latest-dev@sha256:84f502242917f1a3615f39a11a276eac001d4086aa2ba67bcda867c8d0d9e860";

/** The digest {@link CHAINGUARD_NODE} stands in for. When chant's pin leaves it, go back to `base` as given (test/ci-images.test.ts says so). */
export const CHANT_CHAINGUARD_NODE = "sha256:8e8d45dd674724ccc71aed270223c3e2efc74edde6c841158d618d2baaaf5527";

/**
 * The stages of one CI image. Each image binds them to a constant before its
 * Dockerfile, because a resource's properties are read statically (EVL001):
 * the call that computes the stages runs here, and the declaration names the result.
 */
/** The npm the Debian images end with: a release that does not bundle cross-spawn. */
export const IMAGE_NPM = "11.21.3";

export const ciStages = (name: string, description: string, tools: CiImageTool[], base: ImageBase) => {
  return productImageStages({
    name: `terragucci-${name}`,
    product: "terragucci",
    description: base === "chainguard" ? `${description}, on Chainguard images` : description,
    source: "https://github.com/INTENTIUS/terragucci",
    tools,
    // What the bundle imports at run time from /usr/local/node_modules, which is on its module
    // path: the installed chant it is built against (the release the package pins, whose core
    // subpaths the bundle leaves external) and the HCL parser the tips and rollouts read with;
    // and what `chant plan policy` needs for `policy.engine: chant` (terragucci#1580): the
    // terraform lexicon a TypeScript policy imports, and esbuild, which bundles it.
    npm: [
      `@intentius/chant@${pkg.dependencies["@intentius/chant"]}`,
      `@intentius/chant-lexicon-terraform@${pkg.dependencies["@intentius/chant-lexicon-terraform"]}`,
      `esbuild@${pkg.dependencies.esbuild}`,
      `@cdktn/hcl2json@${pkg.devDependencies["@cdktn/hcl2json"]}`,
    ],
    // chant's bin, which a wave job runs (`chant run wave`) and approve and the relay record
    // through, as the release the package pins.
    chant: pkg.dependencies["@intentius/chant"],
    bundle: { file: "packages/terragucci/dist/terragucci.mjs", bin: "terragucci" },
    // The Debian set's Node image ships npm 10, which bundles cross-spawn 7.0.6 (GHSA-ghv9-86vm-4v8m, fixed in
    // 7.1.0). npm 11 does not carry cross-spawn, so the image moves its npm to it. The Chainguard set's npm is past it.
    steps: base === "debian" ? [{ run: `npm install -g --no-audit --no-fund npm@${IMAGE_NPM} && npm cache clean --force && rm -rf /tmp/.npm` }] : [],
    // Chainguard's public registry with this repository's node digest; the fetch stage's wolfi-base stays chant's.
    base: base === "chainguard" ? { registry: "cgr.dev/chainguard", node: CHAINGUARD_NODE, wolfiBase: ciImageBase("chainguard").fetch } : base,
  });
};
