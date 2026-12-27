import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CLOUD_TARGETS_ENV, type CloudTargetsFile } from "@intentius/chant/ci-identity";
import { main } from "../src/cli";
import { validateConfig } from "../src/config";
import { loginSpec, renderPipeline } from "../src/render";
import { ROOT_ROLES_ENV, rolesFromEnv, rootIdentities, rootRoleEnv } from "../src/cloud-identity";
import { credentialWarnings, stateAccess } from "../src/state-access";
import { backend, remoteState, tmp, write } from "./helpers";

const DEV = { plan: "arn:aws:iam::111111111111:role/dev-plan", apply: "arn:aws:iam::111111111111:role/dev-apply" };
const PROD = { plan: "arn:aws:iam::222222222222:role/prod-plan", apply: "arn:aws:iam::222222222222:role/prod-apply" };
const ROLES = { "envs/dev/**": DEV, "envs/prod/**": PROD };

/** envs/dev/app and envs/prod/app, each with its own state key; with `reads`, prod's app reads dev's state. */
function envRepo(reads = false): string {
  return write(tmp(), {
    "envs/dev/app/main.tf": backend("dev/app.tfstate"),
    "envs/prod/app/main.tf": backend("prod/app.tfstate") + (reads ? remoteState("dev/app.tfstate") : ""),
  });
}

async function check(dir: string, ...flags: string[]): Promise<{ code: number; out: string; err: string }> {
  const cwd = process.cwd();
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  process.chdir(dir);
  try {
    return { code: await main(["config", "check", ...flags]), out: out.join("\n"), err: err.join("\n") };
  } finally {
    process.chdir(cwd);
    log.mockRestore();
    error.mockRestore();
  }
}

