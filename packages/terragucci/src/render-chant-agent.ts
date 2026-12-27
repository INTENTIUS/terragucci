/**
 * `agent.comment` on chant's agent job (chant#4616, #4619, terragucci#1282
 * part i). The comment agent's jobs are chant's: `productPipelineJobs(..., { agent })` gives the agent's Op spec,
 * which is written to `.chant/ops/terragucci-agent.spec.json`, and the forge
 * lexicon's Op generator writes its workflow in terragucci's words. Its
 * commands run as `npx --no-install terragucci agent prepare|run|land`,
 * which terragucci hands to chant (./cli.ts).
 *
 *   GitHub, Forgejo  .github/workflows/terragucci-agent.yml (or .forgejo/),
 *                    on issue_comment, beside the pipeline
 *   GitLab           .gitlab/terragucci-agent.yml, which the pipeline's file
 *                    includes. The comments schedule's job starts it on the
 *                    default branch with CHANT_AGENT_PR, CHANT_AGENT_NOTE and
 *                    CHANT_AGENT_ASK (`terragucci comment --agent chant`).
 *
 * The keys map onto chant's: `key_secret` is keyEnv, `max_turns` maxTurns,
 * `timeout` timeout, `agent.token_env` tokenEnv. `max_cost_usd` is chant's
 * maxCostUsd, the most a day's runs may cost, and the default command still
 * passes Claude Code `--max-budget-usd` with the same figure, so one run is
 * held to it as before. A command of the repo's own gets no budget flag.
 */
import type { CiProductWordsInput, ComponentPipelineOptions, ProductAgentOptions, ScheduledOpSpec } from "@intentius/chant/product/api";
import { productPipelineJobs, setActiveProductWords } from "@intentius/chant/ci-product";
import { generateForgejoOpPipeline } from "@intentius/chant-lexicon-forgejo/components/generate-op-pipeline";
import { generateGithubOpPipeline } from "@intentius/chant-lexicon-github/components/generate-op-pipeline";
import { generateGitlabOpPipeline } from "@intentius/chant-lexicon-gitlab/components/generate-op-pipeline";
import { AGENT_COMMAND, CLAUDE_CODE_VERSION, type AgentCommentInput } from "./agent-comment";
import { TERRAGUCCI_WORDS } from "./ci-words";
import { CONFIG_NAMES, type ForgeName } from "./config";

/** The agent's Op name: its workflow, its jobs, and its runs on the ledger. */
export const CHANT_AGENT_OP = "terragucci-agent";

/** Where the agent's Op spec is written, for `chant run --generate <forge> --spec`. */
export const CHANT_AGENT_SPEC_FILE = ".chant/ops/terragucci-agent.spec.json";

/** The agent's workflow file per forge. */
export const CHANT_AGENT_PATHS: Record<ForgeName, string> = {
  github: ".github/workflows/terragucci-agent.yml",
  forgejo: ".forgejo/workflows/terragucci-agent.yml",
  gitlab: ".gitlab/terragucci-agent.yml",
};

/** The stage the GitLab agent jobs share: the comments job's, which terragucci's stages list already. */
const COMMENTS_STAGE = "comments";

/**
 * The default command on chant's job: terragucci's (./agent-comment.ts
 * AGENT_COMMAND), with chant's turn variable, and the money limit as a
 * literal `--max-budget-usd`, since chant hands the model's step the key and
 * the turn limit alone.
 */
export function chantAgentCommand(maxCostUsd?: number): string {
  return [
    `npx -y @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} -p`,
    "--output-format json",
    '--max-turns "$CHANT_AGENT_MAX_TURNS"',
    ...(maxCostUsd !== undefined ? [`--max-budget-usd ${String(maxCostUsd)}`] : []),
    "--permission-prompts none",
    "--setting-sources user",
    "--strict-mcp-config",
    "--no-session-persistence",
    '--tools "Read,Edit,Write,Glob,Grep,Bash"',
    '--allowedTools "Read" "Edit" "Write" "Glob" "Grep" "Bash(terragucci config check)" "Bash(terragucci init --dry-run)"',
    '--disallowedTools "WebFetch" "WebSearch" "mcp__*" "Edit(.git/**)" "Write(.git/**)"',
  ].join(" ");
}

/** Paths the agent may not change beside chant's own: terragucci's config, its components file and the policy directory. */
export function chantAgentGuarded(policyDir: string): string[] {
  return [...CONFIG_NAMES, "terragucci.components.json", `${policyDir.replace(/^\.\//, "").replace(/\/+$/, "")}/`];
}

