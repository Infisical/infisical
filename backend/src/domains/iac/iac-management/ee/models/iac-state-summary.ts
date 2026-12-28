import { z } from "zod";

import { createEscapedTextMasker } from "./helpers/secret-masking";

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

// A sensitive output keeps only its type's kind: an object type's attribute names are the output's keys, which can be
// the secret itself (`{ (var.token) = true }`), and the engine writes the type out whether or not the output is
// sensitive.
export const sensitiveOutputTypeKind = (type: string): string => {
  if (/^[a-z]+$/.test(type)) return type;
  return /^\[\s*"([a-z]+)"/.exec(type)?.[1] ?? "dynamic";
};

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
// sensitive output's value or any attribute but the id. Sensitive variable values are masked when it is built and
// again on every read.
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

  // `secrets` are the project's sensitive variable values. A value injected from a sensitive Infisical variable reaches
  // an id, a for_each key in an address, or an output the engine never marked sensitive in clear text, so it is masked
  // by value. The summary was masked when it was built; masking again on read also hides a value whose variable was
  // marked sensitive after the state was written.
  listResources(secrets: string[]): TIacStateResource[] {
    const mask = createEscapedTextMasker(secrets, IAC_SENSITIVE_OUTPUT_PLACEHOLDER);
    return this.record.resources.map((resource) => ({
      ...resource,
      address: mask(resource.address),
      module: mask(resource.module),
      attributes: Object.fromEntries(Object.entries(resource.attributes).map(([key, value]) => [key, mask(value)]))
    }));
  }

  listOutputs(secrets: string[]): TIacStateOutput[] {
    const mask = createEscapedTextMasker(secrets, IAC_SENSITIVE_OUTPUT_PLACEHOLDER);
    return this.record.outputs.map((output) =>
      output.sensitive
        ? { ...output, type: sensitiveOutputTypeKind(output.type) }
        : { ...output, type: mask(output.type), value: mask(output.value) }
    );
  }

  serialize(): Buffer {
    return Buffer.from(JSON.stringify(this.record), "utf8");
  }
}
