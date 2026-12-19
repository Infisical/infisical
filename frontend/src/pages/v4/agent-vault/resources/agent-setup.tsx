import { useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { CodeBlock } from "@infisical/cipher/ui/code-block";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Select } from "@infisical/cipher/ui/select";
import { Snippet } from "@infisical/cipher/ui/snippet";
import { Tabs } from "@infisical/cipher/ui/tabs";

import { useTimedReset } from "@app/hooks";

import { copyText } from "../../clipboard";
import { ProviderIcon } from "../../components/provider-icon";
import {
  codeLanguageForFile,
  hasScriptLanguages,
  LANGUAGE_NAMES,
  PLATFORMS,
  resolveScriptLanguage,
  sandboxScripts,
  ScriptLanguage,
  scriptLanguagesFor,
  ScriptProvider
} from "../AgentVaultSessionsPage/sandbox";
import { currentSiteUrl } from "../AgentVaultSessionsPage/sessions";

const MACHINE = "machine";
const SERVER = "server";
const OWN_CODE = "code";

const AGENTS = [
  {
    value: "claude",
    label: "Claude Code",
    media: <ProviderIcon icon="Claude.svg" alt="" size="sm" />
  },
  { value: "codex", label: "Codex", media: <ProviderIcon icon="OpenAI.png" alt="" size="sm" /> },
  {
    value: "opencode",
    label: "OpenCode",
    media: <ProviderIcon icon="OpenCode.svg" alt="" size="sm" />
  },
  { value: "<agent-command>", label: "Another agent", media: <Icon name="agent" /> }
];

const WHERE_OPTIONS = [
  {
    value: MACHINE,
    label: "This machine",
    description: "Save the token once, then start your agent.",
    group: "Run it yourself",
    media: <Icon name="monitor" />
  },
  {
    value: SERVER,
    label: "A server or container",
    description: "Pass the token as an environment variable.",
    group: "Run it yourself",
    media: <Icon name="server" />
  },
  {
    value: OWN_CODE,
    label: "Your own code",
    description: "A machine identity creates a token for each run.",
    group: "Start agents from code",
    media: <Icon name="braces" />
  },
  ...Object.values(ScriptProvider).map((provider) => ({
    value: provider,
    label: PLATFORMS[provider].name,
    description: PLATFORMS[provider].description,
    group: "Start agents from code",
    media: <ProviderIcon icon={PLATFORMS[provider].logo} alt="" size="sm" />
  }))
];

enum CodeLanguage {
  TypeScript = "typescript",
  Python = "python",
  Go = "go",
  Cli = "cli"
}

// Prototype: creating access tokens from the SDK and CLI is a proposal, not a shipped API.
const ownCodeSnippet = (language: CodeLanguage, siteUrl: string, projectId: string) => {
  if (language === CodeLanguage.Python) {
    return `import os
from infisical_sdk import InfisicalSDKClient

client = InfisicalSDKClient(host="${siteUrl}")
client.auth.universal_auth.login(
    client_id=os.environ["INFISICAL_UNIVERSAL_AUTH_CLIENT_ID"],
    client_secret=os.environ["INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET"]
)

token = client.agent_vault.access_tokens.create(
    project_id="${projectId}",
    name="run 42",
    services=["github-api"],
    ttl="1h"
)

try:
    run_agent(token.value)  # Your code that starts the agent
finally:
    client.agent_vault.access_tokens.revoke(token_id=token.id)`;
  }
  if (language === CodeLanguage.Go) {
    return `client := infisical.NewInfisicalClient(ctx, infisical.Config{SiteUrl: "${siteUrl}"})
client.Auth().UniversalAuthLogin(
	os.Getenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID"),
	os.Getenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET"),
)

token, err := client.AgentVault().AccessTokens().Create(agentvault.CreateAccessTokenOptions{
	ProjectID: "${projectId}",
	Name:      "run 42",
	Services:  []string{"github-api"},
	TTL:       "1h",
})
if err != nil {
	return err
}
defer client.AgentVault().AccessTokens().Revoke(token.ID)

runAgent(token.Value) // Your code that starts the agent`;
  }
  if (language === CodeLanguage.Cli) {
    return `# Logged in as the machine identity
TOKEN=$(infisical agent-vault tokens create \\
  --project-id ${projectId} \\
  --name "run 42" --service github-api --ttl 1h --plain)

INFISICAL_AGENT_VAULT_TOKEN=$TOKEN infisical agent-vault run -- claude`;
  }
  return `import { InfisicalSDK } from "@infisical/sdk";

const client = new InfisicalSDK({ siteUrl: "${siteUrl}" });
await client.auth().universalAuth.login({
  clientId: process.env.INFISICAL_UNIVERSAL_AUTH_CLIENT_ID!,
  clientSecret: process.env.INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET!
});

const token = await client.agentVault().accessTokens.create({
  projectId: "${projectId}",
  name: "run 42",
  services: ["github-api"],
  ttl: "1h"
});

try {
  await runAgent(token.value); // Your code that starts the agent
} finally {
  await client.agentVault().accessTokens.revoke(token.id);
}`;
};

