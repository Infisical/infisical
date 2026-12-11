import { describe, expect, it } from "vitest";

import { TCertificate } from "@app/hooks/api/certificates/types";

import { certificatesToCSV } from "./csvExport";

const exportedCommonName = (commonName: string) =>
  certificatesToCSV([{ commonName } as TCertificate])
    .split("\n")[1]
    .split(",")[0];

describe("certificatesToCSV", () => {
  it("exports a value a spreadsheet would run as a formula as text", () => {
    expect(exportedCommonName("=1*2")).toBe("'=1*2");
    expect(exportedCommonName("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(exportedCommonName("-cmd")).toBe("'-cmd");
  });

  it("leaves an ordinary value as it is", () => {
    expect(exportedCommonName("api.example.com")).toBe("api.example.com");
  });
});
