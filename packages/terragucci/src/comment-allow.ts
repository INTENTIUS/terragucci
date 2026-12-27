/**
 * `comment_allow`: who may run each comment command, beyond write access.
 *
 * Every comment command already needs write access to the repository. A
 * `comment_allow` entry narrows one command (or `default`, every command it
 * does not name) to a list of people and teams:
 *
 *     comment_allow:
 *       apply: ["team:acme/release", alice]
 *       unlock: ["team:acme/platform"]
 *       default: ["team:acme/engineering"]
 *
 * An entry is a login, or `team:<where>`: on GitHub and Forgejo
 * `team:<org>/<team>`, on GitLab `team:<group path>` (the group's members,
 * inherited ones included). A command no entry and no `default` names keeps
 * the write-access rule alone.
 *
 * The list is read from terragucci.yml in the job's checkout, which for every
 * job that reads comments is the default branch, so a pull request cannot add
 * its author. Team membership is read from the forge with the job's token;
 * the reads go through `TeamReads`, which a caller can replace, so a test
 * touches no network. When the forge cannot answer (a token without the
 * permission to read a team, a team that does not exist) nothing runs and
 * the reply says what to fix.
 *
 * The decision, and the team reads on GitHub and Forgejo, are chant's
 * (`decideCommentAllow`, `ForgeReads.teamMember`). terragucci adds what
 * chant's jobs do not answer: the `action` and `skip-soak` commands, a
 * GitLab group's members, and its own words in the reply.
 */
import { COMMENT_ALLOW_COMMANDS as CHANT_COMMANDS, COMMENT_ALLOW_FLOOR, decideCommentAllow, TeamReadError } from "@intentius/chant/ci-product";
import { forgejoReads, githubReads } from "@intentius/chant/pr-forge-reads";
import { dependencies } from "../package.json";
import { COMMIT_WORD } from "./ci-words";
import type { ForgeName } from "./config";
import type { Fetch } from "./forge";

export { TeamReadError };

/** The first chant release whose comment jobs limit `plan`, `apply`, `lock`, `unlock` and `agent` to `commentAllow`. */
export const COMMENT_ALLOW_CHANT_FLOOR: string = COMMENT_ALLOW_FLOOR;

/** The chant release this terragucci is built on: the dependency in package.json. */
export const CHANT_PIN: string = dependencies["@intentius/chant"];

/** Whether chant release `have` is `floor` or newer. A version that does not read as `a.b.c` is older than any floor. */
export function chantAtLeast(have: string, floor: string): boolean {
  const parts = (v: string): number[] | undefined => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim().replace(/^[\^~=]+/, ""));
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
  };
  const a = parts(have);
  const b = parts(floor);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return true;
}

/** Whether chant `pin` carries `commentAllow` in the jobs it writes for GitHub and Forgejo. */
export function chantCarriesCommentAllow(pin: string = CHANT_PIN): boolean {
  return chantAtLeast(pin, COMMENT_ALLOW_CHANT_FLOOR);
}

/** The commands `comment_allow` names, besides `default`. `skip-soak` is the rollouts' comment. */
export const COMMENT_ALLOW_COMMANDS = [...CHANT_COMMANDS, "action", "skip-soak"] as const;
export type AllowCommand = (typeof COMMENT_ALLOW_COMMANDS)[number];

/** What `comment_allow` takes: a list of logins and `team:` entries per command, and `default`. */
export type CommentAllow = Partial<Record<AllowCommand | "default", string[]>>;

const LOGIN_ENTRY = /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,99}$/;
const TEAM_ENTRY = /^team:([A-Za-z0-9_][A-Za-z0-9_.-]{0,99}(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99})+)$/;

/** One entry as JSON Schema writes it: a login, or team: and a path. */
export const COMMENT_ALLOW_PATTERN = `^(${LOGIN_ENTRY.source.slice(1, -1)}|team:[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}(/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99})+)$`;

/** Why an entry is not a login or a team, or undefined when it is one. */
export function allowEntryProblem(entry: unknown): string | undefined {
  if (typeof entry !== "string") return "must be a login or team:<org>/<team>";
  if (entry.startsWith("team:")) return TEAM_ENTRY.test(entry) ? undefined : `${JSON.stringify(entry)} is not a team: write team:<org>/<team>, or team:<group path> on GitLab`;
  return LOGIN_ENTRY.test(entry) ? undefined : `${JSON.stringify(entry)} is not a login or a team: write a login, or team:<org>/<team>`;
}

