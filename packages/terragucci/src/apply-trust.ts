/**
 * The one change a repository makes to its clouds when its apply jobs start
 * presenting a token of their own (./cloud-login.ts): chant's notice
 * (`applyTrustNotice`), which holds each step and the exact trust. `init`,
 * `ci` and `config check` print it until `identity.apply_trust: separate`
 * says the clouds hold it, and `forge check` fails until then.
 */
import { APPLY_TRUST_CONFIRMED, applyTrustNotice, type ForgeCheckContract } from "@intentius/chant/forge-check";
import { issuerOf } from "@intentius/chant/product/trust-policy";
import { forgeFromHost, parseProjectKey, resolveProject, type ProjectSettings, type TerragucciConfig } from "./config";
import { detectForge } from "./detect";
import { forgeCheckContract, identities, type Identities, type IdentitiesOptions } from "./identities";

/** `identity.apply_trust`, as terragucci.yml spells chant's key. */
export const APPLY_TRUST_SETTING = "identity.apply_trust";

/** The contract without the apply jobs that present no token of the forge: under `apply.runtime` a machine applies with its own. */
export function forgeApplies(contract: ForgeCheckContract): ForgeCheckContract {
  const issuer = issuerOf(contract.forge, contract.repository.host);
  return { ...contract, jobs: contract.jobs.filter((j) => j.identity !== "apply" || j.token.issuer === issuer) };
}

/** The value `forge check` reads: null while the config sets none, and undefined, which leaves its rows out, when no job of the forge applies with a cloud identity. */
export function applyTrustValue(c: Identities, s: ProjectSettings): string | null | undefined {
  return applyTrustNotice(forgeApplies(forgeCheckContract(c, s))) === undefined ? undefined : (s.oidc?.apply_trust ?? null);
}

/** The notice's text for a project, or undefined when its config confirmed the trust or no job of its forge applies with a cloud identity. */
export function applyTrustText(settings: ProjectSettings & { drift?: string | false }, roots: string[] | null, o: IdentitiesOptions): string | undefined {
  if (settings.oidc?.apply_trust === APPLY_TRUST_CONFIRMED) return undefined;
  const c = identities(settings, roots, o);
  return applyTrustNotice(forgeApplies(forgeCheckContract(c, settings)), { key: APPLY_TRUST_SETTING })?.text;
}

/**
 * `config check`'s warnings: the notice for the repository, or one per
 * project of a control repo, each with its key. A forge neither the config
 * nor the checkout names leaves the notice out, since the token is its own.
 */
export function applyTrustWarnings(config: TerragucciConfig, repoDir: string, file: string, roots: string[] | null, terragrunt: boolean): string[] {
  if (!config.projects) {
    const forge = config.forge ?? detectForge(repoDir)?.value;
    const text = forge && applyTrustText(config, roots, { file, repoDir, forge, ...(terragrunt ? { terragrunt } : {}) });
    return text ? [text] : [];
  }
  return Object.keys(config.projects).flatMap((key) => {
    const settings = resolveProject(config, key);
    const forge = settings.forge ?? forgeFromHost(parseProjectKey(key).host);
    const text = forge && applyTrustText(settings, null, { file, forge, projectKey: key });
    return text ? [`projects["${key}"]: ${text}`] : [];
  });
}
