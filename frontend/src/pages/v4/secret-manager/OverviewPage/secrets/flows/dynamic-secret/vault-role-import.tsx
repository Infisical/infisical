import { useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { Alert } from "@infisical/cipher/ui/alert";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Field } from "@infisical/cipher/ui/field";
import { Stack } from "@infisical/cipher/ui/layout";
import { MultiStep } from "@infisical/cipher/ui/multi-step";

import {
  ProjectPermissionAppConnectionActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";
import type {
  VaultDatabaseRole,
  VaultKubernetesRole,
  VaultLdapRole
} from "@app/hooks/api/migration/types";

import { useProjectPermission } from "../../../../../access/permissions";
import { errorMessage, toast } from "../../../../../access/toast";
import { ConnectionCombobox } from "../../../../../components/connection-combobox";
import { ProviderLabel } from "../../../../../components/provider-label";
import { useV4Adapter } from "../../../../../data/adapters";

type RoleOf = {
  sqlDatabase: VaultDatabaseRole;
  cassandra: VaultDatabaseRole;
  ldap: VaultLdapRole;
  kubernetes: VaultKubernetesRole;
};
type Engine = keyof RoleOf;

const engines: Record<Engine, { mountType: string; mountLabel: string; roleLabel: string }> = {
  sqlDatabase: {
    mountType: "database",
    mountLabel: "Database secrets engine",
    roleLabel: "Database role"
  },
  cassandra: {
    mountType: "database",
    mountLabel: "Database secrets engine",
    roleLabel: "Cassandra role"
  },
  ldap: { mountType: "ldap", mountLabel: "LDAP secrets engine", roleLabel: "LDAP role" },
  kubernetes: {
    mountType: "kubernetes",
    mountLabel: "Kubernetes secrets engine",
    roleLabel: "Kubernetes role"
  }
};

const trimSlash = (path: string) => path.replace(/\/$/, "");

type Draft = { connectionId: string; namespace: string; mountPath: string; role: string };

function VaultRoleImportDialog<E extends Engine>({
  engine,
  connections,
  onImport,
  onClose
}: {
  engine: E;
  connections: TAvailableAppConnection[];
  onImport: (role: RoleOf[E]) => void;
  onClose: () => void;
}) {
  const adapter = useV4Adapter("secrets");
  const config = engines[engine];
  const initialConnection = connections.length === 1 ? connections[0].id : "";
  const [draft, setDraft] = useState<Draft>({
    connectionId: initialConnection,
    namespace: "",
    mountPath: "",
    role: ""
  });
  const completed = useRef(false);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty:
      draft.connectionId !== initialConnection ||
      Boolean(draft.namespace || draft.mountPath || draft.role),
    onDiscard: onClose
  });
  const connection = draft.connectionId || undefined;
  const namespace = draft.namespace || undefined;
  const mountPath = draft.mountPath || undefined;
  const rolesEnabled = Boolean(connection && namespace && mountPath);
  const namespaces = adapter.useVaultNamespaces(connection);
  const mounts = adapter.useVaultMounts(Boolean(connection && namespace), namespace, connection);
  const databaseRoles = adapter.useVaultDatabaseRoles(
    rolesEnabled && (engine === "sqlDatabase" || engine === "cassandra"),
    namespace,
    mountPath,
    connection
  );
  const ldapRoles = adapter.useVaultLdapRoles(
    rolesEnabled && engine === "ldap",
    namespace,
    mountPath,
    connection
  );
  const kubernetesRoles = adapter.useVaultKubernetesRoles(
    rolesEnabled && engine === "kubernetes",
    namespace,
    mountPath,
    connection
  );
  let rolesQuery: { data?: { name: string }[]; isPending: boolean; error: unknown } = databaseRoles;
  if (engine === "ldap") rolesQuery = ldapRoles;
  if (engine === "kubernetes") rolesQuery = kubernetesRoles;
  const roles = (rolesQuery.data ?? []).filter(
    (role) =>
      engine !== "cassandra" ||
      (role as VaultDatabaseRole).config.plugin_name?.toLowerCase().includes("cassandra")
  ) as RoleOf[E][];
  const engineMounts = (mounts.data ?? []).filter((mount) => mount.type === config.mountType);
  const noMounts = Boolean(namespace) && !mounts.isPending && !mounts.error && !engineMounts.length;
  const noRoles = rolesEnabled && !rolesQuery.isPending && !rolesQuery.error && !roles.length;

  return (
    <>
      <MultiStep
        variant="dialog"
        open
        title={
          <ProviderLabel kind="app-connection" value={AppConnection.HCVault}>
            Load from HashiCorp Vault
          </ProviderLabel>
        }
        onOpenChange={(next) => {
          if (next || completed.current) return;
          requestDiscard();
        }}
        completeLabel="Load configuration"
        onComplete={() => {
          const role = roles.find((entry) => entry.name === draft.role);
          if (!role) return { fields: { role: `Select a ${config.roleLabel.toLowerCase()}` } };
          completed.current = true;
          onImport(role);
          onClose();
          return true;
        }}
        steps={[
          {
            title: "Role",
            validate: () => {
              const fields: Record<string, string> = {};
              if (!draft.connectionId) fields.connection = "Select a Vault connection";
              if (!draft.namespace) fields.namespace = "Select a namespace";
              if (!draft.mountPath) fields.mount = `Select a ${config.mountLabel.toLowerCase()}`;
              if (!draft.role) fields.role = `Select a ${config.roleLabel.toLowerCase()}`;
              return Object.keys(fields).length ? { fields } : true;
            },
            content: (
              <Stack gap={16}>
                {connections.length > 1 && (
                  <Field label="App connection" name="connection">
                    <ConnectionCombobox
                      label="App connection"
                      placeholder="Select app connection"
                      emptyText="No app connections found"
                      connections={connections}
                      app={AppConnection.HCVault}
                      value={draft.connectionId}
                      onValueChange={(connectionId) =>
                        setDraft({ connectionId, namespace: "", mountPath: "", role: "" })
                      }
                    />
                  </Field>
                )}
                <Field
                  label="Namespace"
                  name="namespace"
                  error={
                    namespaces.error
                      ? (errorMessage(namespaces.error) ?? "Couldn't load Vault namespaces.")
                      : undefined
                  }
                >
                  <Combobox
                    label="Namespace"
                    disabled={!connection}
                    loading={Boolean(connection) && namespaces.isPending}
                    invalid={Boolean(namespaces.error)}
                    placeholder={connection ? "Select namespace" : "Select an app connection first"}
                    emptyText="No Vault namespaces found"
                    options={(namespaces.data ?? []).map((option) => ({
                      value: option.name,
                      label: option.name === "/" ? "root" : option.name
                    }))}
                    value={draft.namespace}
                    onValueChange={(value) =>
                      setDraft((current) => ({
                        ...current,
                        namespace: value,
                        mountPath: "",
                        role: ""
                      }))
                    }
                  />
                </Field>
                <Field
                  label={config.mountLabel}
                  name="mount"
                  description={
                    noMounts
                      ? `This namespace has no ${config.mountLabel.toLowerCase()}s.`
                      : undefined
                  }
                  error={
                    mounts.error
                      ? (errorMessage(mounts.error) ?? "Couldn't load secrets engines.")
                      : undefined
                  }
                >
                  <Combobox
                    label={config.mountLabel}
                    disabled={!namespace || !engineMounts.length}
                    loading={Boolean(connection && namespace) && mounts.isPending}
                    invalid={Boolean(mounts.error)}
                    placeholder={namespace ? "Select secrets engine" : "Select a namespace first"}
                    emptyText="No secrets engines found"
                    options={engineMounts.map((mount) => ({
                      value: trimSlash(mount.path),
                      label: trimSlash(mount.path)
                    }))}
                    value={draft.mountPath}
                    onValueChange={(value) =>
                      setDraft((current) => ({ ...current, mountPath: value, role: "" }))
                    }
                  />
                </Field>
                <Field
                  label={config.roleLabel}
                  name="role"
                  description={noRoles ? "This secrets engine has no matching roles." : undefined}
                  error={
                    rolesQuery.error
                      ? (errorMessage(rolesQuery.error) ?? "Couldn't load Vault roles.")
                      : undefined
                  }
                >
                  <Combobox
                    label={config.roleLabel}
                    disabled={!mountPath || !roles.length}
                    loading={rolesEnabled && rolesQuery.isPending}
                    invalid={Boolean(rolesQuery.error)}
                    placeholder={mountPath ? "Select role" : "Select a secrets engine first"}
                    emptyText="No roles found"
                    options={roles.map((role) => ({ value: role.name, label: role.name }))}
                    value={draft.role}
                    onValueChange={(value) => setDraft((current) => ({ ...current, role: value }))}
                  />
                </Field>
              </Stack>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        title="Discard Vault selection?"
        description="Your selected namespace, secrets engine and role will be lost."
      />
    </>
  );
}

export function VaultRoleImport<E extends Engine>({
  engine,
  projectId,
  onImport
}: {
  engine: E;
  projectId: string;
  onImport: (role: RoleOf[E]) => void;
}) {
  const [open, setOpen] = useState(false);
  const { permission } = useProjectPermission(projectId);
  const canImport =
    permission.can(
      ProjectPermissionAppConnectionActions.Connect,
      ProjectPermissionSub.AppConnections
    ) && permission.can(ProjectPermissionSecretActions.Create, ProjectPermissionSub.Secrets);
  const { data: connections = [] } = useV4Adapter("secrets").useImportConnections(
    AppConnection.HCVault,
    projectId,
    { enabled: canImport }
  );
  if (!canImport || !connections.length) return null;
  return (
    <>
      <Alert
        tone="info"
        actions={
          <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
            Load from Vault
          </Button>
        }
      >
        Load values from a HashiCorp Vault role.
      </Alert>
      {open && (
        <VaultRoleImportDialog
          engine={engine}
          connections={connections}
          onImport={(role) => {
            try {
              onImport(role);
              toast({ tone: "ok", title: "Loaded configuration from HashiCorp Vault" });
            } catch {
              toast({ tone: "bad", title: "Couldn't load configuration from HashiCorp Vault" });
            }
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
