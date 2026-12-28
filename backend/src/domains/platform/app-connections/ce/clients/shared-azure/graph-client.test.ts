import { AzureGraphClient } from "./graph-client";

const requestMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@app/lib/config/request", () => ({ request: requestMock }));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const ACCESS_TOKEN = "graph-access-token";
const OBJECT_ID = "99999999-8888-7777-6666-555555555555";
const CLIENT_ID = "33333333-4444-5555-6666-777777777777";
const KEY_ID = "abcdef01-2345-6789-abcd-ef0123456789";

const expectedOptions = {
  headers: {
    Authorization: `Bearer ${ACCESS_TOKEN}`,
    "Content-Type": "application/json"
  }
};

describe("AzureGraphClient", () => {
  const graph = new AzureGraphClient(ACCESS_TOKEN);

  beforeEach(() => {
    requestMock.get.mockReset();
    requestMock.post.mockReset();
    requestMock.get.mockResolvedValue({ data: { from: "get" } });
    requestMock.post.mockResolvedValue({ data: { from: "post" } });
  });

  test("findApplicationsByClientId GETs applications filtered by appId, selecting only id", async () => {
    const response = await graph.findApplicationsByClientId(CLIENT_ID);

    expect(requestMock.get).toHaveBeenCalledTimes(1);
    expect(requestMock.get).toHaveBeenCalledWith(
      `https://graph.microsoft.com/v1.0/applications?$filter=appId eq '${CLIENT_ID}'&$select=id`,
      expectedOptions
    );
    expect(requestMock.post).not.toHaveBeenCalled();
    expect(response).toEqual({ data: { from: "get" } });
  });

  test("findApplicationsByClientId interpolates the client id as given, without encoding", async () => {
    await graph.findApplicationsByClientId("a'b c");

    expect(requestMock.get.mock.calls[0][0]).toBe(
      "https://graph.microsoft.com/v1.0/applications?$filter=appId eq 'a'b c'&$select=id"
    );
  });

  test("getApplication GETs the application by object id", async () => {
    const response = await graph.getApplication(OBJECT_ID);

    expect(requestMock.get).toHaveBeenCalledTimes(1);
    expect(requestMock.get).toHaveBeenCalledWith(
      `https://graph.microsoft.com/v1.0/applications/${OBJECT_ID}`,
      expectedOptions
    );
    expect(response).toEqual({ data: { from: "get" } });
  });

  test("getApplicationPasswordCredentials GETs the application with $select=passwordCredentials", async () => {
    await graph.getApplicationPasswordCredentials(OBJECT_ID);

    expect(requestMock.get).toHaveBeenCalledTimes(1);
    expect(requestMock.get).toHaveBeenCalledWith(
      `https://graph.microsoft.com/v1.0/applications/${OBJECT_ID}?$select=passwordCredentials`,
      expectedOptions
    );
  });

  test("listPasswordCredentials GETs the passwordCredentials sub-resource", async () => {
    await graph.listPasswordCredentials(OBJECT_ID);

    expect(requestMock.get).toHaveBeenCalledTimes(1);
    expect(requestMock.get).toHaveBeenCalledWith(
      `https://graph.microsoft.com/v1.0/applications/${OBJECT_ID}/passwordCredentials`,
      expectedOptions
    );
  });

  test("addPassword POSTs the password credential wrapped in passwordCredential", async () => {
    const passwordCredential = {
      displayName: "Infisical Rotated Secret (06-01-2026)",
      endDateTime: "2026-08-03T12:00:00.000Z"
    };

    const response = await graph.addPassword(OBJECT_ID, passwordCredential);

    expect(requestMock.post).toHaveBeenCalledTimes(1);
    const [url, body, options] = requestMock.post.mock.calls[0] as [string, unknown, unknown];
    expect(url).toBe(`https://graph.microsoft.com/v1.0/applications/${OBJECT_ID}/addPassword`);
    expect(body).toEqual({ passwordCredential });
    expect(Object.keys(body as object)).toEqual(["passwordCredential"]);
    expect(options).toEqual(expectedOptions);
    expect(requestMock.get).not.toHaveBeenCalled();
    expect(response).toEqual({ data: { from: "post" } });
  });

  test("removePassword POSTs the key id", async () => {
    await graph.removePassword(OBJECT_ID, KEY_ID);

    expect(requestMock.post).toHaveBeenCalledTimes(1);
    expect(requestMock.post).toHaveBeenCalledWith(
      `https://graph.microsoft.com/v1.0/applications/${OBJECT_ID}/removePassword`,
      { keyId: KEY_ID },
      expectedOptions
    );
  });

  test("uses the access token it was built with on every request", async () => {
    await new AzureGraphClient("other-token").getApplication(OBJECT_ID);

    expect(requestMock.get).toHaveBeenCalledWith(expect.any(String), {
      headers: { Authorization: "Bearer other-token", "Content-Type": "application/json" }
    });
  });

  describe("errors", () => {
    const graphError = () =>
      Object.assign(new Error("Request failed with status code 409"), {
        isAxiosError: true,
        response: { status: 409, data: { error: { code: "ConcurrencyViolation", message: "busy" } } }
      });

    test.each([
      ["findApplicationsByClientId", () => graph.findApplicationsByClientId(CLIENT_ID)],
      ["getApplication", () => graph.getApplication(OBJECT_ID)],
      ["getApplicationPasswordCredentials", () => graph.getApplicationPasswordCredentials(OBJECT_ID)],
      ["listPasswordCredentials", () => graph.listPasswordCredentials(OBJECT_ID)]
    ])("%s rethrows the transport error unchanged", async (_name, call) => {
      const error = graphError();
      requestMock.get.mockRejectedValue(error);

      await expect(call()).rejects.toBe(error);
      expect(requestMock.get).toHaveBeenCalledTimes(1);
    });

    test.each([
      [
        "addPassword",
        () => graph.addPassword(OBJECT_ID, { displayName: "d", endDateTime: "2026-08-03T12:00:00.000Z" })
      ],
      ["removePassword", () => graph.removePassword(OBJECT_ID, KEY_ID)]
    ])("%s rethrows the transport error unchanged and does not retry", async (_name, call) => {
      const error = graphError();
      requestMock.post.mockRejectedValue(error);

      await expect(call()).rejects.toBe(error);
      expect(requestMock.post).toHaveBeenCalledTimes(1);
    });
  });
});
