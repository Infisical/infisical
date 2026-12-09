import type { IconName } from "@infisical/cipher/ui/icon";

export type MethodId = "cli" | "sdk" | "kubernetes" | "agent" | "cicd" | "iac" | "docker";

export type Stack = {
  name: string;
  image?: string;
  command?: string;
  docs?: string;
};

export type SetupContext = {
  projectId: string;
  projectSlug: string;
  environment: string;
  path: string;
  siteUrl: string;
  isCloud: boolean;
  identityId?: string;
  variant: string;
  stack?: Stack;
};

export type Step = { label: string; code: string; language?: string };

export type Method = {
  id: MethodId;
  name: string;
  icon?: IconName;
  image?: string;
  purpose: string;
  docs: string;
  auth: "user" | "identity";
  variants: { value: string; label: string; docs?: string }[];
  stacks: Stack[];
  steps: (ctx: SetupContext) => Step[];
};

const DOCS = "https://infisical.com/docs";
const HELM_REPO =
  "helm repo add infisical-helm-charts 'https://dl.cloudsmith.io/public/infisical/helm-charts/helm/charts/'";

const domainFlag = (ctx: SetupContext) => (ctx.isCloud ? "" : ` --domain=${ctx.siteUrl}`);
const scope = (ctx: SetupContext) =>
  `--projectId=${ctx.projectId} --env=${ctx.environment}${ctx.path === "/" ? "" : ` --path=${ctx.path}`}`;
const identity = (ctx: SetupContext) => ctx.identityId ?? "<machine-identity-id>";

const framework = (name: string, command: string, image = name, page = name.toLowerCase()) => ({
  name,
  image: `${image}.png`,
  command,
  docs: `${DOCS}/integrations/frameworks/${page}`
});

export const FRAMEWORKS: Stack[] = [
  framework(".NET", "dotnet run", "DotNet", "dotnet"),
  framework("Django", "python manage.py runserver"),
  framework("Express", "npm run dev"),
  framework("Fiber", "go run server.go"),
  framework("Flask", "flask run"),
  framework("Gatsby", "npm run develop"),
  {
    name: "Gradle",
    image: "Gradle.png",
    command: "gradle build",
    docs: `${DOCS}/integrations/build-tools/gradle`
  },
  framework("Laravel", "php artisan serve"),
  framework("NestJS", "npm run start:dev"),
  framework("Next.js", "npm run dev", "Next.js", "nextjs"),
  framework("Nuxt", "npm run dev"),
  {
    name: "PM2",
    image: "PM2.png",
    command: "pm2 start app.js",
    docs: `${DOCS}/integrations/platforms/pm2`
  },
  framework("Rails", "bin/rails server"),
  framework("React", "npm run dev"),
  framework("Remix", "npm run dev"),
  framework("Spring Boot", "./mvnw spring-boot:run", "Spring Boot", "spring-boot-maven"),
  framework("SvelteKit", "npm run dev"),
  framework("Vite", "npm run dev"),
  framework("Vue", "npm run dev")
];

export const ANY_COMMAND: Stack = {
  name: "Another command",
  command: "<your start command>"
};

const loginAsIdentity = (ctx: SetupContext) =>
  `export INFISICAL_TOKEN=$(infisical login --method=universal-auth \\
  --client-id=$INFISICAL_CLIENT_ID --client-secret=$INFISICAL_CLIENT_SECRET${domainFlag(ctx)} \\
  --silent --plain)`;

const envTemplate = (ctx: SetupContext, indent: string) =>
  [
    `{{- with secret "${ctx.projectId}" "${ctx.environment}" "${ctx.path}" }}`,
    "{{- range . }}",
    "{{ .Key }}={{ .Value }}",
    "{{- end }}",
    "{{- end }}"
  ]
    .map((line) => indent + line)
    .join("\n");

