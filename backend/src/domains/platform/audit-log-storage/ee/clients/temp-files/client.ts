import { createReadStream } from "node:fs";
import path from "node:path";

import fs from "node:fs/promises";

import { cleanTemporaryDirectory, createTemporaryDirectory } from "@app/lib/files";

import type { TAuditLogExportFile, TAuditLogExportFiles } from "../../services/dependencies";

// Files in the process's temp directory, each in a directory of its own and readable only by the process's user.
export class TempFilesClient implements TAuditLogExportFiles {
  constructor(private readonly dirPrefix: string) {}

  async create(fileExtension: string): Promise<TAuditLogExportFile> {
    const dirPath = await createTemporaryDirectory(this.dirPrefix);
    const filePath = path.join(dirPath, `export.${fileExtension}`);
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(filePath, "wx", 0o600);
    } catch (error) {
      await cleanTemporaryDirectory(dirPath);
      throw error;
    }

    let isClosed = false;
    const close = async () => {
      if (isClosed) return;
      isClosed = true;
      await handle.close();
    };

    return {
      // A write can take fewer bytes than it was given, so it repeats until every byte is in.
      write: async (text) => {
        const buffer = Buffer.from(text, "utf8");
        let offset = 0;
        while (offset < buffer.length) {
          // eslint-disable-next-line no-await-in-loop
          const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
          if (bytesWritten === 0) throw new Error("Failed to write audit log export");
          offset += bytesWritten;
        }
      },
      openForReading: async () => {
        await close();
        const stream = createReadStream(filePath);
        let isCleaned = false;
        const cleanup = () => {
          if (isCleaned) return;
          isCleaned = true;
          void cleanTemporaryDirectory(dirPath);
        };
        stream.once("close", cleanup);
        stream.once("error", cleanup);
        return stream;
      },
      discard: async () => {
        await close().catch(() => {});
        await cleanTemporaryDirectory(dirPath);
      }
    };
  }
}
