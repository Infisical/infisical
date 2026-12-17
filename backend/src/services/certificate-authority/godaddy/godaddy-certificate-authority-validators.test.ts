import { describe, expect, it } from "vitest";

import { isGoDaddyCoveredSan } from "./godaddy-certificate-authority-validators";

describe("isGoDaddyCoveredSan", () => {
  it("covers the punycode form of an internationalized common name and its www host", () => {
    expect(isGoDaddyCoveredSan("xn--bcher-kva.example", "bücher.example")).toBe(true);
    expect(isGoDaddyCoveredSan("www.xn--bcher-kva.example", "bücher.example")).toBe(true);
    expect(isGoDaddyCoveredSan("xn--other-kva.example", "bücher.example")).toBe(false);
  });
});
