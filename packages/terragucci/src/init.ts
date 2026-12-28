/**
 * `terragucci init`: set one repo up. It reads terragucci.yml when there is
 * one, detects what the file leaves out, writes the pipeline, and writes
 * terragucci.yml only when a choice it was given on the command line differs
 * from what it would detect. `--gate` is the one choice it also writes into
 * an existing config. Run twice, the second run changes nothing.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { planFile, planRemoval, staleGeneratedFiles, writePlannedFiles, type PlannedFile } from "@intentius/chant/planned-files";
import { emitYAML, parseYAMLDocument } from "@intentius/chant/yaml";
import { applyWaves, waveGate } from "./apply";
import { CHANT_CONFIG, chantConfigObject, chantConfigText, chantConfigWrittenByTerragucci } from "./chant-config";
import { applyRuntimeOf, mixedWaveProblems, runtimeNotes, waveOnRuntime, waveRuntime } from "./apply-runtime";
import { foldPipelineSource, PIPELINE_FILE } from "@intentius/chant/pipeline";
import { settingsProblems, unreadSettings } from "./settings-check";
import { delivery, NO_PROMOTION_NOTE, type DeliveryChange } from "./delivery";
import { applyTrustText } from "./apply-trust";
import { movedNotices } from "./moved-defaults";
import { RECHECK_SCHEDULE, RELEASE_PATHS, releaseFiles } from "./render-release";
import { environmentSetsOf, pipelineTextFromSpec, pipelineWrittenByTerragucci } from "./pipeline";
import { PROMOTION_COMPONENTS, promotionComponentsText, promotionComponentsWrittenByTerragucci, promotionPlan } from "./promotion";
import { waveCallArgv, wavesSpecText, wavesStepSpec } from "./chant-waves";
import { migrationFiles, MIGRATIONS_DIR } from "./migrate";
import { declaredGates } from "./approval";
import { allowTeams, chantCommentAllow } from "./comment-allow";
import { SIGNERS_PATH } from "./seal";
import { applyWhenOf,
  type RespondSettings,
  approvalModeOf,
  defaultApprovalOf,
  ConfigError,
  COST_KEY_SECRET,
  EPHEMERAL_SWEEP,
  ephemeralIdentity,
  FORGE_ENVIRONMENT_NOT_FORGEJO,
  PROMOTION_PLAIN_ROOTS,
  normalizeGate,
  gitlabPublishToken,
  findConfig,
  ownJobsProblems,
  loadConfig,
  BUILT_IN,
  imageBase,
  imageMirror,
  imageName,
  jobEnvOf,
  PROJECT_FILE_KEYS,
  pipelineEvidence,
  resolveRepo,
  responseTo,
  deliverySettings,
  rolloutsRepositories,
  rolloutsSchedule,
  rolloutsSoak,
  type Approval,
  type Binary,
  type ForgeName,
  type Gate,
  type ProjectSettings,
  type ResolvedSettings,
} from "./config";
import { detectBinary, detectForge, detectVersion, type RootReason } from "./detect";
import type { WaveSummarySpec } from "@intentius/chant/ci-product";
import { bucketLines, estateOf, liveRoots, setupLine, writtenRecordStore } from "@intentius/chant-lexicon-terraform/live-roots";
import { checkStoreBucket, readLiveSetup } from "./live-setup";
import type { PolicyExec } from "./report/policy";
import { BINARY, detectShape, refuseProblems } from "./shape";
import { carriesBase, imageFor, imageReference, terragruntImage, TOOL_VERSIONS, type ImageRef } from "./images";
import { dashboardFiles } from "./dashboards/files";
import { dashboardSettings, writtenByTerragucci } from "./dashboards/settings";
import { reportsBase } from "./report/store";
import { agentCommentInput, agentDriftInput, agentTriggerInput } from "./agent-comment";
import { REVIEW_PATHS, reviewInput } from "./review-agent";
import { GL_ROOT_FILE, gitlabCi } from "./gitlab-ci";
import { resolveControl } from "./control-repo";
import { EPHEMERAL_PATHS, MARKER, PIPELINE_PATHS, RenderError, renderPipeline, RESUME_PATHS, resumeCron, type PipelineInput } from "./render";
import { REQUEST_PATHS, ROLLOUT_PATHS } from "./render-delivery";
import { prowPipeline } from "./init-prow";
import { PLAN_NOTES_CRON, PLAN_NOTES_SCHEDULE, PLAN_NOTES_VAR, planEnv } from "./product-plan";
import { COMPONENTS_PATH, componentsDecl, componentsJson, componentsWrittenByTerragucci } from "./components-decl";
import { terragruntInstalls } from "./render-terragrunt";
import { pinnedTool, rootPin, VERSION_FILES, versionFileRelease, versionGlobs } from "./pins";
import { ATMOS_VERSION } from "./atmos";
import { TERRAMATE_VERSION } from "./terramate";
import { parallelism, pinnedTerragrunt } from "./terragrunt";
import { unitTerragruntPin } from "./unit-pins";
import { conflictNotes, rangeConflicts, type RangeConflict } from "./version-range";
import { withEnvironmentRoles } from "./environments";
import type { ChantCheckHooks } from "./chant-next";
import * as checkHooksLib from "@intentius/chant/components/check-hooks";
import { CI_CHECK_HOOK_FLOOR } from "@intentius/chant/components/check-hooks";
import { CHANT_AGENT_PATHS } from "./render-chant-agent";
import { COMMIT_PATHS, COMMIT_TOKEN } from "./render-commit";
import { CHANT_DRIFT_PATHS } from "./render-chant-drift";
import { declarationFile, namesCheckHooks, PRE_COMMIT_CONFIG, withoutPreCommitHook, withPreCommitHook } from "./pre-commit";
import { applyGroups } from "./cloud-identity";
import { TRUST_FILE, trustPlan } from "./trust";
import { rootPath } from "./root-config";
import { keylessSetting } from "./publish/keyless";

export interface InitOptions {
  /** Choices from the command line; each overrides detection, and is saved to terragucci.yml. */
  forge?: ForgeName;
  binary?: Binary;
  /** `--approval`: what counts as a waiting wave's approval. */
  approval?: Approval;
  /** `--gate`: when a wave waits for an approval. Written into terragucci.yml; one that differs from the config's needs `force`. */
  gate?: Gate;
  /** `--signer <principal>`: under approval: sealed, write the first signers line from `git config user.signingkey`. */
  signer?: string;
  /** Overwrite a pipeline file terragucci did not write. */
  force?: boolean;
  /** Settings to use instead of reading terragucci.yml: a control repo's project. */
  settings?: ResolvedSettings;
  /** Compute everything but write nothing. */
  dryRun?: boolean;
  /** The `terragrunt` executable discovery runs. Default: `TERRAGUCCI_TERRAGRUNT`, then `terragrunt` on the path. */
  terragrunt?: string;
  /** The `atmos` executable `atmos describe stacks` runs. Default: `TERRAGUCCI_ATMOS`, then `atmos` on the path. */
  atmos?: string;
  /** The `terramate` executable that lists the stacks. Default: `TERRAGUCCI_TERRAMATE`, then `terramate` on the path. */
  terramate?: string;
  /** The repo's name, for a new chant.workspace.json. Default: the origin remote's last path segment, then the directory's name. */
  name?: string;
  /** How `choudoufu live-check -json` runs for each live root's record store. Default: the binary on the path. */
  liveExec?: PolicyExec;
  /** `--no-bucket-check`: print each live root's record store, and read none of its bucket's settings. */
  bucketCheck?: boolean;
  /** The environment the bucket check takes its region, endpoint and keys from. Default: the process's. */
  env?: NodeJS.ProcessEnv;
  /** The digests of terragucci's images, keyed by `<repository>:<tag>`. Default: the table this release's build carries, which a checkout has none of. */
  imageDigests?: Record<string, string>;
  /** Called once with the defaults and the delivery that change for this repo, before any file is written. */
  announce?: (lines: string[], files: PlannedFile[]) => void;
}

/** A live root's record store and estate, as choudoufu resolved them, and what chant's bucket check found. */
export interface LiveRecords {
  root: string;
  /** The line init prints: where the records go and the estate. */
  line: string;
  /** Where the answer came from: choudoufu's live-check, or the live block's text when the installed choudoufu prints none. */
  from: "choudoufu" | "live block";
  /** The bucket check's lines: a correct bucket, each setting that fails with its fix, or why it was not checked. */
  bucket: string[];
}

/** What `init` found in a Terragrunt repo. */
export interface TerragruntFound {
  /** The marker that turned Terragrunt mode on, or terragucci.yml's block. */
  reason: string;
  version: { value: string; reason: string };
  parallelism: { value: number; reason: string };
  /** How the units were found: Terragrunt's discovery, or a walk for terragrunt.hcl files. */
  source: string;
  /** Directories with a terragrunt.stack.hcl. */
  stacks: string[];
}

/** What `init` found in an Atmos repo. */
export interface AtmosFound {
  /** The marker that turned Atmos mode on. */
  reason: string;
  /** The Atmos release the jobs install. */
  version: string;
}

/** What `init` found in a Terramate repo. */
export interface TerramateFound {
  /** The marker that turned Terramate mode on. */
  reason: string;
  /** The Terramate release the jobs install. */
  version: string;
  /** Stacks that hold no Terraform, so are no roots. */
  skipped: string[];
}

