import { Detail, DetailLabel, DetailValue } from "@app/components/v3";
import { WINDOWS_CERTIFICATE_STORE_LABELS } from "@app/helpers/pkiSyncs";
import { TWindowsCertificateStorePkiSync } from "@app/hooks/api/pkiSyncs/types/windows-certificate-store-sync";

type Props = {
  pkiSync: TWindowsCertificateStorePkiSync;
};

export const WindowsCertificateStorePkiSyncDestinationSection = ({ pkiSync }: Props) => {
  const accounts = pkiSync.syncOptions.privateKeyAccess ?? [];

  return (
    <>
      {pkiSync.destinationConfig.host && (
        <Detail>
          <DetailLabel>Target Host</DetailLabel>
          <DetailValue className="wrap-anywhere">{pkiSync.destinationConfig.host}</DetailValue>
        </Detail>
      )}
      <Detail>
        <DetailLabel>Certificate Store</DetailLabel>
        <DetailValue>
          {WINDOWS_CERTIFICATE_STORE_LABELS[pkiSync.destinationConfig.store]}
        </DetailValue>
      </Detail>
      <Detail>
        <DetailLabel>Private Key Export</DetailLabel>
        <DetailValue>
          {pkiSync.syncOptions.allowPrivateKeyExport ? "Allowed" : "Not allowed"}
        </DetailValue>
      </Detail>
      <Detail>
        <DetailLabel>Private Key Access</DetailLabel>
        <DetailValue className="wrap-anywhere">
          {accounts.length ? accounts.map((a) => a.identity).join(", ") : "No accounts added"}
        </DetailValue>
      </Detail>
    </>
  );
};
