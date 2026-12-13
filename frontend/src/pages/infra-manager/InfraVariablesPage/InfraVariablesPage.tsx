import { useState } from "react";
import {
  KeyRoundIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
  VariableIcon
} from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import {
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmationAlertDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  PageHeader,
  ProviderIcon,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsList,
  TabsTrigger
} from "@app/components/v3";
import { useProject } from "@app/context";
import { APP_CONNECTION_MAP } from "@app/helpers/appConnections";
import {
  formatInfraRelativeTime,
  INFRA_CREDENTIAL_PROVIDER_DISPLAY,
  infraManagerActions,
  InfraVariableCategory,
  InfraVariableSource,
  TInfraDynamicCredential,
  TInfraVariable,
  useInfraWorkspace
} from "@app/hooks/api/infraManager";
import { ProjectType } from "@app/hooks/api/projects/types";

import { CREDENTIAL_CONNECTION_APP, CredentialSheet } from "./components/CredentialSheet";
import { VariableSheet } from "./components/VariableSheet";

const CATEGORY_TABS: Record<InfraVariableCategory, string> = {
  [InfraVariableCategory.Terraform]: "Terraform Variables",
  [InfraVariableCategory.Environment]: "Environment Variables"
};

const VariableValue = ({ variable }: { variable: TInfraVariable }) => {
  if (variable.source === InfraVariableSource.InfisicalSecret && variable.secretRef) {
    const { projectName, environment, secretPath, secretKey } = variable.secretRef;
    return (
      <span className="flex items-center gap-2 text-sm">
        <KeyRoundIcon className="size-3.5 shrink-0 text-muted" />
        <span className="truncate font-mono text-xs">
          {projectName} / {environment} {secretPath.replace(/\/$/, "")}/{secretKey}
        </span>
      </span>
    );
  }
  return (
    <span className="block max-w-96 truncate font-mono text-xs">
      {variable.sensitive
        ? "••••••••••••"
        : variable.value || <span className="text-muted">Empty</span>}
    </span>
  );
};

const RowActions = ({
  label,
  onEdit,
  onDelete
}: {
  label: string;
  onEdit: () => void;
  onDelete: () => void;
}) => (
  <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <IconButton variant="ghost" size="xs" aria-label={label}>
        <MoreHorizontalIcon />
      </IconButton>
    </DropdownMenuTrigger>
    <DropdownMenuContent sideOffset={2} align="end">
      <DropdownMenuItem onClick={onEdit}>
        <PencilIcon />
        Edit
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem variant="danger" onClick={onDelete}>
        <TrashIcon />
        Delete
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
);

