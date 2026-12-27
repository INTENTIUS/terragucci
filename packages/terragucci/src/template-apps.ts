/**
 * The apps a repo made from templates, as `terragucci templates apps` lists
 * them. chant reads the roots and the catalog
 * (`@intentius/chant/template-request`) through the terraform lexicon's
 * engine: an app is a root under `templates.apps` whose `module "app"` calls
 * a template, and each add-on is a `module "<name>"` in `addon-<name>.tf`
 * beside it, so they plan and apply together. This file keeps the names
 * terragucci's output has always had.
 */
import { findTemplateApps, onTemplate, templateAppRows, type TemplateAppRow, type TreeFiles } from "@intentius/chant/template-request";
import { terraformTemplates } from "@intentius/chant-lexicon-terraform/template";
import type { ChantReleaseCatalogDoc } from "./chant-next";
import { loadHclParser } from "./rollout/parser";

/** A day-2 action an app's root can run: an `action` block of the app's module or of an add-on's. */
export interface AppAction {
  /** The module block it is in: `app`, or the add-on's name. */
  module: string;
  type: string;
  name: string;
  /** The address `terragucci action <root> <address>` takes: `module.app.action.aws_lambda_invoke.rotate`. */
  address: string;
}

/** One app, as `terragucci templates apps` lists it. */
export type AppRow = Omit<TemplateAppRow, "actions"> & { actions: AppAction[] };

/**
 * The apps `apps` (`templates.apps`) names in a tree, or with `template` the
 * ones on it. The catalog, when there is one, names each call's template, its
 * upgrade and its actions.
 */
export async function listApps(tree: TreeFiles, apps: string, catalog: ChantReleaseCatalogDoc | undefined, require: "signed" | "any", template?: string): Promise<AppRow[]> {
  const engine = terraformTemplates({ parser: await loadHclParser("terragucci templates apps reads the apps' roots") });
  const rows = templateAppRows(await findTemplateApps(tree, apps, engine), engine, catalog, require).filter((r) => !template || onTemplate(r, template));
  return rows.map((r) => ({ ...r, actions: r.actions.map(({ call, type, name, address }) => ({ module: call, type, name, address })) }));
}

/** One line per app: its root, template and version, then its add-ons. */
export function describeApps(rows: readonly AppRow[]): string {
  if (rows.length === 0) return "no app under templates.apps holds a module \"app\" call";
  return rows
    .map((r) => {
      const marks = (m: { upgrade: string | null; yanked: boolean }) => `${m.yanked ? " (yanked)" : ""}${m.upgrade ? `, upgrade to ${m.upgrade}` : ""}`;
      const addons = r.addons.map((a) => `\n    + ${a.name}  ${a.template} ${a.version ?? "(no version)"}${marks(a)}`).join("");
      const actions = r.actions.length > 0 ? `\n    actions: ${r.actions.map((a) => a.address).join(", ")}` : "";
      return `${r.app}  ${r.root}  ${r.template} ${r.version ?? "(no version)"}${marks(r)}${addons}${actions}`;
    })
    .join("\n");
}