export interface InitResult {
  roots: string[];
  /** Why each root was found. */
  rootReasons: RootReason[];
  layers: string[][];
  /** Set when the repo is a Terragrunt repo: `roots` are its units and `layers` its waves. */
  terragrunt?: TerragruntFound;
  /** Set when the repo is an Atmos repo: `roots` are its instances (`<stack>/<component>`) and `layers` their waves. */
  atmos?: AtmosFound;
  /** Set when the repo is a Terramate repo: `roots` are its stacks and `layers` the waves of their order. */
  terramate?: TerramateFound;
  binary: { value: Binary; reason: string };
  image?: string;
  version: { value: string; reason: string };
  /** Roots that run a version of their own, and where each pins it. */
  pins: RootVersion[];
  /** Roots whose `required_version` range excludes the version they would run. */
  rangeConflicts: RangeConflict[];
  forge: { value: ForgeName; reason: string };
  /** Under choudoufu: each live root's record store and estate, and its bucket check. */
  records: LiveRecords[];
  files: PlannedFile[];
  /** Settings the pipeline does not act on yet, with why. */
  notes: string[];
  /** The defaults that moved for this repo and the change of delivery, as `announce` was given them. */
  moved: string[];
  /** The trust to give the apply identities, until identity.apply_trust confirms it (./apply-trust.ts). `announce` was given it last. */
  trust?: string;
  /** Set when the files written here deliver another way than the committed ones. */
  delivery?: DeliveryChange;
  configNote: string;
}

/** A root that pins its own version, and where. */
export interface RootVersion {
  root: string;
  /** The tool pinned, when it is not the binary: `terragrunt` for a unit's terragrunt_version_constraint. */
  tool?: string;
  version: string;
  source: string;
}

/** `own_jobs`: the map itself, or the map the repo's YAML file at that path holds. */
/** `respond:` without `commit`, which is a comment and no event. */
const eventResponses = ({ commit: _commit, ...events }: RespondSettings): Omit<RespondSettings, "commit"> => events;

/**
 * chant's `waveSummary` from `agent.wave-refused`, under `respond.wave-refused:
 * summary` only: chant's refused-wave note then runs the model with these
 * settings (each defaults in chant when unset).
 */
export function waveSummaryOf(settings: Pick<ResolvedSettings, "respond" | "agent">): WaveSummarySpec | undefined {
  if (settings.respond?.["wave-refused"] !== "summary") return undefined;
  const a = settings.agent?.["wave-refused"] ?? {};
  return {
    ...(a.command !== undefined ? { command: a.command } : {}),
    ...(a.key_secret !== undefined ? { keyEnv: a.key_secret } : {}),
    ...(a.timeout !== undefined ? { timeout: a.timeout } : {}),
    ...(a.max_runs !== undefined ? { maxRuns: a.max_runs } : {}),
    ...(a.max_cost_usd !== undefined ? { maxCostUsd: a.max_cost_usd } : {}),
  };
}

export function ownJobs(repo: string, v: NonNullable<ProjectSettings["own_jobs"]>): Record<string, Record<string, unknown>> {
  if (typeof v !== "string") return v;
  const path = join(repo, v);
  if (!existsSync(path)) throw new ConfigError(`own_jobs names ${v}, which the repo does not have`);
  let doc: unknown;
  try {
    doc = parseYAMLDocument(readFileSync(path, "utf-8"));
  } catch (e) {
    throw new ConfigError(`own_jobs: ${v} is not YAML (${(e as Error).message})`);
  }
  const problems = typeof doc === "string" ? [`own_jobs (${v}) must be a map of job name to job`] : ownJobsProblems(doc, `own_jobs (${v})`);
  if (problems.length > 0) throw new ConfigError(problems.join("; "));
  return doc as Record<string, Record<string, unknown>>;
}

