import opentelemetry, { diag, type DiagLogger, DiagLogLevel } from "@opentelemetry/api";
import { MeterProvider, PeriodicExportingMetricReader, type PushMetricExporter } from "@opentelemetry/sdk-metrics";
import type { MockInstance } from "vitest";

import { DEFAULT_DIAG_LOG_LEVEL, parseDiagLogLevel } from "./telemetry-attributes";

describe("parseDiagLogLevel", () => {
  let warn: MockInstance<typeof console.warn>;

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
  });

  test("defaults to WARN without a warning when unset or blank", () => {
    expect(DEFAULT_DIAG_LOG_LEVEL).toBe(DiagLogLevel.WARN);
    expect(parseDiagLogLevel(undefined)).toBe(DiagLogLevel.WARN);
    expect(parseDiagLogLevel("")).toBe(DiagLogLevel.WARN);
    expect(parseDiagLogLevel("  ")).toBe(DiagLogLevel.WARN);
    expect(warn).not.toHaveBeenCalled();
  });

  test("accepts every OTel level name, case-insensitively, without a warning", () => {
    expect(parseDiagLogLevel("NONE")).toBe(DiagLogLevel.NONE);
    expect(parseDiagLogLevel("error")).toBe(DiagLogLevel.ERROR);
    expect(parseDiagLogLevel("Warn")).toBe(DiagLogLevel.WARN);
    expect(parseDiagLogLevel("info")).toBe(DiagLogLevel.INFO);
    expect(parseDiagLogLevel(" debug ")).toBe(DiagLogLevel.DEBUG);
    expect(parseDiagLogLevel("verbose")).toBe(DiagLogLevel.VERBOSE);
    expect(parseDiagLogLevel("all")).toBe(DiagLogLevel.ALL);
    expect(warn).not.toHaveBeenCalled();
  });

  test.each(["warning", "trace", "50"])("falls back to WARN and warns once for %j", (value) => {
    expect(parseDiagLogLevel(value)).toBe(DiagLogLevel.WARN);
    expect(warn).toHaveBeenCalledTimes(1);
    const [message] = warn.mock.calls[0] as [string];
    expect(message).toContain(`OTEL_DIAG_LOG_LEVEL "${value}"`);
    expect(message).toContain("Using WARN");
  });
});

// An infra alarm matches this message, so it has to survive the default level.
describe("diag logger at the default level", () => {
  const logger = {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn()
  } satisfies DiagLogger;

  beforeAll(() => {
    diag.setLogger(logger, DEFAULT_DIAG_LOG_LEVEL);
  });

  afterAll(() => {
    diag.disable();
    opentelemetry.metrics.disable();
  });

  test("still logs a failed periodic metrics export", async () => {
    const failingExporter: PushMetricExporter = {
      // 1 is ExportResultCode.FAILED; @opentelemetry/core is not a direct dependency.
      export: (_metrics, resultCallback) => resultCallback({ code: 1, error: new Error("collector down") }),
      forceFlush: async () => {},
      shutdown: async () => {}
    };
    const reader = new PeriodicExportingMetricReader({ exporter: failingExporter, exportIntervalMillis: 60_000 });
    const meterProvider = new MeterProvider({ readers: [reader] });
    meterProvider.getMeter("diag-log-level-test").createCounter("probe").add(1);

    await reader.forceFlush();
    await meterProvider.shutdown();

    const errors = logger.error.mock.calls.flat().map(String);
    expect(errors.some((line) => line.includes("PeriodicExportingMetricReader: metrics export failed"))).toBe(true);
  });

  test("drops debug output", () => {
    diag.debug("debug probe");
    expect(logger.debug).not.toHaveBeenCalledWith("debug probe");
  });
});
