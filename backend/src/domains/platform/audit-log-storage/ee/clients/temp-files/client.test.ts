import { existsSync } from "node:fs";
import type { Readable } from "node:stream";

import fs from "node:fs/promises";

import { TempFilesClient } from "./client";

const readStream = async (stream: Readable): Promise<string> => {
  let out = "";
  for await (const chunk of stream) {
    out += String(chunk);
  }
  return out;
};

describe("TempFilesClient", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("should keep every byte when the disk takes fewer than it was given", async () => {
    // Setup
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      const realWrite = handle.write.bind(handle);
      let isShortened = false;
      vi.spyOn(handle, "write").mockImplementation((async (buffer: Buffer, offset?: number, length?: number) => {
        if (!isShortened) {
          isShortened = true;
          return realWrite(buffer, offset ?? 0, 5);
        }
        return realWrite(buffer, offset, length);
      }) as typeof handle.write);
      return handle;
    });
    const file = await new TempFilesClient("audit-log-export").create("csv");

    // Action
    await file.write("id,createdAt\nlog-1,2026-12-01\n");

    // Assert
    expect(await readStream(await file.openForReading())).toBe("id,createdAt\nlog-1,2026-12-01\n");
  });

  test("should delete the file once its stream closes", async () => {
    // Setup
    const open = vi.spyOn(fs, "open");
    const file = await new TempFilesClient("audit-log-export").create("json");
    const filePath = open.mock.calls[0][0] as string;
    await file.write("[]\n");

    // Action
    await readStream(await file.openForReading());
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });

    // Assert
    expect(existsSync(filePath)).toBe(false);
  });

  test("should delete a discarded file", async () => {
    // Setup
    const open = vi.spyOn(fs, "open");
    const file = await new TempFilesClient("audit-log-export").create("json");
    const filePath = open.mock.calls[0][0] as string;

    // Action
    await file.discard();

    // Assert
    expect(existsSync(filePath)).toBe(false);
  });
});
