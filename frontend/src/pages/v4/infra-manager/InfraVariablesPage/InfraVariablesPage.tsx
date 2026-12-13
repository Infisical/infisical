import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { Meta } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useParams } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  formatInfraRelativeTime,
  INFRA_CREDENTIAL_PROVIDER_DISPLAY,
  InfraVariableCategory,
  InfraVariableSource,
  type TInfraDynamicCredential,
  type TInfraVariable
} from "@app/hooks/api/infraManager";

import { saved } from "../../access/toast";
import { providerMedia } from "../../components/provider-label";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { CREDENTIAL_CONNECTION_APP, CredentialSheet } from "../resources/credential-sheet";
import { VariableSheet } from "../resources/variable-sheet";

const route = v4Path("/organizations/$orgId/projects/infra-management/$projectId/variables");

type Deleting =
  | { kind: "variable"; item: TInfraVariable }
  | { kind: "credential"; item: TInfraDynamicCredential };

const variableValue = (variable: TInfraVariable) => {
  if (variable.source === InfraVariableSource.InfisicalSecret && variable.secretRef) {
    const { projectName, environment, secretPath, secretKey } = variable.secretRef;
    return `${projectName} / ${environment} ${secretPath.replace(/\/$/, "")}/${secretKey}`;
  }
  return variable.sensitive ? "••••••••••••" : variable.value;
};

const variableBadges = (variable: TInfraVariable) => (
  <>
    {variable.hcl && <Badge tone="outline">HCL</Badge>}
    {variable.sensitive && <Badge tone="warn">Sensitive</Badge>}
  </>
);

