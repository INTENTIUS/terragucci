/**
 * terragucci.yml takes the keys of chant's product vocabulary and keeps
 * reading each earlier spelling. The warnings and the errors for a pair are
 * chant's `productConfigProblems`.
 */

import { describe, expect, it } from "vitest";
import { PRODUCT_CONFIG_WORDS_FLOOR } from "@intentius/chant/ci-product";
import { ConfigError, configWarnings, deliverySettings, validateConfig } from "../src/config";
import { configSchemaProblems } from "../src/config-schema";

const ROLES = { plan_role: "arn:aws:iam::111122223333:role/plan", apply_role: "arn:aws:iam::111122223333:role/apply" };

describe("terragucci.yml and chant's vocabulary", () => {
  it("has the floor that carries the vocabulary", () => {
    expect(typeof PRODUCT_CONFIG_WORDS_FLOOR).toBe("string");
  });

  it("reads the vocabulary's keys with no warning, as the spellings the rest of terragucci reads", () => {
    const config = validateConfig(
      {
        identity: ROLES,
        forge_url: "https://git.example.com:3000/acme/infra",
        branches: { release: ["envs/prod/*"] },
        locks: { when: "plan" },
        drift: { schedule: "17 4 * * *" },
        notify: { teams: "TEAMS_URL", relay_name: "terragucci", relay_key: "RELAY_KEY" },
      },
      "terragucci.yml",
    );
    expect(configWarnings(config)).toEqual([]);
    expect(config.oidc).toEqual(ROLES);
    expect(config.url).toBe("https://git.example.com:3000/acme/infra");
    expect(config.apply?.branches).toEqual({ release: ["envs/prod/*"] });
    expect(config.locks).toBe("plan");
    expect(config.drift).toBe("17 4 * * *");
    expect(config.notify).toEqual({ teams: "TEAMS_URL", relay: "terragucci", relay_key: "RELAY_KEY" });
    expect(configSchemaProblems(config)).toEqual([]);
  });

  it("reads each stage's identity per cloud, as the older role keys", () => {
    const of = (identity: Record<string, unknown>) => validateConfig({ identity }, "terragucci.yml");
    const gcp = { workload_identity_provider: "projects/1/locations/global/workloadIdentityPools/ci/providers/github" };
    const azure = { tenant_id: "t", subscription_id: "s" };
    const written = { plan: { aws: ROLES.plan_role, gcp: "plan@acme.iam.gserviceaccount.com", azure: "plan-id" }, apply: { aws: ROLES.apply_role, gcp: "apply@acme.iam.gserviceaccount.com", azure: "apply-id" }, gcp, azure };
    // The file as written passes the published schema, and so does the config as read.
    expect(configSchemaProblems({ identity: written })).toEqual([]);
    const config = of(written);
    expect(configWarnings(config)).toEqual([]);
    expect(configSchemaProblems(config)).toEqual([]);
    expect(config.oidc).toEqual({
      ...ROLES,
      gcp: { ...gcp, plan_service_account: "plan@acme.iam.gserviceaccount.com", apply_service_account: "apply@acme.iam.gserviceaccount.com" },
      azure: { ...azure, plan_client_id: "plan-id", apply_client_id: "apply-id" },
    });
    expect(of(ROLES).oidc).toEqual(ROLES);
    expect(() => of({ plan: { aws: ROLES.plan_role } })).toThrow(ConfigError);
    expect(() => of({ ...ROLES, plan: { aws: ROLES.plan_role } })).toThrow(/identity\.plan\.aws and identity\.plan_role are both set/);
    expect(() => of({ plan: { oracle: "x" } })).toThrow(/identity\.plan\.oracle is not a cloud/);
    expect(() => of({ plan: "x" })).toThrow(/identity\.plan must be a map of cloud/);
  });

  it("reads drift.audit_log as the region CloudTrail is read in", () => {
    const of = (doc: Record<string, unknown>) => validateConfig(doc, "terragucci.yml");
    expect(of({ drift: { schedule: "17 4 * * *", audit_log: "aws:eu-west-1" } })).toMatchObject({ drift: "17 4 * * *", audit_region: "eu-west-1" });
    const alone = of({ drift: { audit_log: "aws" } });
    expect([alone.drift, alone.audit_region]).toEqual([undefined, undefined]);
    expect(configSchemaProblems({ drift: { audit_log: "aws:eu-west-1" } })).toEqual([]);
    expect(configWarnings(of({ audit_region: "eu-west-1" })).join()).toMatch(/audit_region .*drift\.audit_log/);
    expect(() => of({ drift: { audit_log: "gcp" } })).toThrow(/drift\.audit_log must be aws or aws:<region>/);
    expect(() => of({ audit_region: "eu-west-1", drift: { audit_log: "aws:eu-west-1" } })).toThrow(/both set/);
  });

  it("opens a rollout's and a request's pull request with a token of its own, else token_env", () => {
    const config = validateConfig({ token_env: "FORGE_TOKEN", templates: { registry: "https://r.example", token_env: "REQUEST_TOKEN" }, rollouts: { schedule: "0 5 * * *", token_env: "ROLLOUT_TOKEN" } }, "terragucci.yml");
    expect(deliverySettings(config, "templates").token_env).toBe("REQUEST_TOKEN");
    expect(deliverySettings(config, "rollouts").token_env).toBe("ROLLOUT_TOKEN");
    expect(deliverySettings({ token_env: "FORGE_TOKEN", rollouts: "0 5 * * *" }, "rollouts").token_env).toBe("FORGE_TOKEN");
    expect(() => validateConfig({ rollouts: { schedule: "0 5 * * *", token_env: "not a name" } }, "terragucci.yml")).toThrow(/rollouts\.token_env must name the secret/);
  });

  it("keeps reading each earlier spelling, and warns naming the key", () => {
    const config = validateConfig(
      {
        gate: "on-destroy",
        oidc: ROLES,
        url: "https://git.example.com:3000/acme/infra",
        apply: { branches: { release: ["envs/prod/*"] } },
        locks: "plan",
        drift: "17 4 * * *",
        notify: { teams: "TEAMS_URL", relay: "terragucci", relay_key: "RELAY_KEY" },
      },
      "terragucci.yml",
    );
    expect(config.gate).toBe("on-destructive");
    expect(config.oidc).toEqual(ROLES);
    expect(config.locks).toBe("plan");
    expect(config.drift).toBe("17 4 * * *");
    const text = configWarnings(config).join("\n");
    expect(text).toMatch(/gate .*on-destructive/);
    expect(text).toMatch(/apply\.branches .*branches/);
    expect(text).toMatch(/locks .*locks\.when/);
    expect(text).toMatch(/drift .*drift\.schedule/);
    expect(text).toMatch(/oidc .*identity/);
    expect(text).toMatch(/url .*forge_url/);
    expect(text).toMatch(/notify\.relay .*notify\.relay_name/);
  });

  it("reads a control repo's defaults and projects the same way", () => {
    const config = validateConfig(
      { defaults: { identity: ROLES }, projects: { "github.com/acme/infra": { drift: { schedule: "17 4 * * *" }, forge_url: "https://git.example.com/acme/infra" } } },
      "terragucci.yml",
    );
    expect(config.defaults?.oidc).toEqual(ROLES);
    expect(config.projects?.["github.com/acme/infra"]?.drift).toBe("17 4 * * *");
  });

  it("refuses a spelling set beside its key", () => {
    expect(() => validateConfig({ oidc: ROLES, identity: ROLES }, "terragucci.yml")).toThrow(ConfigError);
    expect(() => validateConfig({ oidc: ROLES, identity: ROLES }, "terragucci.yml")).toThrow(/both set/);
    expect(() => validateConfig({ url: "https://a.example", forge_url: "https://b.example" }, "terragucci.yml")).toThrow(/both set/);
    expect(() => validateConfig({ apply: { branches: { a: ["x"] } }, branches: { b: ["y"] } }, "terragucci.yml")).toThrow(/both set/);
  });
});