/** chant's agent settings from `agent.comment` (chant `ProductAgentOptions`). terragucci's default command becomes {@link chantAgentCommand}. */
export function chantAgentOptions(agent: AgentCommentInput, allow?: { allow: Record<string, string[]>; tokenSecret?: string }): ProductAgentOptions & { name: string } {
  // chant's agent checks the list for `agent`, else `default`, in its prepare step; the token is the secret a team is read with.
  const limited = allow && (allow.allow.agent !== undefined || allow.allow.default !== undefined);
  return {
    name: CHANT_AGENT_OP,
    command: agent.command === AGENT_COMMAND ? chantAgentCommand(agent.maxCostUsd) : agent.command,
    keyEnv: agent.keySecret,
    timeout: agent.timeout,
    maxTurns: agent.maxTurns,
    ...(agent.maxCostUsd !== undefined ? { maxCostUsd: agent.maxCostUsd } : {}),
    tokenEnv: agent.tokenSecret,
    guarded: chantAgentGuarded(agent.policyDir),
    ...(limited ? { commentAllow: { ...(allow.allow.agent ? { agent: allow.allow.agent } : {}), ...(allow.allow.default ? { default: allow.allow.default } : {}) }, ...(allow.tokenSecret ? { commentAllowTokenEnv: allow.tokenSecret } : {}) } : {}),
  };
}

/** terragucci's words with the commands this spec has jobs for, the plan, which every pipeline has, and the agent, and the aliases of those alone (chant refuses an alias of a command no word names). */
export function agentWords(): CiProductWordsInput {
  const keep = (c: string): boolean => c === "plan" || c === "agent";
  const commands = Object.fromEntries(Object.entries(TERRAGUCCI_WORDS.commands).filter(([, c]) => keep(c)));
  return { ...TERRAGUCCI_WORDS, commands, aliases: TERRAGUCCI_WORDS.aliases.filter((a) => keep(a.command)) };
}

const GENERATE = { github: generateGithubOpPipeline, gitlab: generateGitlabOpPipeline, forgejo: generateForgejoOpPipeline };

/**
 * The workflow the forge lexicon's Op generator writes for one spec. The generator reads the active words for the bin and
 * the product's name, so `words` are active while it runs and what was active before is put back.
 */
export function opWorkflow(forge: ForgeName, words: CiProductWordsInput, spec: ScheduledOpSpec, options: ComponentPipelineOptions): string | undefined {
  const was = setActiveProductWords(words);
  try {
    return GENERATE[forge]([spec], options).files[0]?.yaml;
  } finally {
    setActiveProductWords(was);
  }
}

/** What {@link chantAgentFiles} writes: the spec, the agent's workflow, and the comment it answers. */
export interface ChantAgentFiles {
  comment: string;
  files: { path: string; content: string }[];
}

/**
 * The agent's files on chant's job, or undefined when chant writes none. `image` is the pipeline's, which carries terragucci; `marker` is
 * the first line every file terragucci writes starts with. On GitLab the agent job reads the note that asked with the project's
 * token: `tokenEnv` names its variable when that is not GITLAB_TOKEN, which chant reads by itself. chant drops it before the model runs,
 * with every key of `modelKeys` but the agent's own.
 */
export function chantAgentFiles(forge: ForgeName, image: string, agent: AgentCommentInput, marker: string, allow?: { allow: Record<string, string[]>; tokenSecret?: string }, tokenEnv?: string, o: { modelKeys?: readonly string[] } = {}): ChantAgentFiles | undefined {
  const words = agentWords();
  const jobs = productPipelineJobs(forge, "default", { words, agent: chantAgentOptions(agent, allow) });
  if (!jobs.agent) return undefined;
  const spec = jobs.agent.spec;
  const noteToken = tokenEnv && tokenEnv !== "GITLAB_TOKEN" ? { beforeScript: [`export CHANT_GITLAB_TOKEN="$${tokenEnv}"`] } : {};
  const options = { image, ...(forge === "gitlab" ? { opsStage: COMMENTS_STAGE, opsFileName: "terragucci-agent.yml", ...noteToken, ...(o.modelKeys?.length ? { modelKeys: o.modelKeys } : {}) } : {}) };
  const specText = JSON.stringify({ ops: [spec], options }, null, 2) + "\n";
  const yaml = opWorkflow(forge, words, spec, options);
  if (!yaml) return undefined;
  const header = `${marker} The agent's jobs are chant's (chant#4616), from ${CHANT_AGENT_SPEC_FILE}: edit terragucci.yml's agent.comment and run terragucci init.\n`;
  return {
    comment: jobs.agent.comment,
    files: [
      { path: CHANT_AGENT_SPEC_FILE, content: specText },
      { path: CHANT_AGENT_PATHS[forge], content: header + yaml },
    ],
  };
}
