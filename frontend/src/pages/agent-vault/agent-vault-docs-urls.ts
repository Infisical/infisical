const AGENT_VAULT_DOCS_BASE_URL = "https://infisical.com/docs/documentation/platform/agent-vault";

export const AgentVaultDocsUrls = {
  overview: `${AGENT_VAULT_DOCS_BASE_URL}/overview`,
  quickstart: `${AGENT_VAULT_DOCS_BASE_URL}/quickstart`,
  accessBundles: `${AGENT_VAULT_DOCS_BASE_URL}/access-bundles`,
  services: `${AGENT_VAULT_DOCS_BASE_URL}/services`,
  hooks: `${AGENT_VAULT_DOCS_BASE_URL}/hooks`,
  httpResponseMasking: `${AGENT_VAULT_DOCS_BASE_URL}/http-apis#response-masking`,
  mcpResponseMasking: `${AGENT_VAULT_DOCS_BASE_URL}/mcp-servers#response-masking`,
  memberProvidedValues: `${AGENT_VAULT_DOCS_BASE_URL}/http-apis#member-provided-values`,
  mcpMemberProvidedCredential: `${AGENT_VAULT_DOCS_BASE_URL}/mcp-servers#leave-the-credential-to-each-member`,
  variables: `${AGENT_VAULT_DOCS_BASE_URL}/variables`,
  movingOffVariables: `${AGENT_VAULT_DOCS_BASE_URL}/moving-off-variables`,
  skills: `${AGENT_VAULT_DOCS_BASE_URL}/skills`,
  sessions: `${AGENT_VAULT_DOCS_BASE_URL}/sessions`,
  sessionsOnBehalfOfUsers: `${AGENT_VAULT_DOCS_BASE_URL}/sessions-on-behalf-of-users`,
  proxies: `${AGENT_VAULT_DOCS_BASE_URL}/proxies`,
  mcpGateways: `${AGENT_VAULT_DOCS_BASE_URL}/mcp-gateways`,
  modalGuide: `${AGENT_VAULT_DOCS_BASE_URL}/guides/modal`,
  daytonaGuide: `${AGENT_VAULT_DOCS_BASE_URL}/guides/daytona`,
  e2bGuide: `${AGENT_VAULT_DOCS_BASE_URL}/guides/e2b`,
  dockerGuide: `${AGENT_VAULT_DOCS_BASE_URL}/guides/docker`,
  kubernetesSetupGuide: `${AGENT_VAULT_DOCS_BASE_URL}/guides/kubernetes-setup`,
  awsNitroGuide: `${AGENT_VAULT_DOCS_BASE_URL}/guides/aws-nitro-sandboxes`,
  cursorGuide: `${AGENT_VAULT_DOCS_BASE_URL}/guides/cursor`,
  appsGuide: `${AGENT_VAULT_DOCS_BASE_URL}/guides/apps`,
  sessionLogs: `${AGENT_VAULT_DOCS_BASE_URL}/session-logs`
} as const;
