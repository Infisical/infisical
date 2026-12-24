import { RuleViolationError } from "@app/domains/lib/errors";

import { AuditLogStream, LogProvider, StreamMode } from "./audit-log-stream";

const restore = (streamMode: StreamMode) =>
  AuditLogStream.restore({
    ...AuditLogStream.create({
      orgId: "org",
      provider: LogProvider.Custom,
      encryptedCredentials: Buffer.from("c"),
      filters: null
    }).toJSON(),
    streamMode
  });

describe("AuditLogStream", () => {
  test("should create a healthy batch stream", () => {
    const stream = AuditLogStream.create({
      orgId: "org",
      provider: LogProvider.Datadog,
      encryptedCredentials: Buffer.from("c"),
      filters: null
    });

    expect(stream.streamMode).toBe(StreamMode.Batch);
    expect(stream.failingSince).toBeNull();
    expect(stream.lastDeliveryError).toBeNull();
  });

  test("should refuse another provider's route", () => {
    const stream = restore(StreamMode.Batch);

    expect(() => stream.assertProvider(LogProvider.Custom)).not.toThrow();
    expect(() => stream.assertProvider(LogProvider.Splunk)).toThrow(
      new RuleViolationError({ message: `Audit Log Stream with ID '${stream.id}' is not for provider 'splunk'` })
    );
  });

  test("should allow single to batch but never batch to single", () => {
    expect(() => restore(StreamMode.Single).assertModeChange(StreamMode.Batch)).not.toThrow();
    expect(() => restore(StreamMode.Single).assertModeChange(StreamMode.Single)).not.toThrow();
    expect(() => restore(StreamMode.Batch).assertModeChange(undefined)).not.toThrow();
    expect(() => restore(StreamMode.Batch).assertModeChange(StreamMode.Single)).toThrow(
      "Audit Log Stream cannot be switched from batch delivery back to single delivery"
    );
  });

  test("should restart health tracking on an update and keep what it leaves out", () => {
    const failing = AuditLogStream.restore({
      ...restore(StreamMode.Single).toJSON(),
      filters: { products: [] },
      failingSince: new Date(),
      lastDeliveryError: "down"
    });

    const updated = failing.reconfigure({ encryptedCredentials: Buffer.from("new") });
    const changed = failing.reconfigure({
      encryptedCredentials: Buffer.from("new"),
      streamMode: StreamMode.Batch,
      filters: null
    });

    expect(updated.failingSince).toBeNull();
    expect(updated.lastDeliveryError).toBeNull();
    expect(updated.encryptedCredentials.toString()).toBe("new");
    expect(updated.streamMode).toBe(StreamMode.Single);
    expect(updated.toJSON().filters).toEqual({ products: [] });
    expect(changed.streamMode).toBe(StreamMode.Batch);
    expect(changed.toJSON().filters).toBeNull();
  });
});