/** The problems with a `comment_allow` value, each naming its path under `where`. */
export function commentAllowProblems(v: unknown, where: string): string[] {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return [`${where} must be a map of command to a list of logins and teams (commands: ${[...COMMENT_ALLOW_COMMANDS, "default"].join(", ")})`];
  const problems: string[] = [];
  for (const [k, list] of Object.entries(v)) {
    if (k !== "default" && !(COMMENT_ALLOW_COMMANDS as readonly string[]).includes(k)) {
      problems.push(`${where}.${k} is not a comment command (commands: ${[...COMMENT_ALLOW_COMMANDS, "default"].join(", ")})`);
      continue;
    }
    if (!Array.isArray(list) || list.length === 0) {
      problems.push(`${where}.${k} must be a list of logins and teams with at least one entry, since an empty list would let nobody run it`);
      continue;
    }
    list.forEach((e, i) => {
      const p = allowEntryProblem(e);
      if (p) problems.push(`${where}.${k}[${i}] ${p}`);
    });
  }
  return problems;
}

/**
 * The commands whose jobs read `comment_allow` on each forge. On GitLab the comments job is terragucci's for every
 * command. On GitHub and Forgejo the action workflow, the rollouts' skip-soak and, with `locks: plan` and
 * `apply.when: merge`, the pr-lock job's `lock` and `unlock` are terragucci's. The re-plan, the apply comment and the
 * agent are chant's jobs: from chant 0.124.98 ({@link COMMENT_ALLOW_CHANT_FLOOR}) they take the list terragucci
 * passes (`commentAllow` in chant's product pipeline), and with `apply.when: pull-request` chant's comment job
 * answers `lock` and `unlock` by the reach line, so those are limited too. With `promotion` chant's comment job answers
 * `reject` there; a GitLab note records none, so a list for it is refused. On an older chant they check write access
 * alone, so a list for them would look like a limit and be none, and `config check` refuses it. `chant` is the
 * release terragucci is built on.
 */
