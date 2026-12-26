/**
 * The CI images terragucci publishes (terragucci#19), one per toolchain and
 * built on two bases: Debian (the default) and Chainguard's Wolfi images. Each
 * carries one tool at a fixed version plus the terragucci bundle. A pipeline
 * runs in the image for its binary, pinned by digest once the image is
 * published; a repo that pins another version installs it in the job with
 * `terragucci install`. `image.base` in terragucci.yml picks the set. How a tag
 * is spelled and a digest looked up is chant's (`@intentius/chant/product/image-ref`).
 */
import { carriesImageSet, IMAGE_SETS, imageReference, inSet, PRODUCT_REGISTRY, productImage, productImageTag, type ImageRef, type ImageSet } from "@intentius/chant/product/image-ref";
// A named import, so the bundle carries the version and not the whole package.json.
import { version as VERSION } from "../package.json";
import type { Binary } from "./config";

/**
 * The images' digests, keyed by `<repository>:<tag>`. The release's build
 * (scripts/build-cli.mjs with `CHANT_RELEASE_DIGESTS`, chant issue 4657)
 * defines it from the archives the release's cut built; any other build of
 * the bundle, and the tests, have none, so `init` writes the tags bare.
 */
declare const __TERRAGUCCI_IMAGE_DIGESTS__: Record<string, string> | undefined;
const digests: Record<string, string> = typeof __TERRAGUCCI_IMAGE_DIGESTS__ !== "undefined" ? __TERRAGUCCI_IMAGE_DIGESTS__ : {};

/** The four CI images a release builds and publishes in each set, by name. */
export const ciImages = ["tofu", "terraform", "terragrunt", "choudoufu"] as const;

/** The base a set of the CI images is built on. `debian` is the default. */
export type ImageBase = ImageSet;

/** The two sets a release builds and publishes. */
export const IMAGE_BASES = IMAGE_SETS;

/** The name a release gives an image in a set: `tofu` on Debian, `tofu-chainguard` on Chainguard. */
export function releaseImageName(name: (typeof ciImages)[number], base: ImageBase = "debian"): string {
  return inSet(name, base);
}

export const REGISTRY = PRODUCT_REGISTRY;

/**
 * The tool versions the images carry, and the defaults when a repo pins none.
 * An image's build checks each engine against the sha256 chant records for it
 * by architecture (CI_TOOL_SHA256 in `@intentius/chant/ci-image`, chant issue
 * 4908), and fails for a version chant records none for.
 */
export const TOOL_VERSIONS = {
  tofu: "1.13.9",
  terraform: "1.17.2",
  terragrunt: "1.2.0",
  /** A choudoufu release (INTENTIUS/choudoufu), not the OpenTofu version it is forked from. */
  choudoufu: "0.35.0",
} as const;

export { imageReference, type ImageRef };

/**
 * An image's tag. The Chainguard set shares each repository with the Debian set and ends its tags in `-chainguard`,
 * so a tag names its set.
 */
export function imageTag(tool: keyof typeof TOOL_VERSIONS, version = VERSION, base: ImageBase = "debian"): string {
  const { terragrunt, tofu } = TOOL_VERSIONS;
  return productImageTag(version, tool === "terragrunt" ? [["tg", terragrunt], ["tofu", tofu]] : [[tool === "terraform" ? "tf" : tool, TOOL_VERSIONS[tool]]], base);
}

/** The image a pipeline for `binary` runs in, from the `base` set. */
export function imageFor(binary: Binary, table: Record<string, string> = digests, base: ImageBase = "debian"): ImageRef {
  return productImage(`terragucci-${binary}`, imageTag(binary, VERSION, base), table);
}

/** The image a Terragrunt repo's pipeline runs in: Terragrunt and OpenTofu. */
export function terragruntImage(table: Record<string, string> = digests, base: ImageBase = "debian"): ImageRef {
  return productImage("terragucci-terragrunt", imageTag("terragrunt", VERSION, base), table);
}

/** Whether this build can name an image of `base`: a release that recorded digests and none of a Chainguard image published Debian images alone. */
export function carriesBase(base: ImageBase, table: Record<string, string> = digests): boolean {
  return carriesImageSet(base, table);
}

/**
 * The opt-in decision service image, `terragucci-decide` (terragucci#29). It
 * is not one of the CI images: no pipeline runs in it, `just images` does not
 * build it and images/budget.json does not hold it. It serves Laya's English
 * checkpoint on CPU behind the Jev request and response shape, with the
 * package, the CPU torch build and the checkpoint's Hub commit all pinned here,
 * and the weights baked in so the container never reaches the Hub.
 */
export const DECIDE_IMAGE = {
  /** The `laya` release on PyPI; its `laya-serve` speaks `POST /v1/systemone`. */
  laya: "0.3.28",
  /** The CPU build of torch, from download.pytorch.org/whl/cpu. */
  torch: "2.14.0",
  /** pip itself, installed from the hash-locked file so the build never takes whatever pip is newest (`venv --upgrade-deps` would). */
  pip: "26.2.1",
  /** The checkpoint: its Hub repo, Laya's name for it and the reviewed commit in laya/revisions.py. */
  checkpoint: {
    repo: "convaiinnovations/laya",
    name: "english",
    revision: "55cf4c4ebb4ebe31b2550e8bdf3bd21b99753851",
    /** SHA-256 of model.safetensors at that commit, from the Hub's LFS pointer; the build and every load check it. */
    weightsSha256: "891102d372688fc2a094dac56a384bc537b87c63f21f9f3dac0be2b7cbc8d86c",
  },
  /** The port the service listens on inside the container. */
  port: 8790,
} as const;

/**
 * The model id the decide image answers as: package, checkpoint and commit,
 * so a recorded decision names exactly what answered it. A request naming any
 * other model is refused.
 */
export const LAYA_MODEL = `laya-${DECIDE_IMAGE.laya}-${DECIDE_IMAGE.checkpoint.name}@${DECIDE_IMAGE.checkpoint.revision.slice(0, 12)}`;

/** The decide image's reference: the package version and the Laya release it carries. */
export function decideImage(version = VERSION): string {
  return `${REGISTRY}/terragucci-decide:${version}-laya${DECIDE_IMAGE.laya}`;
}
