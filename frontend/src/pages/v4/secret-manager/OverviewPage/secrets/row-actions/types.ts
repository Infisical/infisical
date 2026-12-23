import type { Resource, ResourceApplyOptions, Secret } from "../../secrets-model";
import type { ApplyFeedback, FlowFeedback, FlowScope } from "../flows";

export type SecretPatch = Partial<
  Pick<
    Secret,
    | "name"
    | "comment"
    | "tags"
    | "metadata"
    | "skipMultilineEncoding"
    | "reminder"
    | "override"
    | "versions"
  >
> & { value?: string };

export type SecretUpdate = (
  secret: Secret,
  patch: SecretPatch,
  feedback: FlowFeedback,
  onFieldError?: (message: string) => void,
  options?: { immediate?: boolean; keepDraft?: boolean; onStaged?: () => void }
) => Promise<boolean>;

export type TargetUpdate = {
  secret: Secret;
  patch: Pick<SecretPatch, "comment" | "tags" | "metadata">;
};

export type TargetOutcome = {
  environment: string;
  status: "written" | "held" | "failed";
  error?: string;
};

type Of<K extends Resource["kind"]> = Extract<Resource, { kind: K }>;

export type RowAction =
  | { kind: "folder"; action: "move"; entry: Of<"folder">; entries: Of<"folder">[] }
  | { kind: "folder"; action: "access"; environment: string; secretPath: string }
  | { kind: "import"; action: "resync" | "delete" | "reorder"; entry: Of<"import"> }
  | {
      kind: "dynamic";
      action: "leases" | "edit" | "delete" | "force-delete";
      entry: Of<"dynamic">;
    }
  | {
      kind: "rotation";
      action: "validate" | "credentials" | "rotate" | "reconcile" | "edit" | "delete";
      entry: Of<"rotation">;
    }
  | { kind: "honey"; action: "details" | "edit" | "revoke" | "delete"; entry: Of<"honey"> }
  | { kind: "proxy"; action: "edit" | "delete"; entry: Of<"proxy"> };

export type RowActionTone = "ok" | "bad" | "neutral";

export type OverlayHostProps = {
  onClose: () => void;
  scope: FlowScope;
  resources: readonly Resource[];
  onApply: (
    update: (current: Resource[]) => Resource[],
    feedback: ApplyFeedback,
    options?: ResourceApplyOptions
  ) => Promise<boolean>;
  onToast: (tone: RowActionTone, feedback: FlowFeedback) => void;
};

export type RowActionHostProps<K extends RowAction["kind"]> = OverlayHostProps & {
  action?: Extract<RowAction, { kind: K }>;
};