export async function init(repo: string, options: InitOptions = {}): Promise<InitResult> {
  const configPath = options.settings ? undefined : findConfig(repo);
  const loaded = configPath ? await loadConfig(configPath) : undefined;
  const resolved: ResolvedSettings = options.settings ?? resolveRepo(loaded ?? {});
  // --gate: the config's gate key, when it sets one, changes only with --force.
  const configGate = normalizeGate(loaded?.gate);
  if (options.gate && configGate && options.gate !== configGate && !options.force) {
    throw new ConfigError(`--gate ${options.gate} differs from ${relative(repo, configPath!)}, which sets gate: ${configGate}; pass --force to write gate: ${options.gate} into it, or drop --gate`);
  }
  const settings: ResolvedSettings = options.gate ? { ...resolved, gate: options.gate } : resolved;

  const notes: string[] = [];
  // The repo's shape decides everything below, and its refusals come first, as config check gives them.
  const shape = detectShape(repo, settings);
  refuseProblems(shape);
  const tgMode = shape.kind === "terragrunt";

  // In Terragrunt mode the binary is what Terragrunt calls, and the units carry no .tf files to read it from.
  const detectedBinary = detectBinary(repo, []);
  const binary = settings.binary
    ? { value: settings.binary, reason: "terragucci.yml" }
    : options.binary
      ? { value: options.binary, reason: "--binary" }
      : detectedBinary;

  const found = await shape.discover({
    binary: binary.value,
    ...(options.terragrunt ? { terragrunt: options.terragrunt } : {}),
    ...(options.atmos ? { atmos: options.atmos } : {}),
    ...(options.terramate ? { terramate: options.terramate } : {}),
  });
  notes.push(...found.notes);
  const rootReasons: RootReason[] = found.roots;
  const layers: string[][] = found.layers;
  let terragrunt: TerragruntFound | undefined;
  let atmos: AtmosFound | undefined;
  let terramate: TerramateFound | undefined;
  if (shape.kind === "atmos") {
    atmos = { reason: shape.reason, version: settings.atmos?.version ?? ATMOS_VERSION };
  } else if (shape.kind === "terramate") {
    terramate = { reason: shape.reason, version: TERRAMATE_VERSION, skipped: found.skipped ?? [] };
  } else if (shape.terragrunt) {
    const tgSettings = settings.terragrunt ?? {};
    if (shape.terragrunt.stacks.length > 0) {
      notes.push(`explicit stacks: ${shape.terragrunt.stacks.join(", ")}; terragrunt stack generate wrote their units, and every job generates them again before discovery`);
    }
    const pinnedTg = pinnedTerragrunt(repo);
    terragrunt = {
      reason: shape.reason,
      version: tgSettings.version
        ? { value: tgSettings.version, reason: "terragucci.yml" }
        : pinnedTg
          ? { value: pinnedTg, reason: "terragrunt_version_constraint" }
          : { value: TOOL_VERSIONS.terragrunt, reason: "the image" },
      parallelism: parallelism(repo, tgSettings),
      source: found.source ?? "terragrunt.hcl files",
      stacks: shape.terragrunt.stacks,
    };
  }
  const roots = rootReasons.map((r) => r.root);
  // detectBinary looked at no roots above; a plain repo's .tofu files still say tofu, and an Atmos instance's are its component's.
  if (!tgMode && !settings.binary && !options.binary) Object.assign(binary, shape.binary(roots));

  // Under choudoufu each live root keeps its backend block, and choudoufu derives the record store from it (choudoufu#2293):
  // init writes no record_store, prints what choudoufu resolved, and checks the bucket with chant's shared check.
  const records = binary.value === "choudoufu" ? await liveRecords(repo, liveRoots(repo, roots), options) : [];

  // A choudoufu root's required_version pins the OpenTofu language it forks, not a choudoufu release.
  const pinned = tgMode || !BINARY[binary.value].releaseInRequiredVersion ? undefined : detectVersion(repo, roots);
  // The repo's own .opentofu-version or .terraform-version, for the binary it names.
  const fileTool = tgMode ? undefined : pinnedTool(binary.value);
  const versionFile = fileTool ? join(repo, VERSION_FILES[fileTool]) : undefined;
  const filed = versionFile && existsSync(versionFile) ? versionFileRelease(readFileSync(versionFile, "utf-8")) : undefined;
  const version = typeof settings.version === "string"
    ? { value: settings.version, reason: "terragucci.yml" }
    : filed && fileTool
      ? { value: filed, reason: VERSION_FILES[fileTool] }
      : pinned
        ? { value: pinned, reason: "required_version" }
        : { value: (TOOL_VERSIONS as Record<string, string>)[binary.value] ?? "", reason: "the image" };
  // Roots that pin a version of their own, other than the one every job runs: each runs its own, installed in the job.
  // A Terragrunt unit pins its binary the same ways, and its Terragrunt release with an exact terragrunt_version_constraint;
  // the stage installs each in the job and runs the unit's wave as one run --all per pair of releases.
  const pins: RootVersion[] = [];
  for (const root of roots) {
    const pin = rootPin(repo, root, binary.value, settings.version);
    if (pin && pin.version !== version.value) pins.push({ root, ...pin });
    const tgPin = tgMode ? unitTerragruntPin(repo, root) : undefined;
    if (tgPin && tgPin !== terragrunt?.version.value) pins.push({ root, tool: "terragrunt", version: tgPin, source: "terragrunt_version_constraint" });
  }
  // A range in required_version pins nothing; name each root whose range the version it runs falls outside.
  const conflicts = tgMode || !BINARY[binary.value].releaseInRequiredVersion ? [] : rangeConflicts(repo, roots, binary.value, settings.version, version.value);
  notes.push(...conflictNotes(conflicts));

  const detectedForge = detectForge(repo);
  const forgeChoice = settings.forge
    ? { value: settings.forge, reason: options.settings ? "the project" : "terragucci.yml" }
    : options.forge
      ? { value: options.forge, reason: "--forge" }
      : detectedForge;
  if (!forgeChoice) {
    throw new ConfigError("cannot tell which forge this repo is on; pass --forge github, gitlab or forgejo");
  }

  // The same check `config check` makes, with the forge the pipeline is for (./settings-check.ts).
  const refused = settingsProblems(settings, { forge: forgeChoice.value, repo: { dir: repo, kind: shape.kind } });
  if (refused.length) throw new ConfigError(refused.join("; "), refused);

  // The approval mode: the config's key, then --approval; a declaration that already seals its gates keeps them sealed.
  const declPath = join(repo, "chant.workspace.json");
  const declared = declaredGates(existsSync(declPath) ? readFileSync(declPath, "utf-8") : undefined) > 0;
  const detectedApproval: Approval = declared ? "sealed" : defaultApprovalOf(settings);
  const configured = approvalModeOf(settings.approval);
  const approval: { value: Approval; explicit: boolean } = configured
    ? { value: configured, explicit: true }
    : options.approval
      ? { value: options.approval, explicit: true }
      : { value: detectedApproval, explicit: false };

  let ref: ImageRef;
  let tgInput: PipelineInput["terragrunt"];
  // image.base picks the set of terragucci's own images. An image named under image.name is the repo's own, built from
  // whichever set it chose, so only the jobs that run in terragucci's image need this release to have published the set.
  const imageSet = imageBase(settings.image);
  const imageTable = options.imageDigests;
  if (imageName(settings.image) === undefined && !carriesBase(imageSet, imageTable)) {
    throw new ConfigError(`image.base: ${imageSet} names an image set this terragucci release did not publish; upgrade terragucci to a release that publishes the ${imageSet} images, or remove image.base`);
  }
  if (terragrunt) {
    // Terragrunt calls the binary through TG_TF_PATH. tofu and terraform run in the Terragrunt image; choudoufu runs in its own
    // image, which carries no Terragrunt, so the jobs install the Terragrunt release beside it.
    ref = binary.value === "choudoufu" ? imageFor("choudoufu", imageTable, imageSet) : terragruntImage(imageTable, imageSet);
    tgInput = {
      version: terragrunt.version.value,
      parallelism: terragrunt.parallelism.value,
      exclude: settings.terragrunt?.exclude ?? [],
      ...(shape.terragrunt && shape.terragrunt.stacks.length > 0 ? { stacks: true } : {}),
      ...(settings.generate ? { generate: true } : {}),
      // sources: the check job checks each unit's sources before its validate fetches them.
      ...(settings.sources ? { sources: true } : {}),
      // image.mirror: the check job checks the image's provider mirror covers every lock file.
      ...(imageMirror(settings.image) ? { mirror: true } : {}),
      ...(settings.terragrunt?.credentials ? { credentials: settings.terragrunt.credentials } : {}),
      installs: terragruntInstalls(binary.value, version.value, terragrunt.version.value, binary.value === "choudoufu" ? { choudoufu: TOOL_VERSIONS.choudoufu } : { tofu: TOOL_VERSIONS.tofu, terragrunt: TOOL_VERSIONS.terragrunt }),
    };
  } else {
    ref = imageFor(binary.value, imageTable, imageSet);
  }
  // One apply job per identity (./cloud-identity.ts), for plain roots: environments, or roles by glob that tell roots apart.
  const groups = tgInput ? undefined : applyGroups(settings, layers.flat());
  if (groups && forgeChoice.value === "forgejo") {
    const named = Object.entries(settings.environments ?? {}).filter(([, e]) => e.forge_environment !== undefined).map(([n]) => n);
    if (named.length) throw new ConfigError(named.map((n) => `environments.${n}.forge_environment: ${FORGE_ENVIRONMENT_NOT_FORGEJO}`).join("; "));
  }
  const carried = (TOOL_VERSIONS as Record<string, string>)[binary.value];
  // The rollout job: when rollouts names a schedule and respond.rollout is not off.
  const rollouts = settings.rollouts && responseTo(settings, "rollout") !== "off" ? rolloutsSchedule(settings.rollouts) : undefined;
  const soak = rolloutsSoak(settings.rollouts);
  const rolloutToken = deliverySettings(settings, "rollouts").token_env;
  const control = settings.control ? resolveControl(settings.control, options.name ?? basename(resolve(repo))) : undefined;
  // check.pre_commit: tf-check runs the repo's pre-commit hooks as a chant check hook (./pre-commit.ts). The check
  // job also runs chant's ci check when the declaration already names check hooks of its own.
  const preCommitOn = settings.check?.pre_commit === true;
  const chantHooks: ChantCheckHooks = checkHooksLib;
  const declFile = declarationFile(repo) ?? declPath;
  const declText = existsSync(declFile) ? readFileSync(declFile, "utf-8") : undefined;
  const checkHooksInput = preCommitOn || namesCheckHooks(declText) ? { checkHooks: { preCommit: preCommitOn } } : {};
  // chant's agent job (chant#4616): with it, agent.comment's jobs are chant's, in a workflow of their own (./render-chant-agent.ts).
  // terragucci#1305 and chant issue 4622: the drift job is a chant drift Op (./render-chant-drift.ts), agent.drift or not.
  // terragucci#1303: a plain repo's apply on chant's terraform-apply step. Each root is a terraform.roots entry of chant.config.ts,
  // and the step's spec is written once beside the pipeline, where each wave job reads its rules at base.
  const plainRoots = !tgMode && !atmos && !terramate;
  const applyRuntime = applyRuntimeOf(settings);
  // A promote's waves are cut per environment, so only a merge's can hold roots of both kinds.
  const mixed = applyWhenOf(settings) === "release" ? [] : mixedWaveProblems(settings, applyWaves(layers, settings.waves?.canary), "terragucci.yml");
  if (mixed.length) throw new ConfigError(mixed.join("; "), mixed);
  // terragucci issue 1411: every repo's apply is chant's wave jobs, which render their rules from this spec at base
  // (`terragucci waves-spec`), so every shape commits it: a Terragrunt repo's waves find their units when they plan.
  const stepSpec = wavesSpecText(wavesStepSpec({
    waves: tgMode ? layers.length : applyWaves(layers, settings.waves?.canary),
    gate: normalizeGate(settings.gate) ?? "on-destructive",
    approval: approval.value === "sealed" ? "sealed" : "ledger",
    call: waveCallArgv,
    migrations: existsSync(join(repo, MIGRATIONS_DIR)),
    ...(settings.apply?.point ? { point: settings.apply.point } : {}),
    // apply.runtime: each wave names the runtime its applying jobs start a machine on (./apply-runtime.ts).
    ...(applyRuntime ? { runtime: waveRuntime(applyRuntime), ...(applyRuntime.environments ? { onRuntime: applyWaves(layers, settings.waves?.canary).map((w) => waveOnRuntime(settings, w)) } : {}) } : {}),
    ...(tgMode && tgInput ? { terragrunt: { layers: layers.filter((l) => l.length > 0), exclude: tgInput.exclude, binary: binary.value, terragrunt: "terragrunt" } } : {}),
  }));
  const evidence = pipelineEvidence(settings.evidence);
  // runtime: prow: the stages as Prow jobs, in one job config file in place of the workflow (./render-prow.ts).
  const prowJobs = settings.runtime === "prow"
    ? prowPipeline(repo, settings, {
        forge: forgeChoice.value,
        plain: plainRoots,
        binary: binary.value,
        image: imageName(settings.image) ?? imageReference(ref),
        layers,
        ...(version.value !== carried ? { install: { binary: binary.value, version: version.value } } : {}),
        ...(stepSpec ? { wavesSpec: stepSpec } : {}),
        check: {
          ...(pins.length > 0 ? { rootPins: true } : {}),
          ...(settings.generate ? { generate: true } : {}),
          ...(settings.sources ? { sources: true } : {}),
          ...(imageMirror(settings.image) ? { mirror: true } : {}),
          ...(settings.parallelism !== undefined ? { parallelism: settings.parallelism } : {}),
          ...(shape.prepare ? { synth: shape.prepare } : {}),
        },
        report: {
          ...(settings.reports ? { reports: settings.reports } : {}),
          ...(settings.waves?.canary?.length ? { canary: settings.waves.canary } : {}),
          ...(shape.prepare ? { synth: shape.prepare } : {}),
        },
      })
    : undefined;
  if (prowJobs) notes.push(...prowJobs.notes);
  // chant's re-plan, apply comment and agent take the list for plan, apply and agent (and lock and unlock before merge) once the chant terragucci is built on carries it.
  const chantAllow = chantCommentAllow(settings.comment_allow, { forge: forgeChoice.value, ...(settings.apply?.when ? { apply: { when: settings.apply.when } } : {}) });
  // apply.when: release (./render-release.ts): a merge cuts a release and each environment of promotion takes it by a promote.
  // With the key unset, something only a merge carries keeps the repo on merge (./delivery.ts).
  const delivered = delivery(repo, settings, layers.flat(), { force: options.force });
  if (delivered.problems.length) throw new ConfigError(delivered.problems.join("; "), delivered.problems);
  notes.push(...delivered.kept, ...unreadSettings(delivered.settings));
  const applyWhen = applyWhenOf(delivered.settings);
  const own: ProjectSettings = { ...(options.settings ?? loaded), ...(approval.explicit && !configured ? { approval: approval.value } : {}) };
  const trust = prowJobs ? undefined : applyTrustText(delivered.settings, layers.flat(), { file: "terragucci.yml", repoDir: repo, forge: forgeChoice.value, ...(tgMode ? { terragrunt: true } : {}) });
  const moved = movedNotices(repo, own, delivered.settings, { control: options.settings !== undefined, ...(trust !== undefined ? { trust } : {}) });
  if (!moved.delivery && settings.apply?.when === undefined && !settings.promotion?.length && settings.environments) notes.push(NO_PROMOTION_NOTE);
  if (applyWhen === "release" && evidence) notes.push("evidence: a promote's waves sign no plan and policy checks of their own; the pull request's plan and policy checks are signed as before");
  const pipeline = prowJobs ?? renderPipeline({
    ...(applyWhen === "release" ? { release: settings.promotion! } : {}),
    ...checkHooksInput,
    ...(evidence ? { evidence } : {}),
    ...(stepSpec ? { wavesSpec: stepSpec } : {}),
    forge: forgeChoice.value,
    binary: binary.value,
    version: version.value,
    // image: the repo's own, built FROM terragucci's, so the jobs still carry terragucci and the binary.
    image: imageName(settings.image) ?? imageReference(ref),
    ...(imageName(settings.image) !== undefined ? { imageFromConfig: true } : {}),
    install: !tgInput && version.value !== carried ? { binary: binary.value, version: version.value } : undefined,
    ...(pins.length > 0 ? { rootPins: true } : {}),
    ...(settings.parallelism !== undefined && !tgInput ? { parallelism: settings.parallelism } : {}),
    ...(settings.generate && !tgInput ? { generate: true } : {}),
    // sources: tf-check checks each root's sources before its init.
    ...(settings.sources && !tgInput ? { sources: true } : {}),
    // image.mirror: tf-check checks the image's provider mirror covers every lock file (./image-recipe.ts).
    ...(imageMirror(settings.image) && !tgInput ? { mirror: true } : {}),
    ...(tgInput ? { terragrunt: tgInput } : {}),
    layers,
    env: jobEnvOf(settings),
    // Each environment's identities ride the roles by root glob (./environments.ts); with no environments, oidc as it is.
    oidc: withEnvironmentRoles(settings.oidc, settings.environments),
    ...(groups ? { applyGroups: groups } : {}),
    tokenEnv: settings.token_env,
    ...(settings.decide?.token_env ? { decideTokenEnv: settings.decide.token_env } : {}),
    ...(settings.telemetry?.headers_secret ? { headersSecret: settings.telemetry.headers_secret } : {}),
    ...(settings.modules?.publish || settings.modules?.registry
      ? { publish: true, ...(keylessSetting(settings.modules.attest) ? { attestKeyless: { audience: keylessSetting(settings.modules.attest)!.audience ?? "sigstore" } } : settings.modules.attest ? { attest: true } : {}), ...(settings.modules.registry?.bucket ? { publishBucket: settings.modules.registry.bucket } : {}), ...(gitlabPublishToken(settings.modules) ? { publishGitlabToken: gitlabPublishToken(settings.modules)! } : {}) }
      : {}),
    ...(settings.reports ? { reports: settings.reports } : {}),
    ...(settings.drift ? { drift: settings.drift } : {}),
    ...(rollouts ? { rollouts } : {}),
    ...(rollouts && [soak, ...(soak?.overrides ?? [])].some((s) => s?.conditions?.includes("drift")) ? { rolloutDriftSoak: true } : {}),
    ...(settings.templates ? { templates: true } : {}),
    ...(settings.templates?.token_env ? { requestTokenEnv: settings.templates.token_env } : {}),
    ...(rolloutToken !== settings.token_env ? { rolloutTokenEnv: rolloutToken } : {}),
    // control: after the last apply, a job tells the control repo (./control-repo.ts). The member is this repo's name in the control repo's workspace.
    ...(control ? { control } : {}),
    // promotion: the merge's last wave cuts a release under the forge-checks gate chant.config.ts sets, which reads the commit's checks.
    ...(settings.promotion?.length && settings.release?.cut !== false ? { releaseCut: true } : {}),
    // promotion: chant.config.ts declares only its environments, and a pull request plans the change the merge applies to the first.
    ...(settings.promotion?.length ? { planEnv: planEnv(settings.promotion) } : {}),
    // Every job runs the shape's prepare before it reads the roots; an Atmos repo's jobs install Atmos for it.
    ...(shape.prepare ? { synth: shape.prepare } : {}),
    ...(atmos ? { atmos: { version: atmos.version } } : {}),
    ...(terramate ? { terramate: { version: terramate.version } } : {}),
    ...(settings.notify ? { notify: settings.notify } : {}),
    ...(settings.cost ? { cost: { keySecret: (settings.cost !== true && settings.cost.key_secret) || COST_KEY_SECRET, install: settings.cost === true || !settings.cost.command, ...(settings.cost !== true && settings.cost.approve_above !== undefined ? { approveAbove: true } : {}) } } : {}),
    ...(settings.comments ? { comments: settings.comments } : {}),
    ...(settings.gitlab?.token ? { gitlabToken: settings.gitlab.token } : {}),
    ...(!tgInput && !atmos && !terramate && settings.waves?.canary?.length ? { canary: settings.waves.canary } : {}),
    ...(settings.waves?.jobs && settings.waves.jobs > 1 ? { waveJobs: settings.waves.jobs } : {}),
    gate: settings.gate,
    // A repo's own config carries its approval key, read at base; a control repo's project has none, so the pipeline carries it.
    ...(approvalModeOf(options.settings?.approval) ? { approval: approvalModeOf(options.settings?.approval) } : {}),
    ...(approval.value === "pr-review" ? { prReview: true } : {}),
    ...(settings.agent?.login ? { agentLogin: settings.agent.login } : {}),
    ...(settings.respond ? { respond: eventResponses(settings.respond) } : {}),
    ...(settings.respond?.commit ? { commitComment: true } : {}),
    ...(waveSummaryOf(settings) ? { waveSummary: waveSummaryOf(settings) } : {}),
    ...(settings.policy ? { policy: true } : {}),
    ...(agentCommentInput(settings) ? { agentComment: agentCommentInput(settings) } : {}),
    ...(agentDriftInput(settings) ? { agentDrift: agentDriftInput(settings) } : {}),
    ...(agentTriggerInput(settings, "alert") ? { agentAlert: agentTriggerInput(settings, "alert") } : {}),
    ...(agentTriggerInput(settings, "apply-failed") ? { agentApplyFailed: agentTriggerInput(settings, "apply-failed") } : {}),
    ...(agentTriggerInput(settings, "verify-failed") ? { agentVerifyFailed: agentTriggerInput(settings, "verify-failed") } : {}),
    ...(agentTriggerInput(settings, "schedule") ? { agentSchedule: agentTriggerInput(settings, "schedule") } : {}),
    ...(settings.atlantis_comments ? { atlantisComments: true } : {}),
    ...(allowTeams(settings.comment_allow).length > 0 ? { teamToken: true } : {}),
    ...(chantAllow ? { commentAllow: chantAllow } : {}),
    ...(reviewInput(settings) ? { review: reviewInput(settings) } : {}),
    ...(settings.apply?.resume ? { resume: settings.apply.resume } : {}),
    ...(settings.apply?.when === "pull-request" ? { applyWhen: "pull-request" as const, ...(settings.apply.merge ? { applyMerge: settings.apply.merge } : {}), ...(settings.apply.merge_token_env ? { applyMergeTokenEnv: settings.apply.merge_token_env } : {}), ...(settings.apply.merge_method ? { applyMergeMethod: settings.apply.merge_method } : {}), ...(settings.apply.requires ? { applyRequires: settings.apply.requires } : {}) } : {}),
    ...(applyRuntime ? { applyRuntime } : {}),
    ...(settings.locks === "plan" ? { locksPlan: true } : {}),
    ...(settings.apply?.branches && Object.keys(settings.apply.branches).length > 0 ? { applyBranches: settings.apply.branches } : {}),
    ...(settings.own_jobs !== undefined ? { ownJobs: ownJobs(repo, settings.own_jobs) } : {}),
    ...(settings.ephemeral ? { ephemeral: { sweep: settings.ephemeral.sweep ?? EPHEMERAL_SWEEP, identity: ephemeralIdentity(settings.ephemeral) } } : {}),
    ...(settings.runner !== undefined ? { runner: settings.runner } : {}),
    ...(settings.pass !== undefined ? { pass: settings.pass } : {}),
  });
  const pipelinePath = join(repo, pipeline.path);
  // Moving to Prow: the workflow an earlier init wrote goes, since the Prow jobs run the stages now.
  const forgeWorkflow = prowJobs ? join(repo, PIPELINE_PATHS.github) : undefined;
  const leftWorkflow = forgeWorkflow && existsSync(forgeWorkflow) && readFileSync(forgeWorkflow, "utf-8").startsWith(MARKER) ? planRemoval(forgeWorkflow) : undefined;
  if (existsSync(pipelinePath) && !options.force && !readFileSync(pipelinePath, "utf-8").startsWith(MARKER)) {
    throw new ConfigError(`${pipeline.path} exists and terragucci did not write it; move it aside or pass --force`);
  }
  const rolloutRel = ROLLOUT_PATHS[forgeChoice.value];
  const requestRel = REQUEST_PATHS[forgeChoice.value];
  const reviewRel = forgeChoice.value === "gitlab" ? undefined : REVIEW_PATHS[forgeChoice.value];
  const ephemeralRel = forgeChoice.value === "gitlab" ? undefined : EPHEMERAL_PATHS[forgeChoice.value];
  const resumeRel = forgeChoice.value === "gitlab" ? undefined : RESUME_PATHS[forgeChoice.value];
  const agentRel = CHANT_AGENT_PATHS[forgeChoice.value];
  const commitRel = COMMIT_PATHS[forgeChoice.value];
  const driftRel = CHANT_DRIFT_PATHS[forgeChoice.value];
  const releaseRels = Object.values(RELEASE_PATHS[forgeChoice.value]);
  const files: PlannedFile[] = [planFile(pipelinePath, pipeline.content), ...(leftWorkflow ? [leftWorkflow] : [])];
  for (const f of pipeline.extra ?? []) {
    const path = join(repo, f.path);
    // The rollout, review, ephemeral and resume workflows, like the pipeline, overwrite only a file terragucci wrote.
    if ((f.path === rolloutRel || f.path === requestRel || f.path === reviewRel || f.path === ephemeralRel || f.path === resumeRel || f.path === agentRel || f.path === commitRel || f.path === driftRel) && existsSync(path) && !options.force && !readFileSync(path, "utf-8").startsWith(MARKER)) throw new ConfigError(`${f.path} exists and terragucci did not write it; move it aside or pass --force`);
    files.push(planFile(path, f.content));
  }
  // chant.config.ts: every root as a terraform.roots entry, so chant's step names it (terragucci#1303). A file terragucci did not write stays.
  if (plainRoots) {
    const configFile = join(repo, CHANT_CONFIG);
    const configText = existsSync(configFile) ? readFileSync(configFile, "utf-8") : undefined;
    const mine = configText === undefined || chantConfigWrittenByTerragucci(configText);
    // apply.runtime: the runtime's lexicon, and the profiles the repo wrote under its key, which a second init keeps.
    const profiles = applyRuntime && configText !== undefined ? chantConfigObject(configText)?.[applyRuntime.on] : undefined;
    if (applyRuntime) notes.push(...runtimeNotes(applyRuntime, { mine, profiles, image: imageName(settings.image) !== undefined, forge: forgeChoice.value, beforeMerge: settings.apply?.when === "pull-request" }));
    if (mine) files.push(planFile(configFile, chantConfigText(roots, binary.value === "tofu" || binary.value === "terraform" ? binary.value : undefined, settings.promotion, applyRuntime ? { name: applyRuntime.on, settings: profiles } : undefined)));
    else notes.push(`${CHANT_CONFIG} is the repo's own, so terragucci left it; a wave applies through chant's terraform-apply step once it names every root under terraform.roots`);
    if (!mine && settings.promotion?.length) notes.push(`promotion is set and ${CHANT_CONFIG} is the repo's own: list the environments there as environments: ${JSON.stringify(settings.promotion)} and add lexicons: ["terraform"], so chant promotes in that order`);
    if (!mine && settings.promotion?.length) notes.push(`promotion is set and ${CHANT_CONFIG} is the repo's own: set release: { green: "forge-checks" } there, so the release cut on merge waits for the merge commit's checks`);
  }
  // terragucci.component.ts: with promotion, each environment's roots as chant components, which terragucci promote and rollback deploy.
  const promotionPath = join(repo, PROMOTION_COMPONENTS);
  if (settings.promotion?.length) {
    if (!plainRoots) throw new ConfigError(`promotion: ${PROMOTION_PLAIN_ROOTS}`);
    if (existsSync(promotionPath) && !options.force && !promotionComponentsWrittenByTerragucci(readFileSync(promotionPath, "utf-8"))) {
      throw new ConfigError(`${PROMOTION_COMPONENTS} exists and terragucci did not write it; move it aside or pass --force`);
    }
    // .chant/pipeline.ts, from the same settings and the waves spec written here, so the pipeline's stage gates and the
    // components' gates always agree: an environment the pipeline gates is approved once, at its stage's gate.
    // A pipeline the repo wrote itself stays, and the components keep a gate of their own in every gated environment.
    const pipelineFile = join(repo, PIPELINE_FILE);
    const ownPipeline = existsSync(pipelineFile) && !options.force && !pipelineWrittenByTerragucci(readFileSync(pipelineFile, "utf-8"));
    const pipelineContent = ownPipeline || !stepSpec ? undefined : pipelineTextFromSpec(delivered.settings, stepSpec);
    if (ownPipeline) notes.push(`${PIPELINE_FILE} is the repo's own, so terragucci left it, and each gated environment's components keep a gate of their own`);
    const plan = promotionPlan({ promotion: settings.promotion, roots, settings, order: found.order, pipeline: pipelineContent !== undefined });
    if (plan.problems.length) throw new ConfigError(`promotion cannot be written as components:\n  ${plan.problems.join("\n  ")}`, plan.problems);
    notes.push(...plan.notes);
    files.push(planFile(promotionPath, promotionComponentsText(plan, settings.promotion)));
    if (pipelineContent !== undefined) files.push(planFile(pipelineFile, pipelineContent));
    if ("release" in pipeline && pipeline.release) {
      if (pipelineContent === undefined) throw new ConfigError(`${PIPELINE_FILE} is the repo's own, and with apply.when: release the promote jobs read their stages from the one terragucci writes; move it aside, pass --force, or set apply.when to merge`);
      const folded = foldPipelineSource(pipelineContent, PIPELINE_FILE);
      if ("finding" in folded) throw new ConfigError(`promotion: chant refuses the pipeline terragucci.yml makes: ${folded.finding.message}`);
      const { header, ...jobs } = pipeline.release;
      const sets = environmentSetsOf(settings);
      for (const f of await releaseFiles(forgeChoice.value, folded.spec, jobs, { header, ...(sets ? { environmentSets: sets } : {}), readsReview: settings.risk?.questions !== undefined })) {
        const path = join(repo, f.path);
        if (existsSync(path) && !options.force && !readFileSync(path, "utf-8").startsWith(MARKER)) throw new ConfigError(`${f.path} exists and terragucci did not write it; move it aside or pass --force`);
        files.push(planFile(path, f.content));
      }
    }
  } else if (existsSync(promotionPath) && promotionComponentsWrittenByTerragucci(readFileSync(promotionPath, "utf-8"))) {
    // promotion was taken out: the components an earlier init wrote go with it.
    const removal = planRemoval(promotionPath);
    if (removal) files.push(removal);
  }
  // terragucci.components.json at the repo's root: the roots as chant components by wave, under the jobs that apply them, for behold.
  // Its waves are the pipeline's: a plain repo's cut by waves.canary, a Terragrunt, Atmos or Terramate repo's layers as the shape cut them.
  const componentsPath = join(repo, COMPONENTS_PATH);
  if (existsSync(componentsPath) && !options.force && !componentsWrittenByTerragucci(readFileSync(componentsPath, "utf-8"))) {
    throw new ConfigError(`${COMPONENTS_PATH} exists and terragucci did not write it; move it aside or pass --force`);
  }
  // A rollout, review, ephemeral or resume workflow an earlier init wrote goes when the config stops asking for it.
  if (!options.settings) {
    const stale = staleGeneratedFiles({
      root: repo,
      files: [rolloutRel, requestRel, reviewRel, ephemeralRel, resumeRel, agentRel, commitRel, driftRel, ...releaseRels].filter((r): r is string => r !== undefined),
      header: (text) => text.startsWith(MARKER),
      rendered: [...(pipeline.extra ?? []).map((f) => f.path), ...files.map((f) => relative(repo, f.path))],
    });
    for (const rel of stale) files.push(planRemoval(join(repo, rel))!);
  }
  // On GitLab the repo's own .gitlab-ci.yml includes the pipeline; its jobs stay.
  if (forgeChoice.value === "gitlab") {
    const root = join(repo, GL_ROOT_FILE);
    files.push(planFile(root, gitlabCi(existsSync(root) ? readFileSync(root, "utf-8") : undefined, pipeline.content)));
  }

  // Dashboards and alert rules, next to the pipeline, when terragucci.yml asks for them.
  const dashboards = dashboardSettings(settings.dashboards);
  if (dashboards) {
    for (const f of dashboardFiles(dashboards, { ...(reportsBase(settings.reports) ? { reports: reportsBase(settings.reports) } : {}) })) {
      const path = join(repo, f.path);
      if (existsSync(path) && !options.force && !writtenByTerragucci(f.path, readFileSync(path, "utf-8"))) {
        throw new ConfigError(`${f.path} exists and terragucci did not write it; move it aside, set dashboards.dir, or pass --force`);
      }
      files.push(planFile(path, f.content));
    }
  }

  // Under approval: sealed every tf-apply wave gate is listed, so chant approve asks for --sign. A Terragrunt repo's layers are its waves.
  const decl = declaration(repo, tgMode || atmos || terramate ? layers.length : applyWaves(layers, settings.waves?.canary).length, approval.value === "sealed" ? "seal" : approval.explicit ? "unseal" : "leave", options.name);
  if (decl) files.push(decl);
  // The preset's hook goes into ci.hooks.check with chant's writer; turned off, the hook an earlier init wrote goes.
  const declSoFar = decl?.content ?? declText;
  const hooked = preCommitOn
    ? withPreCommitHook(chantHooks, basename(declFile), declSoFar ?? `${JSON.stringify({ name: workspaceName(repo, options.name), schema: 1, minReader: CI_CHECK_HOOK_FLOOR, members: [] }, null, 2)}\n`, binary.value)
    : !preCommitOn && declSoFar !== undefined && !declFile.endsWith(".jsonc") ? withoutPreCommitHook(declSoFar) : undefined;
  if (hooked !== undefined) {
    const change = planFile(declFile, hooked);
    const at = files.findIndex((f) => f.path === declFile);
    if (at >= 0) files[at] = change;
    else files.push(change);
  }
  // evidence: .chant/trust.json with the ref gate's rule, the runner identity and the local checks, and the pre-push hook (./trust.ts).
  if (evidence) {
    const declNow = hooked ?? declSoFar;
    let hooks: string[] = [];
    try {
      hooks = declNow ? checkHooksLib.checkHooksOf(JSON.parse(declNow.replace(/^\s*\/\/.*$/gm, "")), null).map(checkHooksLib.checkHookName) : [];
    } catch {
      notes.push(`evidence: ${basename(declFile)} did not read, so no check hook is named under local.checks`);
    }
    try {
      const trust = trustPlan(repo, { forge: forgeChoice.value, evidence, local: settings.evidence?.local === true, hooks, ...(settings.url ? { server: settings.url } : {}) });
      files.push(...trust.files);
      notes.push(...trust.notes);
    } catch (e) {
      notes.push(`evidence: init wrote no ${TRUST_FILE}: ${(e as Error).message}`);
    }
  }
  if (!preCommitOn && existsSync(join(repo, PRE_COMMIT_CONFIG))) {
    notes.push(`tip: ${PRE_COMMIT_CONFIG} is here; set check.pre_commit: true in terragucci.yml and tf-check runs its hooks over each change, with PCT_TFPATH set to ${binary.value} and terraform_fmt skipped (the job's image needs pre-commit and the tools the file names)`);
  }
  // Under sealed, the first signers line can come from the person's own git signing key.
  if (approval.value === "sealed") {
    const signersPath = join(repo, SIGNERS_PATH);
    if (existsSync(signersPath)) {
      if (options.signer) notes.push(`${SIGNERS_PATH} exists and init does not edit it; add ${options.signer} to it by hand`);
    } else if (options.signer) {
      files.push(planFile(signersPath, signerLine(repo, options.signer)));
      notes.push(`${SIGNERS_PATH} lists ${options.signer}; merge it in a reviewed pull request before the first wave waits`);
    } else {
      notes.push(`approval: sealed counts only approvals sealed by a key ${SIGNERS_PATH} lists, and there is none yet; terragucci init --signer <your principal> writes it from git config user.signingkey`);
    }
  }

  // A control repo's project reads policy and reports from its own terragucci.yml, so the control repo's keys are written there.
  if (options.settings) {
    const projectFile = await projectConfigFile(repo, options.settings);
    if (projectFile) files.push(projectFile);
  }

  // A command-line choice is saved when detection would not reach it on its own,
  // so the next run, and the next person, gets the same pipeline.
  if (!options.settings) {
    // A key the config sets decides; say so when a flag disagrees, rather than ignore it.
    if (options.forge && settings.forge && options.forge !== settings.forge) notes.push(`--forge ${options.forge} is ignored: ${relative(repo, configPath ?? "terragucci.yml")} sets forge: ${settings.forge}`);
    if (options.binary && settings.binary && options.binary !== settings.binary) notes.push(`--binary ${options.binary} is ignored: ${relative(repo, configPath ?? "terragucci.yml")} sets binary: ${settings.binary}`);
    if (options.approval && configured && options.approval !== configured) notes.push(`--approval ${options.approval} is ignored: ${relative(repo, configPath ?? "terragucci.yml")} sets approval: ${configured}`);
  }
  let configNote = configPath ? `using ${relative(repo, configPath)}` : "no terragucci.yml needed (defaults fit)";
  if (!options.settings) {
    const save: ProjectSettings = {};
    if (options.forge && !settings.forge && options.forge !== detectedForge?.value) save.forge = options.forge;
    if (options.binary && !settings.binary && options.binary !== detectedBinary.value) save.binary = options.binary;
    if (options.approval && !configured && options.approval !== detectedApproval) save.approval = options.approval;
    if (Object.keys(save).length && configPath) {
      throw new ConfigError(`${relative(repo, configPath)} exists and init does not edit it; add ${Object.entries(save).map(([k, v]) => `${k}: ${v}`).join(", ")} to it`);
    }
    // --gate is written even when it names the default, so the config says what the pipeline does.
    const gate = options.gate && options.gate !== configGate ? options.gate : undefined;
    if (gate && configPath) {
      files.push(planFile(configPath, withGate(repo, configPath, gate)));
      configNote = `${relative(repo, configPath)} records gate: ${gate}`;
    } else if (Object.keys(save).length || gate) {
      const path = join(repo, "terragucci.yml");
      const detected = Object.keys(save);
      files.push(planFile(path, `${emitYAML({ ...save, ...(gate ? { gate } : {}) }, 0).trim()}\n`));
      configNote = detected.length
        ? `terragucci.yml records ${detected.join(" and ")}, which detection cannot find${gate ? `, and gate: ${gate}` : ""}`
        : `terragucci.yml records gate: ${gate}`;
    }
  }

  if (forgeChoice.value === "gitlab") {
    // chant's plan-note job posts every open merge request's plan note and terragucci/plan from the default branch (./product-plan.ts).
    notes.push(`plan notes: add a pipeline schedule on the default branch with the cron ${PLAN_NOTES_CRON} and the variables ${PLAN_NOTES_VAR} set to 1 and TERRAGUCCI_SCHEDULE set to ${PLAN_NOTES_SCHEDULE} under CI/CD > Schedules, and give ${settings.token_env ?? "GITLAB_TOKEN"} the api scope: its plan-note job posts each open merge request's plan note and terragucci/plan once the merge request's plan job ends`);
  }
  if (settings.drift && forgeChoice.value === "gitlab") {
    notes.push(`drift is set: add a pipeline schedule with the cron ${settings.drift} under CI/CD > Schedules, and give ${settings.token_env ?? "GITLAB_TOKEN"} the api scope so the drift issue can be kept`);
  }
  if (applyRuntime && applyWhen === "release" && settings.recheck && forgeChoice.value === "gitlab") {
    notes.push(`recheck is set: add a pipeline schedule with the cron ${settings.recheck.schedule} and the variable TERRAGUCCI_SCHEDULE set to ${RECHECK_SCHEDULE} under CI/CD > Schedules, so the recheck jobs promote a release once its soak ends`);
  }
  if (rollouts && forgeChoice.value === "gitlab") {
    notes.push(`rollouts is set: add a pipeline schedule with the cron ${rollouts} and the variable TERRAGUCCI_SCHEDULE set to rollouts under CI/CD > Schedules, and give ${rolloutToken ?? "GITLAB_TOKEN"} the api and write_repository scopes so the rollout job can push a wave's branch and open its merge request`);
  }
  if (control) {
    notes.push(`control is set: give this repo a ${control.tokenEnv} secret, a token that may dispatch to ${control.repo} and do nothing else; its apply on the default branch then runs ${control.member}'s dependents there with the Op ${control.op}`);
  }
  const elsewhere = rollouts ? rolloutsRepositories(settings.rollouts) : [];
  if (elsewhere.length > 0) {
    notes.push(`rollouts.repositories is set: ${rolloutToken ? `give ${rolloutToken}` : forgeChoice.value === "gitlab" ? "give GITLAB_TOKEN" : "the job's own token reaches this repository alone, so set rollouts.token_env to a secret holding one that has"} the right to push a branch and open pull requests in ${elsewhere.map((r) => r.path).join(", ")}`);
  }
  if (settings.rollouts && !rollouts) notes.push("rollouts is set and respond.rollout is off, so no rollout job is written");
  if (settings.respond?.commit) {
    notes.push(`respond.commit is set: give this repo a ${COMMIT_TOKEN} secret, ${forgeChoice.value === "gitlab"
      ? "a protected, masked CI/CD variable limited to the environment terragucci-commit-push, holding a project access token with write_repository and api"
      : forgeChoice.value === "forgejo" ? "a token that may push to a branch and comment in this repo" : "a fine-grained token or app token with Contents and Pull requests write on this repo alone"}; the commit /terragucci fmt pushes with it starts the new head's checks and plan`);
    if (forgeChoice.value === "gitlab") {
      // chant's starter reads the project token, and refuses the job token: that starts no merge request pipeline.
      notes.push(`respond.commit is set: the command runs as the manual job terragucci-commit-run in the merge request's own pipeline, which terragucci-commit starts with ${settings.token_env ?? "GITLAB_TOKEN"}; give that token the api scope and a user who may start a merge request pipeline and play its jobs${settings.gitlab?.token === "protected" || settings.ephemeral ? "" : "; with gitlab: { token: protected } no merge request pipeline holds it"}; a branch opened before this pipeline was written needs a rebase first`);
    }
  }
  if (settings.templates && forgeChoice.value === "gitlab") notes.push(`templates is set: a pipeline of the default branch started with CHANT_REQUEST_TEMPLATE and CHANT_REQUEST_NAME runs the request job; give ${deliverySettings(settings, "templates").token_env ?? "GITLAB_TOKEN"} the api and write_repository scopes so it can push the app's branch and open its merge request`);
  if (settings.comments && forgeChoice.value === "gitlab") {
    notes.push(`comments is set: add a pipeline schedule with the cron ${settings.comments} and the variable TERRAGUCCI_SCHEDULE set to comments under CI/CD > Schedules, and give ${settings.token_env ?? "GITLAB_TOKEN"} the api scope and the Developer role so the comments job can answer notes and start pipelines`);
  }
  if (settings.apply?.resume && forgeChoice.value === "gitlab") {
    notes.push(`apply.resume is set: add a pipeline schedule with the cron ${resumeCron(settings.apply.resume)} and the variable TERRAGUCCI_SCHEDULE set to resume under CI/CD > Schedules, so the resume job applies a wave once its approval is recorded`);
  }
  if (settings.ephemeral && forgeChoice.value === "gitlab") {
    notes.push(`ephemeral is set: add a pipeline schedule with the cron ${resumeCron(settings.ephemeral.sweep ?? EPHEMERAL_SWEEP)} and the variable TERRAGUCCI_SCHEDULE set to ephemeral under CI/CD > Schedules, so the sweep destroys each copy whose TTL passed or whose merge request closed`);
  }
  if (settings.gitlab?.token === "protected" && forgeChoice.value === "gitlab") {
    // A pipeline is built from its branch's own files, so any variable that is not protected reaches a merge request's code.
    const token = settings.token_env ?? "GITLAB_TOKEN";
    notes.push(`gitlab.token is protected: under Settings > CI/CD > Variables, edit ${token} and tick Protect variable and Mask variable, and keep the default branch protected; merge request and branch pipelines then never see the token, and no fmt job commits formatting`);
  }
  if (settings.waves?.canary?.length && terramate) {
    notes.push("waves.canary is set; the canary stacks' layers apply first, then the layers of the rest, each wave behind its gate");
  }
  if (settings.waves?.canary?.length && atmos) {
    notes.push("waves.canary is set; the canary instances' layers apply first, then the layers of the rest, each wave behind its gate");
  }
  if (settings.waves?.canary?.length && terragrunt) {
    notes.push("waves.canary is set; the canary units' layers apply first, then the layers of the rest, each wave behind its gate");
  }

  // Last in the list, after every file the pipeline needs.
  const components = componentsDecl({
    waves: tgMode || atmos || terramate ? layers : applyWaves(layers, settings.waves?.canary),
    order: found.order,
    ...(atmos ? { dirOf: (r: string) => shape.sourceOf(r) } : {}),
    pipeline: { path: pipeline.path, forge: forgeChoice.value, applyJobs: pipeline.applyJobs },
  });
  files.push(planFile(componentsPath, componentsJson(components)));

  if (moved.lines.length > 0) options.announce?.(moved.lines, files);
  if (!options.dryRun) writePlannedFiles(files);
  return { roots, rootReasons, layers, ...(terragrunt ? { terragrunt } : {}), ...(atmos ? { atmos } : {}), ...(terramate ? { terramate } : {}), binary, image: imageName(settings.image) ?? imageReference(ref), version, pins, rangeConflicts: conflicts, forge: forgeChoice, records, files, notes, moved: moved.lines.filter((l) => l !== moved.trust), ...(moved.trust !== undefined ? { trust: moved.trust } : {}), ...(moved.delivery ? { delivery: moved.delivery } : {}), configNote };
}

