import { request } from "@app/lib/config/request";

const GRAPH_API_BASE = "https://graph.microsoft.com/v1.0";

export type AzureAddPasswordResponse = {
  keyId: string;
  secretText: string;
  displayName: string;
  endDateTime: string;
};

/**
 * Calls Microsoft Graph for an app registration's password credentials with an access token the caller already
 * holds. Each method sends the request as it is, so callers keep their own retries and error messages.
 */
export class AzureGraphClient {
  constructor(private readonly accessToken: string) {}

  private get headers() {
    return {
      Authorization: `Bearer ${this.accessToken}`,
      "Content-Type": "application/json"
    };
  }

  async findApplicationsByClientId(clientId: string) {
    return request.get<{ value: Array<{ id: string }> }>(
      `${GRAPH_API_BASE}/applications?$filter=appId eq '${clientId}'&$select=id`,
      { headers: this.headers }
    );
  }

  async getApplication(objectId: string) {
    return request.get(`${GRAPH_API_BASE}/applications/${objectId}`, { headers: this.headers });
  }

  async getApplicationPasswordCredentials(objectId: string) {
    return request.get<{ passwordCredentials: Array<{ keyId: string; displayName: string }> }>(
      `${GRAPH_API_BASE}/applications/${objectId}?$select=passwordCredentials`,
      { headers: this.headers }
    );
  }

  async listPasswordCredentials(objectId: string) {
    return request.get<{ value: Array<{ keyId: string }> }>(
      `${GRAPH_API_BASE}/applications/${objectId}/passwordCredentials`,
      { headers: this.headers }
    );
  }

  async addPassword<T = AzureAddPasswordResponse>(
    objectId: string,
    passwordCredential: { displayName: string; endDateTime: string }
  ) {
    return request.post<T>(
      `${GRAPH_API_BASE}/applications/${objectId}/addPassword`,
      { passwordCredential },
      { headers: this.headers }
    );
  }

  async removePassword(objectId: string, keyId: string) {
    return request.post(
      `${GRAPH_API_BASE}/applications/${objectId}/removePassword`,
      { keyId },
      { headers: this.headers }
    );
  }
}