export function commentAllowForgeProblems(allow: CommentAllow, s: { forge?: string; locks?: unknown; promotion?: unknown; apply?: { when?: unknown }; respond?: unknown }, where: string, chant: string = CHANT_PIN): string[] {
  const commitOff = allow.commit !== undefined && (s.respond as { commit?: unknown } | undefined)?.commit !== true ? [`${where}.commit is not read here: it limits \`/terragucci fmt\`, which respond.commit: true turns on`] : [];
  const noReject = allow.reject === undefined ? [] : s.forge === "gitlab" ? ["a merge request note records no rejection; it is answered with the `terragucci reject` line"] : s.promotion === undefined ? ["a comment turns down the release a stage of promotion waits on, and promotion is not set"] : [];
  const reject = noReject.map((why) => `${where}.reject is not read here: ${why}`);
  if (s.forge === "gitlab") return [...reject, ...commitOff];
  const carries = chantCarriesCommentAllow(chant);
  const own = new Set<string>(["action", "skip-soak", ...(commitOff.length > 0 || carries ? ["commit"] : []), ...(reject.length > 0 || carries ? ["reject"] : [])]);
  if (s.locks === "plan" && s.apply?.when !== "pull-request") {
    own.add("lock");
    own.add("unlock");
  }
  if (carries) for (const k of ["plan", "apply", "agent", "default", ...(s.apply?.when === "pull-request" ? ["lock", "unlock"] : [])]) own.add(k);
  const out: string[] = [...reject, ...commitOff];
  for (const k of Object.keys(allow)) {
    if (own.has(k)) continue;
    const older = `chant ${chant} here checks write access alone for it, and chant ${COMMENT_ALLOW_CHANT_FLOOR} and later limit it`;
    out.push(`${where}.${k} is not read here: ${
      k === "lock" || k === "unlock"
        ? carries
          ? `on GitHub and Forgejo \`${k}\` is limited under locks: plan with apply.when: merge, where the pr-lock job answers it, or with apply.when: pull-request, where chant's comment job does`
          : `on GitHub and Forgejo \`${k}\` is limited under locks: plan with apply.when: merge, where the pr-lock job answers it`
        : k === "default"
          ? `default would cover commands that chant's comment jobs answer on GitHub and Forgejo, and ${older}, so name action, skip-soak, lock or unlock instead`
          : `on GitHub and Forgejo chant's comment jobs answer \`${k}\`, and ${older}; on GitLab (forge: gitlab) the comments job limits it`
    }`);
  }
  return out;
}

/**
 * The list chant's jobs take, from a `comment_allow`: the commands they answer, and `default`, which covers them.
 * `lock` and `unlock` go only with `apply.when: pull-request`, where chant's comment job answers them; under
 * `locks: plan` with `apply.when: merge` the pr-lock job is terragucci's and reads them itself. Undefined when the
 * forge is GitLab (the comments job is terragucci's), when chant is older than the floor, or when no entry is left.
 * `tokenSecret` is the secret a team is read with, present only when a team is named.
 */
export function chantCommentAllow(allow: CommentAllow | undefined, s: { forge?: string; apply?: { when?: unknown } }, chant: string = CHANT_PIN): { allow: Record<string, string[]>; tokenSecret?: string } | undefined {
  if (!allow || s.forge === "gitlab" || !chantCarriesCommentAllow(chant)) return undefined;
  const keys: Array<AllowCommand | "default"> = ["plan", "apply", "agent", "reject", "commit", "default", ...(s.apply?.when === "pull-request" ? (["lock", "unlock"] as const) : [])];
  const picked = Object.fromEntries(keys.filter((k) => allow[k] !== undefined).map((k) => [k, [...allow[k]!]]));
  if (Object.keys(picked).length === 0) return undefined;
  return { allow: picked, ...(allowTeams(picked).length > 0 ? { tokenSecret: TEAM_TOKEN_ENV } : {}) };
}

/** The teams a `comment_allow` names. */
export function allowTeams(allow: CommentAllow | undefined): string[] {
  return [...new Set(Object.values(allow ?? {}).flat().filter((e) => e.startsWith("team:")).map((e) => e.slice(5)))];
}

/** Whether a login is in a team. Throws TeamReadError when the forge cannot say. */
export interface TeamReads {
  member(team: string, login: string): Promise<boolean>;
}

export type AllowDecision = { ok: true } | { ok: false; reason: string; fail?: true };

/** The environment variable the team reads take their token from, before the job's own token. */
export const TEAM_TOKEN_ENV = "TG_TEAM_TOKEN";

/**
 * Whether `user` may run `command`, as chant's `decideCommentAllow` decides
 * it, in terragucci's words. A command with no list (and no `default`) is
 * open to every writer, who already passed the permission check. chant's
 * rule is the same for every command, so the list that governs this one goes
 * in as the whole limit, and `action` and `skip-soak` are decided alike.
 */
export async function mayRun(allow: CommentAllow | undefined, command: AllowCommand, user: string, teams: TeamReads | undefined, token = "TG_TOKEN"): Promise<AllowDecision> {
  const list = allow?.[command] ?? allow?.default;
  if (!list || list.length === 0) return { ok: true };
  let unreadable: string | undefined;
  const teamMember = teams && ((team: string, login: string) => teams.member(team, login).catch((e: unknown) => {
    if (e instanceof TeamReadError) unreadable ??= e.message;
    throw e;
  }));
  const d = await decideCommentAllow({ default: list }, "plan", user, teamMember && { teamMember });
  if (d.ok === true) return d;
  if (d.fail !== true) return { ok: false, reason: `${user} may not run \`/terragucci ${command === "commit" ? COMMIT_WORD : command}\` here: it is limited to ${list.map((e) => `\`${e}\``).join(", ")} (comment_allow in terragucci.yml on the default branch)` };
  if (!teams) return { ok: false, fail: true, reason: `could not read team membership, so nothing runs: no forge reads for ${user}'s teams were given` };
  return { ok: false, fail: true, reason: `could not read team membership for ${user}, so nothing runs (${unreadable}). ${token} must hold a token that can read the team's members` };
}

/**
 * The comment_allow of the terragucci.yml in `cwd`, which is the default
 * branch in every job that reads comments. Undefined when there is no file or
 * it sets none. A config that does not load is an error, so a broken file
 * never turns the limit off.
 */
export async function commentAllowAt(cwd: string): Promise<CommentAllow | undefined> {
  // config.ts imports this file for the validation, so it is read here when called.
  const { findConfig, loadConfig } = await import("./config");
  const path = findConfig(cwd);
  if (!path) return undefined;
  const config = await loadConfig(path);
  return (config as { comment_allow?: CommentAllow }).comment_allow;
}

interface ReadTarget {
  kind: ForgeName;
  apiBase: string;
  token: string;
  tokenHeader?: "PRIVATE-TOKEN" | "JOB-TOKEN";
}