/**
 * Each live root's record store and estate: what `choudoufu live-check -json`
 * resolves, else the live block's own text, and chant's bucket check on the
 * store (./live-setup.ts). A Terragrunt unit holds no .tf files until
 * Terragrunt writes its working directory, so it is not among the live roots
 * here; choudoufu prints its store at each of the unit's runs.
 */
async function liveRecords(repo: string, roots: string[], options: InitOptions): Promise<LiveRecords[]> {
  const env = options.env ?? process.env;
  const out: LiveRecords[] = [];
  for (const root of roots) {
    const dir = rootPath(repo, root);
    const setup = await readLiveSetup(dir, { ...(options.liveExec ? { exec: options.liveExec } : {}) });
    if (!setup) {
      const estate = estateOf(dir).estate;
      const store = estate ? writtenRecordStore(dir, estate) : undefined;
      const where = !store ? "no record store read" : store.kind === "s3" ? `records in s3 bucket "${store.bucket}" under ${store.prefix}` : store.kind === "local" ? `records in the local directory ${relative(dir, store.dir) || "."} under ${store.prefix}` : `records in a ${store.name} store`;
      out.push({ root, from: "live block", line: `${root}: ${where} (from its live block: choudoufu live-check printed no resolved store, from an older release or a root it could not read); ${estate ? `estate "${estate}"` : "no estate named"}`, bucket: [] });
      continue;
    }
    const bucket = options.bucketCheck === false || !setup.store ? [] : bucketLines(root, await checkStoreBucket(dir, setup.store, env));
    out.push({ root, from: "choudoufu", line: setupLine(root, setup), bucket });
  }
  return out;
}

