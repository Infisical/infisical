import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  CloudflareConnectionMethod,
  CloudflareR2Jurisdiction
} from "../../models/providers/cloudflare/cloudflare-connection-enum";
import {
  TCloudflareApiResponse,
  TCloudflareConnectionConfig,
  TCloudflareCreateTokenResponse,
  TCloudflareCustomCertificate,
  TCloudflareCustomCertificatesPage,
  TCloudflarePagesEnvVar,
  TCloudflarePagesProject,
  TCloudflarePermissionGroup,
  TCloudflareR2Bucket,
  TCloudflareR2BucketsApiResponse,
  TCloudflareSecretsStore,
  TCloudflareSecretsStoreQuotaResponse,
  TCloudflareSecretsStoreSecret,
  TCloudflareVerifyTokenResponse,
  TCloudflareWorkersBuildTrigger,
  TCloudflareWorkersBuildVariable,
  TCloudflareWorkersDeployment,
  TCloudflareWorkersPreview,
  TCloudflareWorkersScript,
  TCloudflareWorkersScriptBinding,
  TCloudflareWorkersVersion,
  TCloudflareZone
} from "../../models/providers/cloudflare/cloudflare-connection-types";
import { cloudflareErrorMessage } from "./errors";

export const CLOUDFLARE_API_URL = "https://api.cloudflare.com/client/v4";

// Cloudflare caps per_page at 50 on the list endpoints we use
const PER_PAGE = 50;
const MAX_PAGES = 100;

// R2's maximum. Cursor pagination is strictly sequential, so a large page keeps round-trips down.
const R2_BUCKETS_PER_PAGE = 1000;

export const WORKERS_REQUEST_TIMEOUT_MS = 30 * 1000;

type TDnsRecordRequestConfig = { signal?: AbortSignal; timeout?: number };

export const cloudflareConnectionOption = () => ({
  name: "Cloudflare" as const,
  app: AppConnectionProvider.Cloudflare as const,
  methods: Object.values(CloudflareConnectionMethod) as [CloudflareConnectionMethod.APIToken]
});

export class CloudflareClient {
  constructor(private readonly connection: Pick<TCloudflareConnectionConfig, "credentials">) {}

  private get apiToken() {
    return this.connection.credentials.apiToken;
  }

  private get accountUrl() {
    return `${CLOUDFLARE_API_URL}/accounts/${this.connection.credentials.accountId}`;
  }

  async validateCredentials() {
    try {
      const resp = await safeRequest.get(this.accountUrl, {
        headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken)
      });

      if (resp.data === null) {
        throw new RuleViolationError({
          message: "Unable to validate connection: Invalid API token provided."
        });
      }
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${cloudflareErrorMessage(error)}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }

    return this.connection.credentials;
  }

  async listPagesProjects(): Promise<TCloudflarePagesProject[]> {
    const { data } = await safeRequest.get<{ result: { name: string; id: string }[] }>(
      `${this.accountUrl}/pages/projects`,
      { headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken) }
    );

    return data.result.map((a) => ({ name: a.name, id: a.id }));
  }

  async listWorkersScripts(): Promise<TCloudflareWorkersScript[]> {
    const { data } = await safeRequest.get<{ result: { id: string }[] }>(`${this.accountUrl}/workers/scripts`, {
      headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken)
    });

    return data.result.map((a) => ({ id: a.id }));
  }

  async listWorkersPreviews(scriptId: string): Promise<TCloudflareWorkersPreview[]> {
    const previews = await this.paginate<{ id: string; name: string }>(
      `${this.accountUrl}/workers/workers/${encodeURIComponent(scriptId)}/previews`
    );

    return previews.map((a) => ({ id: a.id, name: a.name }));
  }

  /** The Builds API identifies a Worker by its tag, not its name, so the name is looked up in the script list. */
  async getWorkersScriptTag(scriptId: string): Promise<string | undefined> {
    const scripts = await this.paginate<{ id: string; tag: string }>(`${this.accountUrl}/workers/scripts`);

    return scripts.find((script) => script.id === scriptId)?.tag;
  }

  async listWorkersBuildTriggers(scriptId: string): Promise<TCloudflareWorkersBuildTrigger[]> {
    const tag = await this.getWorkersScriptTag(scriptId);
    if (!tag) return [];

    const triggers = await this.paginate<{ trigger_uuid: string; trigger_name: string; branch_includes?: string[] }>(
      `${this.accountUrl}/builds/workers/${encodeURIComponent(tag)}/triggers`
    );

    return triggers.map((trigger) => ({
      id: trigger.trigger_uuid,
      name: trigger.trigger_name,
      branches: trigger.branch_includes ?? []
    }));
  }

  async listSecretsStores(): Promise<TCloudflareSecretsStore[]> {
    const stores = await this.paginate<{ id: string; name: string }>(`${this.accountUrl}/secrets_store/stores`);

    return stores.map((a) => ({ id: a.id, name: a.name }));
  }

  async listZones(): Promise<TCloudflareZone[]> {
    const zones = await this.paginate<{ id: string; name: string }>(`${CLOUDFLARE_API_URL}/zones`);

    return zones.map((a) => ({ name: a.name, id: a.id }));
  }

  /** This endpoint returns the account's full set of token permission groups in one response. */
  async listPermissionGroups(): Promise<TCloudflarePermissionGroup[]> {
    const { data } = await safeRequest.get<{
      result: { id: string; name: string; scopes?: string[] }[];
    }>(`${this.accountUrl}/tokens/permission_groups`, {
      headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken)
    });

    return data.result.map((a) => ({ id: a.id, name: a.name, scopes: a.scopes ?? [] }));
  }

  async listR2Buckets(): Promise<TCloudflareR2Bucket[]> {
    const jurisdictions = Object.values(CloudflareR2Jurisdiction);

    // You only see a jurisdiction's buckets by asking for it, and accounts without EU/FedRAMP reject those
    // requests, so one failing jurisdiction must not hide the rest.
    const results = await Promise.allSettled(jurisdictions.map((jurisdiction) => this.listR2BucketsIn(jurisdiction)));

    return results.flatMap((result, index) => {
      if (result.status === "fulfilled") return result.value;

      // Expected for most accounts on every call, so debug rather than error
      logger.debug(
        result.reason,
        `listCloudflareR2Buckets: skipping unavailable jurisdiction [jurisdiction=${jurisdictions[index]}]`
      );

      return [];
    });
  }

  /** Account-owned, not user-owned. */
  async createToken(token: {
    name: string;
    policies: { effect: string; resources: Record<string, unknown>; permission_groups: { id: string }[] }[];
    expires_on: string;
    condition?: { "request.ip": { in?: string[]; not_in?: string[] } };
  }) {
    const { data } = await safeRequest.post<TCloudflareCreateTokenResponse>(`${this.accountUrl}/tokens`, token, {
      headers: {
        ...CloudflareClient.cloudflareAuthHeaders(this.apiToken),
        "Content-Type": "application/json"
      }
    });

    return data;
  }

  async deleteToken(tokenId: string) {
    await safeRequest.delete(`${this.accountUrl}/tokens/${encodeURIComponent(tokenId)}`, {
      headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken)
    });
  }

  async verifyToken() {
    const { data } = await safeRequest.get<TCloudflareVerifyTokenResponse>(`${this.accountUrl}/tokens/verify`, {
      headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken)
    });

    return data;
  }

  listSecretsStoreSecrets(storeId: string) {
    return this.paginate<TCloudflareSecretsStoreSecret>(this.secretsStoreSecretsUrl(storeId));
  }

  async getSecretsStoreQuota() {
    const { data } = await safeRequest.get<TCloudflareSecretsStoreQuotaResponse>(
      `${this.accountUrl}/secrets_store/quota`,
      { headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken) }
    );

    return data;
  }

  async createSecretsStoreSecrets(storeId: string, secrets: { name: string; value: string; scopes: string[] }[]) {
    await safeRequest.post(this.secretsStoreSecretsUrl(storeId), secrets, {
      headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken)
    });
  }

  async updateSecretsStoreSecret(storeId: string, secretId: string, secret: { value: string; scopes: string[] }) {
    await safeRequest.patch(`${this.secretsStoreSecretsUrl(storeId)}/${secretId}`, secret, {
      headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken)
    });
  }

  async deleteSecretsStoreSecret(storeId: string, secretId: string) {
    await safeRequest.delete(`${this.secretsStoreSecretsUrl(storeId)}/${secretId}`, {
      headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken)
    });
  }

  async getPagesProjectEnvVars(projectName: string, environment: string) {
    const { data } = await request.get<{
      result: {
        deployment_configs: Record<string, { env_vars: Record<string, TCloudflarePagesEnvVar> }>;
      };
    }>(`${this.accountUrl}/pages/projects/${projectName}`, {
      headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken)
    });

    return data.result.deployment_configs[environment].env_vars;
  }

  /** A null env var deletes it. */
  async updatePagesProjectEnvVars(projectName: string, environment: string, envVars: Record<string, object | null>) {
    await request.patch(
      `${this.accountUrl}/pages/projects/${projectName}`,
      { deployment_configs: { [environment]: { env_vars: envVars } } },
      { headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken) }
    );
  }

  async listWorkersScriptSecrets(scriptId: string) {
    const { data } = await request.get<{ result: Array<{ name: string; type: string }> }>(
      `${this.workersScriptUrl(scriptId)}/secrets`,
      { headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken) }
    );

    return data;
  }

  async getWorkersScriptSettings(scriptId: string) {
    const { data } = await request.get<{ result: { bindings: TCloudflareWorkersScriptBinding[] } }>(
      `${this.workersScriptUrl(scriptId)}/settings`,
      { headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken) }
    );

    return data;
  }

  /** The settings endpoint takes the full binding list, so this replaces every binding. */
  async updateWorkersScriptSettings(scriptId: string, settings: { bindings: object[] }) {
    const formData = new FormData();
    formData.append("settings", new Blob([JSON.stringify(settings)], { type: "application/json" }));

    const { data } = await request.patch<TCloudflareApiResponse>(
      `${this.workersScriptUrl(scriptId)}/settings`,
      formData,
      {
        headers: {
          Authorization: `Bearer ${this.apiToken}`
        }
      }
    );

    return data;
  }

  /** JSON Merge Patch over the script's secrets: an entry creates or replaces one, null deletes it. */
  async bulkUpdateWorkersScriptSecrets(
    scriptId: string,
    secrets: Record<string, { name: string; text: string; type: string } | null>
  ) {
    const { data } = await request.patch<TCloudflareApiResponse>(
      `${this.workersScriptUrl(scriptId)}/secrets-bulk`,
      { secrets },
      {
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          "Content-Type": "application/json"
        }
      }
    );

    return data;
  }

  /** Cloudflare returns the variables as an object keyed by name, so pages are merged rather than concatenated. */
  async listWorkersBuildVariables(triggerId: string) {
    // Null prototype, so a variable named "__proto__" is stored as an ordinary key.
    const variables = Object.create(null) as Record<string, TCloudflareWorkersBuildVariable>;

    let page = 1;
    let totalPages = 1;

    while (page <= totalPages && page <= MAX_PAGES) {
      // eslint-disable-next-line no-await-in-loop
      const { data } = await request.get<{
        result: Record<string, TCloudflareWorkersBuildVariable> | null;
        result_info?: { total_pages?: number };
      }>(this.workersBuildVariablesUrl(triggerId), {
        headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken),
        params: { page, per_page: PER_PAGE }
      });

      Object.entries(data.result ?? {}).forEach(([key, variable]) => {
        variables[key] = variable;
      });

      totalPages = data.result_info?.total_pages ?? 1;
      page += 1;
    }

    if (totalPages > MAX_PAGES) {
      logger.warn(
        `Cloudflare build trigger has more than ${MAX_PAGES} pages of build variables; read only the first ${MAX_PAGES} [triggerId=${triggerId}]`
      );
    }

    return variables;
  }

  /** Creates or replaces the variables given and leaves the trigger's other variables as they are. */
  async updateWorkersBuildVariables(
    triggerId: string,
    variables: Record<string, { value: string; is_secret: boolean }>
  ) {
    const { data } = await request.patch<TCloudflareApiResponse>(this.workersBuildVariablesUrl(triggerId), variables, {
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        "Content-Type": "application/json"
      }
    });

    return data;
  }

  async deleteWorkersBuildVariable(triggerId: string, key: string) {
    const { data } = await request.delete<TCloudflareApiResponse>(
      `${this.workersBuildVariablesUrl(triggerId)}/${encodeURIComponent(key)}`,
      { headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken) }
    );

    return data;
  }

  async getWorkersVersion(scriptId: string, versionRef: string) {
    const { data } = await request.get<{ result: TCloudflareWorkersVersion }>(
      `${this.accountUrl}/workers/workers/${scriptId}/versions/${versionRef}`,
      { headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken), timeout: WORKERS_REQUEST_TIMEOUT_MS }
    );

    return data.result;
  }

  // Cloudflare copies the latest version, code and all, and merges `env` into its bindings by name: an entry creates or
  // replaces that binding, and null deletes it. The new version isn't deployed.
  async updateWorkersLatestVersion(
    scriptId: string,
    patch: { env: Record<string, unknown>; annotations: Record<string, string> }
  ) {
    const { data } = await request.patch<{ result?: TCloudflareWorkersVersion; success?: boolean }>(
      `${this.accountUrl}/workers/workers/${scriptId}/versions/latest`,
      patch,
      {
        headers: {
          ...CloudflareClient.cloudflareAuthHeaders(this.apiToken),
          "Content-Type": "application/merge-patch+json"
        },
        timeout: WORKERS_REQUEST_TIMEOUT_MS,
        // A retry would create a second version on top of the first.
        "axios-retry": { retries: 0 }
      }
    );

    return data;
  }

  async getWorkersPreviewLatestDeployment(scriptId: string, previewName: string) {
    const { data } = await request.get<{ result: TCloudflareWorkersDeployment }>(
      this.workersPreviewLatestDeploymentUrl(scriptId, previewName),
      { headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken), timeout: WORKERS_REQUEST_TIMEOUT_MS }
    );

    return data.result;
  }

  // Cloudflare copies the Preview's latest deployment, merges `env` into its bindings, and serves the Preview from
  // the new deployment straight away.
  async updateWorkersPreviewLatestDeployment(
    scriptId: string,
    previewName: string,
    patch: { env: Record<string, unknown>; annotations: Record<string, string> }
  ) {
    const { data } = await request.patch<{ result?: TCloudflareWorkersDeployment; success?: boolean }>(
      this.workersPreviewLatestDeploymentUrl(scriptId, previewName),
      patch,
      {
        headers: {
          ...CloudflareClient.cloudflareAuthHeaders(this.apiToken),
          "Content-Type": "application/merge-patch+json"
        },
        timeout: WORKERS_REQUEST_TIMEOUT_MS,
        // A retry would create a second deployment on top of the first.
        "axios-retry": { retries: 0 }
      }
    );

    return data;
  }

  async listCustomCertificates(zoneId: string, { page, perPage }: { page: number; perPage: number }) {
    const { data } = await request.get<TCloudflareCustomCertificatesPage>(
      CloudflareClient.customCertificatesUrl(zoneId),
      {
        headers: this.customCertificateHeaders,
        params: {
          page,
          per_page: perPage
        }
      }
    );

    return data;
  }

  async createCustomCertificate(
    zoneId: string,
    certificate: { certificate: string; private_key: string; bundle_method: string; type: string }
  ) {
    const { data } = await request.post<{ result: TCloudflareCustomCertificate }>(
      CloudflareClient.customCertificatesUrl(zoneId),
      certificate,
      { headers: this.customCertificateHeaders }
    );

    return data.result;
  }

  async updateCustomCertificate(
    zoneId: string,
    certificateId: string,
    certificate: { certificate: string; private_key: string; bundle_method: string }
  ) {
    const { data } = await request.patch<{ result: TCloudflareCustomCertificate }>(
      `${CloudflareClient.customCertificatesUrl(zoneId)}/${certificateId}`,
      certificate,
      { headers: this.customCertificateHeaders }
    );

    return data.result;
  }

  async deleteCustomCertificate(zoneId: string, certificateId: string) {
    await request.delete(`${CloudflareClient.customCertificatesUrl(zoneId)}/${certificateId}`, {
      headers: {
        Authorization: `Bearer ${this.apiToken}`
      }
    });
  }

  listDnsRecords<T>(zoneId: string, filter: { type: string; name: string }) {
    return this.paginate<T>(CloudflareClient.dnsRecordsUrl(zoneId), filter);
  }

  // ACME TXT cleanup filters by content, so one page is enough. It sends `request` with JSON headers.
  async listDnsRecordsFirstPage(zoneId: string, filter: { type: string; name: string; content: string }) {
    const { data } = await request.get<{
      result: { id: string; type: string; name: string; content: string }[];
    }>(CloudflareClient.dnsRecordsUrl(zoneId), {
      headers: this.dnsRecordHeaders,
      params: filter
    });

    return data?.result;
  }

  async createDnsRecord(
    zoneId: string,
    record: { type: string; name: string; content: string; ttl: number; proxied: boolean },
    config: TDnsRecordRequestConfig = {}
  ) {
    await request.post(CloudflareClient.dnsRecordsUrl(zoneId), record, { headers: this.dnsRecordHeaders, ...config });
  }

  async updateDnsRecord(
    zoneId: string,
    recordId: string,
    record: { type: string; name: string; content: string; ttl: number; proxied: boolean },
    config: TDnsRecordRequestConfig = {}
  ) {
    await request.put(`${CloudflareClient.dnsRecordsUrl(zoneId)}/${encodeURIComponent(recordId)}`, record, {
      headers: this.dnsRecordHeaders,
      ...config
    });
  }

  async deleteDnsRecord(zoneId: string, recordId: string, config: TDnsRecordRequestConfig = {}) {
    await request.delete(`${CloudflareClient.dnsRecordsUrl(zoneId)}/${encodeURIComponent(recordId)}`, {
      headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken),
      ...config
    });
  }

  // ACME TXT cleanup passes the record id unencoded.
  async deleteDnsRecordWithJsonHeaders(zoneId: string, recordId: string) {
    await request.delete(`${CloudflareClient.dnsRecordsUrl(zoneId)}/${recordId}`, { headers: this.dnsRecordHeaders });
  }

  private get dnsRecordHeaders() {
    return {
      Authorization: `Bearer ${this.apiToken}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    };
  }

  private get customCertificateHeaders() {
    return {
      Authorization: `Bearer ${this.apiToken}`,
      "Content-Type": "application/json"
    };
  }

  private secretsStoreSecretsUrl(storeId: string) {
    return `${this.accountUrl}/secrets_store/stores/${storeId}/secrets`;
  }

  private workersScriptUrl(scriptId: string) {
    return `${this.accountUrl}/workers/scripts/${scriptId}`;
  }

  private workersBuildVariablesUrl(triggerId: string) {
    return `${this.accountUrl}/builds/triggers/${encodeURIComponent(triggerId)}/environment_variables`;
  }

  private workersPreviewLatestDeploymentUrl(scriptId: string, previewName: string) {
    return `${this.accountUrl}/workers/workers/${scriptId}/previews/${encodeURIComponent(previewName)}/deployments/latest`;
  }

  /**
   * Walks a paginated list endpoint using the `result_info.total_pages` it reports. The Secrets Store endpoints
   * report only `total_count`, so the page count is derived from that when it is absent.
   */
  private async paginate<T>(url: string, params?: Record<string, unknown>): Promise<T[]> {
    const results: T[] = [];

    let page = 1;
    let totalPages = 1;

    while (page <= totalPages && page <= MAX_PAGES) {
      // eslint-disable-next-line no-await-in-loop
      const { data } = await safeRequest.get<{
        result: T[];
        result_info?: { total_pages?: number; total_count?: number };
      }>(url, {
        headers: CloudflareClient.cloudflareAuthHeaders(this.apiToken),
        params: { ...params, page, per_page: PER_PAGE }
      });

      results.push(...data.result);

      totalPages = data.result_info?.total_pages ?? Math.ceil((data.result_info?.total_count ?? 0) / PER_PAGE);
      page += 1;
    }

    return results;
  }

  /**
   * Unlike the other list endpoints, `r2/buckets` returns its array under `result.buckets` and paginates with an
   * opaque cursor from `result_info.cursor` rather than reporting `result_info.total_pages`.
   */
  private async listR2BucketsIn(jurisdiction: CloudflareR2Jurisdiction): Promise<TCloudflareR2Bucket[]> {
    const buckets: TCloudflareR2Bucket[] = [];

    let cursor: string | undefined;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const { data } = await safeRequest.get<TCloudflareR2BucketsApiResponse>(`${this.accountUrl}/r2/buckets`, {
        headers: { ...CloudflareClient.cloudflareAuthHeaders(this.apiToken), "cf-r2-jurisdiction": jurisdiction },
        params: { per_page: R2_BUCKETS_PER_PAGE, ...(cursor ? { cursor } : {}) }
      });

      buckets.push(
        ...(data.result?.buckets ?? []).map((bucket) => ({
          name: bucket.name,
          // the payload omits the jurisdiction for `default`, so fall back to the one we asked for
          jurisdiction: (bucket.jurisdiction as CloudflareR2Jurisdiction) || jurisdiction
        }))
      );

      cursor = data.result_info?.cursor;
      if (!cursor) break;
    }

    return buckets;
  }

  private static dnsRecordsUrl(zoneId: string) {
    return `${CLOUDFLARE_API_URL}/zones/${encodeURIComponent(zoneId)}/dns_records`;
  }

  private static customCertificatesUrl(zoneId: string) {
    return `${CLOUDFLARE_API_URL}/zones/${encodeURIComponent(zoneId)}/custom_certificates`;
  }

  private static cloudflareAuthHeaders(apiToken: string) {
    return {
      Authorization: `Bearer ${apiToken}`,
      Accept: "application/json"
    };
  }
}
