import { useId } from "react";

import {
  Field,
  FieldContent,
  FieldLabel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@app/components/v3";
import { AgentVaultVariableScope, AgentVaultVariableType } from "@app/hooks/api/agentVault/enums";
import { useListAgentVaultVariables } from "@app/hooks/api/agentVault/queries";

export enum OAuthSource {
  ConnectHere = "connect-here",
  Variable = "variable"
}

export const OAUTH_SOURCE_LABELS: Record<OAuthSource, string> = {
  [OAuthSource.ConnectHere]: "Connect Here",
  [OAuthSource.Variable]: "Use an OAuth Variable"
};

type Props = {
  projectId: string;
  usesVariable: boolean;
  onChange: (source: OAuthSource) => void;
};

/**
 * Whether a service signs in to OAuth itself or uses an OAuth variable's sign-in. Only a project that already has an
 * OAuth variable can still pick one, so elsewhere it renders nothing and the service signs in itself. A service that
 * uses one keeps the choice.
 */
export const OAuthSourceSelect = ({ projectId, usesVariable, onChange }: Props) => {
  const labelId = useId();
  const { data: oauthVariables } = useListAgentVaultVariables(projectId, {
    scope: AgentVaultVariableScope.Global,
    type: AgentVaultVariableType.OAuth,
    limit: 1
  });
  if (!usesVariable && !(oauthVariables?.totalCount ?? 0)) return null;
  return (
    <Field>
      <FieldLabel id={labelId}>Sign-in</FieldLabel>
      <FieldContent>
        <Select
          value={usesVariable ? OAuthSource.Variable : OAuthSource.ConnectHere}
          onValueChange={(value) => onChange(value as OAuthSource)}
        >
          <SelectTrigger aria-labelledby={labelId} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper">
            {Object.values(OAuthSource).map((source) => (
              <SelectItem key={source} value={source}>
                {OAUTH_SOURCE_LABELS[source]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FieldContent>
    </Field>
  );
};
