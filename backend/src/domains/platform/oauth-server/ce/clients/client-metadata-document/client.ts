import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";
import { safeRequest } from "@app/lib/validator";

import { PublicOauthClient } from "../../models/public-oauth-client";
import { RedirectUri } from "../../models/redirect-uri";
import { TClientMetadataDocumentClient } from "../../services/dependencies";

// We treat these clients as public (no client authentication at the token endpoint), so the client has to support that.
// ChatGPT, for one, prefers private_key_jwt but also lists "none".
const ClientMetadataDocumentSchema = z
  .object({
    client_id: z.string(),
    client_name: z.string().trim().min(1).max(255),
    redirect_uris: z
      .string()
      .refine((uri) => RedirectUri.parse(uri)?.isPermitted === true)
      .array()
      .min(1)
      .max(32),
    token_endpoint_auth_method: z.string().max(64).optional(),
    token_endpoint_auth_methods_supported: z.string().max(64).array().max(16).optional()
  })
  // The list of supported methods, when present, is the full answer; the single method is only read without it.
  .refine(
    (document) =>
      document.token_endpoint_auth_methods_supported
        ? document.token_endpoint_auth_methods_supported.includes("none")
        : (document.token_endpoint_auth_method ?? "none") === "none",
    "The client must support token_endpoint_auth_method 'none'."
  );

// Fetched on every authorization request rather than cached: the user is in the flow, so a client that changed its
// metadata takes effect at once, and the token endpoint never needs the document.
export class ClientMetadataDocumentClient implements TClientMetadataDocumentClient {
  // eslint-disable-next-line class-methods-use-this
  async fetch(clientId: string): Promise<PublicOauthClient> {
    if (!PublicOauthClient.isMetadataDocumentUrl(clientId)) {
      throw new RuleViolationError({ message: "The client_id is not a client metadata document URL." });
    }
    const { hostname } = new URL(clientId);

    let document: unknown;
    try {
      // Anyone can name this URL, without signing in. A proxy would resolve the host again and undo the address check.
      ({ data: document } = await safeRequest.get<unknown>(clientId, {
        requirePublicAddress: true,
        forceDirectEgress: true,
        timeout: 10_000,
        maxContentLength: 64 * 1024,
        headers: { Accept: "application/json" }
      }));
    } catch (error) {
      logger.warn(error, `Failed to fetch OAuth client metadata document [hostname=${hostname}]`);
      throw new RuleViolationError({
        message: `Could not load this application's details from '${hostname}'. Try connecting again, and contact the application's developer if it keeps failing.`,
        cause: error
      });
    }

    const parsed = ClientMetadataDocumentSchema.safeParse(document);
    if (!parsed.success || parsed.data.client_id !== clientId) {
      throw new RuleViolationError({
        message: `The application details at '${hostname}' are not a valid OAuth client metadata document for this application, so it cannot be authorized.`
      });
    }

    return PublicOauthClient.fromMetadataDocument({
      clientId,
      name: parsed.data.client_name,
      redirectUris: parsed.data.redirect_uris
    });
  }
}
