/**
 * The repository a git remote names, read by chant (`@intentius/chant/forge-remote`)
 * in https, ssh or scp form. The forge comes from the host's name
 * (forgeFromHost), and is absent for a host that does not say.
 */
import { forgeOfCheckout, forgeOfRemote } from "@intentius/chant/forge-remote";
import { forgeFromHost, type ForgeName } from "./config";

export interface RemoteRepository {
  /** Lower-cased, with an http(s) remote's port. */
  host: string;
  /** Scheme, host and port of the forge's web address: the remote's own for http(s), https and the host for ssh. */
  web: string;
  /** owner/name, or a GitLab project's full path. */
  path: string;
  forge?: ForgeName;
}

/** The repository `url` names, or undefined when it names none, as a directory does. */
export function remoteRepository(url: string | undefined): RemoteRepository | undefined {
  // chant wants a kind for every remote; the host's own is read below, since here a host may have none.
  const at = forgeOfRemote(url, { kind: "github", anyScp: true });
  if (!at) return undefined;
  const forge = forgeFromHost(at.host);
  return { host: at.host, web: at.url, path: at.repo, ...(forge ? { forge } : {}) };
}

/** The checkout's origin, when its host says which forge it is on. */
export function originForge(repo: string): { forge: ForgeName; host: string } | undefined {
  const at = forgeOfCheckout(repo, { kindOf: forgeFromHost, anyScp: true });
  return at && { forge: at.kind as ForgeName, host: at.host };
}
