import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { PkiSync } from "@app/services/pki-sync/pki-sync-enums";

export const AWS_ELASTIC_LOAD_BALANCER_PKI_SYNC_LIST_OPTION = {
  name: "AWS Elastic Load Balancer" as const,
  connection: AppConnectionProvider.AWS,
  destination: PkiSync.AwsElasticLoadBalancer,
  canImportCertificates: false,
  canRemoveCertificates: true,
  canRunPostSyncCommand: false,
  canRunHealthCheckCommand: false
} as const;
