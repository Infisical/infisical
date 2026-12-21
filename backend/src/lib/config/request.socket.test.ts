import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";

import axios, { AxiosError } from "axios";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
  createRequestClient,
  DEFAULT_MAX_RESPONSE_BYTES,
  isResponseTooLargeError,
  withReadableLimitError
} from "./request";

vi.mock("../logger/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const MB = 1024 * 1024;

// Each test requests its own URL, so hit counts and per-path state never leak between tests.
const hits = new Map<string, number>();
const openResponses = new Set<http.ServerResponse>();

const gzipBomb = zlib.gzipSync(Buffer.from("{},".repeat((3 * DEFAULT_MAX_RESPONSE_BYTES) / 3)), { level: 9 });

const server = http.createServer((req, res) => {
  const path = (req.url ?? "").split("?")[0];
  hits.set(req.url ?? "", (hits.get(req.url ?? "") ?? 0) + 1);
  openResponses.add(res);
  res.on("close", () => openResponses.delete(res));

  switch (path) {
    case "/bomb":
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(gzipBomb);
      return;
    case "/eleven-mb":
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(Buffer.alloc(11 * MB, "a"));
      return;
    case "/two-kb":
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(Buffer.alloc(2048, "a"));
      return;
    default:
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
  }
});

let baseUrl = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  openResponses.forEach((res) => res.destroy());
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

const client = createRequestClient({}, { retryDelay: () => 0 });

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected the request to fail");
    },
    (err: unknown) => err as AxiosError
  );

describe("response size cap", () => {
  test("stops a gzip response that unzips past the default cap, without retrying it", async () => {
    const err = await failure(client.get(`${baseUrl}/bomb`));
    expect(err.code).toBe(AxiosError.ERR_BAD_RESPONSE);
    expect(err.message).toBe("Response exceeded the 10 MB size limit");
    expect(hits.get("/bomb")).toBe(1);
  });

  test("a caller's larger cap lets a response past the default through", async () => {
    const { data } = await client.get<string>(`${baseUrl}/eleven-mb`, {
      responseType: "text",
      maxContentLength: 20 * MB
    });
    expect(data.length).toBe(11 * MB);
  });

  test("a caller's smaller cap is enforced and named in the error", async () => {
    const err = await failure(client.get(`${baseUrl}/two-kb`, { maxContentLength: 1024 }));
    expect(err.message).toBe("Response exceeded the 1 KB size limit");
  });

  test("a client built with axios.create can detect and reword the cap error", async () => {
    const rawClient = axios.create({ maxContentLength: DEFAULT_MAX_RESPONSE_BYTES });
    const rawErr = await failure(rawClient.get(`${baseUrl}/eleven-mb`));
    expect(isResponseTooLargeError(rawErr)).toBe(true);

    rawClient.interceptors.response.use(undefined, (err: unknown) => {
      throw withReadableLimitError(err);
    });
    const err = await failure(rawClient.get(`${baseUrl}/eleven-mb`));
    expect(err.message).toBe("Response exceeded the 10 MB size limit");
  });
});
