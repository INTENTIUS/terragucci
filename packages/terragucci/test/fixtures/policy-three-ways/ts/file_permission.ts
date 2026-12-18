// ts/file_permission.ts
import { deny, policy } from "@intentius/chant-lexicon-terraform/plan-policy";

export default policy((plan) =>
  plan.creates("local_file")
    .filter((r) => r.after.file_permission !== "0600")
    .map((r) => deny('local_file must have file_permission "0600"', r)),
);
