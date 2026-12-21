import { createHash } from "node:crypto";

import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";

import { assertEngineDocumentDensity } from "./helpers/json-density";
import { createEscapedTextMasker, maskSecretsInValue } from "./helpers/secret-masking";
import {
  IAC_SENSITIVE_OUTPUT_PLACEHOLDER,
  IAC_STATE_SUMMARY_MAX_FIELD_CHARS,
  IAC_STATE_SUMMARY_MAX_OUTPUT_CHARS,
  IAC_STATE_SUMMARY_MAX_OUTPUTS,
  IAC_STATE_SUMMARY_MAX_RESOURCES,
  IAC_STATE_SUMMARY_RESOURCE_BUDGET_CHARS,
  IacStateSummary,
  sensitiveOutputTypeKind,
  TIacStateOutput,
  TIacStateResource
} from "./iac-state-summary";

export const IAC_STATE_MAX_BYTES = 64 * 1024 * 1024;
// Resource instances a project's state may hold. Only imports and plans are refused past it: a state the engine writes
// during an apply records infrastructure that already exists, and refusing it would lose track of that.
export const IAC_STATE_MAX_RESOURCES = 20_000;
const SUPPORTED_STATE_VERSION = 4;

export type TIacStateForStorage = {
  checksum: string;
  lineage: string;
  resourceCount: number;
  sizeBytes: number;
  summary: IacStateSummary;
};

type TRawInstance = {
  index_key?: string | number;
  attributes?: Record<string, unknown>;
  sensitive_attributes?: unknown[];
};
type TRawResource = {
  mode?: string;
  type?: string;
  name?: string;
  provider?: string;
  module?: string;
  instances?: TRawInstance[];
};
type TRawState = {
  version?: number;
  serial?: number;
  lineage?: string;
  resources?: TRawResource[];
  outputs?: Record<string, { value?: unknown; type?: unknown; sensitive?: boolean }>;
};

// The parts of an imported state the product reads later. A file that passed without them would be stored and then
// fail every time its summary is shown.
const ImportableStateSchema = z.object({
  serial: z.number().int().nonnegative(),
  // Engines write a UUID. The limit is the column's, and the character set keeps it safe to put in an audit event.
  lineage: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
  resources: z
    .array(
      z.object({
        mode: z.string(),
        type: z.string(),
        name: z.string(),
        provider: z.string().optional(),
        module: z.string().optional(),
        instances: z
          .array(
            z.object({
              index_key: z.union([z.string(), z.number()]).optional(),
              attributes: z.record(z.unknown()).nullish(),
              sensitive_attributes: z.array(z.unknown()).nullish()
            })
          )
          .optional()
      })
    )
    .optional(),
  outputs: z.record(z.object({ sensitive: z.boolean().optional() })).optional()
});

// sensitive_attributes holds attribute paths; a path whose first step is the id marks it, or part of it, sensitive.
const isIdSensitive = (instance: TRawInstance) =>
  (instance.sensitive_attributes ?? []).some((path) => {
    const first = Array.isArray(path) ? (path[0] as { type?: unknown; value?: unknown } | undefined) : undefined;
    return first?.type === "get_attr" && first.value === "id";
  });

const display = (value: unknown) => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));

// A value is shown whole or not at all: a cut could end partway through a sensitive value, which masking would then
// no longer recognize.
const shown = (value: unknown, maxChars: number) => {
  const text = display(value);
  return text.length > maxChars ? `(${text.length.toLocaleString("en-US")} characters, too large to show)` : text;
};

// Names and addresses hold no values, so a cut one still says which resource it is.
const clipped = (text: string) =>
  text.length > IAC_STATE_SUMMARY_MAX_FIELD_CHARS ? `${text.slice(0, IAC_STATE_SUMMARY_MAX_FIELD_CHARS)}...` : text;

// The engine's own writes are not checked against ImportableStateSchema, so a malformed list is read as empty.
const instancesOf = (resource: TRawResource): TRawInstance[] =>
  Array.isArray(resource.instances)
    ? resource.instances.filter((instance) => typeof instance === "object" && instance !== null)
    : [];

// provider["registry.opentofu.org/hashicorp/random"] -> hashicorp/random
const providerName = (provider: string) => {
  const quoted = /"([^"]+)"/.exec(provider)?.[1] ?? provider;
  return quoted.split("/").slice(-2).join("/");
};

// A Terraform/OpenTofu state file (format version 4), read only as far as the product shows it. The bytes are stored
// and returned to the engine untouched.
export class IacStateDocument {
  private constructor(
    readonly raw: Buffer,
    private readonly state: TRawState
  ) {}

  static parse(raw: Buffer): IacStateDocument {
    if (raw.length === 0) throw new RuleViolationError({ message: "The state is empty" });
    if (raw.length > IAC_STATE_MAX_BYTES) {
      throw new RuleViolationError({
        message: `The state is larger than the ${IAC_STATE_MAX_BYTES / (1024 * 1024)} MB limit`
      });
    }
    assertEngineDocumentDensity(raw, "state");
    let state: unknown;
    try {
      state = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new RuleViolationError({ message: "The state is not valid JSON" });
    }
    if (typeof state !== "object" || state === null || Array.isArray(state)) {
      throw new RuleViolationError({ message: "The state is not a state file" });
    }
    return new IacStateDocument(raw, state as TRawState);
  }

