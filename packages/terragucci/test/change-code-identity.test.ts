/**
 * One rule over every job terragucci renders, on GitHub, Forgejo and GitLab,
 * in every delivery: a job that runs a pull request's code never gets the
 * apply identity, a forge token that writes, a protected CI/CD variable or a
 * model's key.
 *
 * The jobs come from the files `init` writes. A job runs a pull request's
 * code when it starts one of the verbs in RUNS_CODE and its files are not the
 * default branch's alone (MERGED). Each token such a job can hold is minted
 * here and shown to the trust terragucci prints for the apply identity.
 *
 * The limits are lists below, so a new one is an edit someone reads.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FORGE_TOKEN_VARS } from "@intentius/chant/ci-handover";
import { parseYAML } from "@intentius/chant/yaml";
import { loadConfig, resolveRepo, type ForgeName } from "../src/config";
import { identities } from "../src/identities";
import { init } from "../src/init";
import { tmp } from "./helpers";

const FORGES = ["github", "forgejo", "gitlab"] as const;
const role = (n: string): string => `arn:aws:iam::111111111111:role/${n}`;
const APPLY = role("apply");
const KEYS = ["REVIEW_KEY", "AGENT_KEY", "SUMMARY_KEY"];
const WRITERS = ["AGENT_TOKEN", "TERRAGUCCI_COMMIT_TOKEN"];
const IDENTITY = { plan_role: role("plan"), apply_role: APPLY, ephemeral: { aws: role("copies") } };
const GCP = { workload_identity_provider: "projects/1/locations/global/workloadIdentityPools/p/providers/f" };

const BY_ENVIRONMENT = { ephemeral: undefined, environments: { dev: { roots: ["network"], oidc: { plan_role: role("plan"), apply_role: APPLY } }, prod: { roots: ["app"], oidc: { plan_role: role("plan"), apply_role: APPLY } } } };
/** `apply.runtime.environments`: prod alone applies on a machine, and dev in the forge's job. */
const PROD_ON_A_MACHINE = { on: "fly", environments: ["prod"], profile: "prod", secrets: ["FLY_API_TOKEN"] };

/** Every delivery, with a pull request's copies, drift, a review, an agent and the comment commit on in each that takes them. */
const DELIVERIES: Record<string, (forge: ForgeName) => Record<string, unknown>> = {
  "after merge": () => ({}),
  "before merge": (forge) => ({ apply: early(forge) }),
  "after merge, on a runtime": () => ({ ephemeral: undefined, apply: { runtime: { on: "fly", secrets: ["FLY_API_TOKEN"] } } }),
  "before merge, on a runtime": (forge) => ({ ephemeral: undefined, apply: { ...early(forge), runtime: { on: "fly", secrets: ["FLY_API_TOKEN"] } } }),
  "by environment": () => ({ ...BY_ENVIRONMENT, promotion: ["dev", "prod"] }),
  "by environment after merge, prod on a machine": () => ({ ...BY_ENVIRONMENT, apply: { when: "merge", runtime: PROD_ON_A_MACHINE } }),
  "by environment on a release, prod on a machine": () => ({ ...BY_ENVIRONMENT, promotion: ["dev", "prod"], apply: { when: "release", runtime: PROD_ON_A_MACHINE } }),
};
const early = (forge: ForgeName): Record<string, unknown> => ({ when: "pull-request", ...(forge === "gitlab" ? { merge_token_env: "MERGE_TOKEN" } : {}) });

