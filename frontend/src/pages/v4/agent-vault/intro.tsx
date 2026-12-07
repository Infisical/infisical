import { Alert } from "@infisical/cipher/ui/alert";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";

import { useLocalStorageState } from "@app/hooks";

const DOCS = "https://infisical.com/docs/documentation/platform/agent-vault";

export const useAgentVaultIntroDismissed = () =>
  useLocalStorageState("agentVaultIntroDismissed", false);

export const AgentVaultIntro = () => {
  const [dismissed, setDismissed] = useAgentVaultIntroDismissed();
  if (dismissed) return null;
  return (
    <Alert
      tone="neutral"
      title="How Agent Vault works"
      badges={<DocumentationLink href={`${DOCS}/overview`} subject="Agent Vault" />}
      onDismiss={() => setDismissed(true)}
    >
      Agents hold no credentials. Grant an access bundle, start a session, and the proxy adds the
      real credential on the way out, only for the services you allowed and only until the session
      expires. To try it end to end, follow the{" "}
      <a
        // v4-check-ignore hand-built-docs-link -- inline link inside an instructional sentence
        href={`${DOCS}/quickstart`}
        target="_blank"
        rel="noopener noreferrer"
      >
        quickstart
      </a>
      .
    </Alert>
  );
};
