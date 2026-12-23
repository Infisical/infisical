import { describe, expect, test } from "vitest";

import { formatInfraBytes } from "./display";

describe("formatInfraBytes", () => {
  test("moves to MB when the KB value rounds up to 1024", () => {
    expect(formatInfraBytes(1536)).toBe("1.5 KB");
    expect(formatInfraBytes(1048524)).toBe("1023.9 KB");
    expect(formatInfraBytes(1048575)).toBe("1.0 MB");
    expect(formatInfraBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });
});
