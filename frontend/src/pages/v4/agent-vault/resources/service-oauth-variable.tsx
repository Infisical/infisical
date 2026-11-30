import { useState } from "react";
import { Combobox, type ComboboxOption } from "@infisical/cipher/ui/combobox";
import { Field } from "@infisical/cipher/ui/field";

import { storedOAuthVariableKey } from "@app/components/agent-vault/service-sheet/serviceSchema";
import {
  ProjectPermissionAgentVaultVariableActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  AgentVaultOauthStatus,
  AgentVaultVariableScope,
  AgentVaultVariableType
} from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";
import { useDebounce } from "@app/hooks/useDebounce";

import { useProjectPermission } from "../../access/permissions";
import { useV4Adapter } from "../../data/adapters";
import { OAUTH_STATUS_TEXT } from "./agent-vault-utils";
import { OAuthVariableSheet } from "./oauth-variable-sheet";
import type { TServiceFormApi } from "./service-form";

export const OAuthVariableField = ({
  projectId,
  service,
  api
}: {
  projectId: string;
  service?: TAgentVaultService;
  api: TServiceFormApi;
}) => {
  const { form, set, err } = api;
  const resources = useV4Adapter("agentVaultResources");
  const { permission } = useProjectPermission(projectId);
  const canList =
    permission.can(
      ProjectPermissionAgentVaultVariableActions.Read,
      ProjectPermissionSub.AgentVaultVariables
    ) &&
    permission.can(
      ProjectPermissionAgentVaultVariableActions.ReadValue,
      ProjectPermissionSub.AgentVaultVariables
    );

  const canCreate =
    canList &&
    permission.can(
      ProjectPermissionAgentVaultVariableActions.Create,
      ProjectPermissionSub.AgentVaultVariables
    );
  const [isCreating, setIsCreating] = useState(false);
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search, 200);
  const { data, isPending, error } = resources.useVariables(
    projectId,
    {
      scope: AgentVaultVariableScope.Global,
      type: AgentVaultVariableType.OAuth,
      search: debouncedSearch.trim() || undefined,
      limit: 100
    },
    { enabled: canList, refetchOnWindowFocus: true }
  );
  const variables = data?.variables ?? [];
  const selectedKey = form.oauthVariableKey;
  const selectedStatus = variables.find((variable) => variable.key === selectedKey)?.oauth?.status;
  const options: ComboboxOption[] = variables.map((variable) => ({
    value: variable.key,
    label: variable.key,
    meta:
      variable.oauth?.status && variable.oauth.status !== AgentVaultOauthStatus.Connected
        ? OAUTH_STATUS_TEXT[variable.oauth.status]
        : undefined
  }));
  if (selectedKey && !options.some((option) => option.value === selectedKey))
    options.unshift({ value: selectedKey, label: selectedKey });

  const description = (() => {
    if (!canList)
      return storedOAuthVariableKey(service)
        ? "Changing it takes permission to read variables and their values."
        : "Choosing one takes permission to read variables and their values.";
    if (selectedStatus && selectedStatus !== AgentVaultOauthStatus.Connected)
      return `Agents can't use this service until ${selectedKey} is authorized on the Variables page.`;
    return "The service sends the variable's access token, and refreshes it when it expires.";
  })();

  return (
    <>
      <Field label="OAuth variable" description={description} error={err("oauthVariableKey")} wide>
        <Combobox
          label="OAuth variable"
          mono
          placeholder="Select an OAuth variable"
          emptyText={
            error
              ? "Couldn't load OAuth variables. Close this sheet and open it again to retry."
              : "No OAuth variables found."
          }
          options={options}
          value={selectedKey}
          disabled={!canList}
          invalid={Boolean(err("oauthVariableKey"))}
          loading={canList && (isPending || search !== debouncedSearch)}
          onSearch={setSearch}
          onChange={(key) => set("oauthVariableKey", key)}
          creation={
            canCreate && !error
              ? {
                  mode: "action",
                  label: "Create OAuth variable",
                  onSelect: () => setIsCreating(true)
                }
              : undefined
          }
        />
      </Field>
      {isCreating && (
        <OAuthVariableSheet
          projectId={projectId}
          onCreated={(variable) => set("oauthVariableKey", variable.key)}
          onOpenChange={(open) => !open && setIsCreating(false)}
        />
      )}
    </>
  );
};
