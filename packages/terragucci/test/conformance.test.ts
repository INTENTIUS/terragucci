/**
 * terragucci against chant's product contract. src/product-declaration.ts says
 * how terragucci stands on each capability; the suite is chant's.
 */
import { describeProductConformance } from "@intentius/chant/product/conformance/vitest";
import { SUPPORTED_PRODUCT_SUBPATHS } from "@intentius/chant/product/subpaths";
import { declaration } from "../src/product-declaration";

/** The one entry terragucci runs that chant's supported list leaves out: src/check-runner.ts checks a runner's start with it. It goes once chant lists it. */
const UNLISTED = ["@intentius/chant/runner-start"];

describeProductConformance(declaration, { supportedSubpaths: [...SUPPORTED_PRODUCT_SUBPATHS, ...UNLISTED] });
