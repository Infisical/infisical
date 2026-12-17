import { useReducer, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Stack } from "@infisical/cipher/ui/layout";

import {
  createVaultImportSelection,
  vaultImportSelectionReducer
} from "@app/components/external-migrations/vaultImportSelection";
import { getVaultRoleImportMounts } from "@app/components/external-migrations/VaultRoleImportModal.utils";
import {
  OrgPermissionAppConnectionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { VaultKubernetesAuthRole } from "@app/hooks/api/migration/types";

import { useV4Adapter } from "../../data/adapters";
import { useBillingSubscription } from "../../license/product-icon";
import { useOrgPermission } from "../permissions";
import { toast } from "../toast";

export type VaultImportScope = { organizationId: string } | { projectId: string };

const VaultKubernetesImportDialog = ({
  connections,
  onClose,
  onImport
}: {
  connections: readonly { id: string; name: string }[];
  onClose: () => void;
  onImport: (role: VaultKubernetesAuthRole) => void;
}) => {
  const access = useV4Adapter("access");
  const [state, dispatch] = useReducer(
    vaultImportSelectionReducer<VaultKubernetesAuthRole>,
    connections.map(({ id }) => id),
    createVaultImportSelection<VaultKubernetesAuthRole>
  );
  const { connectionId, namespace, mountPath, selection: role } = state;
  const { data: namespaces } = access.useVaultNamespaces(connectionId ?? undefined);
  const mountsQuery = access.useVaultAuthMounts(
    Boolean(namespace && connectionId),
    namespace ?? undefined,
    "kubernetes",
    connectionId ?? undefined
  );
  const rolesQuery = access.useVaultKubernetesAuthRoles(
    Boolean(namespace && mountPath && connectionId),
    namespace ?? undefined,
    mountPath ?? undefined,
    connectionId ?? undefined
  );
  const mounts = getVaultRoleImportMounts("kubernetesAuth", mountsQuery.data);
  const roles = rolesQuery.data ?? [];

  const load = () => {
    if (!role) return;
    onImport(role);
    onClose();
  };

  let mountReason: string | undefined;
  if (!namespace) mountReason = "Select a namespace first";
  else if (mountsQuery.isPending) mountReason = "Loading auth engines";
  else if (!mounts.length) mountReason = "No Kubernetes auth engines in this namespace";
  let roleReason: string | undefined;
  if (!mountPath) roleReason = "Select an auth engine first";
  else if (rolesQuery.isPending) roleReason = "Loading roles";
  else if (!roles.length) roleReason = "No roles in this auth engine";

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>Load Kubernetes auth from HashiCorp Vault</DialogTitle>
          <DialogDescription>
            Pick a Vault Kubernetes auth role to fill in this form with its settings.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Stack gap={16}>
            <Field label="App connection">
              <Combobox
                label="App connection"
                placeholder="Select app connection"
                value={connectionId ?? undefined}
                options={connections.map((item) => ({ value: item.id, label: item.name }))}
                onChange={(value) => dispatch({ type: "connection", value })}
              />
            </Field>
            <Field label="Namespace">
              <Combobox
                label="Namespace"
                placeholder="Select namespace"
                disabledReason={connectionId ? undefined : "Select an app connection first"}
                value={namespace ?? undefined}
                options={(namespaces ?? []).map((item) => ({
                  value: item.name,
                  label: item.name === "/" ? "root" : item.name
                }))}
                onChange={(value) => dispatch({ type: "namespace", value })}
              />
            </Field>
            <Field label="Auth engine">
              <Combobox
                label="Auth engine"
                placeholder="Select auth engine"
                disabledReason={mountReason}
                value={mountPath ?? undefined}
                options={mounts.map((mount) => ({
                  value: mount.path.replace(/\/$/, ""),
                  label: mount.path.replace(/\/$/, "")
                }))}
                onChange={(value) => dispatch({ type: "mount", value })}
              />
            </Field>
            <Field label="Kubernetes role">
              <Combobox
                label="Kubernetes role"
                placeholder="Select a Kubernetes role"
                disabledReason={roleReason}
                value={role?.name}
                options={roles.map((item) => ({ value: item.name, label: item.name }))}
                onChange={(value) =>
                  dispatch({
                    type: "selection",
                    value: roles.find((item) => item.name === value) ?? null
                  })
                }
              />
            </Field>
          </Stack>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabledReason={role ? undefined : "Select a Kubernetes role first"}
            onClick={load}
          >
            Load
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export const VaultKubernetesImport = ({
  scope,
  onImport
}: {
  scope?: VaultImportScope;
  onImport: (role: VaultKubernetesAuthRole, ipAllowlisting: boolean) => void;
}) => {
  const access = useV4Adapter("access");
  const { permission } = useOrgPermission();
  const subscription = useBillingSubscription();
  const [open, setOpen] = useState(false);
  const projectId = scope && "projectId" in scope ? scope.projectId : undefined;
  const canImport = permission.can(
    OrgPermissionAppConnectionActions.Connect,
    OrgPermissionSubjects.AppConnections
  );
  const { data: projectConnections = [] } = access.useAvailableAppConnections(
    AppConnection.HCVault,
    projectId ?? "",
    { enabled: Boolean(projectId) }
  );
  const { data: orgConnections = [] } = access.useAppConnections(undefined, {
    enabled: !projectId
  });
  const connections = projectId
    ? projectConnections
    : orgConnections.filter(
        (connection) => connection.app === AppConnection.HCVault && !connection.projectId
      );
  if (!scope || !canImport || !connections.length) return null;
  return (
    <>
      <Alert
        tone="info"
        actions={
          <Button variant="outline" size="sm" icon="download" onClick={() => setOpen(true)}>
            Load from Vault
          </Button>
        }
      >
        Load values from HashiCorp Vault
      </Alert>
      {open && (
        <VaultKubernetesImportDialog
          connections={connections}
          onClose={() => setOpen(false)}
          onImport={(role) => {
            onImport(role, Boolean(subscription?.ipAllowlisting));
            toast({
              tone: "neutral",
              title: `Successfully prefilled values from Kubernetes auth role: ${role.name}`
            });
          }}
        />
      )}
    </>
  );
};
