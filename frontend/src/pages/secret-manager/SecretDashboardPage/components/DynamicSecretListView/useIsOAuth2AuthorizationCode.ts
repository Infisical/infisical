import { subject } from "@casl/ability";

import {
  ProjectPermissionDynamicSecretActions,
  ProjectPermissionSub,
  useProjectPermission
} from "@app/context";
import { useGetDynamicSecretDetails } from "@app/hooks/api";
import {
  DynamicSecretProviders,
  OAuth2GrantType,
  TDynamicSecret
} from "@app/hooks/api/dynamicSecret/types";

type Params = {
  dynamicSecret: TDynamicSecret;
  projectSlug: string;
  environment: string;
  secretPath: string;
};

// The grant type is only in the dynamic secret's inputs, which the details endpoint returns to
// those who can read and edit them. Anyone else is treated as on a client credentials secret.
export const useIsOAuth2AuthorizationCode = ({
  dynamicSecret,
  projectSlug,
  environment,
  secretPath
}: Params) => {
  const { permission } = useProjectPermission();
  const permissionSubject = subject(ProjectPermissionSub.DynamicSecrets, {
    environment,
    secretPath,
    metadata: dynamicSecret.metadata
  });
  const canReadInputs =
    dynamicSecret.type === DynamicSecretProviders.OAuth2 &&
    permission.can(ProjectPermissionDynamicSecretActions.ReadRootCredential, permissionSubject) &&
    permission.can(ProjectPermissionDynamicSecretActions.EditRootCredential, permissionSubject);

  const { data, isPending } = useGetDynamicSecretDetails({
    projectSlug,
    environmentSlug: environment,
    path: secretPath,
    name: canReadInputs ? dynamicSecret.name : ""
  });
  const grantType = (data?.inputs as { grantType?: OAuth2GrantType } | null | undefined)?.grantType;

  return {
    isAuthorizationCode: grantType === OAuth2GrantType.AuthorizationCode,
    isResolving: canReadInputs && isPending
  };
};
