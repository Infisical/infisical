declare module "pg-cursor" {
  import type { Connection } from "pg";

  interface CursorConfig {
    rowMode?: "array";
    types?: {
      getTypeParser: (oid: number) => (val: string | Buffer) => unknown;
    };
  }

  class Cursor<TRow = Record<string, unknown>> {
    // Internal result object populated after read() completes.
    // eslint-disable-next-line @typescript-eslint/naming-convention
    _result: {
      fields: { name: string }[];
      command: string | null;
      rowCount: number | null;
    };

    // eslint-disable-next-line @typescript-eslint/naming-convention
    _cb: ((error: Error | null, rows?: TRow[]) => void) | null;

    state: "initialized" | "submitted" | "idle" | "busy" | "error" | "done";

    constructor(text: string, values?: unknown[] | null, config?: CursorConfig);

    handleError(error: Error): void;

    submit(connection: Connection): void;

    read(rows: number): Promise<TRow[]>;

    close(): Promise<void>;

    on(event: "row", listener: (row: TRow) => void): this;
  }

  export = Cursor;
}
