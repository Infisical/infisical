import { GcpAuth } from "../models/gcp-auth";
import { TAuthMethodModelFactory } from "./auth-method-store-contract";

export const gcpAuthFactory: TAuthMethodModelFactory<GcpAuth> = {
  create: (identityId, policy) =>
    GcpAuth.create({
      identityId,
      policy,
      type: "gce",
      allowedServiceAccounts: "app@my-project.iam.gserviceaccount.com",
      allowedProjects: null,
      allowedZones: null
    }),
  change: (gcpAuth, policy) => gcpAuth.update({ allowedProjects: "my-project", allowedZones: "us-central1-a" }, policy)
};
