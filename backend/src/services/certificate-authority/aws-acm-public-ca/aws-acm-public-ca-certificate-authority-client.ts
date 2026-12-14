import { ACMClient } from "@aws-sdk/client-acm";

import { ProjectType } from "@app/db/schemas";
import {
  TConnectionAccessService,
  AWSRegion,
  decryptAppConnection,
  getAwsConnectionConfig,
  TAwsConnection
} from "@app/domains/platform/app-connections/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { CustomAWSHasher } from "@app/lib/aws/hashing";
import { crypto } from "@app/lib/crypto/cryptography";
import { NotFoundError } from "@app/lib/errors";

export const createAcmClient = async ({
  appConnectionId,
  region,
  connectionAccessService,
  kmsDataKeyService,
  instanceConfigService
}: {
  appConnectionId: string;
  region: AWSRegion;
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "saveRefreshedCredentials">;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
}) => {
  const appConnection = await connectionAccessService.findById(appConnectionId);
  if (!appConnection) {
    throw new NotFoundError({ message: `App connection with ID '${appConnectionId}' not found` });
  }

  const decryptedConnection = (await decryptAppConnection(appConnection, kmsDataKeyService)) as TAwsConnection;
  const awsConfig = await getAwsConnectionConfig(
    { ...decryptedConnection, projectType: ProjectType.CertificateManager },
    instanceConfigService,
    region
  );

  return new ACMClient({
    sha256: CustomAWSHasher,
    useFipsEndpoint: crypto.isFipsModeEnabled(),
    credentials: awsConfig.credentials,
    region: awsConfig.region
  });
};

export const resolveDnsAwsConnection = async ({
  dnsAppConnectionId,
  connectionAccessService,
  kmsDataKeyService
}: {
  dnsAppConnectionId: string;
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "saveRefreshedCredentials">;
  kmsDataKeyService: TKmsDataKeyService;
}) => {
  const dnsAppConnection = await connectionAccessService.findById(dnsAppConnectionId);
  if (!dnsAppConnection) {
    throw new NotFoundError({ message: `DNS app connection with ID '${dnsAppConnectionId}' not found` });
  }
  return (await decryptAppConnection(dnsAppConnection, kmsDataKeyService)) as TAwsConnection;
};
