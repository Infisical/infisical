import { AliCloudAuth } from "../models/alicloud-auth";
import { AzureAuth } from "../models/azure-auth";
import { GcpAuth } from "../models/gcp-auth";
import { OciAuth } from "../models/oci-auth";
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

export const aliCloudAuthFactory: TAuthMethodModelFactory<AliCloudAuth> = {
  create: (identityId, policy) =>
    AliCloudAuth.create({ identityId, policy, allowedArns: "acs:ram::1234567890123456:role/app" }),
  change: (aliCloudAuth, policy) =>
    aliCloudAuth.update(
      { allowedArns: "acs:ram::1234567890123456:role/app, acs:ram::1234567890123456:user/ci" },
      policy
    )
};

export const ociAuthFactory: TAuthMethodModelFactory<OciAuth> = {
  create: (identityId, policy) =>
    OciAuth.create({
      identityId,
      policy,
      tenancyOcid: "ocid1.tenancy.oc1..aaaaaaaatenancy",
      allowedUsernames: "app@example.com"
    }),
  change: (ociAuth, policy) =>
    ociAuth.update({ tenancyOcid: "ocid1.tenancy.oc1..aaaaaaaaother", allowedUsernames: null }, policy)
};
