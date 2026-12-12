// An instance of a choudoufu estate directory runs its plan and apply under its own estate name (terragucci#1565).
import { describe, expect, it } from "vitest";
import { estatePrefix, instanceEstate, instanceEstateName, rootInputsEnv } from "../src/root-config";
import { git, tmp, write } from "./helpers";

const repo = (files: Record<string, string>, remote = "https://github.com/acme/infra.git"): string => {
  const dir = write(tmp(), { "terragucci.yml": "instances:\n  shop: [canary, prod]\n", "shop/main.tf": "# shop\n", ...files });
  git(dir, "init", "-q");
  git(dir, "remote", "add", "origin", remote);
  return dir;
};

describe("an instance's estate name", () => {
  it("is <prefix>-<path>-<instance>, the prefix being the repository's name", () => {
    const dir = repo({});
    expect(estatePrefix(dir)).toBe("infra");
    expect(instanceEstateName(dir, "shop", "canary")).toBe("infra-shop-canary");
    expect(instanceEstateName(dir, "net/edge", "Prod.1")).toBe("infra-net-edge-prod-1");
  });

  it("takes estate_prefix from the config", () => {
    const dir = repo({ "terragucci.yml": "estate_prefix: acme\ninstances:\n  shop: [canary, prod]\n" });
    expect(instanceEstateName(dir, "shop", "prod")).toBe("acme-shop-prod");
  });

  it("goes to the engine as -estate on plan and apply, a different name for each instance, after what the job's environment already sets", () => {
    const dir = repo({ "shop/estate.chdf.hcl": 'record_store "s3" {\n  bucket = "b"\n}\n' });
    const env = { TF_CLI_ARGS_plan: "-lock-timeout=5s" };
    const canary = rootInputsEnv(dir, "shop@canary", env);
    const prod = rootInputsEnv(dir, "shop@prod", env);
    expect(canary.TF_CLI_ARGS_plan).toBe("-lock-timeout=5s -estate=infra-shop-canary");
    expect(canary.TF_CLI_ARGS_apply).toBe("-estate=infra-shop-canary");
    expect(prod.TF_CLI_ARGS_plan).toBe("-lock-timeout=5s -estate=infra-shop-prod");
    expect(prod.TF_CLI_ARGS_apply).toBe("-estate=infra-shop-prod");
  });

  it("keeps the -var-file words of the instance's own files before the estate", () => {
    const dir = repo({ "terragucci.yml": "instances:\n  shop: [canary, prod]\nvar_files:\n  \"shop@canary\": canary.tfvars\n", "shop/canary.tfvars": "", "shop/estate.chdf.hcl": 'record_store "s3" {\n  bucket = "b"\n}\n' });
    expect(rootInputsEnv(dir, "shop@canary", {}).TF_CLI_ARGS_plan).toBe("-var-file=canary.tfvars -estate=infra-shop-canary");
  });

  it("is not passed when the directory declares its own estate, has no estate file, or the root is no instance", () => {
    const own = repo({ "shop/estate.chdf.hcl": 'estate = "mine"\nrecord_store "s3" {\n  bucket = "b"\n}\n' });
    expect(instanceEstate(own, "shop@canary")).toBeUndefined();
    expect(rootInputsEnv(own, "shop@canary", {}).TF_CLI_ARGS_plan).toBeUndefined();
    const none = repo({});
    expect(instanceEstate(none, "shop@canary")).toBeUndefined();
    expect(rootInputsEnv(none, "shop@canary", {}).TF_CLI_ARGS_apply).toBeUndefined();
    const plain = repo({ "other/estate.chdf.hcl": 'record_store "s3" {\n  bucket = "b"\n}\n' });
    expect(instanceEstate(plain, "other")).toBeUndefined();
  });
});
