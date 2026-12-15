import { createHash } from "node:crypto";

import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";

export const IAC_STATE_MAX_BYTES = 64 * 1024 * 1024;
const SUPPORTED_STATE_VERSION = 4;
const SENSITIVE_PLACEHOLDER = "(sensitive)";

export type TIacStateResource = {
  address: string;
  type: string;
  name: string;
  provider: string;
  module: string;
  attributes: Record<string, string>;
};

export type TIacStateOutput = { name: string; type: string; value: string; sensitive: boolean };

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
    return this.managedResources().reduce((count, resource) => count + (resource.instances?.length ?? 0), 0);
  }

  // Only the id is shown, and not when the provider marked it sensitive: a state file is full of secrets, and this
  // summary is readable without the permission to download it.
  listResources(): TIacStateResource[] {
    return this.managedResources().flatMap((resource) =>
      (resource.instances ?? []).map((instance) => {
        const module = resource.module ?? "";
        const index = instance.index_key === undefined ? "" : `[${JSON.stringify(instance.index_key)}]`;
        const address = `${module ? `${module}.` : ""}${resource.type}.${resource.name}${index}`;
        const id = instance.attributes?.id;
        return {
          address,
          type: resource.type ?? "",
          name: resource.name ?? "",
          provider: providerName(resource.provider ?? ""),
          module: module || "root",
          attributes: (typeof id === "string" && !isIdSensitive(instance) ? { id } : {}) as Record<string, string>
        };
      })
    );
  }

  listOutputs(): TIacStateOutput[] {
    return Object.entries(this.state.outputs ?? {}).map(([name, output]) => {
      const sensitive = output.sensitive === true;
      return {
        name,
        type: display(output.type ?? "string"),
        value: sensitive ? SENSITIVE_PLACEHOLDER : display(output.value),
        sensitive
      };
    });
  }

  private managedResources(): TRawResource[] {
    return (this.state.resources ?? []).filter((resource) => resource.mode === "managed");
  }
}
