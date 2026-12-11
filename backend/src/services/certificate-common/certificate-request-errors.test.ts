import { ExternalCaPendingError } from "./certificate-request-errors";

const pending = (waitLimitMs: number, retryAfterMs?: number) =>
  new ExternalCaPendingError({ message: "Waiting", timeoutMessage: "Timed out", waitLimitMs, retryAfterMs });

describe("ExternalCaPendingError.nextRecheckInMs", () => {
  const NOW = new Date("2026-12-08T12:00:00.000Z").getTime();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  test.each([
    { waitedMs: 0, expected: 10_000 },
    { waitedMs: 2 * 60_000, expected: 30_000 },
    { waitedMs: 10 * 60_000, expected: 60_000 }
  ])("rechecks less often the longer it has waited ($waitedMs ms waited)", ({ waitedMs, expected }) => {
    expect(pending(17 * 60_000).nextRecheckInMs(NOW - waitedMs)).toBe(expected);
  });

  test("moves the last check before the wait limit instead of skipping it", () => {
    expect(pending(17 * 60_000).nextRecheckInMs(NOW - (17 * 60_000 - 25_000))).toBe(24_000);
  });

  test("stops once no check fits before the wait limit", () => {
    expect(pending(60_000).nextRecheckInMs(NOW - 55_000)).toBeUndefined();
  });

  test("keeps every 10 second check of a one minute wait", () => {
    expect(pending(60_000).nextRecheckInMs(NOW - 40_000)).toBe(10_000);
  });

  test("honors the CA's retry delay while it fits", () => {
    expect(pending(3 * 60_000, 30_000).nextRecheckInMs(NOW - 4 * 60_000 + 3 * 60_000)).toBe(30_000);
    expect(pending(3 * 60_000, 30_000).nextRecheckInMs(NOW - 160_000)).toBeUndefined();
  });
});