/**
 * The config file's text with its top-level `gate` set to `gate`: the line
 * replaced when there is one, added at the end when not, the rest kept as it
 * is. A terragucci.ts is code, so init names the change instead.
 */
function withGate(repo: string, path: string, gate: Gate): string {
  const name = relative(repo, path);
  if (path.endsWith(".ts")) throw new ConfigError(`${name} is code and init does not edit it; set gate: "${gate}" in it`);
  const text = readFileSync(path, "utf-8");
  if (path.endsWith(".json")) return `${JSON.stringify({ ...(JSON.parse(text) as Record<string, unknown>), gate }, null, 2)}\n`;
  const line = /^gate[ \t]*:.*$/m;
  const out = line.test(text) ? text.replace(line, `gate: ${gate}`) : `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}gate: ${gate}\n`;
  // A gate in a form the line edit cannot reach, such as a flow-style map, is left to the person.
  let doc: unknown;
  try {
    doc = parseYAMLDocument(out);
  } catch {
    doc = undefined;
  }
  if (doc === null || typeof doc !== "object" || normalizeGate((doc as Record<string, unknown>).gate) !== gate) {
    throw new ConfigError(`init cannot set the gate in ${name}; set gate: ${gate} in it`);
  }
  return out;
}

/** The first line of the terragucci.yml a control repo writes into a project, so a later run knows it may rewrite it. */
export const PROJECT_CONFIG_HEADER = "# terragucci control reconcile writes this file from the control repo's terragucci.yml; edit that file, not this one.";
/** The first line an earlier release wrote. */
const EARLIER_PROJECT_CONFIG_HEADER = "# terragucci reconcile writes this file from the control repo's terragucci.yml; edit that file, not this one.";

