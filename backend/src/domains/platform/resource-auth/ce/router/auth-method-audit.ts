import { ResourceAuthMethodType } from "../models/auth-method";
import { TAuthMethodView } from "../services/dependencies";

type TResourceAuthMethodAuditArg = {
  resourceType: "gateway" | "relay" | "kmip";
  resourceId: string;
  resourceName: string;
  view: TAuthMethodView;
};

// Audit metadata for the auth-method events of a gateway, relay or KMIP server. The field names are frozen.
export const resourceAuthMethodAuditMetadata = ({
  resourceType,
  resourceId,
  resourceName,
  view
}: TResourceAuthMethodAuditArg) => {
  const base = { resourceType, resourceId, resourceName };

  if (view.method === ResourceAuthMethodType.Aws) {
    return {
      ...base,
      method: view.method,
      methodConfigId: view.config.id,
      allowedPrincipalArns: view.config.allowedPrincipalArns,
      allowedAccountIds: view.config.allowedAccountIds
    };
  }

  if (view.method === ResourceAuthMethodType.Gcp) {
    return {
      ...base,
      method: view.method,
      methodConfigId: view.config.id,
      gcpAuthType: view.config.type,
      allowedServiceAccounts: view.config.allowedServiceAccounts,
      allowedProjects: view.config.allowedProjects,
      allowedZones: view.config.allowedZones
    };
  }

  if (view.method === ResourceAuthMethodType.Kubernetes) {
    return {
      ...base,
      method: view.method,
      methodConfigId: view.config.id,
      kubernetesHost: view.config.kubernetesHost,
      allowedNamespaces: view.config.allowedNamespaces,
      allowedNames: view.config.allowedNames,
      allowedAudience: view.config.allowedAudience
    };
  }

  // Naming the remaining methods keeps a new one from silently landing here with no audit fields.
  const methodWithoutConfig: typeof ResourceAuthMethodType.Token | typeof ResourceAuthMethodType.Identity = view.method;
  return { ...base, method: methodWithoutConfig, methodConfigId: resourceId };
};
