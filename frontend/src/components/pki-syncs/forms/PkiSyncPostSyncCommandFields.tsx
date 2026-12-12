import { useFormContext } from "react-hook-form";

import {
  getHostCommandVariables,
  POST_SYNC_COMMAND_VARIABLE_DESCRIPTIONS
} from "@app/helpers/pkiSyncs";
import { PkiSync } from "@app/hooks/api/pkiSyncs";

import { HostCommandField } from "./HostCommandField";
import { TPkiSyncForm } from "./schemas/pki-sync-schema";

const COMMAND_PLACEHOLDERS: Partial<Record<PkiSync, string>> = {
  [PkiSync.LinuxServer]: "cp {{certificatePath}} /etc/nginx/ssl/live.pem && systemctl reload nginx",
  [PkiSync.WindowsServer]: 'Restart-Service -Name "W3SVC"',
  [PkiSync.WindowsCertificateStore]: 'Restart-Service -Name "W3SVC"'
};

type Props = {
  destination?: PkiSync;
  canEditCommand?: boolean;
};

export const PkiSyncPostSyncCommandFields = ({ destination, canEditCommand }: Props) => {
  const { watch } = useFormContext<TPkiSyncForm>();
  const effectiveDestination = destination ?? watch("destination");
  const isStore = effectiveDestination === PkiSync.WindowsCertificateStore;

  return (
    <HostCommandField
      name="syncOptions.postSyncCommand"
      id="post-sync-command"
      label="Post-sync command"
      descriptions={POST_SYNC_COMMAND_VARIABLE_DESCRIPTIONS}
      placeholder={COMMAND_PLACEHOLDERS[effectiveDestination]}
      canEditCommand={canEditCommand}
      allowedVariables={getHostCommandVariables(effectiveDestination)}
      tooltipFooter={
        <>
          Type <span className="font-mono">{"{{"}</span> in the command to pick one. Each variable
          is replaced with its value before the command is sent to the host, and is inserted already
          quoted, so do not wrap one in quotes yourself. Do not paste secrets into the command.
        </>
      }
      description={`Runs on the host after a certificate is delivered, usually to reload the service that uses it. Runs once per sync that ${
        isStore ? "installs a certificate" : "writes a file"
      }, using the sync's own account. If it fails, or does not finish within 30 seconds, the sync is marked failed.${
        isStore
          ? " It runs before any old certificate is deleted, and if it fails, nothing is deleted on that run. Use {{thumbprint}} to point a service such as Remote Desktop or SQL Server at the new certificate."
          : ""
      }`}
      noPermissionDescription="You do not have permission to set a post-sync command on this sync. Ask an administrator to change it."
    />
  );
};