/** Two values as data, keys in any order. */
function sameData(a: unknown, b: unknown): boolean {
  const sorted = (v: unknown): unknown =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(sorted(a ?? null)) === JSON.stringify(sorted(b ?? null));
}

/** A key's value as a project's jobs see it: absent when it is the built-in one, which they fall back to. */
function carriedValue(settings: ResolvedSettings, k: (typeof PROJECT_FILE_KEYS)[number]): unknown {
  const v = settings[k];
  return v === undefined || sameData(v, (BUILT_IN as ProjectSettings)[k]) ? undefined : v;
}

/**
 * The project's terragucci.yml, for a control repo's project. The project's
 * jobs read the keys PROJECT_FILE_KEYS names from the project's own config
 * (`policy` and `approval` at the base), and no pipeline flag carries them, so
 * the control repo's values are written there, and rewritten while the file is
 * the one terragucci wrote. A config of the project's own must already carry
 * the same values; otherwise the project fails with what to change.
 */
async function projectConfigFile(repo: string, settings: ResolvedSettings): Promise<PlannedFile | undefined> {
  const found = findConfig(repo);
  const path = join(repo, "terragucci.yml");
  const ours = found === path && [PROJECT_CONFIG_HEADER, EARLIER_PROJECT_CONFIG_HEADER].some((h) => readFileSync(path, "utf-8").startsWith(h));
  const keys = PROJECT_FILE_KEYS.filter((k) => carriedValue(settings, k) !== undefined);
  if (found && !ours) {
    const own = resolveRepo(await loadConfig(found));
    const differ = PROJECT_FILE_KEYS.filter((k) => !sameData(carriedValue(own, k), carriedValue(settings, k)));
    if (differ.length === 0) return undefined;
    const fix = differ
      .map((k) => (carriedValue(settings, k) !== undefined ? `set its ${k} key to the control repo's (${JSON.stringify(settings[k])})` : `remove its ${k} key`))
      .join(" and ");
    throw new ConfigError(`${relative(repo, found)} exists and terragucci did not write it, and the jobs read ${differ.join(" and ")} from it; ${fix}, or remove the file so the control repo writes it`);
  }
  if (keys.length === 0 && !ours) return undefined;
  const body = keys.length ? emitYAML(Object.fromEntries(keys.map((k) => [k, settings[k]])), 0).trim() : "{}";
  return planFile(path, `${PROJECT_CONFIG_HEADER}\n${body}\n`);
}

