/**
 * terragucci against chant's product contract. src/product-declaration.ts says
 * how terragucci stands on each capability; the suite is chant's.
 */
import { describeProductConformance } from "@intentius/chant/product/conformance/vitest";
import { SUPPORTED_PRODUCT_SUBPATHS } from "@intentius/chant/product/subpaths";
import { declaration } from "../src/product-declaration";

/** Entries terragucci imports that chant's supported list leaves out: the HCL reader the import readers share, and three modules read for their types. */
const UNLISTED = ["@intentius/chant/product/import/hcl", "@intentius/chant/lifecycle/gate-applied", "@intentius/chant/lifecycle/gate-ledger", "@intentius/chant/pipeline/product"];

describeProductConformance(declaration, { supportedSubpaths: [...SUPPORTED_PRODUCT_SUBPATHS, ...UNLISTED] });
