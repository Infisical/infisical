import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { MultiSelect } from "@infisical/cipher/ui/multi-select";
import { Select } from "@infisical/cipher/ui/select";
import { SmallText } from "@infisical/cipher/ui/text";

import { AgentVaultCredentialType } from "@app/hooks/api/agentVault/enums";
import { AppConnection } from "@app/hooks/api/appConnections/enums";

import { ConnectionCombobox } from "../../components/connection-combobox";
import { useV4Adapter } from "../../data/adapters";
import type { AgentVaultResourcesAdapter } from "../../data/agent-vault-resources/contract";
import type { TServiceFormApi } from "./service-form";

export const GitHubCredentialFields = ({
  projectId,
  installation,
  api
}: {
  projectId: string;
  installation: ReturnType<AgentVaultResourcesAdapter["useGitHubInstallation"]>;
  api: TServiceFormApi;
}) => {
  const {
    form: { githubCredential: credential },
    set,
    err
  } = api;
  const resources = useV4Adapter("agentVaultResources");
  const connections = resources.useGitHubConnections(projectId);
  const approved = installation.data;
  const canRead =
    approved?.permissions.contents === "read" || approved?.permissions.contents === "write";

  const connectionError = () => {
    if (connections.error) return "Couldn't load GitHub connections.";
    if (installation.error)
      return "Choose a GitHub App installed on a personal GitHub.com account.";
    if (credential && approved && !canRead) return "This GitHub App needs Contents access.";
    return err("githubCredential");
  };

  return (
    <Stack gap={12}>
      <Field
        label="GitHub App connection"
        error={connectionError()}
        description="First configure a GitHub App for a personal GitHub.com account in App Connections."
      >
        <ConnectionCombobox
          app={AppConnection.GitHub}
          connections={connections.data ?? []}
          label="GitHub App connection"
          value={credential?.connectionId ?? ""}
          placeholder="Choose a connection"
          searchPlaceholder="Search connections"
          loading={connections.isPending}
          emptyText="No GitHub connections available"
          onChange={(connectionId) =>
            set("githubCredential", {
              type: AgentVaultCredentialType.GitHubApp,
              connectionId,
              repositories: { type: "selected", ids: [] },
              permissions: { contents: "read" },
              maxSessionSeconds: 900
            })
          }
        />
      </Field>
      {credential && approved && canRead && (
        <>
          <Field label={`Repositories on ${approved.account.login}`}>
            <MultiSelect
              label="Repositories"
              placeholder="Choose repositories"
              options={approved.repositories.map(({ id, fullName }) => ({
                value: String(id),
                label: fullName
              }))}
              value={credential.repositories.ids.map(String)}
              onChange={(ids) =>
                set("githubCredential", {
                  ...credential,
                  repositories: { type: "selected", ids: ids.map(Number) }
                })
              }
            />
          </Field>
          <Field
            label="Contents"
            description="Write access allows changes to both code and releases."
          >
            <Select
              label="Contents"
              value={credential.permissions.contents}
              options={[
                { value: "read", label: "Read only" },
                {
                  value: "write",
                  label: "Read and write",
                  disabledReason:
                    approved.permissions.contents === "write"
                      ? undefined
                      : "The installation only allows reads."
                }
              ]}
              onChange={(value) =>
                set("githubCredential", {
                  ...credential,
                  permissions: { contents: value === "write" ? "write" : "read" }
                })
              }
            />
          </Field>
          <Field
            label="Maximum session length (minutes)"
            description="Limit sessions to 1–60 minutes or until the GitHub token expires, whichever comes first."
          >
            <Input
              aria-label="Maximum session length (minutes)"
              type="number"
              min={1}
              max={60}
              value={credential.maxSessionSeconds ? credential.maxSessionSeconds / 60 : ""}
              onChange={(event) =>
                set("githubCredential", {
                  ...credential,
                  maxSessionSeconds: Number(event.target.value) * 60
                })
              }
            />
          </Field>
        </>
      )}
      <SmallText muted>
        Add this service to an access bundle and grant the bundle directly to a user or machine
        identity. GitHub services in one session must use the same connection, repositories and
        permissions.
      </SmallText>
    </Stack>
  );
};
