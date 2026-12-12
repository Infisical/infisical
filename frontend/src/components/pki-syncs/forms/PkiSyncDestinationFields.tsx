import { useFormContext } from "react-hook-form";

import { PkiSync } from "@app/hooks/api/pkiSyncs";

import { AwsCertificateManagerPkiSyncFields } from "./AwsCertificateManagerPkiSyncFields";
import { AwsElasticLoadBalancerPkiSyncFields } from "./AwsElasticLoadBalancerPkiSyncFields";
import { AwsSecretsManagerPkiSyncFields } from "./AwsSecretsManagerPkiSyncFields";
import { AzureKeyVaultPkiSyncFields } from "./AzureKeyVaultPkiSyncFields";
import { ChefPkiSyncFields } from "./ChefPkiSyncFields";
import { CloudflareCustomCertificatePkiSyncFields } from "./CloudflareCustomCertificatePkiSyncFields";
import { F5BigIpPkiSyncFields } from "./F5BigIpPkiSyncFields";
import { GcpCertificateManagerPkiSyncFields } from "./GcpCertificateManagerPkiSyncFields";
import { ImpervaPkiSyncFields } from "./ImpervaPkiSyncFields";
import { KempLoadMasterPkiSyncFields } from "./KempLoadMasterPkiSyncFields";
import { LinuxServerPkiSyncFields } from "./LinuxServerPkiSyncFields";
import { NetScalerPkiSyncFields } from "./NetScalerPkiSyncFields";
import { NutanixPrismCentralPkiSyncFields } from "./NutanixPrismCentralPkiSyncFields";
import { PaloAltoNetworksPkiSyncFields } from "./PaloAltoNetworksPkiSyncFields";
import { TPkiSyncForm } from "./schemas/pki-sync-schema";
import { WindowsCertificateStorePkiSyncFields } from "./WindowsCertificateStorePkiSyncFields";
import { WindowsServerPkiSyncFields } from "./WindowsServerPkiSyncFields";

type Props = {
  isUpdate?: boolean;
};

export const PkiSyncDestinationFields = ({ isUpdate }: Props) => {
  const { watch } = useFormContext<TPkiSyncForm>();

  const destination = watch("destination");

  switch (destination) {
    case PkiSync.AzureKeyVault:
      return <AzureKeyVaultPkiSyncFields />;
    case PkiSync.AwsCertificateManager:
      return <AwsCertificateManagerPkiSyncFields />;
    case PkiSync.AwsElasticLoadBalancer:
      return <AwsElasticLoadBalancerPkiSyncFields />;
    case PkiSync.AwsSecretsManager:
      return <AwsSecretsManagerPkiSyncFields />;
    case PkiSync.Chef:
      return <ChefPkiSyncFields />;
    case PkiSync.CloudflareCustomCertificate:
      return <CloudflareCustomCertificatePkiSyncFields />;
    case PkiSync.GcpCertificateManager:
      return <GcpCertificateManagerPkiSyncFields isUpdate={isUpdate} />;
    case PkiSync.NetScaler:
      return <NetScalerPkiSyncFields />;
    case PkiSync.PaloAltoNetworks:
      return <PaloAltoNetworksPkiSyncFields />;
    case PkiSync.PaloAltoNetworksSslTlsProfile:
      return <PaloAltoNetworksPkiSyncFields withSslTlsServiceProfile />;
    case PkiSync.F5BigIp:
      return <F5BigIpPkiSyncFields />;
    case PkiSync.KempLoadMaster:
      return <KempLoadMasterPkiSyncFields />;
    case PkiSync.Imperva:
      return <ImpervaPkiSyncFields />;
    case PkiSync.LinuxServer:
      return <LinuxServerPkiSyncFields />;
    case PkiSync.WindowsServer:
      return <WindowsServerPkiSyncFields />;
    case PkiSync.WindowsCertificateStore:
      return <WindowsCertificateStorePkiSyncFields />;
    case PkiSync.NutanixPrismCentral:
      return <NutanixPrismCentralPkiSyncFields />;
    default:
      return (
        <div className="flex items-center justify-center rounded-md border border-danger bg-danger/10 p-4 text-danger">
          <p>Unsupported destination: {destination}</p>
        </div>
      );
  }
};
