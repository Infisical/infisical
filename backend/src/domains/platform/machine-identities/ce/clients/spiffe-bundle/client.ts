import { safeRequest } from "@app/lib/validator";

import { TSpiffeBundleClient } from "../../services/dependencies";

const BUNDLE_FETCH_TIMEOUT_MS = 10_000;
const MAX_BUNDLE_SIZE_BYTES = 1_048_576;

// safeRequest pins the connection to the address it checked, so a DNS answer that changes after the caller's outbound
// URL check cannot steer the fetch to an internal host.
export class SpiffeBundleClient implements TSpiffeBundleClient {
  // eslint-disable-next-line class-methods-use-this
  async fetchBundle({ endpointUrl, caCert }: { endpointUrl: string; caCert?: string }): Promise<string> {
    const response = await safeRequest.get<string>(endpointUrl, {
      responseType: "text",
      timeout: BUNDLE_FETCH_TIMEOUT_MS,
      maxContentLength: MAX_BUNDLE_SIZE_BYTES,
      maxBodyLength: MAX_BUNDLE_SIZE_BYTES,
      ca: caCert || undefined
    });
    return response.data;
  }
}
