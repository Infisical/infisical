import { RuleViolationError } from "@app/domains/lib/errors";
import { safeRequest } from "@app/lib/validator";

import { ClientMetadataDocumentClient } from "./client";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));
vi.mock("@app/lib/validator", () => ({ safeRequest: { get: vi.fn() } }));

const CLIENT_ID = "https://claude.ai/oauth/mcp-client.json";

const document = {
  client_id: CLIENT_ID,
  client_name: "Claude",
  redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "http://localhost/callback"],
  token_endpoint_auth_method: "none"
};

const serving = (body: unknown) => vi.mocked(safeRequest.get).mockResolvedValue({ data: body } as never);

const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
};

const NOT_VALID_MESSAGE =
  "The application details at 'claude.ai' are not a valid OAuth client metadata document for this application, so it cannot be authorized.";

describe("ClientMetadataDocumentClient.fetch", () => {
  beforeEach(() => {
    vi.mocked(safeRequest.get).mockReset();
  });

  test("should return the public client its document describes", async () => {
    // Setup
    serving(document);

    // Action
    const client = await new ClientMetadataDocumentClient().fetch(CLIENT_ID);

    // Assert
    expect(client.toJSON()).toEqual({
      clientId: CLIENT_ID,
      name: "Claude",
      redirectUris: ["https://claude.ai/api/mcp/auth_callback", "http://localhost/callback"]
    });
  });

  test("should fetch only from a public address, directly, within a time and size limit", async () => {
    // Setup
    serving(document);

    // Action
    await new ClientMetadataDocumentClient().fetch(CLIENT_ID);

    // Assert
    expect(safeRequest.get).toHaveBeenCalledWith(CLIENT_ID, {
      requirePublicAddress: true,
      forceDirectEgress: true,
      timeout: 10_000,
      maxContentLength: 64 * 1024,
      headers: { Accept: "application/json" }
    });
  });

  test("should refuse a document that cannot be loaded, naming the host and keeping the cause", async () => {
    // Setup
    const cause = new Error("connect ECONNREFUSED");
    vi.mocked(safeRequest.get).mockRejectedValue(cause);

    // Action
    const error = await refusal(new ClientMetadataDocumentClient().fetch(CLIENT_ID));

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect(error).toMatchObject({
      message:
        "Could not load this application's details from 'claude.ai'. Try connecting again, and contact the application's developer if it keeps failing.",
      cause
    });
  });

  test.each(["oauth_client_1", "http://claude.ai/client.json"])(
    "should refuse a client id that is not a metadata document URL (%s) without fetching",
    async (clientId) => {
      // Action
      const error = await refusal(new ClientMetadataDocumentClient().fetch(clientId));

      // Assert
      expect(error).toBeInstanceOf(RuleViolationError);
      expect(safeRequest.get).not.toHaveBeenCalled();
    }
  );

  test("should refuse a document that names another client", async () => {
    // Setup
    serving({ ...document, client_id: "https://evil.example.com/client.json" });

    // Action
    const error = await refusal(new ClientMetadataDocumentClient().fetch(CLIENT_ID));

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect(error).toMatchObject({ message: NOT_VALID_MESSAGE });
  });

  test.each([
    ["not an object", "<html></html>"],
    [
      "a redirect URI that is neither https nor loopback",
      { ...document, redirect_uris: ["http://claude.ai/callback"] }
    ],
    ["no redirect URIs", { ...document, redirect_uris: [] }],
    [
      "a client that can only authenticate at the token endpoint",
      { ...document, token_endpoint_auth_method: "private_key_jwt" }
    ],
    [
      "supported methods that leave out none",
      { ...document, token_endpoint_auth_method: undefined, token_endpoint_auth_methods_supported: ["private_key_jwt"] }
    ],
    ["an empty name", { ...document, client_name: "   " }]
  ])("should refuse a document that is %s", async (_case, body) => {
    // Setup
    serving(body);

    // Action
    const error = await refusal(new ClientMetadataDocumentClient().fetch(CLIENT_ID));

    // Assert
    expect(error).toMatchObject({ message: NOT_VALID_MESSAGE });
  });

  test.each([
    [
      "prefers private_key_jwt but also supports none, as ChatGPT does",
      {
        ...document,
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_methods_supported: ["none", "private_key_jwt"]
      }
    ],
    ["names no method", { ...document, token_endpoint_auth_method: undefined }]
  ])("should accept a client that %s", async (_case, body) => {
    // Setup
    serving(body);

    // Action
    const client = await new ClientMetadataDocumentClient().fetch(CLIENT_ID);

    // Assert
    expect(client.name).toBe("Claude");
  });
});