export const InfraVariablesPage = () => {
  const { projectId } = useProject();
  const { variables, credentials } = useInfraWorkspace(projectId);
  const [category, setCategory] = useState(InfraVariableCategory.Terraform);
  const [variableSheet, setVariableSheet] = useState<{ variable: TInfraVariable | null } | null>(
    null
  );
  const [credentialSheet, setCredentialSheet] = useState<{
    credential: TInfraDynamicCredential | null;
  } | null>(null);
  const [variableToDelete, setVariableToDelete] = useState<TInfraVariable | null>(null);
  const [credentialToDelete, setCredentialToDelete] = useState<TInfraDynamicCredential | null>(
    null
  );

  const displayed = variables.filter((variable) => variable.category === category);

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col gap-5">
      <PageTitle title="Variables" />
      <PageHeader
        scope={ProjectType.InfraManager}
        icon={VariableIcon}
        title="Variables"
        description="Inputs, secrets and cloud credentials that every run in this project receives."
      />

      <Card>
        <CardHeader>
          <CardTitle>Dynamic Credentials</CardTitle>
          <CardDescription>
            Short-lived cloud credentials issued for each run and revoked when it ends, so providers
            never need stored access keys.
          </CardDescription>
          <CardAction>
            <Button variant="project" onClick={() => setCredentialSheet({ credential: null })}>
              <PlusIcon />
              Add Credential
            </Button>
          </CardAction>
        </CardHeader>
        {credentials.length === 0 ? (
          <CardContent>
            <Empty className="border">
              <EmptyHeader>
                <EmptyTitle>No dynamic credentials</EmptyTitle>
                <EmptyDescription>
                  Add one so runs can authenticate to AWS, GCP or Azure without long-lived keys.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </CardContent>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Connection</TableHead>
                <TableHead className="w-1/3">Assumes</TableHead>
                <TableHead>Lifetime</TableHead>
                <TableHead>Issued During</TableHead>
                <TableHead>Last Issued</TableHead>
                <TableHead variant="action" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {credentials.map((credential) => {
                const app = APP_CONNECTION_MAP[CREDENTIAL_CONNECTION_APP[credential.provider]];
                return (
                  <TableRow key={credential.id}>
                    <TableCell>
                      <span className="flex items-center gap-2">
                        <ProviderIcon
                          alt={INFRA_CREDENTIAL_PROVIDER_DISPLAY[credential.provider].label}
                          icon={app.image}
                          className="w-4 shrink-0"
                        />
                        {credential.name}
                      </span>
                    </TableCell>
                    <TableCell>{credential.connectionName}</TableCell>
                    <TableCell>
                      <span
                        className="block max-w-96 truncate font-mono text-xs"
                        title={credential.principal}
                      >
                        {credential.principal}
                      </span>
                    </TableCell>
                    <TableCell>{credential.ttlMinutes}m</TableCell>
                    <TableCell>
                      <span className="flex gap-1">
                        {credential.phases.map((phase) => (
                          <Badge key={phase} variant="neutral" className="capitalize">
                            {phase}
                          </Badge>
                        ))}
                      </span>
                    </TableCell>
                    <TableCell className="text-sm text-muted">
                      {formatInfraRelativeTime(credential.lastIssuedAt)}
                    </TableCell>
                    <TableCell variant="action">
                      <RowActions
                        label="Open credential actions"
                        onEdit={() => setCredentialSheet({ credential })}
                        onDelete={() => setCredentialToDelete(credential)}
                      />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Variables</CardTitle>
          <CardDescription>
            Terraform variables set inputs your configuration declares. Environment variables are
            set in the shell that runs each plan and apply. Either can read from an Infisical
            secret.
          </CardDescription>
          <CardAction>
            <Button variant="project" onClick={() => setVariableSheet({ variable: null })}>
              <PlusIcon />
              Add Variable
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          <Tabs
            value={category}
            onValueChange={(value) => setCategory(value as InfraVariableCategory)}
          >
            <TabsList>
              {Object.values(InfraVariableCategory).map((value) => (
                <TabsTrigger key={value} value={value}>
                  {CATEGORY_TABS[value]}
                  <span className="text-xs text-muted">
                    {variables.filter((variable) => variable.category === value).length}
                  </span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </CardContent>
        {displayed.length === 0 ? (
          <CardContent>
            <Empty className="border">
              <EmptyHeader>
                <EmptyTitle>No {CATEGORY_TABS[category].toLowerCase()}</EmptyTitle>
                <EmptyDescription>Add one to pass it to every run.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </CardContent>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-1/4">Key</TableHead>
                <TableHead className="w-2/5">Value</TableHead>
                <TableHead>Source</TableHead>
                <TableHead>Updated</TableHead>
                <TableHead variant="action" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {displayed.map((variable) => (
                <TableRow key={variable.id}>
                  <TableCell>
                    <span className="flex flex-col gap-0.5">
                      <span className="flex items-center gap-2 font-mono text-sm">
                        {variable.key}
                        {variable.hcl && <Badge variant="neutral">HCL</Badge>}
                        {variable.sensitive && <Badge variant="neutral">Sensitive</Badge>}
                      </span>
                      {variable.description && (
                        <span className="text-xs text-muted">{variable.description}</span>
                      )}
                    </span>
                  </TableCell>
                  <TableCell>
                    <VariableValue variable={variable} />
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant={
                        variable.source === InfraVariableSource.InfisicalSecret
                          ? "project"
                          : "neutral"
                      }
                    >
                      {variable.source === InfraVariableSource.InfisicalSecret
                        ? "Infisical secret"
                        : "Static"}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-sm text-muted">
                    {formatInfraRelativeTime(variable.updatedAt)}
                  </TableCell>
                  <TableCell variant="action">
                    <RowActions
                      label="Open variable actions"
                      onEdit={() => setVariableSheet({ variable })}
                      onDelete={() => setVariableToDelete(variable)}
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>

      <VariableSheet
        isOpen={Boolean(variableSheet)}
        onOpenChange={(isOpen) => !isOpen && setVariableSheet(null)}
        variable={variableSheet?.variable ?? null}
        defaultCategory={category}
      />
      <CredentialSheet
        isOpen={Boolean(credentialSheet)}
        onOpenChange={(isOpen) => !isOpen && setCredentialSheet(null)}
        credential={credentialSheet?.credential ?? null}
      />
      <ConfirmationAlertDialog
        isOpen={Boolean(variableToDelete)}
        onOpenChange={(isOpen) => !isOpen && setVariableToDelete(null)}
        title={`Delete "${variableToDelete?.key}"`}
        description="Runs stop receiving this variable. This cannot be undone."
        confirmKey={variableToDelete?.key ?? ""}
        onConfirm={() => {
          if (!variableToDelete) return;
          infraManagerActions.deleteVariable(projectId, variableToDelete.id);
          createNotification({
            text: `Variable "${variableToDelete.key}" deleted`,
            type: "success"
          });
          setVariableToDelete(null);
        }}
      />
      <ConfirmationAlertDialog
        isOpen={Boolean(credentialToDelete)}
        onOpenChange={(isOpen) => !isOpen && setCredentialToDelete(null)}
        title={`Delete "${credentialToDelete?.name}"`}
        description="Runs stop receiving this credential, so providers that rely on it fail to authenticate. This cannot be undone."
        confirmKey={credentialToDelete?.name ?? ""}
        onConfirm={() => {
          if (!credentialToDelete) return;
          infraManagerActions.deleteCredential(projectId, credentialToDelete.id);
          createNotification({
            text: `Dynamic credential "${credentialToDelete.name}" deleted`,
            type: "success"
          });
          setCredentialToDelete(null);
        }}
      />
    </div>
  );
};
