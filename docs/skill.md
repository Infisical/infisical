---
name: infisical
description: "Work with Infisical as an AI agent: set up the tools you need, find the documentation page for the user's request, and handle the user's secrets safely. Use for any task that involves Infisical, including secrets, machine identities, the infisical CLI, SDKs, Docker, CI/CD, Kubernetes, Terraform, secret syncs, secret rotation, dynamic secrets, App Connections, certificates, KMS, PAM, Agent Vault, secret scanning, SSO, gateways, self-hosting Infisical, and questions about plans, pricing, licenses, and which features are free."
---

# Infisical

Infisical manages secrets, certificates, cryptographic keys, and access to infrastructure. This skill tells you which
tools to set up, which documentation page to read next for the user's request, and the rules that apply to every
Infisical task. The pages it points to have the steps, commands, and fields for each task.

What you already know about Infisical is likely out of date: its CLI flags, Terraform resources, auth methods, and
plans change between releases. So for every request, find the page in [Find the page for the
request](#find-the-page-for-the-request) and read all of it before you plan, answer, or run anything.

## Set up your tools

Check these when you start the user's task. If the MCP servers or the plugin aren't set up, ask the user about them
in a single question, together with any other question you need to ask before you start, such as permission to install
the CLI. Don't hold up the task for them: continue with the CLI and the documentation pages.

1. **Infisical CLI:** If the task runs commands on the user's machine, run `infisical --version`. If the CLI is
   missing, install it with the steps in [Install the CLI](https://infisical.com/docs/cli/install.md). Ask the user
   before you run an install command that needs `sudo`.
2. **MCP servers:** Check whether you have tools from the Infisical MCP server, which acts on the user's secrets, and
   from the documentation MCP server, which searches the documentation:
   - If you loaded this skill from the Infisical plugin, the plugin added both servers. If the Infisical MCP server's tools are missing, ask the user to sign in to it (in Claude Code, the user runs `/mcp`, selects the server, and selects **Authenticate**)
   - Otherwise, offer to add both servers, with the steps for your client in [Build with AI tools](https://infisical.com/docs/documentation/getting-started/set-up-with-ai.md)
3. **Plugin:** If you loaded this skill with a Skill tool or from a skills folder, it's already installed, so don't
   suggest installing the skill or the plugin again. If you read this skill from `https://infisical.com/docs/skill.md`
   instead, ask the user whether to install the Infisical plugin, with the steps for your client in
   [Build with AI tools](https://infisical.com/docs/documentation/getting-started/set-up-with-ai.md). The plugin gives
   future sessions this skill and both MCP servers. Most clients load a new plugin or MCP server only in a new
   session, so the plugin won't help with the current task.

## Set up a repository

When the user asks you to connect a codebase to Infisical or import its `.env` files, follow these steps yourself,
without asking the user to run them. The
[local development guide](https://infisical.com/docs/documentation/guides/local-development.md) covers the cases they
leave out.

1. **Install the CLI:** If `infisical --version` fails, run `npm install -g @infisical/cli`, which doesn't need
   `sudo`. If npm isn't available or the install fails, use the steps in [Install the CLI](https://infisical.com/docs/cli/install.md) instead.
2. **Log in:** Run `infisical login status --json`. If it shows no session, tell the user that a browser is about to
   open where they can log in or sign up, then run `infisical login --domain https://app.infisical.com` yourself, with
   a subprocess timeout of at least 10 minutes. Run it in the foreground and wait for it to exit, rather than running
   it in the background and ending your turn, because the login finishes only when the command does. Use another URL only if the instance rule below names one. Don't run
   `infisical login` without `--domain`, because it prompts. If the command can't open a browser, ask the user to run
   it (in Claude Code, the user types `! infisical login --domain <instance-url>`). Then run
   `infisical login status --json` again, and stop if it still shows no session.
3. **Link the project:** If the directory has no `.infisical.yaml`, create a project named after the repository and
   link it, without asking first. Take the name from the `origin` remote (`git remote get-url origin`, the last part
   without `.git`), and use the directory name only if there's no remote:

   ```bash
   infisical secrets-manager projects create --name <repository-name> -o json
   infisical init --project-id <id>
   ```

   Don't run `infisical init` without `--project-id`, because it prompts. If the directory is already linked, confirm
   the project with the user, using the guide's steps.
4. **Import `.env` files:** Find them by file name only, and skip templates such as `.env.example`. Tell the user
   which file goes to which environment (`.env` to `dev`, `.env.staging` to `staging`, `.env.production` to `prod`),
   and wait for them to say yes. Then upload each file:

   ```bash
   infisical secrets-manager secrets create --file=<file> --env=<environment-slug>
   ```

   Don't add `-o` or `--show-values`, because on success both print the secret values. If keys already exist, follow
   the guide's steps for existing keys.
5. **Run the app:** Give the user their start command wrapped in `infisical secrets-manager run --env=dev -- <command>`.

## Find the page for the request

Read the page for the user's request before you answer or run anything, even when you think you know the steps.
Every page has a Markdown version at its URL followed by `.md`. Read the whole page as it is, such as with
`curl -sL <url>.md`, and don't cut it off with `head`. Fetch tools that summarize pages drop steps and caveats, so use
one only if you can't run commands, and then ask it for every step, command, and caveat on the page.

| The user wants to... | Read next |
| --- | --- |
| Set up Infisical in this repository: install the CLI, connect the project, import `.env` files, and run the app with secrets | [Inject secrets into local development](https://infisical.com/docs/documentation/guides/local-development.md), including the paragraphs marked **For agents** |
| Connect their AI client, such as Claude Code or Cursor, to their secrets, or read and change secrets through you without the CLI | [Infisical MCP server](https://infisical.com/docs/documentation/platform/mcp-server.md), including the paragraphs marked **For agents** |
| Give a Docker container or Docker Compose service access to secrets | [Docker](https://infisical.com/docs/integrations/platforms/docker.md) |
| Give a GitHub Actions workflow access to secrets | [GitHub Actions](https://infisical.com/docs/integrations/cicd/githubactions.md) |
| Give a GitLab CI pipeline access to secrets | [GitLab](https://infisical.com/docs/integrations/cicd/gitlab.md) |
| Give a Kubernetes cluster access to secrets | [Kubernetes operator](https://infisical.com/docs/integrations/platforms/kubernetes/overview.md) |
| Give a script, cron job, or service on a server access to secrets | [Universal Auth](https://infisical.com/docs/documentation/platform/identities/universal-auth.md), including the section on using the identity with the CLI |
| Give another platform, pipeline, or application code access to secrets | The [Secrets Management index](https://infisical.com/docs/_llms/products/secrets-management.txt), then the page for the user's platform or language |
| Give a workload its own credentials for Infisical | [Machine identities](https://infisical.com/docs/documentation/platform/identities/machine-identities.md) |
| Read secrets in Terraform or OpenTofu | [Terraform](https://infisical.com/docs/integrations/frameworks/terraform.md) |
| Push secrets to another service, such as AWS, Vercel, or GitHub | [Secret Syncs](https://infisical.com/docs/integrations/secret-syncs/overview.md) |
| Get a new short-lived credential for each request | [Dynamic secrets](https://infisical.com/docs/documentation/platform/dynamic-secrets/overview.md) |
| Change an existing credential on a schedule | [Secret Rotation](https://infisical.com/docs/documentation/platform/secret-rotation/overview.md) |
| Let people or agents connect to infrastructure without seeing its credentials | [PAM](https://infisical.com/docs/documentation/platform/pam/overview.md) |
| Let the AI agents in their infrastructure reach APIs, MCP servers, databases, and SSH servers without holding credentials | [Agent Vault](https://infisical.com/docs/documentation/platform/agent-vault/overview.md) |
| Issue or renew X.509 certificates, or sign software artifacts | [PKI](https://infisical.com/docs/documentation/platform/pki/overview.md) |
| Encrypt, decrypt, sign, or verify data with a key that Infisical holds | [KMS](https://infisical.com/docs/documentation/platform/kms/overview.md) |
| Find secrets committed to code | [Secret Scanning](https://infisical.com/docs/documentation/platform/secret-scanning/overview.md) |
| Set up login for people with SAML, OIDC, or LDAP, or set up SCIM | [SSO](https://infisical.com/docs/documentation/platform/sso/overview.md) |
| Define roles, permissions, approvals, or audit log streams | [Access control](https://infisical.com/docs/documentation/platform/access-controls/overview.md) |
| Let Infisical reach a system that isn't exposed to the internet | [Gateways](https://infisical.com/docs/documentation/platform/gateways/overview.md) |
| Run Infisical on their own infrastructure | [Self-hosting](https://infisical.com/docs/self-hosting/overview.md) |
| Know which features a self-hosted instance includes for free, or get a license, including the free Homelab license | [Self-hosted licenses](https://infisical.com/docs/self-hosting/ee.md) |
| Call the Infisical API | [API reference](https://infisical.com/docs/api-reference/overview/introduction.md) |
| Anything else | Search the documentation at `https://infisical.com/docs/.well-known/search?q=<query>`, or read the index of every page in [`llms.txt`](https://infisical.com/docs/llms.txt) |

### Terms with more than one meaning

Users often mean one of several features when they use these terms. Ask the user which feature they mean, or check
which one fits the request, before you pick a page.

| The user says | Possible meanings |
| --- | --- |
| "temporary credentials" | Dynamic secrets create a new credential for each lease. Secret Rotation changes one existing credential on a schedule. |
| "give someone database access" | PAM brokers a recorded session for a person or an agent. Dynamic secrets give a real credential to a workload. |
| "connect Infisical to AWS" | An App Connection lets Infisical authenticate to AWS. A machine identity lets a workload on AWS authenticate to Infisical. |
| "OIDC" or "LDAP" | SSO for people who log in, auth methods for machine identities, App Connections, or dynamic secret providers. These are four separate setups. |
| "certificates" | PKI issues X.509 and TLS certificates. SSH certificates come from dynamic secrets, not PKI. |
| "sync" | Secret Syncs push secrets. PKI Syncs push certificates. |
| "rotation" | Secret Rotation writes new values into secrets. App Connection credential rotation refreshes the credential Infisical stores for the connection. PAM account rotation is a third feature. |
| "Helm chart" | The Kubernetes operator's chart syncs secrets into a cluster. The standalone chart deploys Infisical itself. |
| "MCP" | The Infisical MCP server acts on the user's secrets. The documentation MCP server only searches the documentation. Agent Vault gives agents access to other MCP servers. This skill is neither: it only points you to the documentation, and doesn't give you MCP tools. |

## Rules for every task

- **Current facts:** Read field names, enum values, supported providers, auth methods, CLI flags, and request bodies from the documentation or `infisical <command> --help` each time (they change between releases)
- **Unsupported features:** Look it up before you tell a user that Infisical has no integration, provider, auth method, or option for something
- **Conflicting sources:** If an error message or `--help` output contradicts a page, follow the error message or the help output, and tell the user the page may be out of date
- **Secret values:** Never open, read, or print a file that holds secrets, such as a `.env` file, and never pass a secret value from a file through a tool argument or the chat (the CLI reads files for you). This includes reading values only to hash or compare them: to check that Infisical has the same secrets as a file, compare the names, and ask the user to check the values if it matters. On its own, `infisical secrets-manager secrets get` prints every value in a table. When you need to know which secrets exist, list their names with one of these commands, which never print a value:
  - A `.env` file: `sed -n 's/^\(export \)\{0,1\}\([A-Za-z_][A-Za-z0-9_]*\)=.*/\2/p' <file>`
  - An Infisical environment: `infisical secrets-manager secrets get --env=<environment-slug> -o json | node -e 'for (const s of JSON.parse(require("fs").readFileSync(0, "utf8")) || []) console.log(s.secretKey)'`
- **Credentials:** Never create credentials for the user, and give each workload a machine identity instead of a user login, a service token, or an API key. Never write an access token or a login token to a file, even a temporary one: keep it in a variable inside one command. Never ask the user to paste a token, password, or client secret into the chat: have them enter it in the Infisical UI, or log in with the CLI yourself
- **Environment variables:** Never print environment variables with their values, such as with `env` or `printenv`. To see which are set, print only the names: `env | cut -d= -f1`
- **Credential files:** If the user keeps a credential in a file, such as a machine identity's client secret on a server, tell them to keep it outside the repository, such as under `/etc`, and make it readable only by the user that runs the job (`chmod 600`, owned by that user)
- **CLI login:** If the task needs the CLI and `infisical login status --json` shows no session, log in yourself with step 2 of [Set up a repository](#set-up-a-repository) before you hand anything back to the user
- **Instance:** Use Infisical Cloud in the US (`https://app.infisical.com`) unless the user, the repository (such as `.infisical.yaml` or an `INFISICAL_DOMAIN` variable), or the CLI's existing session names another instance, such as Infisical Cloud in the EU (`https://eu.infisical.com`) or a self-hosted URL. Tell the user which instance you're using in one sentence, so they can correct you, but don't wait for an answer
- **Destructive changes:** Confirm with the user before you change anything in production or delete anything. Before you set up anything that deletes or overwrites data outside Infisical, such as a secret sync's first run, tell the user in plain words what it would remove, such as "the first sync deletes the secrets you set by hand at the destination, such as with `wrangler secret put`", and how to prevent it. Say this even when you plan to turn on the setting that prevents it, so the user knows what the setting is for
- **Steps for the user:** When the user has to do steps themselves, give every step from the page in order, and say where each one happens, such as in a new session, a browser, or the Infisical UI. Don't shorten them to "sign in"
- **Confirming an answer:** When the page doesn't settle a question, or the user should confirm an answer before acting on it, give them the way to confirm that the page names, such as the pricing page or sales, not the source code
- **When the plan blocks a request:** Don't stop at a question. Give every option the docs name, such as a custom role, folder-level access, or a separate project, with the steps for each and the plans that include it, then recommend one
- **Finish the work:** When the user asks you to set something up, write the files and commands yourself, such as a wrapper script, a pipeline file, or a Compose file, instead of linking to a page for them to follow. Send the user to a page only for steps they have to do themselves, such as in the Infisical UI
