import awsNitroAgentPod from "./sandbox-scripts/aws-nitro-agent-pod.yaml.txt?raw";
import awsNitroAgentsNamespace from "./sandbox-scripts/aws-nitro-agents-namespace.yaml.txt?raw";
import awsNitroAgentsNodeClass from "./sandbox-scripts/aws-nitro-agents-nodeclass.sh.txt?raw";
import awsNitroAgentsNodePool from "./sandbox-scripts/aws-nitro-agents-nodepool.yaml.txt?raw";
import awsNitroEnableNetworkPolicy from "./sandbox-scripts/aws-nitro-enable-network-policy.yaml.txt?raw";
import awsNitroProxy from "./sandbox-scripts/aws-nitro-proxy.yaml.txt?raw";
import awsNitroRunAgentTs from "./sandbox-scripts/aws-nitro-run-agent.mts.txt?raw";
import awsNitroRunAgentPy from "./sandbox-scripts/aws-nitro-run-agent.py.txt?raw";
import awsNitroRunAgentSh from "./sandbox-scripts/aws-nitro-run-agent.sh.txt?raw";
import cursorControllerDockerfile from "./sandbox-scripts/cursor-controller-dockerfile.txt?raw";
// The scripts are copied verbatim from the provider guides in
// docs/documentation/platform/agent-vault/guides/, which are tested end to end. Update them
// together, or the sheet hands out code the guide no longer recommends.
import cursorControllerManifest from "./sandbox-scripts/cursor-controller.yaml.txt?raw";
import cursorProxy from "./sandbox-scripts/cursor-proxy.yaml.txt?raw";
import cursorSpawnWorker from "./sandbox-scripts/cursor-spawn-worker.sh.txt?raw";
import cursorWorkerDockerfile from "./sandbox-scripts/cursor-worker-dockerfile.txt?raw";
import cursorWorkerEntrypoint from "./sandbox-scripts/cursor-worker-entrypoint.sh.txt?raw";
import cursorWorkerEnv from "./sandbox-scripts/cursor-worker-env.sh.txt?raw";
import cursorWorkersNamespace from "./sandbox-scripts/cursor-workers.yaml.txt?raw";
import daytonaImageGo from "./sandbox-scripts/daytona-image.go.txt?raw";
import daytonaImagePy from "./sandbox-scripts/daytona-image.py.txt?raw";
import daytonaImageTs from "./sandbox-scripts/daytona-image.ts.txt?raw";
import daytonaRunGo from "./sandbox-scripts/daytona-run.go.txt?raw";
import daytonaRunPy from "./sandbox-scripts/daytona-run.py.txt?raw";
import daytonaRunTs from "./sandbox-scripts/daytona-run.ts.txt?raw";
import dockerCompose from "./sandbox-scripts/docker-compose.yaml.txt?raw";
import dockerDockerfile from "./sandbox-scripts/docker-dockerfile.txt?raw";
import dockerRunAgent from "./sandbox-scripts/docker-run-agent.sh.txt?raw";
import e2bRunPy from "./sandbox-scripts/e2b-run.py.txt?raw";
import e2bRunTs from "./sandbox-scripts/e2b-run.ts.txt?raw";
import kubernetesAgentPod from "./sandbox-scripts/kubernetes-agent-pod.yaml.txt?raw";
import kubernetesAgentsNamespace from "./sandbox-scripts/kubernetes-agents-namespace.yaml.txt?raw";
import kubernetesDockerfile from "./sandbox-scripts/kubernetes-dockerfile.txt?raw";
import kubernetesOrchestratorRole from "./sandbox-scripts/kubernetes-orchestrator-role.yaml.txt?raw";
import kubernetesProxy from "./sandbox-scripts/kubernetes-proxy.yaml.txt?raw";
import kubernetesRunAgent from "./sandbox-scripts/kubernetes-run-agent.sh.txt?raw";
import modalImageGo from "./sandbox-scripts/modal-image.go.txt?raw";
import modalImagePy from "./sandbox-scripts/modal-image.py.txt?raw";
import modalImageTs from "./sandbox-scripts/modal-image.ts.txt?raw";
import modalRunGo from "./sandbox-scripts/modal-run.go.txt?raw";
import modalRunPy from "./sandbox-scripts/modal-run.py.txt?raw";
import modalRunTs from "./sandbox-scripts/modal-run.ts.txt?raw";

export enum ScriptProvider {
  Modal = "modal",
  Daytona = "daytona",
  E2B = "e2b",
  Docker = "docker",
  Kubernetes = "kubernetes",
  AwsNitro = "aws-nitro",
  Cursor = "cursor"
}

export enum ScriptLanguage {
  Bash = "bash",
  TypeScript = "typescript",
  Python = "python",
  Go = "go"
}

export type TSandboxScript = { fileName: string; code: string };

// A bare string names its file in a comment on its first line, which becomes the block's label.
// Files the guide names only in its prose carry their name here instead.
type TScriptSource = string | TSandboxScript;