/**
 * Team reads against a forge's REST API. A team the token cannot see and a
 * team that does not exist both answer 404 on GitHub, so each team is looked
 * up once first: if that fails the read says so, and a 404 on the membership
 * afterwards means the user is not in the team.
 *
 * GitHub needs a token that can read the organization's members (a classic
 * token with `read:org`, or a fine-grained token or app with the
 * organization permission Members: read); the workflow's own token cannot.
 * Forgejo needs `read:organization`. GitLab needs `read_api` for a user who
 * can see the group's members.
 */
export function teamReads(t: ReadTarget, fetch: Fetch): TeamReads {
  if (t.kind !== "gitlab") return chantTeamReads(t.kind, t, fetch);
  const cache = new Map<string, Promise<unknown>>();
  const headers: Record<string, string> = { [t.tokenHeader ?? "PRIVATE-TOKEN"]: t.token };
  const get = async (path: string): Promise<{ status: number; body: any }> => {
    const r = await fetch(`${t.apiBase.replace(/\/+$/, "")}${path}`, { method: "GET", headers });
    let body: unknown;
    try {
      body = r.ok ? await r.json() : undefined;
    } catch {
      body = undefined;
    }
    return { status: r.status, body };
  };
  const once = <T>(key: string, make: () => Promise<T>): Promise<T> => (cache.get(key) as Promise<T> | undefined) ?? (cache.set(key, make()), cache.get(key) as Promise<T>);
  const unreadable = (what: string, status: number): TeamReadError => new TeamReadError(`${what} answered ${status}${status === 404 ? ": the team does not exist, or the token cannot see it" : ""}`);
  return {
    async member(team, login) {
      const group = encodeURIComponent(team);
      const found = await once(`g:${team}`, () => get(`/groups/${group}`));
      if (found.status !== 200) throw unreadable(`GitLab group ${team}`, found.status);
      const id = await once(`u:${login}`, async () => {
        const users = await get(`/users?username=${encodeURIComponent(login)}`);
        if (users.status !== 200) throw unreadable("the user lookup", users.status);
        return Array.isArray(users.body) ? users.body.find((u: any) => u?.username === login)?.id : undefined;
      });
      if (typeof id !== "number") return false;
      const m = await get(`/groups/${group}/members/all/${id}`);
      if (m.status === 404) return false;
      if (m.status !== 200) throw unreadable(`group ${team}'s member list`, m.status);
      return m.body?.state === undefined || m.body.state === "active";
    },
  };
}

/** chant's team reads on GitHub and Forgejo. Each request is made once, however many people the rollouts' comments ask about. */
function chantTeamReads(kind: "github" | "forgejo", t: ReadTarget, fetch: Fetch): TeamReads {
  const asked = new Map<string, Promise<{ ok: boolean; status: number; body: string }>>();
  const once: Fetch = async (url, init) => {
    const answer = asked.get(url) ?? fetch(url, init).then(async (r) => ({ ok: r.ok, status: r.status, body: await r.text() }));
    asked.set(url, answer);
    const { ok, status, body } = await answer;
    return { ok, status, text: async () => body, json: async () => JSON.parse(body) };
  };
  // A team is read by its own path, so the repository chant's reads are made for is not asked.
  const reads = (kind === "forgejo" ? forgejoReads : githubReads)({ apiBase: t.apiBase, repo: "", token: t.token, fetch: once });
  return { member: (team, login) => reads.teamMember!(team, login) };
}

/** A job's team reads: the forge's API and the team token (TG_TEAM_TOKEN), else the job's own (TG_TOKEN). */
export function jobTeamReads(kind: ForgeName, env: NodeJS.ProcessEnv, fetch: Fetch): TeamReads {
  const token = env[TEAM_TOKEN_ENV] || env.TG_TOKEN;
  const apiBase = kind === "gitlab" ? env.CI_API_V4_URL : env.GITHUB_API_URL || (env.GITHUB_SERVER_URL ? `${env.GITHUB_SERVER_URL}/api/v1` : undefined);
  if (!token || !apiBase) {
    const missing = new TeamReadError(`reading team membership needs ${kind === "gitlab" ? "CI_API_V4_URL" : "GITHUB_API_URL or GITHUB_SERVER_URL"} and ${TEAM_TOKEN_ENV} or TG_TOKEN in the environment`);
    return { member: () => Promise.reject(missing) };
  }
  return teamReads({ kind, apiBase, token }, fetch);
}
