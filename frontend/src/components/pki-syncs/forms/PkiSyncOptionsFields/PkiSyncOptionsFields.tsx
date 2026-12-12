import { Controller, useFormContext } from "react-hook-form";

import { Field, FieldDescription, FieldError, FieldLabel, Input } from "@app/components/v3";
import {
  CERTIFICATE_NAME_SCHEMA_UNSUPPORTED_DESTINATIONS,
  INCLUDE_ROOT_CA_UNSUPPORTED_DESTINATIONS
} from "@app/helpers/pkiSyncs";
import { PkiSync, usePkiSyncOption } from "@app/hooks/api/pkiSyncs";

import { TPkiSyncForm } from "../schemas/pki-sync-schema";
import { AwsCertificateManagerSyncOptions } from "./AwsCertificateManagerSyncOptions";
import { AwsElasticLoadBalancerSyncOptions } from "./AwsElasticLoadBalancerSyncOptions";
import { AwsSecretsManagerSyncOptions } from "./AwsSecretsManagerSyncOptions";
import { AzureKeyVaultSyncOptions } from "./AzureKeyVaultSyncOptions";
import { ChefSyncOptions } from "./ChefSyncOptions";
import { CloudflareCustomCertificateSyncOptions } from "./CloudflareCustomCertificateSyncOptions";
import { F5BigIpSyncOptions } from "./F5BigIpSyncOptions";
import { GcpCertificateManagerSyncOptions } from "./GcpCertificateManagerSyncOptions";
import { KempLoadMasterSyncOptions } from "./KempLoadMasterSyncOptions";
import { LinuxServerSyncOptions } from "./LinuxServerSyncOptions";
import { NameSchemaHoverCard } from "./NameSchemaHoverCard";
import { NetScalerSyncOptions } from "./NetScalerSyncOptions";
import { PaloAltoNetworksSyncOptions } from "./PaloAltoNetworksSyncOptions";
import { SyncSwitchField } from "./SyncSwitchField";
import { WindowsCertificateStoreSyncOptions } from "./WindowsCertificateStoreSyncOptions";
import { WindowsServerSyncOptions } from "./WindowsServerSyncOptions";

type Props = {
  destination?: PkiSync;
  isUpdate?: boolean;
};

const CertificateNameSchemaHint = ({ destination }: { destination: PkiSync }) => {
  if (destination === PkiSync.LinuxServer || destination === PkiSync.WindowsServer) {
    return (
      <span className="mt-1 text-xs text-muted">
        A placeholder is optional here. Include one (for example <code>{"{{commonName}}"}</code>) so
        each certificate resolves to a distinct file name. A schema with no placeholder resolves to
        a fixed name and can be linked to only one certificate. When placeholders resolve, any
        characters the destination doesn&apos;t support are replaced with hyphens.
      </span>
    );
  }
  if (destination === PkiSync.WindowsCertificateStore) {
    return (
      <span className="mt-1 text-xs text-muted">
        The name becomes the certificate&apos;s friendly name in the store. A placeholder is
        optional here. Include one (for example <code>{"{{commonName}}"}</code>) so each certificate
        gets a distinct name. A schema with no placeholder resolves to a fixed name and can be
        linked to only one certificate. When placeholders resolve, any characters the destination
        doesn&apos;t support are replaced with hyphens.
      </span>
    );
  }
  return (
    <span className="mt-1 text-xs text-muted">
      The schema must include <code>{"{{certificateId}}"}</code> or{" "}
      <code>{"{{shortCertificateId}}"}</code> so each certificate gets a unique name. The template
      itself can only contain letters, numbers, and the separators allowed by the destination. When
      placeholders resolve, any characters the destination doesn&apos;t support are replaced with
      hyphens.
    </span>
  );
};

const renderDestinationOptions = (currentDestination: PkiSync, isUpdate?: boolean) => {
  switch (currentDestination) {
    case PkiSync.AwsCertificateManager:
      return <AwsCertificateManagerSyncOptions />;
    case PkiSync.AwsElasticLoadBalancer:
      return <AwsElasticLoadBalancerSyncOptions />;
    case PkiSync.AzureKeyVault:
      return <AzureKeyVaultSyncOptions />;
    case PkiSync.AwsSecretsManager:
      return <AwsSecretsManagerSyncOptions />;
    case PkiSync.Chef:
      return <ChefSyncOptions />;
    case PkiSync.CloudflareCustomCertificate:
      return <CloudflareCustomCertificateSyncOptions />;
    case PkiSync.GcpCertificateManager:
      return <GcpCertificateManagerSyncOptions />;
    case PkiSync.NetScaler:
      return <NetScalerSyncOptions />;
    case PkiSync.PaloAltoNetworks:
    case PkiSync.PaloAltoNetworksSslTlsProfile:
      return <PaloAltoNetworksSyncOptions />;
    case PkiSync.F5BigIp:
      return <F5BigIpSyncOptions />;
    case PkiSync.KempLoadMaster:
      return <KempLoadMasterSyncOptions />;
    case PkiSync.LinuxServer:
      return <LinuxServerSyncOptions isUpdate={isUpdate} />;
    case PkiSync.WindowsServer:
      return <WindowsServerSyncOptions isUpdate={isUpdate} />;
    case PkiSync.WindowsCertificateStore:
      return <WindowsCertificateStoreSyncOptions />;
    default:
      return null;
  }
};

