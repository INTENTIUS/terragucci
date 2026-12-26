/**
 * `terragucci view [--export <dir>] [--publish]`: the repo's roots as one
 * graph in behold (INTENTIUS/behold), each resource marked with what the
 * newest drift check, plan or waiting wave found, read from the reports
 * bucket.
 *
 * behold is not a dependency of the package. terragucci holds the versions it
 * runs and is tested with in BEHOLD_PIN and starts them with `npx`, so a repo
 * that never runs `view` never fetches behold, and the bundle stays as it is.
 *
 * The command reads `reports` from the config (a control repo's project, or
 * its defaults) and names the project the way a run names it in the index
 * (`runFacts`: the CI environment, else the git remote, else the directory).
 * behold reads `s3://<bucket>/<prefix>`, an https address or a directory; a
 * GCS or Azure bucket is read through its `reports.url`, or from a synced
 * copy passed with `--reports`. An S3-compatible `reports.endpoint` reaches
 * behold as `AWS_ENDPOINT_URL_S3`, which its own signer and the aws CLI read.
 *
 * Read-only: behold refuses every write on a terragucci repo, and this
 * command writes nothing to the repo. `--export` writes the static view to
 * the directory it is given, and `--publish` uploads it under
 * `<prefix>/views/behold`, which no terragucci upload writes.
 *
 * chant starts behold, waits for it, opens the browser and stops it
 * (`@intentius/chant/product/viewer`). This file says what behold reads and
 * words the failures only a Terraform repository has. The child process is
 * injectable (`ViewerDeps`), so tests run no npx.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { ConfigError, resolveProject, resolveRepo, type TerragucciConfig } from "./config";
import { bucketUrl } from "@intentius/chant/object-store";
import { explainViewer, explainViewerReader, launchViewer, viewerArgv, viewerLine, type ViewerArgs, type ViewerDeps, type ViewerPin, type ViewerWords } from "@intentius/chant/product/viewer";
import { parseReportsBucket } from "./report/object-store";
import { runFacts } from "./report/stage";
import { VIEWS_DIR } from "./report/store";

/** The behold `terragucci view` runs, and the two peers it reads Terraform with. Tested together; move them together. */
export const BEHOLD_PIN = {
  behold: "@intentius/behold@0.34.3",
  lexicon: "@intentius/chant-lexicon-terraform@^0.124.0",
  hcl2json: "@cdktn/hcl2json@^0.24.0",
} as const;

const PIN: ViewerPin = { behold: BEHOLD_PIN.behold, readers: [BEHOLD_PIN.lexicon, BEHOLD_PIN.hcl2json] };
const WORDS = { product: "terragucci", command: "terragucci view", reader: "the Terraform reader" } satisfies Partial<ViewerWords>;

/** Where `--publish` puts the view, under the reports prefix. */
export const VIEW_DIR = `${VIEWS_DIR}/behold`;

type Reports = NonNullable<TerragucciConfig["reports"]>;

/** What behold's `--terragucci` reads. */
export interface ViewSource {
  /** `s3://<bucket>/<prefix>`, an http(s) address or an absolute directory. */
  source: string;
  kind: "s3" | "http" | "dir";
  /** An S3-compatible store's address, from `reports.endpoint`. */
  endpoint?: string;
}

const trim = (s: string): string => s.replace(/^\/+|\/+$/g, "");

/** The `reports` block of the repo, or of a control repo's project (its defaults when the project is not listed). */
export function viewReports(config: TerragucciConfig, project: string): Reports | undefined {
  if (config.projects && Object.keys(config.projects).length > 0) {
    return config.projects[project] !== undefined ? resolveProject(config, project).reports : config.defaults?.reports;
  }
  return resolveRepo(config).reports;
}

/** Where behold reads the reports: `--reports` when given, else the config's `reports`. */
export function viewSource(reports: Reports | undefined, flag: string | undefined, cwd: string): ViewSource {
  if (flag !== undefined) {
    if (/^s3:\/\/[^/\s]+/.test(flag)) return { source: `s3://${trim(flag.slice(5))}`, kind: "s3" };
    if (/^https?:\/\//.test(flag)) return { source: flag.replace(/\/+$/, ""), kind: "http" };
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(flag)) throw new ConfigError(`--reports takes a directory, s3://<bucket>/<prefix> or an https address; behold does not read ${flag}`);
    return { source: resolve(cwd, flag), kind: "dir" };
  }
  if (!reports?.bucket) throw new ConfigError("view reads the reports bucket: set reports.bucket in terragucci.yml, or pass --reports <dir|s3://<bucket>/<prefix>|https://...>");
  const bucket = parseReportsBucket(reports.bucket);
  const prefix = trim(reports.prefix ?? "");
  if (bucket.kind === "s3") {
    return { source: ["s3:/", bucket.bucket, prefix].filter(Boolean).join("/"), kind: "s3", ...(reports.endpoint ? { endpoint: reports.endpoint.replace(/\/+$/, "") } : {}) };
  }
  if (reports.url) return { source: [reports.url.replace(/\/+$/, ""), prefix].filter(Boolean).join("/"), kind: "http" };
  const where = [bucketUrl(bucket), prefix].filter(Boolean).join("/");
  throw new ConfigError(`behold reads s3:// or https, and ${where} is neither: set reports.url, or pass --reports <dir> with a synced copy of ${where}`);
}