const setupPrompt = (provider: ScriptProvider, siteUrl: string, projectId: string) =>
  [
    `Set up my code to run an AI agent in ${PLATFORMS[provider].name} with Infisical Agent Vault, following this guide: ${PLATFORMS[provider].guideUrl}`,
    "",
    `- Infisical URL: ${siteUrl}`,
    `- Project ID: ${projectId}`,
    "",
    "Read the guide first, then adapt its code to my codebase. My orchestrator logs in as a machine identity, creates a short-lived access token for each run, hands only that token to the sandbox, and revokes it when the run ends. Never put the machine identity's credentials or the proxy token where the agent can read them."
  ].join("\n");

const CopyPromptButton = ({ prompt }: { prompt: string }) => {
  const [, isCopied, setCopied] = useTimedReset<string>({ initialState: "" });
  return (
    <Button
      variant="outline"
      icon={isCopied ? "check" : "copy"}
      onClick={async () => {
        if (await copyText(prompt)) setCopied("copied");
      }}
    >
      {isCopied ? "Copied" : "Copy setup prompt"}
    </Button>
  );
};

const MachineIdentityNote = () => (
  <Alert tone="info" title="This uses a machine identity, not the token above">
    Your code logs in as a machine identity, creates a short-lived access token for each run, and
    revokes it when the run ends. The machine identity's grants cap what each token can reach.
  </Alert>
);

const PlatformSetup = ({ provider, projectId }: { provider: ScriptProvider; projectId: string }) => {
  const siteUrl = currentSiteUrl();
  const [preferred, setPreferred] = useState(ScriptLanguage.TypeScript);
  const [fileIndex, setFileIndex] = useState(0);
  const language = resolveScriptLanguage(provider, preferred);
  const scripts = sandboxScripts(provider, language, {
    siteUrl,
    projectId,
    accessBundle: "<access-bundle-name>"
  });
  const activeIndex = Math.min(fileIndex, scripts.length - 1);
  const activeScript = scripts[activeIndex];

  return (
    <Stack gap={16}>
      <MachineIdentityNote />
      <Field
        label="Files"
        description={`From the ${PLATFORMS[provider].name} guide, with your values filled in.`}
        help={
          <DocumentationLink
            href={PLATFORMS[provider].guideUrl}
            subject={`${PLATFORMS[provider].name} setup`}
          />
        }
        wide
      >
        <Stack gap={12}>
          <Alert tone="neutral">
            Prototype: these files still create a session from an access bundle. With access
            tokens, that call creates a token for the run, with the services it needs.
          </Alert>
          {hasScriptLanguages(provider) && (
            <Tabs
              label="Language"
              variant="segmented"
              value={language}
              onValueChange={(value) => setPreferred(value as ScriptLanguage)}
              tabs={scriptLanguagesFor(provider).map((value) => ({
                value,
                label: LANGUAGE_NAMES[value]
              }))}
            />
          )}
          <Tabs
            label="Files"
            value={String(activeIndex)}
            onValueChange={(value) => setFileIndex(Number(value))}
            tabs={scripts.map((script, index) => ({ value: String(index), label: script.fileName }))}
          />
          {activeScript && (
            <CodeBlock
              key={`${language}-${activeScript.fileName}`}
              label={activeScript.fileName}
              code={activeScript.code}
              language={codeLanguageForFile(activeScript.fileName)}
              maxHeight={360}
            />
          )}
          <Inline>
            <CopyPromptButton prompt={setupPrompt(provider, siteUrl, projectId)} />
          </Inline>
        </Stack>
      </Field>
    </Stack>
  );
};

