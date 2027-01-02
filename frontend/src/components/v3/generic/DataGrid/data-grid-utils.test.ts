import { describe, expect, test } from "vitest";

import { formatFileSize } from "./data-grid-utils";

describe("formatFileSize", () => {
  test("formats each unit", () => {
    expect(formatFileSize(0)).toBe("0 B");
    expect(formatFileSize(1023)).toBe("1023 B");
    expect(formatFileSize(1536)).toBe("1.5 KB");
    expect(formatFileSize(5 * 1024 * 1024)).toBe("5 MB");
  });

  test("moves up a unit when rounding reaches it", () => {
    expect(formatFileSize(1048524)).toBe("1023.9 KB");
    expect(formatFileSize(1048575)).toBe("1 MB");
    expect(formatFileSize(1024 ** 3 - 1)).toBe("1 GB");
  });
});