type Step = { name?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
interface Job {
  if?: string;
  needs?: string | (string | { job: string })[];
  permissions?: Record<string, string>;
  "enable-openid-connect"?: boolean;
  environment?: string | { name?: string };
  id_tokens?: Record<string, { aud: string | string[] }>;
  env?: Record<string, string>;
  variables?: Record<string, string>;
  steps?: Step[];
  script?: string[];
  rules?: { if?: string; when?: string }[];
}
interface Found { name: string; job: Job; on: string[]; env: Record<string, string> }

function repo(forge: ForgeName, more: Record<string, unknown>): string {
  const dir = tmp();
  for (const r of ["network", "app"]) {
    mkdirSync(join(dir, r));
    writeFileSync(join(dir, r, "main.tf"), `terraform {\n  backend "s3" {\n    bucket = "state"\n    key    = "${r}.tfstate"\n  }\n}\n`);
  }
  const config = {
    forge,
    binary: "tofu",
    drift: "0 6 * * *",
    identity: IDENTITY,
    review: { agent: true, key_secret: "REVIEW_KEY" },
    agent: { via: "forge", token_env: "AGENT_TOKEN", comment: { key_secret: "AGENT_KEY" }, "wave-refused": { key_secret: "SUMMARY_KEY" } },
    respond: { commit: true, "wave-refused": "summary" },
    ephemeral: { roots: ["app"] },
    ...(forge === "gitlab" ? { comments: "*/5 * * * *" } : {}),
    ...more,
  };
  writeFileSync(join(dir, "terragucci.yml"), JSON.stringify(config));
  return dir;
}

async function jobsOf(forge: ForgeName, more: Record<string, unknown>): Promise<Found[]> {
  const dir = repo(forge, more);
  const { files } = await init(dir, { dryRun: true, bucketCheck: false });
  return files
    .filter((f) => (forge === "gitlab" ? /\.gitlab\/[^/]+\.yml$/ : /\.(github|forgejo)\/workflows\/[^/]+\.yml$/).test(f.path))
    .flatMap(({ content }): Found[] => {
      const doc = parseYAML(content ?? "") as Record<string, unknown>;
      if (forge === "gitlab") return Object.entries(doc).filter(([, j]) => typeof j === "object" && j !== null && "script" in j).map(([name, job]) => ({ name, job: job as Job, on: [], env: {} }));
      const on = typeof doc.on === "string" ? [doc.on] : Object.keys((doc.on ?? {}) as object);
      return Object.entries(doc.jobs as Record<string, Job>).map(([name, job]) => ({ name, job: { ...job, permissions: job.permissions ?? (doc.permissions as Record<string, string>) ?? {} }, on, env: (doc.env ?? {}) as Record<string, string> }));
    });
}

const linesOf = (job: Job): string[] => (job.script ?? (job.steps ?? []).map((s) => s.run ?? "")).flatMap((s) => s.split("\n"));
const needsOf = (job: Job): string[] => [job.needs ?? []].flat().map((n) => (typeof n === "string" ? n : n.job));

/** The verbs that run the code of the tree or the commit they are given. */
const RUNS_CODE = /terragucci (check-root|check-policy|plan --out|commit run|agent run|ephemeral (up|down|sweep)|run wave (?!.*--on ).*--(phase (plan|apply)|wave \d+(?!.*--(phase|merge|apply-status))))/;
/** The jobs whose files are the default branch's: what runs there was merged. */
const MERGED = (name: string, delivery: string): boolean => name === "confirm" || name.startsWith("terragucci-drift") || name.startsWith("promote-") || (name.startsWith("apply-") && !delivery.startsWith("before merge"));
/** A job that applies the pull request's commit and plan once its gate, on the default branch's code, approved them. */
const gateOf = (name: string): string | undefined => (/^apply-wave-\d+$/.test(name) ? `${name}-gate` : undefined);

/**
 * GitLab: a line that ends the job when one of the project's secrets reaches
 * it, before its code runs. `check` and `fmt` do so on a protected branch that
 * is not the default one, whose pipelines alone hold protected variables.
 */
const refuses = (before: string[], secrets: string[]): string[] => secrets.filter((v) => !before.some((l) => l.includes("chant_held=") && l.includes(`\${${v}:+ ${v}}`)));
/** GitLab: the wave's plan job on the default branch plays its `-run` job in the merge request's pipeline and ends there. */
const plays = (before: string[]): boolean => /if \[ -n "\$\{CHANT_BEFORE_MERGE_HEAD:-\}" \]; then\n[^]*?terragucci ci merge-request-job \|\| code=\$\?; exit "\$code"\nfi/.test(before.join("\n"));

type Claims = { aud: string; sub: string; ref: string };
const AUD = "sts.amazonaws.com";
const ID_REQUEST = ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"];

/** Every token the code of a job can hold or ask for: any audience on GitHub and Forgejo, the declared ones on GitLab. */
function tokensOf(forge: ForgeName, jobs: Found[], { job, on }: Found): Claims[] {
  if (forge === "gitlab") {
    return Object.values(job.id_tokens ?? {}).flatMap((t) => [t.aud].flat()).flatMap((aud) => ["main", "topic"].map((ref) => ({ aud, ref, sub: `project_path:acme/infra:ref_type:branch:ref:${ref}` })));
  }
  if (forge === "github" ? job.permissions?.["id-token"] !== "write" : job["enable-openid-connect"] !== true) return [];
  const base = forge === "github" ? "repo:acme/infra" : "repo:acme-7/infra-42";
  const started = [job.if ?? "", ...needsOf(job).map((n) => jobs.find((j) => j.name === n)?.job.if ?? "")].join(" ");
  const named = [...started.matchAll(/github\.event_name == '(\w+)'/g)].map((m) => m[1]!);
  const environment = typeof job.environment === "string" ? job.environment : job.environment?.name;
  const subs = (named.length > 0 ? named : on).flatMap((e): Omit<Claims, "aud">[] => {
    const ref = e === "pull_request" ? "refs/pull/1/merge" : "refs/heads/main";
    if (forge === "github" && environment) return [{ sub: `${base}:environment:${environment}`, ref }];
    if (e === "pull_request") return [{ sub: `${base}:pull_request`, ref }];
    return [{ sub: `${base}:ref:${ref}`, ref }, ...(e === "pull_request_target" ? [{ sub: `${base}:pull_request`, ref }] : [])];
  });
  return subs.flatMap((s) => [AUD, `${AUD}/apply`, `${AUD}/review`].map((aud) => ({ ...s, aud })));
}

/** The trust `config identities` prints for the apply role, as a test of a token's claims. */
async function applyTrust(forge: ForgeName, delivery: string): Promise<(c: Claims) => boolean> {
  const dir = repo(forge, { ...DELIVERIES[delivery]!(forge), apply: undefined });
  const { trust } = identities(resolveRepo(await loadConfig(join(dir, "terragucci.yml"))), ["app", "network"], { file: "terragucci.yml", repoDir: dir, forge });
  const policy = JSON.parse(trust.aws.find((r) => r.role === APPLY)!.policy) as { Statement: { Condition: Record<string, Record<string, string>> }[] };
  return (claims) =>
    policy.Statement.some(({ Condition }) => {
      expect(Object.keys(Condition)).toEqual(["StringEquals"]);
      return Object.entries(Condition.StringEquals!).every(([key, value]) => {
        const want = value.replace("<owner>-<owner-id>/<repo>-<repo-id>", "acme-7/infra-42").replace("<owner>/<repo>", "acme/infra");
        return claims[key.split(":").at(-1) as keyof Claims] === want;
      });
    });
}

/** `v` is gone from the environment on a line before `code`: dropped from the shell, or from the shell it starts again as. */
const dropped = (before: string[], v: string): boolean => before.some((l) => new RegExp(`(^|; |- )unset [^;]*\\b${v}\\b`).test(l) || new RegExp(`exec env [^;]*-u ${v}\\b`).test(l));

describe.each(FORGES)("a job that runs a pull request's code on %s", (forge) => {
  describe.each(Object.keys(DELIVERIES))("%s", (delivery) => {
    const found = jobsOf(forge, DELIVERIES[delivery]!(forge));
    const running = async (): Promise<Found[]> => (await found).filter(({ name, job }) => !MERGED(name, delivery) && linesOf(job).some((l) => RUNS_CODE.test(l)));

    it("is found in what init writes", async () => {
      const names = (await running()).map((j) => j.name);
      for (const n of ["check", "fmt", "plan", "terragucci-agent", ...(delivery.startsWith("before merge") ? ["apply-wave-1-plan"] : []), ...(delivery === "after merge" || delivery === "before merge" ? ["ephemeral-plan", "ephemeral"] : [])]) expect(names).toContain(n);
    });

    it("every job a job needs is rendered beside it", async () => {
      const jobs = await found;
      for (const { name, job } of jobs) for (const n of needsOf(job)) expect(jobs.map((j) => j.name), `${name} needs ${n}`).toContain(n);
    });

    it("mints no token the apply identity's trust admits, and names no apply role", async () => {
      const admits = await applyTrust(forge, delivery);
      const jobs = await found;
      for (const j of await running()) {
        const gate = gateOf(j.name);
        if (gate) {
          expect(needsOf(j.job), j.name).toContain(gate);
          expect(jobs.find((o) => o.name === gate)!.job, gate).toSatisfy((g: Job) => !linesOf(g).some((l) => RUNS_CODE.test(l)));
          continue;
        }
        expect(JSON.stringify(j.job), j.name).not.toContain(APPLY);
        expect(tokensOf(forge, jobs, j).filter(admits), j.name).toEqual([]);
      }
    });

    if (forge === "forgejo") {
      it("a job that may ask for a token beside the default branch's subject checks nothing out and hands on one identity", async () => {
        const jobs = await found;
        const taking = jobs.filter((j) => j.name.endsWith("-identity"));
        expect(taking.map((j) => j.name)).toContain("replan-identity");
        for (const { name, job } of taking) {
          const runs = jobs.find((j) => `${j.name}-identity` === name)!.job;
          expect(runs["enable-openid-connect"], name).toBeUndefined();
          expect(needsOf(runs), name).toContain(name);
          expect(linesOf(job).join("\n"), name).not.toMatch(/git (clone|fetch|checkout)|\bterragucci /);
          expect(job.steps!.filter((s) => s.uses), name).toEqual([]);
          // chant's own check of the run reads the forge with the job's token; it runs before any step of the trade.
          const steps = job.steps!.filter((s, i) => !(i === 0 && s.name?.startsWith("Check the job runs where")));
          expect(JSON.stringify([job.env ?? {}, steps]), name).not.toMatch(/\{\{ *(secrets\.|github\.token)/);
          expect(JSON.stringify(job), name).not.toContain(APPLY);
        }
      });
    }

    it("the trust admits the token of each job that applies", async () => {
      const admits = await applyTrust(forge, delivery);
      const jobs = await found;
      const applying = jobs.filter(({ job }) => JSON.stringify(job).includes(APPLY));
      expect(applying.length > 0).toBe(!delivery.endsWith("runtime"));
      for (const j of applying) {
        const asked = /\\"audience\\":\\"([^"\\]+)/.exec(JSON.stringify(j.job).replaceAll('\\\\\\"', '\\"'))![1]!;
        const tokens = tokensOf(forge, jobs, j).filter((t) => t.aud === asked && /^(refs\/heads\/)?main$/.test(t.ref));
        expect(tokens.length, j.name).toBeGreaterThan(0);
        if (!delivery.startsWith("by environment")) expect(tokens.every(admits), `${j.name} ${JSON.stringify(tokens)}`).toBe(true);
      }
    });

    it("starts the code with no forge token, OIDC request, id token or model key", async () => {
      for (const { name, job, env } of await running()) {
        const lines = linesOf(job);
        const code = lines.findIndex((l) => RUNS_CODE.test(l));
        const before = lines.slice(0, code);
        for (const v of FORGE_TOKEN_VARS) expect(dropped(before, v), `${name} drops ${v}`).toBe(true);
        const own = name.startsWith("terragucci-agent") ? "AGENT_KEY" : undefined;
        if (forge === "gitlab") {
          for (const v of [...KEYS.filter((k) => k !== own), ...WRITERS, ...Object.keys(job.id_tokens ?? {}), ...(delivery.startsWith("before merge") ? ["MERGE_TOKEN"] : []), ...(/(runtime|machine)$/.test(delivery) ? ["FLY_API_TOKEN"] : [])]) expect(dropped(before, v), `${name} drops ${v}`).toBe(true);
          continue;
        }
        if (job.permissions?.["id-token"] === "write" || job["enable-openid-connect"]) for (const v of ID_REQUEST) expect(dropped(before, v), `${name} drops ${v}`).toBe(true);
        if (forge === "github") expect(Object.entries(job.permissions ?? {}).filter(([k, v]) => v === "write" && k !== "id-token"), name).toEqual([]);
        const at = job.steps!.findIndex((s) => (s.run ?? "").split("\n").some((l) => RUNS_CODE.test(l)));
        const reach = JSON.stringify([env, job.env ?? {}, job.steps!.slice(at).map((s) => s.env ?? {})]);
        expect(reach, name).not.toMatch(/github\.token|secrets\.GITHUB_TOKEN/);
        for (const k of [...KEYS, ...WRITERS].filter((x) => x !== own)) expect(JSON.stringify([env, job]), `${name} ${k}`).not.toContain(`secrets.${k}`);
      }
    });

    if (forge === "gitlab") {
      it("runs in the merge request's own pipeline, or ends before the code when a secret reaches it", async () => {
        const secrets = ["GITLAB_TOKEN", ...WRITERS, ...(delivery.startsWith("before merge") ? ["MERGE_TOKEN"] : [])];
        for (const { name, job } of await running()) {
          expect(job.rules!.length, name).toBeGreaterThan(0);
          if (job.rules!.every((r) => r.if!.includes('$CI_PIPELINE_SOURCE == "merge_request_event"'))) continue;
          const lines = linesOf(job);
          const before = lines.slice(0, lines.findIndex((l) => RUNS_CODE.test(l)));
          if (/^apply-wave-\d+-plan$/.test(name)) {
            expect(plays(before), name).toBe(true);
            continue;
          }
          // The agent's own model runs in its job, beside the other models' keys, which share its environment and are dropped.
          expect(refuses(before, [...secrets, ...(name === "terragucci-agent" ? [] : KEYS)]), name).toEqual([]);
        }
      });

      it("a job that reads a secret names the environment the secret is scoped to, and runs none of a merge request's code", async () => {
        const reading = (await found).filter(({ name, job }) => !name.startsWith("promote-") && /\$(GITLAB_TOKEN|MERGE_TOKEN)\b/.test(JSON.stringify([job.variables ?? {}, linesOf(job)]).replace(/chant_held=[^;]*/g, "")));
        const ran = (await running()).map((j) => j.name);
        for (const n of ["comments", "review-prepare", "review-note", "fmt-push"]) expect(reading.map((j) => j.name)).toContain(n);
        for (const { name, job } of reading) {
          expect(ran, name).not.toContain(name);
          // A job that starts a machine runs in its environment's own or terragucci-apply, and hands the machine the token to clone with.
          expect(job.environment, name).toEqual(name === "apply-wave-2-prod" ? { name: "prod" } : name === "apply-wave-1-share-1" ? { name: "terragucci-apply", action: "access" } : { name: "terragucci-forge", action: "access" });
        }
        const review = (await found).find((j) => j.name === "review")!.job;
        expect(review.environment).toEqual({ name: "terragucci-model", action: "access" });
        expect(JSON.stringify(review)).not.toMatch(/GITLAB_TOKEN|TG_TOKEN/);
      });
    }
  });
});

/** `apply.runtime` in each delivery that takes it, with a secret and, on aws, a role that starts the machine. */
const STARTS: Record<string, (forge: ForgeName) => Record<string, unknown>> = {
  "after merge, on a runtime": DELIVERIES["after merge, on a runtime"]!,
  "before merge, on a runtime": DELIVERIES["before merge, on a runtime"]!,
  "by environment after merge, prod on a machine": DELIVERIES["by environment after merge, prod on a machine"]!,
  "by environment on a release, prod on a machine": DELIVERIES["by environment on a release, prod on a machine"]!,
  "after merge, two shares": () => ({ ephemeral: undefined, waves: { jobs: 2 }, apply: { runtime: { on: "fly", secrets: ["FLY_API_TOKEN"] } } }),
  "after merge, on aws": () => ({ ephemeral: undefined, apply: { runtime: { on: "aws", role: role("start") } } }),
  "before merge, on aws": (forge) => ({ ephemeral: undefined, apply: { ...early(forge), runtime: { on: "aws", role: role("start") } } }),
};

describe.each(FORGES)("the credential that starts a machine on %s", (forge) => {
  it.each(Object.keys(STARTS))("%s: is in the applying jobs alone, behind their environment, and never beside a change's code", async (delivery) => {
    const jobs = await jobsOf(forge, STARTS[delivery]!(forge));
    const names = (l: Found[]): string[] => l.map((j) => j.name).sort();
    const starting = jobs.filter(({ job }) => linesOf(job).some((l) => /terragucci run wave .*--on (fly|aws)\b/.test(l)));
    const own = delivery.startsWith("by environment");
    expect(names(starting)).toEqual(
      delivery.includes("on a release") ? ["promote-prod-wave-1-wave-1-share-1"] : own ? ["apply-wave-2-prod"] : delivery.endsWith("two shares") ? ["apply-wave-1-share-1", "apply-wave-1-share-2"] : ["apply-wave-1-share-1"],
    );
    // GitLab names no variable of the project's in a job, so there the environment decides.
    const holds = (j: Found): boolean => new RegExp(`secrets\\.FLY_API_TOKEN|${role("start")}`).test(JSON.stringify([j.env, j.job]));
    if (delivery.endsWith("on aws") || forge !== "gitlab") expect(names(jobs.filter(holds))).toEqual(names(starting));
    const environmentOf = ({ job }: Found): string | undefined => (typeof job.environment === "string" ? job.environment : job.environment?.name);
    // A GitLab promote's deciding jobs run in the environment's own, so its starting job runs beside it.
    const expected = forge === "forgejo" ? undefined : own ? (forge === "gitlab" && delivery.includes("on a release") ? "prod-apply" : "prod") : "terragucci-apply";
    if (forge === "gitlab" && !delivery.endsWith("on aws")) {
      const refusing = jobs.filter(({ job }) => job.script!.some((s) => s.includes('chant_start="${FLY_API_TOKEN:+ FLY_API_TOKEN}"') && s.includes(`FLY_API_TOKEN to the environment ${expected}`)));
      expect(names(refusing), "every job but the starting ones ends when the token reaches it").toEqual(names(jobs.filter((j) => !starting.includes(j))));
    }
    for (const j of starting) {
      expect(environmentOf(j), j.name).toBe(expected);
      expect(needsOf(j.job).some((n) => (delivery.startsWith("before merge") ? /-gate$/ : /^apply-wave-\d+$|-decide$/).test(n)), j.name).toBe(true);
      expect(linesOf(j.job).some((l) => RUNS_CODE.test(l)), j.name).toBe(false);
    }
    // No job that runs code nobody approved is in the environment, and the applying jobs are alone in it but in a GitHub promote.
    const inside = jobs.filter((j) => starting.some((s) => environmentOf(s) !== undefined && environmentOf(s) === environmentOf(j)));
    expect(inside.filter((j) => !MERGED(j.name, delivery) && !starting.includes(j) && linesOf(j.job).some((l) => RUNS_CODE.test(l))).map((j) => j.name)).toEqual([]);
    if (forge === "gitlab" || (forge === "github" && !delivery.includes("on a release"))) expect(names(inside)).toEqual(names(starting));
  });
});

describe.each(FORGES)("a pull request's copy on Google Cloud, %s", (forge) => {
  it("logs in with its own service account and leaves no token in the job", async () => {
    const jobs = await jobsOf(forge, { identity: { gcp: { ...GCP, plan_service_account: "plan@p.iam.gserviceaccount.com", apply_service_account: "apply@p.iam.gserviceaccount.com" }, ephemeral: { gcp: "copies@p.iam.gserviceaccount.com" } } });
    for (const [name, sa] of [["ephemeral-plan", "plan@"], ["ephemeral", "copies@"]] as const) {
      const { job } = jobs.find((j) => j.name === name)!;
      const text = JSON.stringify(jobs.find((j) => j.name === (forge === "forgejo" ? `${name}-identity` : name))!.job);
      expect(text).toContain(sa);
      expect(text).not.toContain("apply@");
      const lines = linesOf(job);
      const before = lines.slice(0, lines.findIndex((l) => RUNS_CODE.test(l)));
      for (const v of forge === "gitlab" ? Object.keys(job.id_tokens!) : ID_REQUEST) expect(dropped(before, v), `${name} ${v}`).toBe(true);
    }
  });
});