const StartAgentField = ({
  agent,
  onAgentChange
}: {
  agent: string;
  onAgentChange: (agent: string) => void;
}) => (
  <Field
    label="Then start your agent"
    description="It routes the agent through the proxy. Its requests show up in this agent's activity; add --scope to group them."
    wide
  >
    <Stack gap={8}>
      <Select label="Agent" value={agent} options={AGENTS} onChange={onAgentChange} />
      <Snippet prompt="$" label="Run agent" value={`infisical agent-vault run -- ${agent}`} />
    </Stack>
  </Field>
);

export const AgentSetup = ({ token, projectId }: { token: string; projectId: string }) => {
  const [where, setWhere] = useState(MACHINE);
  const [agent, setAgent] = useState("claude");
  const [codeLanguage, setCodeLanguage] = useState(CodeLanguage.TypeScript);
  const siteUrl = currentSiteUrl();
  const isPlatform = Object.values(ScriptProvider).includes(where as ScriptProvider);

  return (
    <Stack gap={24}>
      <Field label="Where will this agent run?" wide>
        <Select
          label="Where will this agent run?"
          value={where}
          options={WHERE_OPTIONS}
          onChange={setWhere}
        />
      </Field>
      {where === MACHINE && (
        <>
          <Field label="Save it on this machine once" wide>
            <Snippet prompt="$" label="Save token" value={`infisical agent-vault login --token ${token}`} />
          </Field>
          <StartAgentField agent={agent} onAgentChange={setAgent} />
        </>
      )}
      {where === SERVER && (
        <>
          <Field label="Install the Infisical CLI" wide>
            <Snippet prompt="$" label="Install CLI" value="npm install -g @infisical/cli" />
          </Field>
          <Field
            label="Set these on the server or container"
            description="Keep the token in your secret store, not in the image."
            wide
          >
            <CodeBlock
              label=".env"
              language="bash"
              code={`INFISICAL_AGENT_VAULT_TOKEN=${token}\nINFISICAL_AGENT_VAULT_PROXY_ADDRESS=agent-vault-proxy.acme.internal:17323\nINFISICAL_DOMAIN=${siteUrl}`}
            />
          </Field>
          <StartAgentField agent={agent} onAgentChange={setAgent} />
        </>
      )}
      {where === OWN_CODE && (
        <Field
          label="Create a token for each run"
          description="Hand the agent only that run's token, and keep the machine identity's credentials out of its reach."
          wide
        >
          <Stack gap={12}>
            <MachineIdentityNote />
            <Tabs
              label="Language"
              variant="segmented"
              value={codeLanguage}
              onValueChange={(value) => setCodeLanguage(value as CodeLanguage)}
              tabs={[
                { value: CodeLanguage.TypeScript, label: "TypeScript" },
                { value: CodeLanguage.Python, label: "Python" },
                { value: CodeLanguage.Go, label: "Go" },
                { value: CodeLanguage.Cli, label: "CLI" }
              ]}
            />
            <CodeBlock
              key={codeLanguage}
              label={codeLanguage === CodeLanguage.Cli ? "Terminal" : "Your code"}
              language={codeLanguage === CodeLanguage.Cli ? "bash" : codeLanguage}
              code={ownCodeSnippet(codeLanguage, siteUrl, projectId)}
            />
          </Stack>
        </Field>
      )}
      {isPlatform && (
        <PlatformSetup
          key={where}
          provider={where as ScriptProvider}
          projectId={projectId}
        />
      )}
    </Stack>
  );
};