export const METHODS: Method[] = [
  {
    id: "cli",
    name: "CLI",
    icon: "terminal",
    purpose: "Runs any command with secrets as environment variables.",
    docs: `${DOCS}/cli/reference#secrets-manager-run`,
    auth: "user",
    variants: [
      { value: "local", label: "Your machine" },
      { value: "server", label: "CI or server" }
    ],
    stacks: FRAMEWORKS,
    steps: (ctx) => {
      const command = ctx.stack?.command ?? ANY_COMMAND.command;
      const run = `infisical secrets-manager run ${scope(ctx)} -- ${command}`;
      return ctx.variant === "server"
        ? [
            {
              label: "Log in as the machine identity",
              code: loginAsIdentity(ctx)
            },
            { label: "Start your app", code: run }
          ]
        : [
            { label: "Log in", code: `infisical login${domainFlag(ctx)}` },
            { label: "Start your app", code: run }
          ];
    }
  },
  {
    id: "sdk",
    name: "SDKs",
    icon: "braces",
    purpose: "Fetches secrets from application code at runtime.",
    docs: `${DOCS}/sdks/overview`,
    auth: "identity",
    variants: [
      { value: "node", label: "Node.js", docs: `${DOCS}/sdks/languages/node` },
      {
        value: "python",
        label: "Python",
        docs: `${DOCS}/sdks/languages/python`
      }
    ],
    stacks: ["Node.js", "Python", "Go", "Java", ".NET", "Ruby", "PHP", "Rust", "C++", "Perl"].map(
      (name) => ({ name })
    ),
    steps: (ctx) =>
      ctx.variant === "python"
        ? [
            { label: "Install", code: "pip install infisicalsdk" },
            {
              label: "Fetch secrets",
              language: "python",
              code: `import os
from infisical_sdk import InfisicalSDKClient

client = InfisicalSDKClient(host="${ctx.siteUrl}")
client.auth.universal_auth.login(
    client_id=os.environ["INFISICAL_CLIENT_ID"],
    client_secret=os.environ["INFISICAL_CLIENT_SECRET"],
)

secrets = client.secrets.list_secrets(
    project_id="${ctx.projectId}",
    environment_slug="${ctx.environment}",
    secret_path="${ctx.path}",
)`
            }
          ]
        : [
            { label: "Install", code: "npm install @infisical/sdk" },
            {
              label: "Fetch secrets",
              language: "typescript",
              code: `import { InfisicalSDK } from "@infisical/sdk";

const client = new InfisicalSDK({ siteUrl: "${ctx.siteUrl}" });
await client.auth().universalAuth.login({
  clientId: process.env.INFISICAL_CLIENT_ID!,
  clientSecret: process.env.INFISICAL_CLIENT_SECRET!,
});

const { secrets } = await client.secrets().listSecrets({
  projectId: "${ctx.projectId}",
  environment: "${ctx.environment}",
  secretPath: "${ctx.path}",
});`
            }
          ]
  },
  {
    id: "kubernetes",
    name: "Kubernetes",
    image: "Kubernetes.png",
    purpose: "Syncs secrets into your cluster as Kubernetes Secrets.",
    docs: `${DOCS}/integrations/platforms/kubernetes`,
    auth: "identity",
    variants: [
      {
        value: "operator",
        label: "Operator",
        docs: `${DOCS}/integrations/platforms/kubernetes/overview`
      },
      {
        value: "csi",
        label: "CSI provider",
        docs: `${DOCS}/integrations/platforms/kubernetes-csi`
      },
      {
        value: "injector",
        label: "Agent injector",
        docs: `${DOCS}/integrations/platforms/kubernetes-injector`
      }
    ],
    stacks: [
      { name: "Kubernetes Operator", image: "Kubernetes.png" },
      { name: "Kubernetes CSI", image: "Kubernetes.png" },
      { name: "Kubernetes Agent Injector", image: "Kubernetes.png" }
    ],
    steps: (ctx) => {
      if (ctx.variant === "csi")
        return [
          {
            label: "Install the provider",
            code: `${HELM_REPO}
helm install infisical-csi-provider infisical-helm-charts/infisical-csi-provider`
          },
          {
            label: "secret-provider-class.yaml",
            language: "yaml",
            code: `apiVersion: secrets-store.csi.x-k8s.io/v1
kind: SecretProviderClass
metadata:
  name: ${ctx.projectSlug}
spec:
  provider: infisical
  parameters:
    infisicalUrl: "${ctx.siteUrl}"
    authMethod: "kubernetes"
    identityId: "${identity(ctx)}"
    projectId: "${ctx.projectId}"
    envSlug: "${ctx.environment}"
    secrets: |
      - secretPath: "${ctx.path}"
        fileName: "<file-name>"
        secretKey: "<secret-key>"`
          }
        ];
      if (ctx.variant === "injector")
        return [
          {
            label: "Install the injector",
            code: `${HELM_REPO}
helm install infisical-agent-injector infisical-helm-charts/infisical-agent-injector`
          },
          {
            label: "agent-config.yaml",
            language: "yaml",
            code: `apiVersion: v1
kind: ConfigMap
metadata:
  name: infisical-agent-config
data:
  config.yaml: |
    infisical:
      address: "${ctx.siteUrl}"
      auth:
        type: "kubernetes"
        config:
          identity-id: "${identity(ctx)}"
    templates:
      - destination-path: "/shared/secrets/.env"
        template-content: |
${envTemplate(ctx, "          ")}`
          }
        ];
      return [
        {
          label: "Install the operator",
          code: `${HELM_REPO}
helm install secrets-operator infisical-helm-charts/secrets-operator`
        },
        {
          label: "infisical-secret.yaml",
          language: "yaml",
          code: `apiVersion: secrets.infisical.com/v1alpha1
kind: InfisicalSecret
metadata:
  name: ${ctx.projectSlug}
spec:
  hostAPI: ${ctx.siteUrl}/api
  authentication:
    kubernetesAuth:
      identityId: ${identity(ctx)}
      serviceAccountRef:
        name: <service-account-name>
        namespace: <service-account-namespace>
      secretsScope:
        projectSlug: ${ctx.projectSlug}
        envSlug: ${ctx.environment}
        secretsPath: "${ctx.path}"
  managedKubeSecretReferences:
    - secretName: ${ctx.projectSlug}-secrets
      secretNamespace: default`
        },
        { label: "Apply", code: "kubectl apply -f infisical-secret.yaml" }
      ];
    }
  },
  {
    id: "cicd",
    name: "CI/CD",
    icon: "git",
    purpose: "Injects secrets into pipeline jobs at run time.",
    docs: `${DOCS}/integrations/cicd/githubactions`,
    auth: "identity",
    variants: [
      {
        value: "github",
        label: "GitHub Actions",
        docs: `${DOCS}/integrations/cicd/githubactions`
      },
      {
        value: "gitlab",
        label: "GitLab CI",
        docs: `${DOCS}/integrations/cicd/gitlab`
      },
      {
        value: "other",
        label: "Other",
        docs: `${DOCS}/integrations/cicd/jenkins`
      }
    ],
    stacks: [
      { name: "GitHub Actions", image: "GitHub.png" },
      { name: "GitLab CI", image: "GitLab.png" },
      { name: "Jenkins", image: "Jenkins.png" },
      { name: "Bitbucket Pipelines", image: "Bitbucket.png" },
      { name: "AWS Amplify", image: "AWS Amplify.png" }
    ],
    steps: (ctx) => {
      if (ctx.variant === "github")
        return [
          {
            label: ".github/workflows/deploy.yml",
            language: "yaml",
            code: `permissions:
  id-token: write
  contents: read

steps:
  - uses: Infisical/secrets-action@v1.0.16
    with:
      method: "oidc"
      identity-id: "${identity(ctx)}"
      project-slug: "${ctx.projectSlug}"
      env-slug: "${ctx.environment}"${ctx.path === "/" ? "" : `\n      secret-path: "${ctx.path}"`}${ctx.isCloud ? "" : `\n      domain: "${ctx.siteUrl}"`}`
          }
        ];
      if (ctx.variant === "gitlab")
        return [
          {
            label: ".gitlab-ci.yml",
            language: "yaml",
            code: `deploy:
  id_tokens:
    INFISICAL_ID_TOKEN:
      aud: ${ctx.siteUrl}
  script:
    - export INFISICAL_TOKEN=$(infisical login --method=oidc-auth
        --machine-identity-id=${identity(ctx)}
        --oidc-jwt=$INFISICAL_ID_TOKEN${domainFlag(ctx)} --silent --plain)
    - infisical secrets-manager run ${scope(ctx)} -- npm run build`
          }
        ];
      return [
        { label: "Log in as the machine identity", code: loginAsIdentity(ctx) },
        {
          label: "Run a job step",
          code: `infisical secrets-manager run ${scope(ctx)} -- <your build command>`
        }
      ];
    }
  },
  {
    id: "agent",
    name: "Infisical Agent",
    image: "Infisical.png",
    purpose: "Renders secrets to files on a VM and keeps them current.",
    docs: `${DOCS}/integrations/platforms/infisical-agent`,
    auth: "identity",
    variants: [{ value: "file", label: "Config file" }],
    stacks: [
      { name: "Virtual machines" },
      { name: "Amazon ECS", image: "Amazon ECS.png" },
      { name: "systemd" }
    ],
    steps: (ctx) => [
      {
        label: "agent-config.yaml",
        language: "yaml",
        code: `infisical:
  address: "${ctx.siteUrl}"
auth:
  type: "universal-auth"
  config:
    client-id: "./client-id"
    client-secret: "./client-secret"
templates:
  - destination-path: ./.env
    template-content: |
${envTemplate(ctx, "      ")}`
      },
      {
        label: "Start the agent",
        code: "infisical agent --config agent-config.yaml"
      }
    ]
  },
  {
    id: "iac",
    name: "Infrastructure as code",
    image: "Terraform.png",
    purpose: "Reads secrets in plans and applies without writing them to state.",
    docs: `${DOCS}/integrations/frameworks/terraform`,
    auth: "identity",
    variants: [
      {
        value: "terraform",
        label: "Terraform",
        docs: `${DOCS}/integrations/frameworks/terraform`
      },
      {
        value: "ansible",
        label: "Ansible",
        docs: `${DOCS}/integrations/platforms/ansible`
      }
    ],
    stacks: [
      { name: "Terraform", image: "Terraform.png" },
      { name: "Pulumi", image: "Pulumi.png" },
      { name: "Packer", image: "Packer.png" },
      { name: "Ansible", image: "Ansible.png" }
    ],
    steps: (ctx) =>
      ctx.variant === "ansible"
        ? [
            {
              label: "Install the collection",
              code: "ansible-galaxy collection install infisical.vault"
            },
            {
              label: "playbook.yml",
              language: "yaml",
              code: `vars:
  secrets: "{{ lookup('infisical.vault.read_secrets',
    universal_auth_client_id=lookup('env', 'INFISICAL_CLIENT_ID'),
    universal_auth_client_secret=lookup('env', 'INFISICAL_CLIENT_SECRET'),
    project_id='${ctx.projectId}',
    env_slug='${ctx.environment}',
    path='${ctx.path}',
    url='${ctx.siteUrl}') }}"`
            }
          ]
        : [
            {
              label: "main.tf",
              language: "hcl",
              code: `provider "infisical" {
  host = "${ctx.siteUrl}"
  auth {
    universal {
      client_id     = var.infisical_client_id
      client_secret = var.infisical_client_secret
    }
  }
}

ephemeral "infisical_secret" "example" {
  name         = "<secret-name>"
  env_slug     = "${ctx.environment}"
  workspace_id = "${ctx.projectId}"
  folder_path  = "${ctx.path}"
}`
            }
          ]
  },
  {
    id: "docker",
    name: "Docker",
    image: "Docker.png",
    purpose: "Fetches secrets when a container starts.",
    docs: `${DOCS}/integrations/platforms/docker`,
    auth: "identity",
    variants: [
      { value: "dockerfile", label: "Dockerfile" },
      { value: "compose", label: "Docker Compose" }
    ],
    stacks: [
      { name: "Docker", image: "Docker.png" },
      { name: "Docker Compose", image: "Docker Compose.png" }
    ],
    steps: (ctx) =>
      ctx.variant === "compose"
        ? [
            {
              label: "Log in as the machine identity",
              code: loginAsIdentity(ctx)
            },
            {
              label: "docker-compose.yml",
              language: "yaml",
              code: `services:
  web:
    build: .
    environment:
      - INFISICAL_TOKEN=\${INFISICAL_TOKEN}`
            },
            { label: "Start", code: "docker compose up" }
          ]
        : [
            {
              label: "Dockerfile",
              language: "dockerfile",
              code: `RUN apk add --no-cache bash wget \\
    && wget -qO- 'https://artifacts-cli.infisical.com/setup.apk.sh' | sh \\
    && apk add infisical

CMD ["infisical", "secrets-manager", "run", \\
     "--projectId", "${ctx.projectId}", \\
     "--env", "${ctx.environment}", "--", "npm", "start"]`
            },
            {
              label: "Log in as the machine identity",
              code: loginAsIdentity(ctx)
            },
            {
              label: "Run",
              code: "docker run --env INFISICAL_TOKEN=$INFISICAL_TOKEN <image>"
            }
          ]
  }
];

