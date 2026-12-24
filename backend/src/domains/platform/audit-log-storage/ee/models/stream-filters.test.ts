import { AuditLogStreamProduct, StreamFilters } from "./stream-filters";

describe("StreamFilters", () => {
  test("should match every product, including an unknown one, without a product filter", () => {
    for (const record of [null, {}, { products: [] }]) {
      const filters = StreamFilters.restore(record);
      expect(filters.hasProductFilter).toBe(false);
      expect(filters.matches(AuditLogStreamProduct.PAM)).toBe(true);
      expect(filters.matches(null)).toBe(true);
    }
  });

  test("should match only listed products with a product filter", () => {
    const filters = StreamFilters.restore({
      products: [AuditLogStreamProduct.KMS, AuditLogStreamProduct.Organization]
    });

    expect(filters.hasProductFilter).toBe(true);
    expect(filters.matches(AuditLogStreamProduct.KMS)).toBe(true);
    expect(filters.matches(AuditLogStreamProduct.Organization)).toBe(true);
    expect(filters.matches(AuditLogStreamProduct.PAM)).toBe(false);
    expect(filters.matches(null)).toBe(false);
  });

  test("should receive session activity only when it is set", () => {
    expect(StreamFilters.restore(null).sessionActivity).toBeNull();
    expect(StreamFilters.restore({ pamSessionActivity: null }).receivesSessionActivity).toBe(false);
    const filters = StreamFilters.restore({ pamSessionActivity: { includeOutput: true } });
    expect(filters.receivesSessionActivity).toBe(true);
    expect(filters.sessionActivity).toEqual({ includeOutput: true });
  });

  test("should resolve a log's product from its project's type", () => {
    const projectTypeById = new Map([["p1", "kms"]]);

    expect(StreamFilters.productOf({ projectId: null }, projectTypeById)).toBe(AuditLogStreamProduct.Organization);
    expect(StreamFilters.productOf({ projectId: "p1" }, projectTypeById)).toBe(AuditLogStreamProduct.KMS);
    expect(StreamFilters.productOf({ projectId: "gone" }, projectTypeById)).toBeNull();
  });

  test("should keep the stored record as is", () => {
    expect(StreamFilters.restore(undefined).toJSON()).toBeNull();
    expect(StreamFilters.restore({ products: [AuditLogStreamProduct.PAM] }).toJSON()).toEqual({
      products: [AuditLogStreamProduct.PAM]
    });
  });
});