/** The chant release that reads `identity`. */
const IDENTITY_READER = "0.102.0";

/**
 * chant.workspace.json under `approval: sealed` (`seal`): each wave gate under
 * `identity.gates`, so chant and the apply job count only an approval sealed
 * by a key the signers file at base lists. An existing declaration keeps
 * everything it has; init only adds the gates it lacks. Under `approval:
 * ledger` set in the config or by --approval (`unseal`), init drops the wave
 * gates an earlier init listed, since chant approve refuses an unsigned
 * approval of a listed gate; with no key and no gates (`leave`) it writes no
 * declaration at all. Undefined: nothing to write.
 */
function declaration(repo: string, waves: number, want: "seal" | "unseal" | "leave", name?: string): PlannedFile | undefined {
  const path = join(repo, "chant.workspace.json");
  let decl: Record<string, unknown>;
  const before = existsSync(path) ? readFileSync(path, "utf-8") : undefined;
  if (want !== "seal") {
    if (want === "leave" || before === undefined) return undefined;
    try {
      decl = JSON.parse(before);
    } catch {
      throw new ConfigError("chant.workspace.json is not valid JSON, so init cannot drop the tf-apply gates from it");
    }
    const identity = decl.identity as { gates?: Record<string, unknown> } | undefined;
    const waveGates = Object.keys(identity?.gates ?? {}).filter((g) => /^wave-\d+$/.test(g));
    if (waveGates.length === 0) return planFile(path, before);
    for (const g of waveGates) delete identity!.gates![g];
    if (Object.keys(identity!.gates!).length === 0) delete identity!.gates;
    if (Object.keys(identity!).length === 0) delete decl.identity;
    return planFile(path, `${JSON.stringify(decl, null, 2)}\n`);
  }
  if (before !== undefined) {
    try {
      decl = JSON.parse(before);
    } catch {
      throw new ConfigError("chant.workspace.json is not valid JSON, so init cannot add the tf-apply gates to it");
    }
  } else {
    decl = { name: workspaceName(repo, name), schema: 1, minReader: IDENTITY_READER, members: [] };
  }
  let changed = before === undefined;
  const [major = 0, minor = 0] = String(decl.minReader).split(".").map(Number);
  if (typeof decl.minReader !== "string" || (major === 0 && minor < 102)) {
    decl.minReader = IDENTITY_READER;
    changed = true;
  }
  const identity = (decl.identity ??= {}) as { gates?: Record<string, unknown> };
  const gates = (identity.gates ??= {});
  for (let k = 1; k <= waves; k++) {
    if (gates[waveGate(k)] !== undefined) continue;
    gates[waveGate(k)] = {};
    changed = true;
  }
  // A declaration that already lists every gate is left as it is written.
  return planFile(path, changed ? `${JSON.stringify(decl, null, 2)}\n` : before!);
}