describe("oidc.roles in the config", () => {
  it("takes roles by root glob, with or without a pair for the other roots", () => {
    expect(validateConfig({ oidc: { roles: ROLES } }, "t").oidc).toEqual({ roles: ROLES });
    expect(validateConfig({ oidc: { plan_role: "p", apply_role: "a", roles: ROLES } }, "t").oidc?.roles).toEqual(ROLES);
  });

  it("refuses a glob with one role for both stages, a missing stage, a stray key and an empty map", () => {
    expect(() => validateConfig({ oidc: { roles: { "envs/dev/**": { plan: "x", apply: "x" } } } }, "t")).toThrow(/plan and apply are the same role/);
    expect(() => validateConfig({ oidc: { roles: { "envs/dev/**": { plan: "x" } } } }, "t")).toThrow(/\.apply must name a role/);
    expect(() => validateConfig({ oidc: { roles: { "envs/dev/**": { ...DEV, role: "y" } } } }, "t")).toThrow(/role is not a setting/);
    expect(() => validateConfig({ oidc: { roles: {} } }, "t")).toThrow(/must map root globs/);
    expect(() => validateConfig({ oidc: { plan_role: "p", roles: ROLES } }, "t")).toThrow(/apply_role must name a role/);
  });

  it("sends a Terragrunt repo to terragrunt.credentials, and refuses a reports role that is one of the roles", () => {
    expect(() => validateConfig({ terragrunt: {}, oidc: { roles: ROLES } }, "t")).toThrow(/in a Terragrunt repo, set terragrunt.credentials/);
    expect(() => validateConfig({ oidc: { roles: ROLES }, reports: { bucket: "s3://r", role: "arn:aws:iam::111111111111:role/dev-apply" } }, "t")).toThrow(/reports.role is a job's own role/);
  });
});

describe("the pipeline carries each stage's roles", () => {
  it("plan gets the plan roles and apply the apply roles, as the login's targets, with no job role when no pair is set", () => {
    const plan = loginSpec({ roles: ROLES }, "plan", "terragucci-plan");
    expect(plan.aws).toEqual({ targets: [{ targets: ["envs/dev/**"], role: DEV.plan }, { targets: ["envs/prod/**"], role: PROD.plan }], audience: "sts.amazonaws.com", sessionName: "terragucci-plan" });
    const apply = loginSpec({ plan_role: "p", apply_role: "a", roles: ROLES }, "apply", "terragucci-apply");
    expect(apply.aws).toMatchObject({ role: "a", targets: [{ targets: ["envs/dev/**"], role: DEV.apply }, { targets: ["envs/prod/**"], role: PROD.apply }] });
    expect(JSON.stringify(apply)).not.toContain(PROD.plan);
  });

  it("gitlab asks for the AWS token when only roles are set", () => {
    const text = renderPipeline({ forge: "gitlab", binary: "tofu", version: "1.13.1", image: "img:1", layers: [["envs/dev/app", "envs/prod/app"]], env: {}, oidc: { roles: ROLES } }).content;
    expect(text).toContain("CHANT_ID_TOKEN_AWS:");
    expect(text).toContain(DEV.apply);
  });
});

/** The targets file chant's login writes for `cloud`: the job's own identity, each glob's, and each identity's variables. */
function targetsFile(clouds: CloudTargetsFile["clouds"]): string {
  return write(tmp(), { "targets.json": JSON.stringify({ version: 1, clouds }) }) + "/targets.json";
}

describe("each root's binary takes its own role", () => {
  const vars = (role: string) => ({ AWS_ROLE_ARN: role, AWS_WEB_IDENTITY_TOKEN_FILE: "/t", AWS_ROLE_SESSION_NAME: "terragucci-apply" });
  const file = targetsFile({
    aws: {
      default: "job-role",
      targets: [{ targets: ["envs/dev/**"], identity: DEV.apply }, { targets: ["envs/prod/**"], identity: PROD.apply }],
      vars: { "job-role": vars("job-role"), [DEV.apply]: vars(DEV.apply), [PROD.apply]: vars(PROD.apply) },
    },
  });
  const env = { [CLOUD_TARGETS_ENV]: file, AWS_ROLE_ARN: "job-role", AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s", AWS_WEB_IDENTITY_TOKEN_FILE: "/t" };

  it("the first glob a root matches, its static keys dropped; a root no glob matches keeps the job's", () => {
    expect(rootRoleEnv(env, "envs/prod/app")).toMatchObject({ AWS_ROLE_ARN: PROD.apply, AWS_WEB_IDENTITY_TOKEN_FILE: "/t" });
    expect(rootRoleEnv(env, "envs/prod/app").AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(rootRoleEnv(env, "envs/dev/app").AWS_ROLE_ARN).toBe(DEV.apply);
    expect(rootRoleEnv(env, "shared/dns")).toEqual(env);
    expect(rootRoleEnv({ A: "1" }, "envs/prod/app")).toEqual({ A: "1" });
    expect(rootIdentities(env, "envs/dev/app")).toEqual({ aws: DEV.apply });
    expect(rootIdentities(env, "shared/dns")).toEqual({});
  });

  it("refuses roles that are not [glob, role] pairs", () => {
    expect(() => rolesFromEnv({ [ROOT_ROLES_ENV]: '{"a":"b"}' })).toThrow(/not a list/);
  });

  it("a step of the root sees the role", () => {
    const r = spawnSync("bash", ["-c", 'echo "$AWS_ROLE_ARN"'], { env: { PATH: process.env.PATH, ...rootRoleEnv(env, "envs/dev/app") }, encoding: "utf-8" });
    expect(r.stdout.trim()).toBe(DEV.apply);
  });
});

describe("config check: the state each role reaches", () => {
  it("lists each role's roots and state keys, and warns about nothing when each environment keeps to its own", () => {
    const a = stateAccess(envRepo(), ["envs/dev/app", "envs/prod/app"], { roles: ROLES });
    expect(a.warnings).toEqual([]);
    expect(a.roles.find((r) => r.role === PROD.apply)).toEqual({ role: PROD.apply, stage: "apply", environment: "envs/prod/**", roots: ["envs/prod/app"], states: ["s3://state/prod/app.tfstate"], reads: [] });
  });

  it("warns when a root reads another environment's state", () => {
    const a = stateAccess(envRepo(true), ["envs/dev/app", "envs/prod/app"], { roles: ROLES });
    expect(a.warnings).toEqual([`oidc: envs/prod/app (envs/prod/**) reads the state of envs/dev/app (envs/dev/**) through terraform_remote_state, so ${PROD.plan} and ${PROD.apply} reach s3://state/dev/app.tfstate, another environment's state`]);
    expect(a.roles.find((r) => r.role === PROD.plan)?.reads).toEqual(["s3://state/dev/app.tfstate"]);
  });

  it("warns when two environments share a role, and when a root is left with no role", () => {
    const shared = stateAccess(envRepo(), ["envs/dev/app", "envs/prod/app"], { roles: { "envs/dev/**": DEV, "envs/prod/**": { plan: PROD.plan, apply: DEV.apply } } });
    expect(shared.warnings).toEqual([`oidc: ${DEV.apply} is the role of envs/dev/** and envs/prod/**, so it reaches the state of each: s3://state/dev/app.tfstate, s3://state/prod/app.tfstate; give each environment roles of its own`]);
    const left = stateAccess(envRepo(), ["envs/dev/app", "envs/prod/app"], { roles: { "envs/dev/**": DEV } });
    expect(left.warnings).toEqual(["oidc: envs/prod/app matches no oidc.roles glob, and oidc names no plan_role and apply_role, so it plans and applies with no AWS role"]);
    // With a pair, the other roots are an environment of their own.
    const paired = stateAccess(envRepo(), ["envs/dev/app", "envs/prod/app"], { plan_role: PROD.plan, apply_role: PROD.apply, roles: { "envs/dev/**": DEV } });
    expect(paired.warnings).toEqual([]);
    expect(paired.roles.find((r) => r.role === PROD.apply)?.environment).toBe("plan_role/apply_role");
  });

  it("warns about a Terragrunt role two unit globs share", () => {
    expect(credentialWarnings({ "live/dev/**": DEV, "live/prod/**": { plan: DEV.plan, apply: PROD.apply } })).toEqual([`terragrunt.credentials: ${DEV.plan} is the plan role of live/dev/** and live/prod/**, so it reaches the state of each; give each environment roles of its own`]);
  });

  it("the command prints the warning and still exits 0; --json carries warnings and state_access", async () => {
    const dir = envRepo(true);
    // identity is the vocabulary's key; oidc, the earlier spelling, would add the alias warning.
    write(dir, { "terragucci.yml": `identity:\n  roles:\n    "envs/dev/**": { plan: ${DEV.plan}, apply: ${DEV.apply} }\n    "envs/prod/**": { plan: ${PROD.plan}, apply: ${PROD.apply} }\n` });
    const text = await check(dir);
    expect(text.code).toBe(0);
    expect(text.out).toContain(`  ${PROD.apply} (apply, envs/prod/**): s3://state/prod/app.tfstate; reads s3://state/dev/app.tfstate`);
    // The other is the config lookup's notice, which every repository gets.
    expect(text.err).toContain("2 warning(s)");
    expect(text.err).toContain("another environment's state");
    const json = await check(dir, "--json");
    const env = JSON.parse(json.out);
    expect(json.code).toBe(0);
    expect(env.results.warnings.filter((w: string) => w.includes("another environment's state"))).toHaveLength(1);
    expect(env.results.state_access).toHaveLength(4);
  });
});

const SA = (n: string) => `${n}@acme.iam.gserviceaccount.com`;
const GCP = { workload_identity_provider: "projects/1/locations/global/workloadIdentityPools/p/providers/f", plan_service_account: SA("plan"), apply_service_account: SA("apply") };
const GCP_ROLES = { "envs/prod/**": { plan: SA("prod-plan"), apply: SA("prod-apply") } };
const AZURE = { tenant_id: "tenant", subscription_id: "sub", plan_client_id: "client-plan", apply_client_id: "client-apply" };
const AZURE_ROLES = { "envs/prod/**": { plan: "prod-plan-client", apply: "prod-apply-client" } };

describe("GCP service accounts and Azure clients by root glob", () => {
  it("takes oidc.gcp.roles and oidc.azure.roles, and refuses one identity for both stages, a non-email service account, and a Terragrunt repo", () => {
    expect(validateConfig({ oidc: { gcp: { ...GCP, roles: GCP_ROLES }, azure: { ...AZURE, roles: AZURE_ROLES } } }, "t").oidc).toMatchObject({ gcp: { roles: GCP_ROLES }, azure: { roles: AZURE_ROLES } });
    expect(() => validateConfig({ oidc: { gcp: { ...GCP, roles: { "envs/**": { plan: SA("x"), apply: SA("x") } } } } }, "t")).toThrow(/plan and apply are the same service account/);
    expect(() => validateConfig({ oidc: { gcp: { ...GCP, roles: { "envs/**": { plan: "x", apply: SA("y") } } } } }, "t")).toThrow(/gcp.roles\["envs\/\*\*"\].plan must be a service account's email/);
    expect(() => validateConfig({ oidc: { azure: { ...AZURE, roles: { "envs/**": { plan: "c" } } } } }, "t")).toThrow(/\.apply must name a client/);
    expect(() => validateConfig({ oidc: { azure: { ...AZURE, roles: {} } } }, "t")).toThrow(/must map root globs to a plan and an apply client/);
    expect(() => validateConfig({ terragrunt: {}, oidc: { gcp: { ...GCP, roles: GCP_ROLES } } }, "t")).toThrow(/oidc.gcp.roles: identities by root glob are for plain roots/);
  });

  it("the pipeline carries each stage's service accounts and clients, as the login's targets", () => {
    const plan = loginSpec({ gcp: { ...GCP, roles: GCP_ROLES }, azure: { ...AZURE, roles: AZURE_ROLES } }, "plan", "terragucci-plan");
    expect(plan.gcp).toEqual({ provider: GCP.workload_identity_provider, serviceAccount: SA("plan"), targets: [{ targets: ["envs/prod/**"], serviceAccount: SA("prod-plan") }] });
    expect(plan.azure).toEqual({ tenantId: "tenant", clientId: "client-plan", subscriptionId: "sub", targets: [{ targets: ["envs/prod/**"], clientId: "prod-plan-client" }] });
    expect(JSON.stringify(plan)).not.toContain("prod-apply");
    expect(loginSpec({ gcp: GCP }, "apply", "s").gcp?.targets).toBeUndefined();
    // A regional token URL is chant's stsEndpoint.
    expect(loginSpec({ gcp: { ...GCP, token_url: "https://sts.europe-west3.rep.googleapis.com/v1/token" } }, "plan", "s").gcp?.stsEndpoint).toBe("https://sts.europe-west3.rep.googleapis.com/v1/token");
  });

  it("a root's binary takes the credentials file of its service account and its Azure client, from the login's targets file", () => {
    const gcpVars = (sa: string) => ({ GOOGLE_APPLICATION_CREDENTIALS: `/creds-${sa}.json`, CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: `/creds-${sa}.json` });
    const azVars = (id: string) => ({ AZURE_CLIENT_ID: id, AZURE_TENANT_ID: "tenant", ARM_USE_OIDC: "true", ARM_CLIENT_ID: id, ARM_TENANT_ID: "tenant", ARM_OIDC_TOKEN_FILE_PATH: "/az" });
    const file = targetsFile({
      gcp: { default: SA("apply"), targets: [{ targets: ["envs/prod/**"], identity: SA("prod-apply") }], vars: { [SA("apply")]: gcpVars(SA("apply")), [SA("prod-apply")]: gcpVars(SA("prod-apply")) } },
      azure: { default: "client-apply", targets: [{ targets: ["envs/prod/**"], identity: "prod-apply-client" }], vars: { "client-apply": azVars("client-apply"), "prod-apply-client": azVars("prod-apply-client") } },
    });
    const env = { [CLOUD_TARGETS_ENV]: file, ...gcpVars(SA("apply")), ...azVars("client-apply") };
    const prod = rootRoleEnv(env, "envs/prod/app");
    expect(prod.ARM_CLIENT_ID).toBe("prod-apply-client");
    expect(prod.AZURE_CLIENT_ID).toBe("prod-apply-client");
    expect(prod.GOOGLE_APPLICATION_CREDENTIALS).toBe(`/creds-${SA("prod-apply")}.json`);
    expect(rootRoleEnv(env, "envs/dev/app")).toEqual(env);
    expect(rootIdentities(env, "envs/prod/app")).toEqual({ gcp: SA("prod-apply"), azure: "prod-apply-client" });
  });

  /** envs/<env>/gcs on gcs state and envs/<env>/az on azurerm state; with `reads`, prod's gcs root reads dev's gcs state. */
  const cloudRepo = (reads = false): string =>
    write(tmp(), {
      "envs/dev/gcs/main.tf": 'terraform {\n  backend "gcs" {\n    bucket = "state"\n    prefix = "dev"\n  }\n}\n',
      "envs/prod/gcs/main.tf": 'terraform {\n  backend "gcs" {\n    bucket = "state"\n    prefix = "prod"\n  }\n}\n' + (reads ? 'data "terraform_remote_state" "up" {\n  backend = "gcs"\n  config = {\n    bucket = "state"\n    prefix = "dev"\n  }\n}\n' : ""),
      "envs/dev/az/main.tf": 'terraform {\n  backend "azurerm" {\n    storage_account_name = "acme"\n    container_name = "tfstate"\n    key = "dev.tfstate"\n  }\n}\n',
      "envs/prod/az/main.tf": 'terraform {\n  backend "azurerm" {\n    storage_account_name = "acme"\n    container_name = "tfstate"\n    key = "prod.tfstate"\n  }\n}\n',
    });
  const ROOTS = ["envs/dev/az", "envs/dev/gcs", "envs/prod/az", "envs/prod/gcs"];

  it("config check lists the state each service account and client reaches, and warns when one reads another environment's state", () => {
    const repo = cloudRepo(true);
    const gcp = stateAccess(repo, ROOTS, { gcp: { ...GCP, roles: GCP_ROLES } }, undefined, "gcp");
    // A service account reaches the gcs states of its roots, not their azurerm ones.
    expect(gcp.roles.find((r) => r.role === SA("prod-apply"))).toEqual({ role: SA("prod-apply"), stage: "apply", environment: "envs/prod/**", cloud: "gcp", roots: ["envs/prod/az", "envs/prod/gcs"], states: ["gs://state/prod"], reads: ["gs://state/dev"] });
    expect(gcp.roles.find((r) => r.role === SA("apply"))?.environment).toBe("plan_service_account/apply_service_account");
    expect(gcp.warnings).toEqual([`oidc.gcp: envs/prod/gcs (envs/prod/**) reads the state of envs/dev/gcs (plan_service_account/apply_service_account) through terraform_remote_state, so ${SA("prod-plan")} and ${SA("prod-apply")} reach gs://state/dev, another environment's state`]);
    const shared = stateAccess(cloudRepo(), ROOTS, { azure: { ...AZURE, roles: { "envs/prod/**": { plan: "p", apply: "client-apply" } } } }, undefined, "azure");
    expect(shared.roles.find((r) => r.role === "p")?.states).toEqual(["prod.tfstate"]);
    expect(shared.warnings).toEqual(["oidc.azure: client-apply is the client of plan_client_id/apply_client_id and envs/prod/**, so it reaches the state of each: dev.tfstate, prod.tfstate; give each environment clients of its own"]);
    expect(stateAccess(repo, ROOTS, { gcp: GCP }, undefined, "gcp")).toEqual({ roles: [], warnings: [] });
  });
});