/** Where `--publish` uploads the view: `<source>/views/behold`, on S3 only. */
export function publishTarget(source: ViewSource): string {
  if (source.kind !== "s3") throw new ConfigError(`--publish uploads the view to the reports bucket's ${VIEW_DIR}/, and behold publishes to S3 only; ${source.source} is not an s3:// prefix`);
  return `${source.source}/${VIEW_DIR}`;
}

export interface ViewOptions {
  /** The checkout behold draws. */
  root: string;
  source: ViewSource;
  /** The project's name in the index, `<host>/<path>`. */
  project: string;
  port?: number;
  /** Open the browser once behold answers. Default true. */
  open?: boolean;
  /** Export a static view to this directory instead of serving. */
  export?: string;
  /** With `export`: also upload it to the reports bucket. */
  publish?: boolean;
}

/** What chant's viewer runs for `o`. */
function viewerArgs(o: ViewOptions): ViewerArgs {
  const target = o.export !== undefined && o.publish ? publishTarget(o.source) : undefined;
  return {
    root: o.root,
    reads: ["--terragucci", o.source.source, "--terragucci-project", o.project],
    ...(o.source.endpoint ? { env: { AWS_ENDPOINT_URL_S3: o.source.endpoint } } : {}),
    ...(o.port !== undefined ? { port: o.port } : {}),
    ...(o.open !== undefined ? { open: o.open } : {}),
    ...(o.export !== undefined ? { export: { dir: o.export, before: ["--no-source"], ...(target ? { after: ["--publish", target], also: target } : {}), summary: true } } : {}),
    ready: {
      path: "/api/terragucci",
      refused: (status, body) => (status === 422 ? explainRefusal(body, o) : viewerLine(`behold answered /api/terragucci with ${status}: ${body}`)),
    },
    explain: (text) => explainReports(text, o),
  };
}

/** npx's arguments for behold: serve, or export with `--export`. */
export function beholdArgv(o: ViewOptions): string[] {
  return viewerArgv(viewerArgs(o), PIN);
}

const CREDENTIALS = /\b(AccessDenied|Access Denied|ExpiredToken|ExpiredTokenException|InvalidAccessKeyId|InvalidClientTokenId|SignatureDoesNotMatch|Unable to locate credentials|no AWS credentials in the environment|Token has expired|Error when retrieving token from sso)\b/;

/** Why behold stopped, when it is the reader, its peers, the credentials or the reports; chant's `explainViewer` words the rest. */
function explainReports(text: string, o: Pick<ViewOptions, "source" | "export" | "publish">): string | undefined {
  const reader = explainViewerReader(text, { pin: PIN, words: WORDS });
  if (reader) return reader;
  const peers = /needs chant's terraform lexicon, which behold does not install: (.+?) (?:is|are) not resolvable/.exec(text);
  if (peers) return `behold could not load ${peers[1]}, ${WORDS.reader} npx installs beside it (${PIN.readers.join(", ")})`;
  const creds = CREDENTIALS.exec(text);
  if (creds) {
    const put = o.export !== undefined && o.publish ? ` and s3:PutObject on ${VIEW_DIR}/* under it` : "";
    return `behold could not read ${o.source.source} with this shell's AWS credentials (${creds[1]}): use a profile with s3:GetObject on the prefix${put}, or pass --reports <dir> with a copy made by aws s3 sync`;
  }
  // behold export's refusal of the reports, with its remedy on the next line.
  const refused = /terragucci reports not read: ([^\n]*)(?:\n\s+([^\n]*))?/.exec(text);
  return refused ? viewerLine(`${refused[1]} ${refused[2] ?? ""}`) : undefined;
}

/**
 * The one line that says why behold stopped, from what it printed, or
 * undefined when nothing in it is recognized. `source` names what it read.
 */
export function explainBehold(text: string, o: Pick<ViewOptions, "source" | "port" | "export" | "publish">): string | undefined {
  return explainReports(text, o) ?? explainViewer(text, { pin: PIN, words: WORDS, ...(o.port !== undefined ? { port: o.port } : {}) });
}

/** A 422 from /api/terragucci: behold's own error and remedy, or the credentials line when the read failed on them. */
export function explainRefusal(body: string, o: Pick<ViewOptions, "source" | "port">): string {
  let refusal: { error?: unknown; remedy?: unknown };
  try {
    refusal = JSON.parse(body) as typeof refusal;
  } catch {
    return viewerLine(`behold refused the reports: ${body}`);
  }
  const error = typeof refusal.error === "string" ? refusal.error : "behold refused the reports";
  const creds = CREDENTIALS.exec(error);
  if (creds) return explainBehold(error, o)!;
  return viewerLine(`${error} ${typeof refusal.remedy === "string" ? refusal.remedy : ""}`);
}

/** Run behold: serve and open the browser until Ctrl-C, or export. Returns the exit code. */
export async function view(o: ViewOptions, deps?: ViewerDeps): Promise<number> {
  return launchViewer(viewerArgs(o), { pin: PIN, words: { ...WORDS, start: `, reading ${o.source.source} for ${o.project}` } }, deps);
}

/** The checkout's top directory, or `cwd` outside git. */
export function repoRoot(cwd: string): string {
  const r = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf-8" });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : cwd;
}

/** The project's name in the index, as a run in this checkout names it. */
export function viewProject(root: string, env: NodeJS.ProcessEnv): string {
  return runFacts(root, env).project;
}
