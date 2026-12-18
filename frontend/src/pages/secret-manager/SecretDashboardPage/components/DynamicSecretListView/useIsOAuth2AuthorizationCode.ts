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
  const canReadDetails =
    dynamicSecret.type === DynamicSecretProviders.OAuth2 &&
    permission.can(ProjectPermissionDynamicSecretActions.ReadRootCredential, permissionSubject);

  const { data, isPending } = useGetDynamicSecretDetails({
    projectSlug,
    environmentSlug: environment,
    path: secretPath,
    name: canReadDetails ? dynamicSecret.name : ""
  });

  return {
    isAuthorizationCode: data?.grantType === OAuth2GrantType.AuthorizationCode,
    isResolving: canReadDetails && isPending
  };
};