export const PkiSyncOptionsFields = ({ destination, isUpdate }: Props) => {
  const { control, watch } = useFormContext<TPkiSyncForm>();
  const currentDestination = destination || watch("destination");
  const { syncOption } = usePkiSyncOption(currentDestination);

  return (
    <>
      {syncOption?.canRemoveCertificates && (
        <SyncSwitchField
          name="syncOptions.canRemoveCertificates"
          id="can-remove-certificates"
          label="Remove certificates from destination"
          description={
            <>
              When enabled, Infisical deletes a certificate from the destination once this sync
              stops holding it, whether it stopped being active, was deleted, was removed from the
              sync, or stopped matching the sync&apos;s filters. Disable this if you manage some
              certificates manually outside of Infisical.
              {currentDestination === PkiSync.AwsElasticLoadBalancer &&
                " For AWS Elastic Load Balancer, this removes the certificate from both the load balancer listeners and AWS Certificate Manager, affecting only certificates managed by this sync."}
              {currentDestination === PkiSync.WindowsCertificateStore &&
                " For Windows Server Certificate Store, this includes the old certificate a renewal replaces. A certificate is deleted only if this sync imported it, no SSL certificate entry serves it, and no other Windows Server Certificate Store sync on the same server holds it. Nothing is deleted on a run in which a certificate fails to install or the post-sync command fails. A service that uses the certificate without an SSL certificate entry, such as Remote Desktop, isn't checked, so point it at the new certificate with the post-sync command."}
            </>
          }
        />
      )}

      {!INCLUDE_ROOT_CA_UNSUPPORTED_DESTINATIONS.includes(currentDestination) && (
        <SyncSwitchField
          name="syncOptions.includeRootCa"
          id="include-root-ca"
          label="Include root CA in certificate chain"
          description="When enabled, the full certificate chain including the root CA is synced. When disabled, the root CA is excluded to reduce the chain size; most applications validate correctly with intermediate certificates only."
        />
      )}

      {renderDestinationOptions(currentDestination, isUpdate)}

      {!CERTIFICATE_NAME_SCHEMA_UNSUPPORTED_DESTINATIONS.includes(currentDestination) && (
        <Controller
          control={control}
          name="syncOptions.certificateNameSchema"
          render={({ field: { value, onChange }, fieldState: { error } }) => (
            <Field className="mb-4">
              <FieldLabel>
                Certificate name schema
                {currentDestination === PkiSync.AwsElasticLoadBalancer && (
                  <span className="text-muted">(optional)</span>
                )}
                <NameSchemaHoverCard>
                  <span>
                    When a certificate is synced, the certificate name schema will be applied before
                    it reaches the destination.
                  </span>

                  <div className="flex flex-col">
                    <span>Available placeholders:</span>
                    <ul className="list-disc pl-4 text-sm">
                      <li>
                        <code>{"{{certificateId}}"}</code> - The unique ID of the certificate
                      </li>
                      <li>
                        <code>{"{{shortCertificateId}}"}</code> - A shorter (22-character) form of
                        the certificate ID. Use it instead of <code>{"{{certificateId}}"}</code>{" "}
                        when the destination&apos;s name limit is tight (e.g. NetScaler&apos;s 63
                        characters).
                      </li>
                      <li>
                        <code>{"{{commonName}}"}</code> - The certificate&apos;s common name (FQDN)
                      </li>
                      <li>
                        <code>{"{{profileId}}"}</code> - The certificate profile ID (falls back to
                        the certificate ID when none is set)
                      </li>
                      <li>
                        <code>{"{{applicationId}}"}</code> - The ID of the application the sync
                        belongs to
                      </li>
                      <li>
                        <code>{"{{applicationName}}"}</code> - The name of the application the sync
                        belongs to
                      </li>
                    </ul>
                    <CertificateNameSchemaHint destination={currentDestination} />
                  </div>
                </NameSchemaHoverCard>
              </FieldLabel>
              <Input
                value={value || ""}
                onChange={(e) => onChange(e.target.value)}
                placeholder={
                  syncOption?.defaultCertificateNameSchema || "INFISICAL_{{certificateId}}"
                }
                isError={Boolean(error)}
              />
              <FieldDescription>
                {currentDestination === PkiSync.AwsElasticLoadBalancer
                  ? "Set a Certificate Name Schema so Infisical only manages the specific certificates you intend to, keeping everything else untouched."
                  : "The Certificate Name Schema ensures Infisical only manages the specific certificates you intend to, keeping everything else untouched."}
              </FieldDescription>
              <FieldError errors={[error]} />
            </Field>
          )}
        />
      )}
    </>
  );
};
