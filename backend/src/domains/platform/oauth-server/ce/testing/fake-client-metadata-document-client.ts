import { AuthenticationRefusedError } from "@app/domains/lib/errors";

import { PublicOauthClient, TPublicOauthClientRecord } from "../models/public-oauth-client";
import { TClientMetadataDocumentClient } from "../services/dependencies";

// Serves the metadata documents a test published; any other client ID cannot be loaded.
export class FakeClientMetadataDocumentClient implements TClientMetadataDocumentClient {
  readonly fetched: string[] = [];

  private readonly documents = new Map<string, TPublicOauthClientRecord>();

  publish(document: TPublicOauthClientRecord): this {
    this.documents.set(document.clientId, document);
    return this;
  }

  async fetch(clientId: string): Promise<PublicOauthClient> {
    this.fetched.push(clientId);
    const document = this.documents.get(clientId);
    if (!document)
      throw new AuthenticationRefusedError({ message: "The client metadata document could not be loaded." });
    return PublicOauthClient.fromMetadataDocument(document);
  }
}