// Only the orchestrator differs between the guide's languages, so it comes first, where switching
// languages visibly changes it.
const awsNitroScripts = (orchestrator: TSandboxScript): TScriptSource[] => [
  orchestrator,
  { fileName: "enable-network-policy.yaml", code: awsNitroEnableNetworkPolicy },
  { fileName: "agents-nodeclass.sh", code: awsNitroAgentsNodeClass },
  { fileName: "agents-nodepool.yaml", code: awsNitroAgentsNodePool },
  { fileName: "agent-vault-proxy.yaml", code: awsNitroProxy },
  { fileName: "agents-namespace.yaml", code: awsNitroAgentsNamespace },
  { fileName: "agent-orchestrator-role.yaml", code: kubernetesOrchestratorRole },
  kubernetesDockerfile,
  { fileName: "agent-pod.yaml", code: awsNitroAgentPod }
];

// Every guide has TypeScript, so a language a guide lacks falls back to it.
type TLanguageScripts = Record<ScriptLanguage.TypeScript, TScriptSource[]> &
  Partial<Record<ScriptLanguage, TScriptSource[]>>;

const LANGUAGE_SCRIPTS: Partial<Record<ScriptProvider, TLanguageScripts>> = {
  [ScriptProvider.Modal]: {
    [ScriptLanguage.TypeScript]: [modalImageTs, modalRunTs],
    [ScriptLanguage.Python]: [modalImagePy, modalRunPy],
    [ScriptLanguage.Go]: [modalImageGo, modalRunGo]
  },
  [ScriptProvider.Daytona]: {
    [ScriptLanguage.TypeScript]: [daytonaImageTs, daytonaRunTs],
    [ScriptLanguage.Python]: [daytonaImagePy, daytonaRunPy],
    [ScriptLanguage.Go]: [daytonaImageGo, daytonaRunGo]
  },
  [ScriptProvider.E2B]: {
    [ScriptLanguage.TypeScript]: [e2bRunTs],
    [ScriptLanguage.Python]: [e2bRunPy]
  },
  [ScriptProvider.AwsNitro]: {
    [ScriptLanguage.Bash]: awsNitroScripts({ fileName: "run-agent.sh", code: awsNitroRunAgentSh }),
    [ScriptLanguage.TypeScript]: awsNitroScripts({
      fileName: "run-agent.mts",
      code: awsNitroRunAgentTs
    }),
    [ScriptLanguage.Python]: awsNitroScripts({ fileName: "run_agent.py", code: awsNitroRunAgentPy })
  }
};

const SHELL_SCRIPTS: Partial<Record<ScriptProvider, TScriptSource[]>> = {
  [ScriptProvider.Docker]: [
    dockerDockerfile,
    { fileName: "compose.yaml", code: dockerCompose },
    { fileName: "run-agent.sh", code: dockerRunAgent }
  ],
  [ScriptProvider.Kubernetes]: [
    { fileName: "agent-vault-proxy.yaml", code: kubernetesProxy },
    { fileName: "agents-namespace.yaml", code: kubernetesAgentsNamespace },
    { fileName: "agent-orchestrator-role.yaml", code: kubernetesOrchestratorRole },
    kubernetesDockerfile,
    { fileName: "agent-pod.yaml", code: kubernetesAgentPod },
    { fileName: "run-agent.sh", code: kubernetesRunAgent }
  ],
  [ScriptProvider.Cursor]: [
    cursorProxy,
    cursorWorkerEnv,
    // The shebang comes before the name, so the first line can't label it.
    { fileName: "worker/entrypoint.sh", code: cursorWorkerEntrypoint },
    cursorWorkerDockerfile,
    cursorControllerDockerfile,
    cursorWorkersNamespace,
    cursorControllerManifest,
    { fileName: "spawn-worker.sh", code: cursorSpawnWorker }
  ]
};

export const hasScriptLanguages = (provider: ScriptProvider) => Boolean(LANGUAGE_SCRIPTS[provider]);

export const scriptLanguagesFor = (provider: ScriptProvider) =>
  Object.values(ScriptLanguage).filter((language) => LANGUAGE_SCRIPTS[provider]?.[language]);

export const resolveScriptLanguage = (provider: ScriptProvider, preferred: ScriptLanguage) =>
  LANGUAGE_SCRIPTS[provider]?.[preferred] ? preferred : ScriptLanguage.TypeScript;

type TSandboxValues = { siteUrl: string; projectId: string; accessBundle: string };

const fillIn = (code: string, values: TSandboxValues) =>
  code
    .replaceAll("https://app.infisical.com", values.siteUrl)
    .replaceAll("<project-id>", values.projectId)
    .replaceAll("<access-bundle-name>", values.accessBundle)
    .trimEnd();

const toScript = (source: TScriptSource, values: TSandboxValues): TSandboxScript => {
  if (typeof source !== "string") {
    return { fileName: source.fileName, code: fillIn(source.code, values) };
  }
  const [firstLine, ...rest] = fillIn(source, values).split("\n");
  return { fileName: firstLine.replace(/^(#|\/\/)\s*/, ""), code: rest.join("\n") };
};

export const sandboxScripts = (
  provider: ScriptProvider,
  language: ScriptLanguage,
  values: TSandboxValues
) =>
  (LANGUAGE_SCRIPTS[provider]?.[language] ?? SHELL_SCRIPTS[provider] ?? []).map((source) =>
    toScript(source, values)
  );