/**
 * The signers line for `principal` from git's `user.signingkey`: an ssh public
 * key, a `key::` literal, or the path of a key whose `.pub` sits beside it.
 */
export function signerLine(repo: string, principal: string): string {
  if (!/^[^\s,"*?!]+$/.test(principal)) throw new ConfigError(`--signer ${JSON.stringify(principal)} is not a principal; use a name with no spaces, commas, quotes or patterns, such as github:alice`);
  let key = "";
  try {
    key = execFileSync("git", ["-C", repo, "config", "user.signingkey"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    /* unset */
  }
  if (!key) throw new ConfigError("--signer reads git config user.signingkey, which is not set; set it to your ssh key (git config --global user.signingkey ~/.ssh/id_ed25519.pub)");
  let pub = key.replace(/^key::/, "");
  if (!/^(ssh-|sk-|ecdsa-)/.test(pub)) {
    const path = pub.replace(/^~(?=\/)/, process.env.HOME ?? "~");
    const file = path.endsWith(".pub") ? path : `${path}.pub`;
    if (!existsSync(file)) throw new ConfigError(`--signer found user.signingkey ${key}, and no public key at ${file}`);
    pub = readFileSync(file, "utf-8").trim();
  }
  const [type, blob] = pub.split(/\s+/);
  if (!type || !blob || !/^(ssh-(ed25519|rsa)|sk-ssh-ed25519@openssh\.com)$/.test(type)) throw new ConfigError(`--signer needs an ed25519 or RSA ssh key; user.signingkey gives ${type ?? "nothing"}`);
  return `${principal} ${type} ${blob}\n`;
}

/** A declaration name: lowercase letters, digits and hyphens, at most 40. */
export function workspaceName(repo: string, name?: string): string {
  let raw = name;
  if (!raw) {
    try {
      raw = execFileSync("git", ["-C", repo, "remote", "get-url", "origin"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim().replace(/\.git$/, "").split(/[/:]/).pop();
    } catch {
      /* no git, or no origin */
    }
  }
  const clean = (raw || basename(repo)).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");
  return clean || "infra";
}

/** What `init` prints. */
export function describeInit(repo: string, r: InitResult, dryRun = false): string {
  const verb = (s: PlannedFile["status"]): string =>
    s === "unchanged" ? "unchanged" : dryRun ? (s === "created" ? "would write" : s === "removed" ? "would remove" : "would update") : s === "created" ? "wrote" : s === "removed" ? "removed" : "updated";
  const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? "" : "s"}`;
  const tg = r.terragrunt;
  const lines = [
    r.terramate
      ? `found Terramate (${r.terramate.reason}): ${plural(r.roots.length, "stack")} in ${plural(r.layers.length, "wave")} from terramate list and the stacks' order, ` +
        `terramate ${r.terramate.version}, ${r.binary.value} ${r.version.value} (${r.binary.reason}), forge ${r.forge.value} (${r.forge.reason})`
      : r.atmos
      ? `found Atmos (${r.atmos.reason}): ${plural(r.roots.length, "instance")} in ${plural(r.layers.length, "wave")} from atmos describe stacks, ` +
        `atmos ${r.atmos.version} calling ${r.binary.value} ${r.version.value} (${r.binary.reason}), forge ${r.forge.value} (${r.forge.reason})`
      : tg
      ? `found Terragrunt (${tg.reason}): ${plural(r.roots.length, "unit")} in ${plural(r.layers.length, "wave")} from ${tg.source}, ` +
        `terragrunt ${tg.version.value} (${tg.version.reason}) calling ${r.binary.value} ${r.version.value} (${r.binary.reason}), ` +
        `parallelism ${tg.parallelism.value} (${tg.parallelism.reason}), forge ${r.forge.value} (${r.forge.reason})`
      : `found ${plural(r.roots.length, "root")} in ${plural(r.layers.length, "layer")}, ` +
        `${r.binary.value} ${r.version.value} (${r.binary.reason}), forge ${r.forge.value} (${r.forge.reason})`,
    ...(r.pins.length > 0 ? [`${plural(r.pins.length, "root")} ${r.pins.length === 1 ? "pins its" : "pin their"} own version: ${r.pins.map((p) => `${p.root} ${p.tool ?? r.binary.value} ${p.version} (${p.source})`).join(", ")}`] : []),
    ...r.records.flatMap((x) => [`records: ${x.line}`, ...x.bucket.map((b) => `bucket: ${b}`)]),
    ...r.files.map((f) => `${verb(f.status)} ${relative(repo, f.path)}`),
    r.configNote,
    ...r.notes.map((n) => `note: ${n}`),
  ];
  return lines.join("\n");
}

/** What `terragucci ci` prints: each file it wrote or removed, and init's notes. */
export function describeCiFiles(repo: string, r: InitResult): string[] {
  const changed = r.files.filter((f) => f.status !== "unchanged").map((f) => `${f.status === "removed" ? "removed" : "wrote"} ${relative(repo, f.path)}`);
  return [...(changed.length > 0 ? changed : ["the CI files are already what terragucci.yml writes"]), ...r.notes.map((n) => `note: ${n}`)];
}

/** The `--json` form of an init result: paths relative to the repo, file content in full. */
export function initJson(repo: string, r: InitResult, dryRun: boolean): Record<string, unknown> {
  return {
    dryRun,
    roots: r.rootReasons.map(({ root, reason }) => ({ path: root, reason })),
    layers: r.layers,
    ...(r.terragrunt ? { terragrunt: r.terragrunt } : {}),
    ...(r.atmos ? { atmos: r.atmos } : {}),
    ...(r.terramate ? { terramate: r.terramate } : {}),
    binary: r.binary,
    version: r.version,
    ...(r.pins.length > 0 ? { pins: r.pins } : {}),
    ...(r.rangeConflicts.length > 0 ? { rangeConflicts: r.rangeConflicts } : {}),
    forge: r.forge,
    ...(r.records.length > 0 ? { records: r.records } : {}),
    image: r.image,
    files: r.files.map((f) => ({ path: relative(repo, f.path), status: f.status, content: f.content })),
    notes: r.notes,
    ...(r.moved.length > 0 ? { movedDefaults: r.moved } : {}),
    ...(r.trust !== undefined ? { applyTrust: r.trust } : {}),
    ...(r.delivery ? { delivery: { from: r.delivery.from, to: r.delivery.to, keep: r.delivery.keep } } : {}),
    configNote: r.configNote,
  };
}