export const InfraVariablesPage = () => {
  const { projectId } = useParams({ from: route });
  const { useWorkspace, actions } = useV4Adapter("infraManager");
  const { variables, credentials } = useWorkspace(projectId);
  const [tab, setTab] = useState("variables");
  const [variableSheet, setVariableSheet] = useState<{ variable?: TInfraVariable }>();
  const [credentialSheet, setCredentialSheet] = useState<{
    credential?: TInfraDynamicCredential;
  }>();
  const [deleting, setDeleting] = useState<Deleting>();

  const variableColumns: DataTableColumn<TInfraVariable>[] = [
    {
      id: "key",
      header: "Key",
      primary: true,
      mono: true,
      width: 320,
      text: (variable) => variable.key,
      secondary: (variable) => variable.description || undefined,
      badges: variableBadges
    },
    {
      id: "category",
      header: "Category",
      width: 144,
      render: (variable) => (
        <Badge tone="soft">
          {variable.category === InfraVariableCategory.Terraform ? "Terraform" : "Environment"}
        </Badge>
      )
    },
    {
      id: "value",
      header: "Value",
      grow: true,
      minWidth: 280,
      render: (variable) =>
        variable.source === InfraVariableSource.InfisicalSecret ? (
          <Inline gap={8}>
            <Badge tone="accent" icon="link">
              Infisical secret
            </Badge>
            <Meta mono truncate>
              {variableValue(variable)}
            </Meta>
          </Inline>
        ) : (
          <Meta mono truncate>
            {variableValue(variable)}
          </Meta>
        )
    },
    {
      id: "updated",
      header: "Updated",
      width: 120,
      text: (variable) => formatInfraRelativeTime(variable.updatedAt)
    }
  ];
  const variableActions: DataTableRowActions<TInfraVariable> = {
    menuLabel: "Variable options",
    inline: [
      {
        label: "Edit variable",
        icon: "pencil",
        onSelect: (variable) => setVariableSheet({ variable })
      }
    ],
    renderMenu: (variable) => (
      <DropdownMenuItem
        variant="destructive"
        onSelect={() => setDeleting({ kind: "variable", item: variable })}
      >
        <Icon name="trash" />
        Delete variable
      </DropdownMenuItem>
    )
  };

  const credentialColumns: DataTableColumn<TInfraDynamicCredential>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      width: 280,
      text: (credential) => credential.name,
      secondary: (credential) => INFRA_CREDENTIAL_PROVIDER_DISPLAY[credential.provider].label,
      render: (credential) => (
        <Inline gap={8}>
          {providerMedia("app-connection", CREDENTIAL_CONNECTION_APP[credential.provider])}
          {credential.name}
        </Inline>
      )
    },
    {
      id: "principal",
      header: "Assumes",
      grow: true,
      mono: true,
      minWidth: 280,
      text: (credential) => credential.principal,
      secondary: (credential) => `via ${credential.connectionName}`
    },
    {
      id: "phases",
      header: "Issued during",
      width: 160,
      render: (credential) => (
        <Inline gap={4}>
          {credential.phases.map((phase) => (
            <Badge key={phase} tone="soft">
              {phase === "plan" ? "Plan" : "Apply"}
            </Badge>
          ))}
        </Inline>
      )
    },
    {
      id: "ttl",
      header: "Lifetime",
      width: 112,
      text: (credential) => `${credential.ttlMinutes}m`
    },
    {
      id: "issued",
      header: "Last issued",
      width: 128,
      text: (credential) => formatInfraRelativeTime(credential.lastIssuedAt)
    }
  ];
  const credentialActions: DataTableRowActions<TInfraDynamicCredential> = {
    menuLabel: "Credential options",
    inline: [
      {
        label: "Edit credential",
        icon: "pencil",
        onSelect: (credential) => setCredentialSheet({ credential })
      }
    ],
    renderMenu: (credential) => (
      <DropdownMenuItem
        variant="destructive"
        onSelect={() => setDeleting({ kind: "credential", item: credential })}
      >
        <Icon name="trash" />
        Delete credential
      </DropdownMenuItem>
    )
  };

  const isVariables = tab === "variables";
  const deletingName =
    deleting?.kind === "variable" ? deleting.item.key : (deleting?.item.name ?? "");

  return (
    <TooltipProvider>
      <PageTitle title="Variables" />
      <Stack gap={24}>
        <PageHeader
          title="Variables"
          description="Inputs and credentials every run in this project receives."
          actions={
            isVariables ? (
              <Button variant="accent" icon="plus" onClick={() => setVariableSheet({})}>
                Add variable
              </Button>
            ) : (
              <Button variant="accent" icon="plus" onClick={() => setCredentialSheet({})}>
                Add credential
              </Button>
            )
          }
          tabs={
            <Tabs
              label="Variable views"
              value={tab}
              onChange={setTab}
              tabs={[
                { value: "variables", label: "Variables", count: variables.length },
                { value: "credentials", label: "Dynamic credentials", count: credentials.length }
              ]}
            />
          }
        />
        {isVariables ? (
          <DataTable
            label="Variables"
            rows={variables}
            columns={variableColumns}
            getRowId={(variable) => variable.id}
            rowLabel={(variable) => variable.key}
            rowActions={variableActions}
            stackBelow={720}
            empty={
              <EmptyState
                icon="braces"
                title="No variables yet"
                description="Add Terraform or environment variables, or link a secret from Secret Manager."
                actions={
                  <Button variant="accent" icon="plus" onClick={() => setVariableSheet({})}>
                    Add variable
                  </Button>
                }
              />
            }
          />
        ) : (
          <DataTable
            label="Dynamic credentials"
            rows={credentials}
            columns={credentialColumns}
            getRowId={(credential) => credential.id}
            rowLabel={(credential) => credential.name}
            rowActions={credentialActions}
            stackBelow={720}
            empty={
              <EmptyState
                icon="key"
                title="No dynamic credentials"
                description="Issue short-lived AWS, GCP or Azure credentials to each run instead of storing keys."
                actions={
                  <Button variant="accent" icon="plus" onClick={() => setCredentialSheet({})}>
                    Add credential
                  </Button>
                }
              />
            }
          />
        )}
      </Stack>
      {variableSheet && (
        <VariableSheet
          projectId={projectId}
          variable={variableSheet.variable}
          takenKeys={variables
            .filter((variable) => variable.id !== variableSheet.variable?.id)
            .map((variable) => `${variable.category}:${variable.key}`)}
          onOpenChange={(open) => !open && setVariableSheet(undefined)}
        />
      )}
      {credentialSheet && (
        <CredentialSheet
          projectId={projectId}
          credential={credentialSheet.credential}
          onOpenChange={(open) => !open && setCredentialSheet(undefined)}
        />
      )}
      <AlertDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => !open && setDeleting(undefined)}
      >
        <AlertDialogContent tone="danger">
          <AlertDialogHeader>
            <AlertDialogTitle>{`Delete ${deletingName}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {deleting?.kind === "variable"
                ? "Runs started after this no longer receive the variable."
                : "Runs started after this no longer receive these credentials."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!deleting) return;
                if (deleting.kind === "variable")
                  actions.deleteVariable(projectId, deleting.item.id);
                else actions.deleteCredential(projectId, deleting.item.id);
                saved(`${deletingName} deleted`);
                setDeleting(undefined);
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </TooltipProvider>
  );
};