  // Everything stored beside a state, read in one synchronous call so the parsed document is garbage once it returns.
  // Nothing then keeps a parsed state alive across an await, where concurrent writes would each hold one.
  // `secrets` are the project's sensitive variable values, masked in the summary before it is stored.
  static readForStorage(raw: Buffer, options: { importing: boolean; secrets: string[] }): TIacStateForStorage {
    const document = IacStateDocument.parse(raw);
    if (options.importing) document.assertImportable();
    return {
      checksum: document.checksum,
      lineage: document.lineage,
      resourceCount: document.resourceCount,
      sizeBytes: document.sizeBytes,
      summary: document.summarize(options.secrets)
    };
  }

  // What an upload must be before it replaces a project's state. The engine's own writes are not held to this: it
  // would refuse to read back a state it could not use.
  assertImportable(): void {
    if (this.state.version !== SUPPORTED_STATE_VERSION) {
      throw new RuleViolationError({
        message: `Only state files in format version ${SUPPORTED_STATE_VERSION} can be imported. Open the state with a current Terraform or OpenTofu release to upgrade it, then export it again.`
      });
    }
    const shape = ImportableStateSchema.safeParse(this.state);
    if (!shape.success) {
      const [issue] = shape.error.issues;
      const where = issue.path.join(".");
      throw new RuleViolationError({
        message: `The file is not a complete state file${where ? `: '${where}' is missing or malformed` : ""}`
      });
    }
    const { resourceCount } = this;
    if (resourceCount > IAC_STATE_MAX_RESOURCES) {
      throw new RuleViolationError({
        message: `The state holds ${resourceCount.toLocaleString("en-US")} resources, more than the ${IAC_STATE_MAX_RESOURCES.toLocaleString("en-US")} a project can hold. Split it across smaller projects before importing it.`
      });
    }
  }

  get lineage() {
    return typeof this.state.lineage === "string" ? this.state.lineage : "";
  }

  get sizeBytes() {
    return this.raw.length;
  }

  get checksum() {
    return createHash("sha256").update(this.raw).digest("hex");
  }

  get resourceCount() {
    return this.managedResources().reduce((count, resource) => count + instancesOf(resource).length, 0);
  }

  // What the State page shows, built once when the state is written. Only the id is kept of a resource, and not when
  // the provider marked it sensitive: a state file is full of secrets, and the summary is readable without the
  // permission to download the state. Listing stops at the summary's limit instead of building every row first.
  summarize(secrets: string[]): IacStateSummary {
    const mask = createEscapedTextMasker(secrets, IAC_SENSITIVE_OUTPUT_PLACEHOLDER);
    const resources: TIacStateResource[] = [];
    let budget = IAC_STATE_SUMMARY_RESOURCE_BUDGET_CHARS;
    for (const { resource, instance } of this.managedInstances()) {
      if (resources.length >= IAC_STATE_SUMMARY_MAX_RESOURCES) break;
      const module = resource.module ?? "";
      const index =
        instance.index_key === undefined
          ? ""
          : `[${JSON.stringify(maskSecretsInValue(instance.index_key, secrets, IAC_SENSITIVE_OUTPUT_PLACEHOLDER))}]`;
      const id = instance.attributes?.id;
      const listed: TIacStateResource = {
        address: clipped(mask(`${module ? `${module}.` : ""}${resource.type}.${resource.name}${index}`)),
        type: clipped(resource.type ?? ""),
        name: clipped(resource.name ?? ""),
        provider: clipped(providerName(resource.provider ?? "")),
        module: clipped(mask(module) || "root"),
        attributes:
          typeof id === "string" && !isIdSensitive(instance)
            ? { id: shown(mask(id), IAC_STATE_SUMMARY_MAX_FIELD_CHARS) }
            : {}
      };
      budget -=
        listed.address.length +
        listed.type.length +
        listed.name.length +
        listed.provider.length +
        listed.module.length +
        (listed.attributes.id?.length ?? 0);
      if (budget < 0) break;
      resources.push(listed);
    }
    const rawOutputs = this.state.outputs;
    const outputs: TIacStateOutput[] = Object.entries(
      rawOutputs && typeof rawOutputs === "object" && !Array.isArray(rawOutputs) ? rawOutputs : {}
    )
      .slice(0, IAC_STATE_SUMMARY_MAX_OUTPUTS)
      .map(([name, output]) => {
        const sensitive = output?.sensitive === true;
        return {
          name: clipped(mask(name)),
          type: sensitive
            ? sensitiveOutputTypeKind(clipped(display(output?.type ?? "string")))
            : clipped(display(maskSecretsInValue(output?.type ?? "string", secrets, IAC_SENSITIVE_OUTPUT_PLACEHOLDER))),
          // Masked before it becomes text: JSON escapes in a structured output would hide a secret from the match.
          value: sensitive
            ? IAC_SENSITIVE_OUTPUT_PLACEHOLDER
            : shown(
                maskSecretsInValue(output?.value, secrets, IAC_SENSITIVE_OUTPUT_PLACEHOLDER),
                IAC_STATE_SUMMARY_MAX_OUTPUT_CHARS
              ),
          sensitive
        };
      });
    return IacStateSummary.create({ resources, outputs });
  }

  private managedResources(): TRawResource[] {
    const { resources } = this.state;
    if (!Array.isArray(resources)) return [];
    return resources.filter((resource) => typeof resource === "object" && resource?.mode === "managed");
  }

  private *managedInstances(): Generator<{ resource: TRawResource; instance: TRawInstance }> {
    for (const resource of this.managedResources()) {
      for (const instance of instancesOf(resource)) yield { resource, instance };
    }
  }
}
