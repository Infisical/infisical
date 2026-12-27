import { Readable } from "node:stream";

import type { TAuditLogExportFile, TAuditLogExportFiles } from "../services/dependencies";

type TInMemoryExportFile = { content: string; state: "writing" | "read" | "discarded" };

export class InMemoryAuditLogExportFiles implements TAuditLogExportFiles {
  readonly files: TInMemoryExportFile[] = [];

  async create(): Promise<TAuditLogExportFile> {
    const file: TInMemoryExportFile = { content: "", state: "writing" };
    this.files.push(file);
    return {
      write: async (text) => {
        file.content += text;
      },
      openForReading: async () => {
        file.state = "read";
        return Readable.from([file.content]);
      },
      discard: async () => {
        file.state = "discarded";
      }
    };
  }
}
