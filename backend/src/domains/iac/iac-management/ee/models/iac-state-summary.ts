import { z } from "zod";

import { maskSecretsInValue } from "./helpers/secret-masking";

export const IAC_STATE_SUMMARY_MAX_RESOURCES = 10_000;
export const IAC_STATE_SUMMARY_MAX_OUTPUTS = 500;
export const IAC_STATE_SUMMARY_MAX_OUTPUT_CHARS = 8 * 1024;
// Names, addresses and ids are cut or hidden past this, and resources stop being listed once their text passes the
// budget, so a crafted state cannot make the summary, and every read of it, approach the state's own size.
export const IAC_STATE_SUMMARY_MAX_FIELD_CHARS = 1024;
export const IAC_STATE_SUMMARY_RESOURCE_BUDGET_CHARS = 4 * 1024 * 1024;
export const IAC_SENSITIVE_OUTPUT_PLACEHOLDER = "(sensitive)";

export type TIacStateResource = {
  address: string;
  type: string;
  name: string;
  provider: string;
  module: string;
  attributes: Record<string, string>;
};

export type TIacStateOutput = { name: string; type: string; value: string; sensitive: boolean };

const StoredSummarySchema = z.object({
  resources: z
    .object({
      address: z.string(),
      type: z.string(),
      name: z.string(),
      provider: z.string(),
      module: z.string(),
      attributes: z.record(z.string())
    })
    .array(),
  outputs: z.object({ name: z.string(), type: z.string(), value: z.string(), sensitive: z.boolean() }).array()
});

// What the State page shows of one state version, built once when the state is written and stored beside it, so a
// read never parses the state itself. It lists at most IAC_STATE_SUMMARY_MAX_RESOURCES resources, fewer when their text
// passes IAC_STATE_SUMMARY_RESOURCE_BUDGET_CHARS (the version's resourceCount is the full count), and never holds a
// sensitive output's value or any attribute but the id.
export class IacStateSummary {
  private constructor(private readonly record: { resources: TIacStateResource[]; outputs: TIacStateOutput[] }) {}

  static create(input: { resources: TIacStateResource[]; outputs: TIacStateOutput[] }): IacStateSummary {
    return new IacStateSummary({
      resources: input.resources.slice(0, IAC_STATE_SUMMARY_MAX_RESOURCES),
      outputs: input.outputs.slice(0, IAC_STATE_SUMMARY_MAX_OUTPUTS)
    });
  }

  static parse(raw: Buffer): IacStateSummary {
    return new IacStateSummary(StoredSummarySchema.parse(JSON.parse(raw.toString("utf8"))));
  }

  get resources(): TIacStateResource[] {
    return this.record.resources;
  }

  // `secrets` are the project's sensitive variable values. The engine marks an output sensitive only when the
  // configuration declared it so; a value injected from a sensitive Infisical variable reaches an undeclared output in
  // clear text, so it is masked by value here. Masking on read, not when the summary is built, also hides a value
  // whose variable was marked sensitive after the state was written.
  listOutputs(secrets: string[]): TIacStateOutput[] {
    return this.record.outputs.map((output) =>
      output.sensitive
        ? output
        : {
            ...output,
            value: maskSecretsInValue(output.value, secrets, IAC_SENSITIVE_OUTPUT_PLACEHOLDER) as string
          }
    );
  }

  serialize(): Buffer {
    return Buffer.from(JSON.stringify(this.record), "utf8");
  }
}
