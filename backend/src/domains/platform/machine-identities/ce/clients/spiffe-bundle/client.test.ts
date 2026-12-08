import { SpiffeBundleClient } from "./client";

const safeGet = vi.hoisted(() => vi.fn());
const plainGet = vi.hoisted(() => vi.fn());

vi.mock("@app/lib/validator", () => ({ safeRequest: { get: safeGet } }));
vi.mock("@app/lib/config/request", () => ({ request: { get: plainGet } }));

beforeEach(() => {
  vi.clearAllMocks();
  safeGet.mockResolvedValue({ data: '{"keys":[]}' });
});

describe("SpiffeBundleClient.fetchBundle", () => {
  test("should fetch through safeRequest, which pins the address it checked, with the configured CA", async () => {
    // Action
    const bundle = await new SpiffeBundleClient().fetchBundle({
      endpointUrl: "https://bundle.example.com/keys",
      caCert: "ca-pem"
    });

    // Assert
    expect(bundle).toBe('{"keys":[]}');
    expect(safeGet).toHaveBeenCalledWith(
      "https://bundle.example.com/keys",
      expect.objectContaining({ responseType: "text", ca: "ca-pem", maxContentLength: 1_048_576 })
    );
    expect(plainGet).not.toHaveBeenCalled();
  });

  test("should trust the default CAs without a configured one", async () => {
    // Action
    await new SpiffeBundleClient().fetchBundle({ endpointUrl: "https://bundle.example.com/keys", caCert: "" });

    // Assert
    expect(safeGet).toHaveBeenCalledWith("https://bundle.example.com/keys", expect.objectContaining({ ca: undefined }));
  });
});
