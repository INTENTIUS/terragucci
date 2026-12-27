/**
 * terragucci against chant's product contract. src/product-declaration.ts says
 * how terragucci stands on each capability; the suite is chant's.
 */
import { describeProductConformance } from "@intentius/chant/product/conformance/vitest";
import { declaration } from "../src/product-declaration";

describeProductConformance(declaration);
