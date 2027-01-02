import { AppConnectionProvider } from "./app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "./app-connection-maps";

export const AppConnections = {
  LIST: (app?: AppConnectionProvider) => ({
    projectId: `The ID of the project to list ${app ? APP_CONNECTION_NAME_MAP[app] : "App"} Connections from.`
  }),
  GET_BY_ID: (app: AppConnectionProvider) => ({
    connectionId: `The ID of the ${APP_CONNECTION_NAME_MAP[app]} Connection to retrieve.`
  }),
  GET_BY_NAME: (app: AppConnectionProvider) => ({
    connectionName: `The name of the ${APP_CONNECTION_NAME_MAP[app]} Connection to retrieve.`,
    projectId: `The project ID of the ${APP_CONNECTION_NAME_MAP[app]} Connection is associated with. Leave unspecified to get organization-level connections.`
  }),
  CREATE: (app: AppConnectionProvider) => {
    const appName = APP_CONNECTION_NAME_MAP[app];
    return {
      name: `The name of the ${appName} Connection to create. Must be slug-friendly.`,
      description: `An optional description for the ${appName} Connection.`,
      credentials: `The credentials used to connect with ${appName}.`,
      method: `The method used to authenticate with ${appName}.`,
      stsEndpoint: `An optional custom endpoint URL for the AWS STS API to use when connecting with ${appName}.`,
      isPlatformManagedCredentials: `Whether or not the ${appName} Connection credentials should be managed by Infisical. Once enabled this cannot be reversed.`,
      projectId: `The ID of the project to create the ${appName} Connection in.`,
      isAutoRotationEnabled: `Whether or not automatic credential rotation is enabled for the ${appName} Connection.`,
      rotation: `The credential rotation configuration for the ${appName} Connection.`
    };
  },
  UPDATE: (app: AppConnectionProvider) => {
    const appName = APP_CONNECTION_NAME_MAP[app];
    return {
      connectionId: `The ID of the ${appName} Connection to be updated.`,
      name: `The updated name of the ${appName} Connection. Must be slug-friendly.`,
      description: `The updated description of the ${appName} Connection.`,
      credentials: `The credentials used to connect with ${appName}.`,
      method: `The method used to authenticate with ${appName}.`,
      stsEndpoint: `An optional custom endpoint URL for the AWS STS API to use when connecting with ${appName}.`,
      isPlatformManagedCredentials: `Whether or not the ${appName} Connection credentials should be managed by Infisical. Once enabled this cannot be reversed.`,
      isAutoRotationEnabled: `Whether or not automatic credential rotation is enabled for the ${appName} Connection.`,
      rotation: `The updated credential rotation configuration for the ${appName} Connection.`
    };
  },
  DELETE: (app: AppConnectionProvider) => ({
    connectionId: `The ID of the ${APP_CONNECTION_NAME_MAP[app]} Connection to be deleted.`
  }),
  ROTATE_CREDENTIALS: (app: AppConnectionProvider) => ({
    connectionId: `The ID of the ${APP_CONNECTION_NAME_MAP[app]} Connection to rotate credentials for.`
  }),
  GITLAB: {
    LIST_GROUP_SERVICE_ACCOUNTS: {
      connectionId: "The ID of the GitLab Connection to list service accounts with.",
      groupId: "The numeric ID of the GitLab group whose service accounts to list.",
      id: "The GitLab user ID of the service account.",
      username: "The GitLab username of the service account.",
      name: "The display name of the service account."
    }
  },
  KEEPER: {
    LIST_SHARED_FOLDERS: {
      connectionId: "The ID of the Keeper Connection to list shared folders from.",
      sharedFolders: "The Keeper shared folders the connection can access, sorted by name.",
      uid: "The UID of the Keeper shared folder.",
      name: "The name of the Keeper shared folder. Falls back to the UID when the folder has no name."
    }
  },
  TERRAFORM_CLOUD: {
    LIST_ORGANIZATION_NAMES: {
      connectionId: "The ID of the HCP Terraform Connection to list organizations from.",
      id: "The ID of the HCP Terraform organization.",
      name: "The name of the HCP Terraform organization."
    },
    LIST_TEAMS: {
      connectionId: "The ID of the HCP Terraform Connection to list teams from.",
      organizationName: "The name of the HCP Terraform organization whose teams to list.",
      id: "The ID of the HCP Terraform team.",
      name: "The name of the HCP Terraform team."
    }
  },
  CREDENTIALS: {
    IMPERVA: {
      apiId: "The API ID of an Imperva API key, shown beside the key in the Cloud Security Console.",
      apiKey: "The Imperva API key. It has to be enabled, and its role needs the Manage SSL Certificates permission.",
      accountId:
        "The numeric Imperva account ID to act on. Set it to manage websites in a sub-account. Defaults to the account the API key belongs to."
    },
    PALO_ALTO_NETWORKS: {
      hostname: "The IP address or hostname of the management interface of the firewall or Panorama.",
      port: "The HTTPS port of the management interface. Defaults to 443.",
      username: "The username of the PAN-OS administrator to connect with.",
      password: "The password of the PAN-OS administrator.",
      sslRejectUnauthorized: "Whether to reject the management interface's TLS certificate if it isn't trusted.",
      sslCertificate: "The PEM-encoded CA certificate to trust for the management interface's TLS certificate."
    },
    AUTH0_CONNECTION: {
      domain: "The domain of the Auth0 instance to connect to.",
      clientId: "Your Auth0 application's Client ID.",
      clientSecret: "Your Auth0 application's Client Secret.",
      audience: "The unique identifier of the target API you want to access."
    },
    SALESFORCE_CONNECTION: {
      instanceUrl: "The instance URL of the Salesforce org to connect to.",
      consumerKey: "The Consumer Key of your Salesforce External App.",
      consumerSecret: "The Consumer Secret of your Salesforce External App."
    },
    SQL_CONNECTION: {
      host: "The hostname of the database server.",
      port: "The port number of the database.",
      database: "The name of the database to connect to.",
      username: "The username to connect to the database with.",
      password: "The password to connect to the database with.",
      sslEnabled: "Whether or not to use SSL when connecting to the database.",
      sslRejectUnauthorized: "Whether or not to reject unauthorized SSL certificates.",
      sslCertificate: "The SSL certificate to use for connection."
    },
    TERRAFORM_CLOUD: {
      apiToken: "The API token to use to connect with Terraform Cloud."
    },
    VERCEL: {
      apiToken: "The API token used to authenticate with Vercel."
    },
    ONA: {
      personalAccessToken: "The Personal Access Token used to authenticate with Ona."
    },
    DIGICERT: {
      apiKey: "The CertCentral API Key used to authenticate with DigiCert.",
      region: "The CertCentral region the API key belongs to (us or eu)."
    },
    GODADDY: {
      apiKey: "The GoDaddy API Key used to authenticate with the GoDaddy API.",
      apiSecret: "The GoDaddy API Secret used to authenticate with the GoDaddy API."
    },
    ZEROSSL: {
      apiKey: "The ZeroSSL API Access Key used to authenticate with the ZeroSSL API."
    },
    TRAVISCI: {
      apiToken: "The API token used to authenticate with Travis CI."
    },
    CAMUNDA: {
      clientId: "The client ID used to authenticate with Camunda.",
      clientSecret: "The client secret used to authenticate with Camunda."
    },
    DATABRICKS: {
      scopes:
        "The OAuth scopes to request for the service principal's token: secrets for secret syncs, and authentication and scim for secret rotations. Each must be assigned to the client secret. Defaults to all-apis when omitted or empty."
    },
    WINDMILL: {
      instanceUrl: "The Windmill instance URL to connect with (defaults to https://app.windmill.dev).",
      accessToken: "The access token to use to connect with Windmill."
    },
    HC_VAULT: {
      instanceUrl: "The Hashicrop Vault instance URL to connect with.",
      namespace: "The Hashicrop Vault namespace to connect with.",
      accessToken: "The access token used to connect with Hashicorp Vault.",
      roleId: "The Role ID used to connect with Hashicorp Vault.",
      secretId: "The Secret ID used to connect with Hashicorp Vault."
    },
    LDAP: {
      provider: "The type of LDAP provider. Determines provider-specific behaviors.",
      url: "The LDAP/LDAPS URL to connect to (e.g., 'ldap://domain-or-ip:389' or 'ldaps://domain-or-ip:636').",
      dn: "The Distinguished Name (DN) or User Principal Name (UPN) of the principal to bind with (e.g., 'CN=John,CN=Users,DC=example,DC=com').",
      password: "The password to bind with for authentication.",
      sslRejectUnauthorized:
        "Whether or not to reject unauthorized SSL certificates (true/false) when using ldaps://. Set to false only in test environments.",
      sslCertificate:
        "The SSL certificate (PEM format) to use for secure connection when using ldaps:// with a self-signed certificate."
    },
    TEAMCITY: {
      instanceUrl: "The TeamCity instance URL to connect with.",
      accessToken: "The access token to use to connect with TeamCity."
    },
    AZURE_CLIENT_SECRETS: {
      code: "The OAuth code to use to connect with Azure Client Secrets.",
      tenantId: "The Tenant ID to use to connect with Azure Client Secrets.",
      clientId: "The Client ID to use to connect with Azure Client Secrets.",
      clientSecret: "The Client Secret to use to connect with Azure Client Secrets.",
      certificateBody: "The certificate body in PEM format to use to connect with Azure Client Secrets.",
      privateKey:
        "The private key to use to connect with Azure Client Secrets. This is never transmitted to Azure and is only used to sign the Azure client assertion with.",
      clientSecretKeyId:
        "The Key ID of the client secret in Azure AD. Required when enabling credential rotation so the original secret can be revoked."
    },
    AZURE_DEVOPS: {
      code: "The OAuth code to use to connect with Azure DevOps.",
      tenantId: "The Tenant ID to use to connect with Azure DevOps.",
      orgName: "The Organization name to use to connect with Azure DevOps.",
      clientId: "The Client ID to use to connect with Azure Client Secrets.",
      clientSecret: "The Client Secret to use to connect with Azure Client Secrets."
    },
    OCI: {
      userOcid: "The OCID (Oracle Cloud Identifier) of the user making the request.",
      tenancyOcid: "The OCID (Oracle Cloud Identifier) of the tenancy in Oracle Cloud Infrastructure.",
      region: "The region identifier in Oracle Cloud Infrastructure where the vault is located.",
      fingerprint: "The fingerprint of the public key uploaded to the user's API keys.",
      privateKey: "The private key content in PEM format used to sign API requests."
    },
    ONEPASS: {
      instanceUrl: "The URL of the 1Password Connect Server instance to authenticate with.",
      apiToken: "The API token used to access the 1Password Connect Server."
    },
    FLYIO: {
      accessToken: "The Access Token used to access fly.io."
    },
    TRIGGER_DEV: {
      apiKey: "The Personal Access Token (tr_pat_...) used to authenticate with Trigger.dev.",
      instanceUrl: "The URL of the Trigger.dev instance to connect to. Defaults to https://api.trigger.dev."
    },
    DEVIN: {
      apiKey: "The Devin service-user API key used to authenticate against the Devin v3 API."
    },
    DAYTONA: {
      apiKey: "The Daytona API key used to authenticate with Daytona. It must carry the manage:secrets permission.",
      organizationId:
        "The Daytona organization the API key belongs to. Resolved from Daytona when the connection is created."
    },
    GITLAB: {
      instanceUrl: "The GitLab instance URL to connect with.",
      accessToken: "The Access Token used to access GitLab.",
      code: "The OAuth code to use to connect with GitLab.",
      accessTokenType: "The type of token used to connect with GitLab."
    },
    BITBUCKET: {
      email: "The email used to access Bitbucket.",
      apiToken: "The API token used to access Bitbucket."
    },
    ZABBIX: {
      apiToken: "The API Token used to access Zabbix.",
      instanceUrl: "The Zabbix instance URL to connect with."
    },
    SERVICENOW: {
      instanceUrl: "The base URL of the ServiceNow instance to connect with, without a path or trailing slash.",
      username: "The User ID of the ServiceNow integration user.",
      password: "The password of the ServiceNow integration user."
    },
    RAILWAY: {
      apiToken: "The API token used to authenticate with Railway."
    },
    NORTHFLANK: {
      apiToken: "The API token used to authenticate with Northflank."
    },
    CHECKLY: {
      apiKey: "The API key used to authenticate with Checkly."
    },
    SUPABASE: {
      accessKey: "The Key used to access Supabase.",
      instanceUrl: "The URL used to access Supabase."
    },
    DIGITAL_OCEAN_APP_PLATFORM: {
      apiToken: "The API token used to authenticate with Digital Ocean App Platform."
    },
    NETLIFY: {
      accessToken: "The Access token used to authenticate with Netlify."
    },
    OKTA: {
      instanceUrl: "The URL used to access your Okta organization.",
      apiToken: "The API token used to authenticate with Okta."
    },
    AZURE_ADCS: {
      adcsUrl:
        "The HTTPS URL of the Azure ADCS instance to connect with (e.g., 'https://adcs.yourdomain.com/certsrv').",
      username: "The username used to access Azure ADCS (format: 'DOMAIN\\username' or 'username@domain.com').",
      password: "The password used to access Azure ADCS.",
      sslRejectUnauthorized:
        "Whether or not to reject unauthorized SSL certificates (true/false). Set to false only in test environments with self-signed certificates.",
      sslCertificate: "The SSL certificate (PEM format) to use for secure connection."
    },
    LARAVEL_FORGE: {
      apiToken: "The API token used to authenticate with Laravel Forge."
    },
    CHEF: {
      serverUrl: "The URL of the Chef server to connect to.",
      orgName: "The short name of the Chef organization to connect to.",
      userName: "The username used to access Chef.",
      privateKey: "The private key used to access Chef.",
      dataBagSecret:
        "The shared secret (the contents of your encrypted_data_bag_secret file) used to encrypt and decrypt Chef encrypted data bag items. Required by secret syncs that encrypt secrets or read a data bag item that's already encrypted."
    },
    OCTOPUS_DEPLOY: {
      instanceUrl: "The Octopus Deploy instance URL to connect to.",
      apiKey: "The API key used to authenticate with Octopus Deploy."
    },
    RUNDECK: {
      instanceUrl: "The Rundeck instance URL to connect to.",
      apiToken: "The API token used to authenticate with Rundeck."
    },
    PORTAINER: {
      instanceUrl: "The Portainer instance URL to connect to.",
      apiToken: "The API token used to authenticate with Portainer."
    },
    JENKINS: {
      instanceUrl:
        "The Jenkins instance URL to connect to, including any context path (e.g., 'https://ci.example.com/jenkins').",
      username: "The username of the Jenkins user that owns the API token.",
      apiToken: "The Jenkins API token used to authenticate."
    },
    COOLIFY: {
      instanceUrl:
        "The Coolify instance URL to connect to: 'https://app.coolify.io' for Coolify Cloud, or the URL of a self-hosted instance (e.g., 'https://coolify.example.com').",
      apiToken: "The Coolify API token used to authenticate."
    },
    BUILDKITE: {
      apiToken:
        "The Buildkite API access token used to authenticate. It needs the read_organizations, read_clusters, read_pipelines, read_secrets_details and write_secrets scopes."
    },
    QOVERY: {
      accessToken: "The project access token used to authenticate with Qovery."
    },
    DATADOG: {
      url: "The Datadog site URL to connect to (e.g., 'https://api.datadoghq.com').",
      apiKey: "The Datadog API key used to authenticate.",
      applicationKey: "The Datadog Application key used to authenticate.",
      token: "The Datadog Service Access Token used to authenticate."
    },
    SSH: {
      host: "The hostname or IP address of the SSH server.",
      port: "The port number of the SSH server (default: 22).",
      username: "The username for SSH authentication.",
      authMethod: "The authentication method to use (password or ssh-key).",
      password: "The password for SSH authentication (required when authMethod is 'password').",
      privateKey: "The private key in PEM format for SSH authentication (required when authMethod is 'ssh-key').",
      passphrase: "The passphrase for the private key, if encrypted (optional, only for 'ssh-key' authMethod).",
      blockedUsers:
        "A comma-separated list of usernames that are blocked from being used in operations like secret rotation (e.g., 'root,admin,ubuntu')."
    },
    REDFISH: {
      hostname: "The hostname or IP address of the server's Redfish service (e.g., 'bmc.example.com').",
      port: "The HTTPS port of the Redfish service (default: 443).",
      username: "The username of the local account used to authenticate with the Redfish service.",
      password: "The password of the local account.",
      sslRejectUnauthorized:
        "Whether or not to reject untrusted SSL certificates (true/false). Set to false for Redfish services using self-signed certificates.",
      sslCertificate: "The CA certificate (PEM format) used to verify the Redfish service's TLS certificate."
    },
    INCIDENT_IO: {
      apiKey: "The incident.io API key used to read on-call schedules. It needs the View on-call resources permission."
    },
    SENTINEL_ONE: {
      instanceUrl: "The URL of your SentinelOne management console (e.g., 'https://usea1-acme.sentinelone.net').",
      apiToken:
        "The API token of a SentinelOne service user that can view endpoints, such as one with a custom role that has only the Endpoints > View permission at Account scope. The built-in Viewer role also works."
    },
    LINEAR: {
      apiKey:
        "The Linear personal API key used to read issues. Read access is enough, and limiting the key to specific teams limits which issues Infisical can read."
    },
    JIRA: {
      instanceUrl:
        "The URL of your Jira site (e.g., 'https://your-domain.atlassian.net' for Jira Cloud or 'https://jira.example.com' for Jira Data Center).",
      email: "The email address of the Atlassian account that owns the API token.",
      apiToken: "The Atlassian API token used to authenticate with Jira Cloud.",
      personalAccessToken: "The personal access token used to authenticate with Jira Data Center.",
      sslRejectUnauthorized:
        "Whether or not to reject untrusted SSL certificates (true/false). Set to false for Jira Data Center sites using self-signed certificates.",
      sslCertificate: "The CA certificate (PEM format) used to verify the Jira Data Center site's TLS certificate."
    },
    DBT: {
      apiToken: "The API token used to authenticate with DBT.",
      accountId: "The account ID of your DBT account.",
      instanceUrl: "The base URL of your DBT instance."
    },
    SMB: {
      host: "The hostname or IP address of the Windows server.",
      port: "The SMB port (defaults to 445).",
      domain: "The Windows domain name (optional).",
      username: "The username for SMB authentication.",
      password: "The password for SMB authentication."
    },
    OPEN_ROUTER: {
      apiKey: "The OpenRouter Provisioning API key used to manage API keys."
    },
    OPENAI: {
      apiKey: "The OpenAI Admin API key used to manage project service accounts."
    },
    ANTHROPIC: {
      apiKey: "The Anthropic API key used to authenticate with the Anthropic API."
    },
    LITELLM: {
      apiKey: "The LiteLLM API key used to authenticate with the LiteLLM instance.",
      instanceUrl: "The base URL of your LiteLLM instance (e.g. https://litellm.example.com)."
    },
    KEEPER: {
      apiKey: "The API key generated for Keeper Commander Service Mode.",
      instanceUrl: "The base URL of your Keeper Commander Service Mode instance (e.g. https://keeper.company.com)."
    },
    FIREWORKS: {
      apiKey: "The Fireworks API key used to authenticate with the Fireworks API.",
      accountId: "The Fireworks account ID used to identify the Fireworks account."
    },
    CLOUD66: {
      accessToken: "The Personal Access Token used to authenticate with the Cloud 66 API."
    },
    CONVEX: {
      accessToken: "The Convex deploy key or access token used to authenticate with the Convex API.",
      instanceUrl: "The Convex API instance URL. Defaults to 'https://api.convex.dev' if not provided."
    },
    HASURA_CLOUD: {
      accessToken: "The Hasura Cloud access token used to authenticate with the Hasura Cloud GraphQL API."
    },
    OVH: {
      privateKey:
        "The PEM-encoded private key issued by OVHcloud KMS for client certificate authentication (including the -----BEGIN/END PRIVATE KEY----- markers).",
      certificate:
        "The PEM-encoded public certificate issued by OVHcloud KMS for client certificate authentication (including the -----BEGIN/END CERTIFICATE----- markers).",
      okmsDomain: "The OVHcloud KMS base URL (e.g., 'https://ca-east-bhs.okms.ovh.net').",
      okmsId:
        "The OVHcloud KMS instance identifier from the OVH Control Panel, used as a path segment in all API calls.",
      token: "The access token used to authenticate to the OVHcloud KMS REST API"
    },
    SNOWFLAKE: {
      account: "The Snowflake account identifier (e.g., xy12345.us-east-1).",
      username: "The username (login name) used to authenticate with Snowflake.",
      password: "The Programmatic Access Token used to authenticate with Snowflake."
    },
    VENAFI: {
      apiKey: "The API key used to authenticate with Venafi TLS Protect Cloud.",
      region: "The region of your Venafi TLS Protect Cloud instance (e.g., 'us', 'eu')."
    },
    VENAFI_TPP: {
      tppUrl: "The HTTPS URL of the Venafi TPP instance (e.g., 'https://tpp.example.com'). Must use HTTPS.",
      clientId:
        "The OAuth client ID registered in the Venafi TPP API Integration. Used for token-based authentication.",
      username:
        "The username used to authenticate with Venafi TPP. Supports formats: 'DOMAIN\\\\username', 'username@domain.com', or local usernames.",
      password: "The password used to authenticate with Venafi TPP."
    },
    SPACELIFT: {
      apiUrl: "The Spacelift API URL to connect with (e.g., 'https://mycorp.app.spacelift.io').",
      apiKeyId: "The API Key ID used to authenticate with Spacelift.",
      apiKeySecret: "The API Key Secret used to authenticate with Spacelift."
    },
    AZURE_BLOB_STORAGE: {
      accountName: "The name of the Azure storage account, such as 'mystorageaccount'.",
      tenantId: "The ID of the Microsoft Entra tenant the app registration belongs to.",
      clientId: "The client ID of the Microsoft Entra app registration.",
      clientSecret: "The client secret of the Microsoft Entra app registration.",
      accountKey: "An access key of the storage account."
    },
    S3_COMPATIBLE: {
      endpoint:
        "The S3 API endpoint of the storage provider, without a bucket name: 'https://s3.<region>.amazonaws.com' (AWS S3), 'https://<account-id>.r2.cloudflarestorage.com' (Cloudflare R2), 'https://storage.googleapis.com' (Google Cloud Storage), 'https://<namespace>.compat.objectstorage.<region>.oraclecloud.com' (OCI Object Storage), or a hostname allowed in the Server Console.",
      accessKeyId: "The Access Key ID used to authenticate with the storage provider.",
      secretAccessKey: "The Secret Access Key used to authenticate with the storage provider.",
      region:
        "The region to sign requests for when the endpoint is a hostname allowed in the Server Console. Defaults to 'us-east-1'. The built-in providers take the region from the endpoint."
    }
  },
  PALO_ALTO_NETWORKS_LOOKUPS: {
    connectionId: "The ID of the Palo Alto Networks Connection to read from.",
    template: "The Panorama template to read from. Leave it out when the connection points to a firewall."
  }
};
