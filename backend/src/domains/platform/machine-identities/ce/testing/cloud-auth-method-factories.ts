import { AzureAuth } from "../models/azure-auth";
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

export const azureAuthFactory: TAuthMethodModelFactory<AzureAuth> = {
  create: (identityId, policy) =>
    AzureAuth.create({
      identityId,
      policy,
      tenantId: "tenant-1",
      resource: "https://management.azure.com/",
      allowedServicePrincipalIds: "principal-1"
    }),
  change: (azureAuth, policy) =>
    azureAuth.update({ tenantId: "tenant-2", allowedServicePrincipalIds: "principal-1, principal-2" }, policy)
};
