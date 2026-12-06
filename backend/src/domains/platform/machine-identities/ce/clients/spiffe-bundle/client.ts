import https from "https";

import { request } from "@app/lib/config/request";

import { TSpiffeBundleClient } from "../../services/dependencies";

const BUNDLE_FETCH_TIMEOUT_MS = 10_000;
const MAX_BUNDLE_SIZE_BYTES = 1_048_576;

// A plain request after the caller's outbound URL check, as legacy fetched it, so a pinned CA cert can be trusted.
export class SpiffeBundleClient implements TSpiffeBundleClient {
  // eslint-disable-next-line class-methods-use-this
  async fetchBundle({ endpointUrl, caCert }: { endpointUrl: string; caCert?: string }): Promise<string> {
    const response = await request.get<string>(endpointUrl, {
      responseType: "text",
      timeout: BUNDLE_FETCH_TIMEOUT_MS,
      maxContentLength: MAX_BUNDLE_SIZE_BYTES,
      maxBodyLength: MAX_BUNDLE_SIZE_BYTES,
      httpsAgent: caCert ? new https.Agent({ ca: caCert, rejectUnauthorized: true }) : undefined
    });
    return response.data;
  }
}
