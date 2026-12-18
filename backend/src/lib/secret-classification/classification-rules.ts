/*! Most rules are copied from betterleaks' default configuration, as shipped in the Infisical CLI:
  https://github.com/Infisical/cli/blob/d99d81d6a4a3ebe3d78cd8472d656aa095645b7f/detect/config/betterleaks.toml
  MIT License. Copyright (c) 2026 Zachary Rice */

import { TSecretClassificationRule } from "./secret-classification-types";

// A connection string counts only when it carries a password, in the URL's user info or as a parameter.
const connectionString = (id: string, scheme: string, keyword = id): TSecretClassificationRule => ({
  id: `${id}-connection-string`,
  regex: `^(?:jdbc:)?${scheme}://(?:[^\\s:@/]*:[^\\s@/]+@\\S+|\\S+[?&;]password=[^\\s&;]+\\S*)$`,
  keywords: [keyword]
});

// Every rule recognizes a credential from its value alone. From betterleaks we take only the rules with high
// confidence, no variable name or file path needed, a keyword the value itself contains, and not an identifier that
// is no secret by itself. `entropy` is the rule's own false positive floor.
export const CLASSIFICATION_RULES: TSecretClassificationRule[] = [
  // Not in betterleaks.
  connectionString("postgres", "postgres(?:ql)?"),
  connectionString("mysql", "mysql"),
  connectionString("mssql", "sqlserver", "sqlserver"),
  connectionString("redis", "rediss?"),
  connectionString("clickhouse", "clickhouse"),
  {
    id: "oracle-connection-string",
    regex: "^jdbc:oracle:thin:[^\\s/@]+/[^\\s@]+@\\S+$",
    keywords: ["jdbc:oracle"]
  },
  { id: "fireworks-api-key", regex: "^fw_[A-Za-z0-9]{20,}$", keywords: ["fw_"], entropy: 3 },
  {
    id: "1password-secret-key",
    regex: "\\bA3-[A-Z0-9]{6}-(?:(?:[A-Z0-9]{11})|(?:[A-Z0-9]{6}-[A-Z0-9]{5}))-[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5}\\b",
    keywords: ["a3-"],
    entropy: 3.8
  },
  {
    id: "1password-service-account-token",
    regex: "ops_eyJ[a-zA-Z0-9+/]{250,}={0,3}",
    keywords: ["ops_eyj"],
    entropy: 4
  },
  {
    id: "adobe-client-secret",
    regex: "\\b(p8e-(?i)[a-z0-9]{32})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["p8e-"],
    entropy: 3
  },
  {
    id: "age-secret-key",
    regex: "AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}",
    keywords: ["age-secret-key-1"]
  },
  { id: "aikido-ci-token", regex: "\\b(AIK_CI_[A-Za-z0-9]{20,44})\\b", keywords: ["aik_ci_"], entropy: 3 },
  {
    id: "aikido-client-secret",
    regex: "\\b(AIK_SECRET_[A-Za-z0-9]{64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["aik_secret_"],
    entropy: 3.5
  },
  {
    id: "aiven-auth-token",
    regex: "(?i:aiven)[\\s\\S]{0,32}?\\b([A-Za-z0-9/+=]{372})(?:[^A-Za-z0-9/+=]|$)",
    keywords: ["aiven"],
    entropy: 4
  },
  {
    id: "anthropic-admin-api-key",
    regex: "\\b(sk-ant-admin01-[a-zA-Z0-9_\\-]{93}AA)(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sk-ant-admin01"]
  },
  {
    id: "anthropic-api-key",
    regex: "\\b(sk-ant-api03-[a-zA-Z0-9_\\-]{93}AA)(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sk-ant-api03"]
  },
  { id: "apify-api-token", regex: "\\b(apify_api_[A-Za-z0-9]{34,38})\\b", keywords: ["apify_api_"], entropy: 3.5 },
  { id: "artifactory-api-key", regex: "\\bAKCp[A-Za-z0-9]{68,70}\\b", keywords: ["akcp"], entropy: 3.5 },
  { id: "artifactory-reference-token", regex: "\\bcmVmd[A-Za-z0-9]{59}\\b", keywords: ["cmvmd"], entropy: 3.5 },
  {
    id: "asaas-api-token",
    regex: "(?:^|[^A-Za-z0-9_-])(\\$aact_(?:prod|hmlg)_[A-Za-z0-9_-]{20,100})(?:[^A-Za-z0-9_-]|$)",
    keywords: ["$aact_"],
    entropy: 3.5
  },
  {
    id: "authress-service-client-access-key",
    regex:
      "(?i)\\b((?:sc|ext|scauth|authress)_[a-z0-9]{5,30}\\.[a-z0-9]{4,6}\\.acc[_-][a-z0-9-]{10,32}\\.[a-z0-9+/_=-]{30,120})\\b",
    keywords: [".acc_", ".acc-"],
    entropy: 4
  },
  {
    id: "aws-access-token",
    regex: "\\b((?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16})\\b",
    keywords: ["a3t", "akia", "asia", "abia", "acca"],
    entropy: 3
  },
  {
    id: "aws-amazon-bedrock-api-key-long-lived",
    regex: "\\b(ABSK[A-Za-z0-9+/]{109,269}={0,2})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["absk"],
    entropy: 3
  },
  {
    id: "aws-amazon-bedrock-api-key-short-lived",
    regex: "bedrock-api-key-YmVkcm9jay5hbWF6b25hd3MuY29t",
    keywords: ["bedrock-api-key-"],
    entropy: 3
  },
  {
    id: "azure-ad-client-secret",
    regex: "(?:^|[\\\\'\"\\x60\\s>=:(,)])([a-zA-Z0-9_~.]{3}\\dQ~[a-zA-Z0-9_~.-]{31,34})(?:$|[\\\\'\"\\x60\\s<),])",
    keywords: ["0q~", "1q~", "2q~", "3q~", "4q~", "5q~", "6q~", "7q~", "8q~", "9q~"],
    entropy: 3
  },
  {
    id: "azure-app-configuration-connection-string",
    regex:
      "(?i)Endpoint=(?P<azure_appconfig_endpoint>https://[a-z0-9-]+\\.azconfig\\.io);Id=(?P<azure_appconfig_id>[^;\\s'\"]{4,80});Secret=([A-Za-z0-9+/]{36,100}={0,2})",
    keywords: ["azconfig.io", "endpoint=", "secret="],
    secretGroup: 3,
    entropy: 3.5
  },
  {
    id: "azure-servicebus-connection-string",
    regex:
      "(?i)(Endpoint=sb://[a-z0-9-]+\\.servicebus\\.windows\\.net/;SharedAccessKeyName=[^;=\\s'\"]{1,128};SharedAccessKey=[A-Za-z0-9+/]{32,100}={0,2}(?:;EntityPath=[^;\\s'\"]{1,128})?)",
    keywords: ["endpoint=sb://", "sharedaccesskey"],
    entropy: 3
  },
  {
    id: "azure-storage-account-key",
    regex:
      "(?i)\\b(?:AccountKey|(?:azure[_\\s.-]*)?(?:storage[_\\s.-]*)?(?:account[_\\s.-]*)?(?:access[_\\s.-]*)?key)\\b(?s:.{0,24}?)([A-Za-z0-9+/]{86}==)",
    keywords: ["accountkey", "storage", "key"],
    entropy: 4
  },
  {
    id: "bitly-access-token",
    regex: "(?i)\\bbitly(?:.|[\\n\\r]){0,32}?(?:SECRET|PRIVATE|ACCESS|KEY|TOKEN)(?:.|[\\n\\r]){0,32}?([a-f0-9]{40})\\b",
    keywords: ["bitly"],
    entropy: 3.3
  },
  { id: "brave-search-api-key", regex: "\\b(BSA[A-Za-z0-9_-]{24,40})\\b", keywords: ["bsa"], entropy: 3.2 },
  {
    id: "buildkite-service-token",
    regex:
      "\\b(bkaa_[A-Za-z0-9_-]{75}|bkaj_[A-Za-z0-9_-]{333}|bkar_[A-Za-z0-9_-]{73}|bkct_[A-Za-z0-9_-]{73}|bkpt_[A-Za-z0-9_-]{199}|bkpat_[A-Za-z0-9_-]{54}|bkps_[A-Za-z0-9_-]{64})(?:$|[^A-Za-z0-9_-])",
    keywords: ["bkaa_", "bkaj_", "bkar_", "bkct_", "bkpt_", "bkpat_", "bkps_"],
    entropy: 3.5
  },
  {
    id: "buildkite-user-access-token",
    regex: "\\b(bkua_(?:[a-z0-9]{40}|[a-z0-9]{53}))\\b",
    keywords: ["bkua_"],
    entropy: 3.5
  },
  {
    id: "canadian-digital-service-notify-api-key",
    regex:
      "(?i:\\b(ApiKey-v1\\s+gcntfy-[a-z0-9_]+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\b)",
    keywords: ["gcntfy-"],
    entropy: 3.5
  },
  { id: "canva-client-secret", regex: "\\b(cnvca[a-zA-Z0-9_-]{51})\\b", keywords: ["cnvca"], entropy: 3.5 },
  {
    id: "cerebras-api-key",
    regex: "(?i)\\b(csk-[a-z0-9]{48})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["csk-"],
    entropy: 3
  },
  {
    id: "circleci-personal-token",
    regex: "\\b(CCIPAT_[a-zA-Z0-9]{22}_[a-z0-9]{40})",
    keywords: ["ccipat_"],
    entropy: 3.5
  },
  { id: "clickhouse-cloud-api-secret-key", regex: "\\b(4b1d[A-Za-z0-9]{38})\\b", keywords: ["4b1d"], entropy: 3.5 },
  { id: "clojars-api-token", regex: "(?i)CLOJARS_[a-z0-9]{60}", keywords: ["clojars_"], entropy: 2 },
  {
    id: "cloudflare-origin-ca-key",
    regex: "\\b(v1\\.0-[a-f0-9]{24}-[a-f0-9]{146})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["cloudflare", "v1.0-"],
    entropy: 3.3
  },
  {
    id: "cloudinary-api-secret",
    regex:
      "(?i)\\bcloudinary(?:.|[\\n\\r]){0,32}?(?:SECRET|PRIVATE|API[_\\s]?SECRET)(?:.|[\\n\\r]){0,32}?\\b([A-Za-z0-9]{32})\\b",
    keywords: ["cloudinary"],
    entropy: 3.5
  },
  {
    id: "cloudsmith-api-key",
    regex: "\\b(csa_[a-f0-9]{30}[A-Za-z0-9]{6})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["csa_"]
  },
  {
    id: "cockroachlabs-cloud-api-key",
    regex: "\\b(CCDB1_[A-Za-z0-9]{22}_[A-Za-z0-9]{40})\\b",
    keywords: ["ccdb1_"],
    entropy: 3.5
  },
  {
    id: "configcat-sdk-key-extended",
    regex: "\\b(configcat-sdk-1/[A-Za-z0-9_-]{22}/[A-Za-z0-9_-]{22})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["configcat-sdk-1"],
    entropy: 3.5
  },
  {
    id: "couchbase-capella-api-key",
    regex:
      "(?i)\\b(?:couchbase|capella)(?:.|[\\n\\r]){0,32}?(?:api(?:.|[\\n\\r]){0,12}?(?:key|secret)|key(?:.|[\\n\\r]){0,12}?secret)(?:.|[\\n\\r]){0,32}?\\b([A-Za-z0-9+/]{60,120}={0,2})\\b",
    keywords: ["couchbase", "capella"],
    entropy: 4
  },
  {
    id: "databricks-api-token",
    regex: "\\b(dapi[a-f0-9]{32}(?:-\\d)?)(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["dapi"],
    entropy: 3
  },
  {
    id: "datastax-astra-application-token",
    regex: "\\b(AstraCS:[A-Za-z0-9]{20,})",
    keywords: ["astracs:"],
    entropy: 4
  },
  {
    id: "deno-account-token",
    regex: "\\b(ddp_[A-Za-z0-9]{36})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["ddp_"],
    entropy: 3.5
  },
  { id: "devcycle-client-sdk-key", regex: "\\b(dvc_client_[A-Za-z0-9]{8,32})", keywords: ["dvc_client_"], entropy: 3 },
  { id: "devcycle-mobile-sdk-key", regex: "\\b(dvc_mobile_[A-Za-z0-9]{8,32})", keywords: ["dvc_mobile_"], entropy: 3 },
  { id: "devcycle-server-sdk-key", regex: "\\b(dvc_server_[A-Za-z0-9]{8,32})", keywords: ["dvc_server_"], entropy: 3 },
  {
    id: "devin-personal-api-key",
    regex: "\\b(apk_user_[A-Za-z0-9+/]{120,180}={0,2})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["apk_user_"],
    entropy: 3.5
  },
  {
    id: "devin-service-api-key",
    regex: "\\b(apk_[A-Za-z0-9+/]{80,100}={0,2})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["apk_"],
    entropy: 3.5
  },
  {
    id: "devin-service-user-token",
    regex: "\\b(cog_[a-z2-7]{52})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["cog_"],
    entropy: 3.5
  },
  {
    id: "digitalocean-access-token",
    regex: "\\b(doo_v1_[a-f0-9]{64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["doo_v1_"],
    entropy: 3
  },
  {
    id: "digitalocean-pat",
    regex: "\\b(dop_v1_[a-f0-9]{64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["dop_v1_"],
    entropy: 3
  },
  {
    id: "digitalocean-refresh-token",
    regex: "(?i)\\b(dor_v1_[a-f0-9]{64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["dor_v1_"]
  },
  {
    id: "docker-swarm-join-token",
    regex: "\\b(SWMTKN-1-[a-z0-9]{50,60}-[a-z0-9]{24,30})",
    keywords: ["swmtkn-1-"],
    entropy: 3.5
  },
  { id: "docker-swarm-unlock-key", regex: "\\b(SWMKEY-1-[A-Za-z0-9+/]{40,50})", keywords: ["swmkey-1-"], entropy: 3.5 },
  {
    id: "dockerhub-organization-access-token",
    regex: "\\b(dckr_oat_[A-Za-z0-9_-]{32})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["dckr_oat_"],
    entropy: 3.5
  },
  {
    id: "dockerhub-personal-access-token",
    regex: "\\b(dckr_pat_[A-Za-z0-9_-]{27})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["dckr_pat_"],
    entropy: 3.5
  },
  { id: "doppler-api-token", regex: "dp\\.pt\\.(?i)[a-z0-9]{43}", keywords: ["dp.pt."], entropy: 2 },
  { id: "duffel-api-token", regex: "duffel_(?:test|live)_(?i)[a-z0-9_\\-=]{43}", keywords: ["duffel_"], entropy: 2 },
  { id: "dynatrace-api-token", regex: "dt0c01\\.(?i)[a-z0-9]{24}\\.[a-z0-9]{64}", keywords: ["dt0c01."], entropy: 4 },
  { id: "easypost-api-token", regex: "\\bEZAK(?i)[a-z0-9]{54}\\b", keywords: ["ezak"], entropy: 2 },
  {
    id: "elastic-cloud-api-key",
    regex: "\\b(essu_[A-Za-z0-9_\\-]{60,200}={0,2})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["essu_"]
  },
  {
    id: "exoscale-api-key",
    regex: "\\b(EXO[a-zA-Z0-9]{24,30})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["exo"]
  },
  {
    id: "facebook-page-access-token",
    regex: "\\b(EAA[MC](?i)[a-z0-9]{100,})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["eaam", "eaac"],
    entropy: 4
  },
  {
    id: "figma-personal-access-token",
    regex: "(?i)\\b(figd_[A-Z0-9_-]{38,42})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["figd_"],
    entropy: 3.5
  },
  { id: "flutterwave-encryption-key", regex: "FLWSECK_TEST-(?i)[a-h0-9]{12}", keywords: ["flwseck_test"], entropy: 2 },
  { id: "flutterwave-secret-key", regex: "FLWSECK_TEST-(?i)[a-h0-9]{32}-X", keywords: ["flwseck_test"], entropy: 2 },
  {
    id: "flyio-access-token",
    regex: "\\b(FlyV1\\s[A-Za-z0-9=_\\-,/+]{100,})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["flyv1"],
    entropy: 4
  },
  { id: "frameio-api-token", regex: "fio-u-(?i)[a-z0-9\\-_=]{64}", keywords: ["fio-u-"], entropy: 3.3 },
  {
    id: "gcp-api-key",
    regex: "\\b(AIza[\\w-]{35})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["aiza"],
    entropy: 4
  },
  {
    id: "gcp-application-default-credentials",
    regex:
      '\\{[^{]+(?:(?:"client_secret"\\s*:\\s*"[^"]+"[^}]+"refresh_token"\\s*:\\s*"[^"]+")|(?:"refresh_token"\\s*:\\s*"[^"]+"[^}]+"client_secret"\\s*:\\s*"[^"]+"))[^}]+\\}',
    keywords: [".apps.googleusercontent.com"]
  },
  {
    id: "gcp-gemini-api",
    regex: "\\b(AQ\\.Ab8RN6[A-Za-z0-9_-]{44})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["aq.ab8rn6"],
    entropy: 4
  },
  {
    id: "gcp-service-account",
    regex:
      '\\{[^{]+(?:(?:"private_key"\\s*:\\s*"-----BEGIN (?:RSA )?PRIVATE KEY-----[^}]+auth_provider_x509_cert_url)|(?:auth_provider_x509_cert_url[^}]+"private_key"\\s*:\\s*"-----BEGIN (?:RSA )?PRIVATE KEY-----))[^}]+\\}',
    keywords: ["provider_x509"]
  },
  { id: "github-app-token", regex: "(?:ghu|ghs)_[0-9a-zA-Z]{36}", keywords: ["ghu_", "ghs_"], entropy: 3 },
  { id: "github-fine-grained-pat", regex: "github_pat_\\w{82}", keywords: ["github_pat_"], entropy: 3 },
  { id: "github-oauth", regex: "gho_[0-9a-zA-Z]{36}", keywords: ["gho_"], entropy: 3 },
  { id: "github-pat", regex: "ghp_[0-9a-zA-Z]{36}", keywords: ["ghp_"], entropy: 3 },
  { id: "github-refresh-token", regex: "ghr_[0-9a-zA-Z]{36}", keywords: ["ghr_"], entropy: 3 },
  { id: "gitlab-cicd-job-token", regex: "glcbt-[0-9a-zA-Z]{1,5}_[0-9a-zA-Z_-]{20}", keywords: ["glcbt-"], entropy: 3 },
  { id: "gitlab-deploy-token", regex: "gldt-[0-9a-zA-Z_\\-]{20}", keywords: ["gldt-"], entropy: 3 },
  { id: "gitlab-feature-flag-client-token", regex: "glffct-[0-9a-zA-Z_\\-]{20}", keywords: ["glffct-"], entropy: 3 },
  { id: "gitlab-feed-token", regex: "glft-[0-9a-zA-Z_\\-]{20}", keywords: ["glft-"], entropy: 3 },
  {
    id: "gitlab-incoming-mail-address-token",
    regex: "incoming\\+(?:[A-Za-z0-9._-]+-)?\\d+-([A-Za-z0-9_-]+)-(?:issue(?:-\\d+)?|merge-request)@",
    keywords: ["incoming+"],
    entropy: 3
  },
  { id: "gitlab-incoming-mail-token", regex: "glimt-[0-9a-zA-Z_\\-]{25}", keywords: ["glimt-"], entropy: 3 },
  { id: "gitlab-kubernetes-agent-token", regex: "glagent-[0-9a-zA-Z_\\-]{50}", keywords: ["glagent-"], entropy: 3 },
  { id: "gitlab-oauth-app-secret", regex: "gloas-[0-9a-zA-Z_\\-]{64}", keywords: ["gloas-"], entropy: 3 },
  { id: "gitlab-pat", regex: "glpat-[\\w-]{20}", keywords: ["glpat-"], entropy: 3 },
  {
    id: "gitlab-pat-routable",
    regex: "\\bglpat-[0-9a-zA-Z_-]{27,300}\\.[0-9a-z]{2}[0-9a-z]{7}\\b",
    keywords: ["glpat-"],
    entropy: 4
  },
  {
    id: "gitlab-pat-routable-versioned",
    regex: "\\bglpat-[0-9a-zA-Z_-]{27,300}\\.[0-9a-z]{2}\\.[0-9a-z]{9}\\b",
    keywords: ["glpat-"],
    entropy: 4
  },
  { id: "gitlab-ptt", regex: "glptt-[0-9a-f]{40}", keywords: ["glptt-"], entropy: 3 },
  { id: "gitlab-rrt", regex: "GR1348941[\\w-]{20}", keywords: ["gr1348941"], entropy: 3 },
  { id: "gitlab-runner-authentication-token", regex: "glrt-[0-9a-zA-Z_\\-]{20}", keywords: ["glrt-"], entropy: 3 },
  {
    id: "gitlab-runner-authentication-token-routable",
    regex: "\\bglrt-t\\d_[0-9a-zA-Z_\\-]{27,300}\\.[0-9a-z]{2}[0-9a-z]{7}\\b",
    keywords: ["glrt-"],
    entropy: 4
  },
  { id: "gitlab-scim-token", regex: "glsoat-[0-9a-zA-Z_\\-]{20}", keywords: ["glsoat-"], entropy: 3 },
  { id: "gitlab-session-cookie", regex: "_gitlab_session=[0-9a-z]{32}", keywords: ["_gitlab_session="], entropy: 3 },
  {
    id: "grafana-api-key",
    regex: "\\b(eyJrIjoi[A-Za-z0-9+/]{40,380}={0,2})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["eyjrijoi"],
    entropy: 3
  },
  {
    id: "grafana-cloud-api-token",
    regex: "\\b(glc_[A-Za-z0-9+/]{40,150}={0,2})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["glc_"],
    entropy: 3
  },
  {
    id: "grafana-service-account-token",
    regex: "\\b(glsa_[A-Za-z0-9]{32}_[A-Fa-f0-9]{8})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["glsa_"],
    entropy: 3
  },
  {
    id: "groq-api-key",
    regex: "(?i)\\b(gsk_[A-Z0-9]{52})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["gsk_"],
    entropy: 3.5
  },
  {
    id: "harness-api-key",
    regex: "(?:pat|sat)\\.[a-zA-Z0-9_-]{22}\\.[0-9a-f]{24}\\.[a-zA-Z0-9]{20}",
    keywords: ["pat.", "sat."],
    entropy: 3.4
  },
  {
    id: "hashicorp-tf-api-token",
    regex: "(?i)[a-z0-9]{14}\\.(?-i:atlasv1)\\.[a-z0-9\\-_=]{60,70}",
    keywords: ["atlasv1"],
    entropy: 3.5
  },
  {
    id: "heroku-api-key-v2",
    regex: "\\b((HRKU-AA[0-9a-zA-Z_-]{58}))(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["hrku-aa"],
    entropy: 4
  },
  {
    id: "huggingface-access-token",
    regex: "\\b(hf_(?i:[a-z]{34}))(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["hf_"],
    entropy: 2
  },
  {
    id: "huggingface-organization-api-token",
    regex: "\\b(api_org_(?i:[a-z]{34}))(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["api_org_"],
    entropy: 2
  },
  {
    id: "influxdb-api-token",
    regex:
      "(?i)(?:\\binflux(?:db)?\\b(?:.|[\\n\\r]){0,64}?\\b(?:token|api[_-]?key)\\b(?:.|[\\n\\r]){0,32}?)[=:\"'\\s]{1,8}([A-Za-z0-9+/=_-]{88,})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["influx"],
    entropy: 4
  },
  {
    id: "infracost-api-token",
    regex: "\\b(ico-[a-zA-Z0-9]{32})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["ico-"],
    entropy: 3
  },
  {
    id: "intra42-client-secret",
    regex: "\\b(s-s4t2(?:ud|af)-(?i)[abcdef0123456789]{64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["intra", "s-s4t2ud-", "s-s4t2af-"],
    entropy: 3
  },
  {
    id: "ionic-personal-access-token",
    regex: "\\b(ion_[A-Za-z0-9]{42})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["ion_"],
    entropy: 3.5
  },
  {
    id: "langchain-langsmith-personal-access-token",
    regex: "\\b(lsv2_pt_[0-9a-fA-F]{32}_[0-9a-fA-F]{10})",
    keywords: ["lsv2_pt_"],
    entropy: 4
  },
  {
    id: "langchain-langsmith-service-key",
    regex: "\\b(lsv2_sk_[0-9a-fA-F]{32}_[0-9a-fA-F]{10})",
    keywords: ["lsv2_sk_"],
    entropy: 4
  },
  {
    id: "lichess-personal-access-token",
    regex: "\\b(lip_[A-Za-z0-9_]{16,60})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["lip_"],
    entropy: 3.5
  },
  { id: "linear-api-key", regex: "lin_api_(?i)[a-z0-9]{40}", keywords: ["lin_api_"], entropy: 3.5 },
  {
    id: "mailersend-api-token",
    regex: "\\b(mlsn\\.[A-Za-z0-9]{30,100})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["mlsn."],
    entropy: 3.5
  },
  {
    id: "maxmind-license-key",
    regex: "\\b([A-Za-z0-9]{6}_[A-Za-z0-9]{29}_mmk)(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["_mmk"],
    entropy: 4
  },
  {
    id: "mercury-production-api-token",
    regex: "\\b(mercury_production_[a-z]{3,6}_[A-Za-z0-9]{40,50}_yrucrem)(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["mercury_production_"],
    entropy: 3.5
  },
  {
    id: "mergify-application-key",
    regex: "\\b(mergify_application_key_[A-Za-z0-9_-]{40,200})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["mergify_application_key_"],
    entropy: 3.2
  },
  {
    id: "microsoft-teams-webhook",
    regex:
      "https://[a-z0-9]+\\.webhook\\.office\\.com/webhookb2/[a-z0-9]{8}-([a-z0-9]{4}-){3}[a-z0-9]{12}@[a-z0-9]{8}-([a-z0-9]{4}-){3}[a-z0-9]{12}/IncomingWebhook/[a-z0-9]{32}/[a-z0-9]{8}-([a-z0-9]{4}-){3}[a-z0-9]{12}",
    keywords: ["webhook.office.com", "webhookb2", "incomingwebhook"]
  },
  {
    id: "minimax-api-key",
    regex: "(?i)\\b(sk-api-[A-Za-z0-9_-]{119})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sk-api-", "minimax"],
    entropy: 3.5
  },
  {
    id: "mongodb-atlas-service-account-secret",
    regex: "\\b(mdb_sa_sk_[A-Za-z0-9_-]{40})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["mdb_sa_sk_"],
    entropy: 3
  },
  {
    id: "mongodb-connection-string",
    regex:
      "\\b(mongodb(?:\\+srv)?://(?P<username>[!-9;-~]{3,50}):(?P<password>[!-?A-~]{3,88})@(?P<host>(?:[a-zA-Z0-9][\\w.-]+|\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})(?::\\d{1,5})?(?:,(?:[a-zA-Z0-9][\\w.-]+|\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})(?::\\d{1,5})?)*)/?(?:(?P<authdb>[\\w-]+)?(?P<options>\\?\\w+=[\\w@/.$-]+(?:&(?:amp;)?\\w+=[\\w@/.$-]+)*)?)?)(?:['\"\\s;\\x60]|\\\\[nr]|\\b|$)",
    keywords: ["mongodb://", "mongodb+srv://"],
    entropy: 4
  },
  {
    id: "neon-api-key",
    regex: "\\b(napi_[A-Za-z0-9]{64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["napi_"],
    entropy: 3.5
  },
  {
    id: "notion-api-token",
    regex: "\\b(ntn_[0-9]{11}[A-Za-z0-9]{32}[A-Za-z0-9]{3})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["ntn_"],
    entropy: 4
  },
  {
    id: "npm-access-token",
    regex: "(?i)\\b(npm_[a-z0-9]{36})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["npm_"],
    entropy: 2
  },
  {
    id: "nvidia-api-key",
    regex: "(?i)\\b(nvapi-[A-Z0-9_-]{60,70})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["nvapi-"],
    entropy: 3.5
  },
  {
    id: "onesignal-rich-authentication-token",
    regex: "\\b(os_v2_(?:app|org)_[a-z2-7]{103})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["os_v2_app_", "os_v2_org_"],
    entropy: 3.5
  },
  {
    id: "onfido-live-api-token-ca",
    regex: "\\b(api_live_ca\\.[A-Za-z0-9_-]{20,80})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["api_live_ca."],
    entropy: 3.5
  },
  {
    id: "onfido-live-api-token-eu",
    regex: "\\b(api_live\\.[A-Za-z0-9_-]{20,80})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["api_live."],
    entropy: 3.5
  },
  {
    id: "onfido-live-api-token-us",
    regex: "\\b(api_live_us\\.[A-Za-z0-9_-]{20,80})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["api_live_us."],
    entropy: 3.5
  },
  {
    id: "openai-api-key",
    regex:
      "\\b(sk-(?:proj|svcacct|admin)-(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58}|[A-Za-z0-9_-]{20})T3BlbkFJ(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58}|[A-Za-z0-9_-]{20})\\b|sk-[a-zA-Z0-9]{20}T3BlbkFJ[a-zA-Z0-9]{20})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["t3blbkfj"],
    entropy: 3
  },
  {
    id: "openrouter-api-key",
    regex: "(?i)\\b(sk-or-v1-[0-9a-f]{64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sk-or-v1-"],
    entropy: 3.5
  },
  { id: "openshift-user-token", regex: "\\b(sha256~[\\w-]{43})(?:[^\\w-]|\\z)", keywords: ["sha256~"], entropy: 3.5 },
  {
    id: "paddle-live-api-key",
    regex: "\\b(pdl_live_apikey_[a-z0-9]{26}_[A-Za-z0-9]{22}_[A-Za-z0-9]{3})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["pdl_live_apikey_"],
    entropy: 3.5
  },
  {
    id: "perplexity-api-key",
    regex: "\\b(pplx-[a-zA-Z0-9]{48})(?:[\\x60'\"\\s;]|\\\\[nr]|$|\\b)",
    keywords: ["pplx-"],
    entropy: 4
  },
  {
    id: "persona-production-api-key",
    regex: "\\b(persona_production_[a-z0-9_-]{20,80})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["persona_production_"],
    entropy: 3.5
  },
  {
    id: "pinecone-api-key",
    regex: "\\b(pcsk_[A-Za-z0-9]{5,6}_[A-Za-z0-9]{63})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["pcsk_"],
    entropy: 3.5
  },
  {
    id: "pinterest-access-token",
    regex: "\\b(pina_[A-Za-z0-9_-]{20,200})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["pina_"],
    entropy: 3.5
  },
  {
    id: "planetscale-api-token",
    regex: "\\b(pscale_tkn_(?i)[\\w=\\.-]{32,64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["pscale_tkn_"],
    entropy: 3
  },
  {
    id: "planetscale-oauth-token",
    regex: "\\b(pscale_oauth_[\\w=\\.-]{32,64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["pscale_oauth_"],
    entropy: 3
  },
  {
    id: "planetscale-password",
    regex: "(?i)\\b(pscale_pw_(?i)[\\w=\\.-]{32,64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["pscale_pw_"],
    entropy: 3
  },
  {
    id: "polar-oauth-access-token",
    regex: "\\b(polar_at_[A-Za-z0-9_-]{20,100})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["polar_at_"],
    entropy: 3.5
  },
  {
    id: "polar-organization-access-token",
    regex: "\\b(polar_oat_[A-Za-z0-9_-]{20,100})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["polar_oat_"],
    entropy: 3.5
  },
  {
    id: "polar-personal-access-token",
    regex: "\\b(polar_pat_[A-Za-z0-9_-]{20,100})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["polar_pat_"],
    entropy: 3.5
  },
  {
    id: "posthog-personal-api-key",
    regex: "(?i)\\b(phx_[a-zA-Z0-9_\\-]{41,49})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["phx_"],
    entropy: 3
  },
  {
    id: "posthog-project-api-key",
    regex: "(?i)\\b(phc_[a-zA-Z0-9_\\-]{41,44})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["phc_"],
    entropy: 3
  },
  {
    id: "postman-api-token",
    regex: "\\b(PMAK-(?i)[a-f0-9]{24}\\-[a-f0-9]{34})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["pmak-"],
    entropy: 3
  },
  {
    id: "prefect-api-token",
    regex: "\\b(pnu_[a-zA-Z0-9]{36})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["pnu_"],
    entropy: 2
  },
  {
    id: "proof-full-access-api-key",
    regex: "\\b(prf_(?:cli_)?[A-Za-z0-9_-]{20,80})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["prf_"]
  },
  {
    id: "pulumi-api-token",
    regex: "\\b(pul-[a-f0-9]{40})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["pul-"],
    entropy: 2
  },
  {
    id: "pypi-upload-token",
    regex: "pypi-AgEIcHlwaS5vcmc[\\w-]{50,1000}",
    keywords: ["pypi-ageichlwas5vcmc"],
    entropy: 3
  },
  {
    id: "ramp-client-secret",
    regex: "\\b(ramp_sec_[A-Za-z0-9]{48})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["ramp_sec_"],
    entropy: 3.5
  },
  {
    id: "readme-api-token",
    regex: "\\b(rdme_[a-z0-9]{70})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["rdme_"],
    entropy: 2
  },
  {
    id: "redirect-pizza-api-token",
    regex: "\\b(rpa_[A-Za-z0-9]{30})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["rpa_"],
    entropy: 3.5
  },
  {
    id: "render-api-key",
    regex: "\\b(rnd_[A-Za-z0-9]{28})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["rnd_"],
    entropy: 3.5
  },
  {
    id: "replicate-api-token",
    regex: "(?i)\\b(r8_[A-Za-z0-9]{37})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["r8_"],
    entropy: 3
  },
  {
    id: "rootly-api-key",
    regex: "\\b(rootly_[a-f0-9]{64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["rootly_"],
    entropy: 3.5
  },
  {
    id: "rubygems-api-token",
    regex: "\\b(rubygems_[a-f0-9]{48})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["rubygems_"],
    entropy: 2
  },
  {
    id: "runpod-api-key",
    regex: "\\b(rpa_[A-Z0-9]{40}[A-Za-z0-9]{6})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["rpa_"],
    entropy: 3.5
  },
  {
    id: "samsara-api-token",
    regex: "\\b(samsara_api_[A-Za-z0-9]{26,32})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["samsara_api_"],
    entropy: 3
  },
  {
    id: "scalingo-api-token",
    regex: "\\b(tk-us-[\\w-]{48})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["tk-us-"],
    entropy: 2
  },
  {
    id: "segment-public-api-token",
    regex: "\\b(sgp_[A-Za-z0-9]{64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sgp_"],
    entropy: 3.3
  },
  {
    id: "sendgrid-api-token",
    regex: "\\b(SG\\.(?i)[a-z0-9=_\\-\\.]{66})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sg."],
    entropy: 2
  },
  {
    id: "sendinblue-api-token",
    regex: "\\b(xkeysib-[a-fA-F0-9]{64}-[a-zA-Z0-9]{16})\\b",
    keywords: ["xkeysib-"],
    entropy: 3.2
  },
  {
    id: "sentry-org-token",
    regex:
      "\\bsntrys_eyJpYXQiO[a-zA-Z0-9+/]{10,200}(?:LCJyZWdpb25fdXJs|InJlZ2lvbl91cmwi|cmVnaW9uX3VybCI6)[a-zA-Z0-9+/]{10,200}={0,2}_[a-zA-Z0-9+/]{43}(?:[^a-zA-Z0-9+/]|\\z)",
    keywords: ["sntrys_eyjpyxqio"],
    entropy: 4.5
  },
  {
    id: "sentry-user-token",
    regex: "\\b(sntryu_[a-f0-9]{64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sntryu_"],
    entropy: 3.5
  },
  {
    id: "settlemint-application-access-token",
    regex: "\\b(sm_aat_[a-zA-Z0-9]{16})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sm_aat"],
    entropy: 3
  },
  {
    id: "settlemint-personal-access-token",
    regex: "\\b(sm_pat_[a-zA-Z0-9]{16})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sm_pat"],
    entropy: 3
  },
  {
    id: "settlemint-service-access-token",
    regex: "\\b(sm_sat_[a-zA-Z0-9]{16})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sm_sat"],
    entropy: 3
  },
  {
    id: "shippo-api-token",
    regex: "\\b(shippo_(?:live|test)_[a-fA-F0-9]{40})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["shippo_"],
    entropy: 2
  },
  { id: "shopify-access-token", regex: "shpat_[a-fA-F0-9]{32}", keywords: ["shpat_"], entropy: 2 },
  { id: "shopify-custom-access-token", regex: "shpca_[a-fA-F0-9]{32}", keywords: ["shpca_"], entropy: 2 },
  { id: "shopify-private-app-access-token", regex: "shppa_[a-fA-F0-9]{32}", keywords: ["shppa_"], entropy: 2 },
  { id: "shopify-shared-secret", regex: "shpss_[a-fA-F0-9]{32}", keywords: ["shpss_"], entropy: 2 },
  {
    id: "sidekiq-sensitive-url",
    regex:
      "(?i)\\bhttps?://([a-f0-9]{8}:[a-f0-9]{8})@(?:gems.contribsys.com|enterprise.contribsys.com)(?:[\\/|\\#|\\?|:]|$)",
    keywords: ["gems.contribsys.com", "enterprise.contribsys.com"]
  },
  { id: "slack-app-token", regex: "(?i)xapp-\\d-[A-Z0-9]+-\\d+-[a-z0-9]+", keywords: ["xapp"], entropy: 2 },
  { id: "slack-bot-token", regex: "xoxb-[0-9]{10,13}-[0-9]{10,13}[a-zA-Z0-9-]*", keywords: ["xoxb"], entropy: 3 },
  {
    id: "slack-config-access-token",
    regex: "(?i)xoxe.xox[bp]-\\d-[A-Z0-9]{163,166}",
    keywords: ["xoxe.xoxb-", "xoxe.xoxp-"],
    entropy: 2
  },
  { id: "slack-config-refresh-token", regex: "(?i)xoxe-\\d-[A-Z0-9]{146}", keywords: ["xoxe-"], entropy: 2 },
  { id: "slack-legacy-bot-token", regex: "xoxb-[0-9]{8,14}-[a-zA-Z0-9]{18,26}", keywords: ["xoxb"], entropy: 2 },
  { id: "slack-legacy-token", regex: "xox[os]-\\d+-\\d+-\\d+-[a-fA-F\\d]+", keywords: ["xoxo", "xoxs"], entropy: 2 },
  {
    id: "slack-legacy-workspace-token",
    regex: "xox[ar]-(?:\\d-)?[0-9a-zA-Z]{8,48}",
    keywords: ["xoxa", "xoxr"],
    entropy: 2
  },
  {
    id: "slack-session-cookie",
    regex: "(xoxd-[\\w\\/\\\\+-]{100,}={0,2})(?:[^\\w\\/+=-]|\\z)",
    keywords: ["xoxd-"],
    entropy: 3.5
  },
  {
    id: "slack-session-token",
    regex: "xoxc-\\d{9,15}-\\d{9,15}-\\d{9,15}-[a-f0-9]{64}\\b",
    keywords: ["xoxc-"],
    entropy: 3.5
  },
  {
    id: "slack-user-token",
    regex: "xox[pe](?:-[0-9]{10,13}){3}-[a-zA-Z0-9-]{28,34}",
    keywords: ["xoxp-", "xoxe-"],
    entropy: 2
  },
  {
    id: "slack-webhook-url",
    regex: "(?:https?://)?hooks.slack.com/(?:services|workflows|triggers)/[A-Za-z0-9+/]{43,56}",
    keywords: ["hooks.slack.com"]
  },
  {
    id: "sourcegraph-access-token",
    regex:
      "(?i)\\b(sgp_(?:[a-fA-F0-9]{16}|local)_[a-fA-F0-9]{40}|sgp_[a-fA-F0-9]{40})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sgp_"],
    entropy: 3
  },
  {
    id: "square-access-token",
    regex: "\\b((?:EAAA|sq0atp-)[\\w-]{22,60})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sq0atp-", "eaaa"],
    entropy: 2
  },
  {
    id: "stripe-access-token",
    regex: "\\b((?:sk|rk)_(?:test|live|prod)_[a-zA-Z0-9]{10,99})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sk_test", "sk_live", "sk_prod", "rk_test", "rk_live", "rk_prod"]
  },
  {
    id: "supabase-management-token",
    regex: "\\b(sbp_[a-z0-9_-]{40})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sbp_"],
    entropy: 3.5
  },
  {
    id: "supabase-project-api-key",
    regex: "\\b(sb_secret_[A-Za-z0-9_-]{31})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["sb_secret_"],
    entropy: 4
  },
  {
    id: "tailscale-api-key",
    regex: "\\b(tskey-api-[A-Za-z0-9_-]{20,36})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["tskey-api-"],
    entropy: 3
  },
  {
    id: "temporal-cloud-api-key",
    regex:
      "\\b(eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]*Y2NvdW50X2lk[A-Za-z0-9_-]*InRlbXBvcmFsLmlv[A-Za-z0-9_-]*(?:ICJrZXlfaWQiOi|a2V5X2lk|rZXlfaWQi)[A-Za-z0-9_-]{20,}\\.[A-Za-z0-9_-]{20,})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["inrlbxbvcmfslmlv"],
    entropy: 3.2
  },
  {
    id: "thunderstore-api-token",
    regex: "\\b(tss_[A-Za-z0-9_-]{20,80})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["tss_"],
    entropy: 3.5
  },
  {
    id: "togetherai-api-key",
    regex: "(?i)\\b(tgp_v1_[A-Za-z0-9_-]{43})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["tgp_v1_"],
    entropy: 3
  },
  {
    id: "unkey-root-key",
    regex: "\\b(unkey_[A-Za-z0-9]{20,32})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["unkey_"],
    entropy: 3.5
  },
  {
    id: "upcloud-api-token",
    regex: "\\b(ucat_[0-9A-Za-z]{24,32})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["ucat_"]
  },
  {
    id: "val-town-api-token",
    regex: "\\b(vtwn_[A-Za-z0-9_-]{20,80})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["vtwn_"],
    entropy: 3.5
  },
  {
    id: "vault-batch-token",
    regex: "\\b(hvb\\.[\\w-]{138,300})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["hvb."],
    entropy: 4
  },
  {
    id: "vault-service-token",
    regex: "\\b((?:hvs\\.[\\w-]{90,120}|s\\.(?i:[a-z0-9]{24})))(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["hvs.", "vault"],
    entropy: 3.5
  },
  {
    id: "vercel-ai-gateway-key",
    regex: "(?i)\\b(vck_[A-Za-z0-9_-]{56})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["vck_"],
    entropy: 3.5
  },
  {
    id: "vercel-app-access-token",
    regex: "(?i)\\b(vca_[A-Za-z0-9_-]{56})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["vca_"],
    entropy: 3.5
  },
  {
    id: "vercel-app-refresh-token",
    regex: "(?i)\\b(vcr_[A-Za-z0-9_-]{56})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["vcr_"],
    entropy: 3.5
  },
  {
    id: "vercel-integration-token",
    regex: "(?i)\\b(vci_[A-Za-z0-9_-]{56})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["vci_"],
    entropy: 3.5
  },
  {
    id: "vercel-personal-access-token",
    regex: "(?i)\\b(vcp_[A-Za-z0-9_-]{56})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["vcp_"],
    entropy: 3.5
  },
  {
    id: "wakatime-api-key",
    regex: "(?i)\\b(waka_[a-z0-9]{36,64})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["waka_"],
    entropy: 3
  },
  {
    id: "weights-and-biases-api-key-v1",
    regex: "(?i)\\b(wandb_v1_[A-Za-z0-9_]{77})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["wandb_v1_"],
    entropy: 3.5
  },
  {
    id: "workato-developer-api-token",
    regex:
      "\\b(wrka(?:[a-z]{2})?-eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{64,})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["wrka"],
    entropy: 4
  },
  {
    id: "xai-api-key",
    regex: "(?i)\\b(xai-[A-Za-z0-9_-]{70,120})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["xai-"],
    entropy: 3.5
  },
  {
    id: "zuplo-consumer-api-key",
    regex: "\\b(zpka_[a-z0-9]{32}_[0-9a-f]{8})(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["zpka_"],
    entropy: 3.3
  },
  {
    id: "jwt",
    regex:
      "\\b(ey[a-zA-Z0-9]{17,}\\.ey[a-zA-Z0-9\\/\\\\_-]{17,}\\.(?:[a-zA-Z0-9\\/\\\\_-]{10,}={0,2})?)(?:\\\\?['\"\\x60]|[\\s;]|\\\\[nr]|$)",
    keywords: ["eyj"],
    entropy: 3
  },
  {
    id: "private-key",
    regex: "(?i)-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----[\\s\\S-]{64,}?KEY(?: BLOCK)?-----",
    keywords: ["-----begin"]
  }
];