export const methodById = (id: MethodId) => METHODS.find((method) => method.id === id)!;

export const GUIDES: Stack[] = [
  {
    name: "AWS Lambda",
    image: "AWS Lambda.png",
    docs: `${DOCS}/integrations/platforms/aws/lambda`
  },
  {
    name: "Backstage",
    image: "Backstage.png",
    docs: `${DOCS}/integrations/external/backstage`
  },
  {
    name: "Apache Airflow",
    image: "Apache Airflow.png",
    docs: "https://github.com/Infisical/airflow-provider-infisical"
  },
  {
    name: "Microsoft Power Apps",
    image: "Microsoft Power Apps.png",
    docs: `${DOCS}/integrations/external/microsoft-power-apps`
  },
  {
    name: "Ab Initio",
    image: "Ab Initio.png",
    docs: `${DOCS}/integrations/frameworks/ab-initio`
  }
];

export const matchingStacks = (method: Method, query: string) => {
  const needle = query.trim().toLowerCase();
  return needle ? method.stacks.filter((stack) => stack.name.toLowerCase().includes(needle)) : [];
};

export const matchesMethod = (method: Method, query: string) => {
  const needle = query.trim().toLowerCase();
  return (
    !needle ||
    method.name.toLowerCase().includes(needle) ||
    matchingStacks(method, query).length > 0
  );
};
