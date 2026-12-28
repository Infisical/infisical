import {
  getHostCommandVariables,
  POST_SYNC_COMMAND_VARIABLE_DESCRIPTIONS
} from "@app/helpers/pkiSyncs";
import { PkiSync } from "@app/hooks/api/pkiSyncs/enums";

import { useDraftValue } from "../fields";
import { HostCommandField } from "./host-command-field";

const COMMAND_PLACEHOLDERS: Partial<Record<PkiSync, string>> = {
  [PkiSync.LinuxServer]: "cp {{certificatePath}} /etc/nginx/ssl/live.pem && systemctl reload nginx",
  [PkiSync.WindowsServer]: 'Restart-Service -Name "W3SVC"',
  [PkiSync.WindowsCertificateStore]: 'Restart-Service -Name "W3SVC"'
};

export function PkiSyncPostSyncCommandFields({
  destination,
  canEditCommand
}: {
  destination?: PkiSync;
  canEditCommand?: boolean;
}) {
  const watchedDestination = useDraftValue<PkiSync>("destination");
  const effectiveDestination = destination ?? watchedDestination;
  const isStore = effectiveDestination === PkiSync.WindowsCertificateStore;
  return (
    <HostCommandField
      name="syncOptions.postSyncCommand"
      label="Post-sync command"
      descriptions={POST_SYNC_COMMAND_VARIABLE_DESCRIPTIONS}
      placeholder={COMMAND_PLACEHOLDERS[effectiveDestination]}
      canEditCommand={canEditCommand}
      allowedVariables={getHostCommandVariables(effectiveDestination)}
      tooltipFooter="Type {{ in the command to pick one. Each variable is replaced with its value before the command is sent to the host, and is inserted already quoted, so do not wrap one in quotes yourself. Do not paste secrets into the command."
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
}
