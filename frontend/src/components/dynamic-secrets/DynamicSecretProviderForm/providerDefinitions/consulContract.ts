import { z } from "zod";

import {
  DynamicSecretProviders,
  TDynamicSecretProvider,
  TUpdateDynamicSecretDTO
} from "@app/hooks/api/dynamicSecret/types";

import {
  createDynamicSecretProviderFormSchema,
  DEFAULT_DYNAMIC_SECRET_USERNAME_TEMPLATE,
  editDynamicSecretProviderFormSchema,
  normalizeDynamicSecretUsernameTemplateForCreate,
  normalizeDynamicSecretUsernameTemplateForEdit
} from "../schemas";
import {
  TCreateDynamicSecretProviderDTO,
  TCreateDynamicSecretProviderFormContext,
  TDynamicSecretProviderFormValues,
  TEditDynamicSecretProviderFormContext
} from "../types";

export const CONSUL_CUSTOM_RENDERER_REASONS = ["repeatable-fields", "non-scalar-value"] as const;

const BINDING_REQUIRED =
  "At least one policy, role, service identity, or node identity is required";

const hasControlChar = (value: string) =>
  [...value].some((char) => {
    const code = char.charCodeAt(0);
    return code <= 31 || code === 127;
  });

const consulUrlSchema = z
  .string()
  .trim()
  .min(1, "Consul URL is required")
  .max(2048)
  .superRefine((value, ctx) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Consul URL must be a valid https URL"
      });
      return;
    }
    if (parsed.protocol !== "https:") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Consul URL must use https" });
    }
    if (parsed.username || parsed.password) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Consul URL must not include credentials"
      });
    }
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Consul URL must be the cluster address, without a path or query"
      });
    }
  });

const nameRow = z.object({
  name: z
    .string()
    .trim()
    .max(256)
    .refine((value) => !value || !hasControlChar(value), "Must not contain control characters")
});

const consulInputFields = {
  url: consulUrlSchema,
  policies: z.array(nameRow).max(64),
  roles: z.array(nameRow).max(64),
  serviceIdentities: z
    .array(
      z.object({
        serviceName: z.string().trim().max(256),
        datacenters: z.string().trim().max(2048)
      })
    )
    .max(64),
  nodeIdentities: z
    .array(
      z.object({
        nodeName: z.string().trim().max(256),
        datacenter: z.string().trim().max(256)
      })
    )
    .max(64),
  local: z.boolean(),
  namespace: z.string().trim().max(256),
  partition: z.string().trim().max(256),
  ca: z.string().max(65536),
  sslRejectUnauthorized: z.boolean()
};

const splitList = (value: string) =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

type TConsulBindingInputs = {
  policies: { name: string }[];
  roles: { name: string }[];
  serviceIdentities: { serviceName: string; datacenters: string }[];
  nodeIdentities: { nodeName: string; datacenter: string }[];
};

const refineBindings = (data: TConsulBindingInputs, ctx: z.RefinementCtx) => {
  const policies = data.policies.map((item) => item.name.trim()).filter(Boolean);
  const roles = data.roles.map((item) => item.name.trim()).filter(Boolean);
  const services = data.serviceIdentities.filter(
    (item) => item.serviceName.trim() || item.datacenters.trim()
  );
  const nodes = data.nodeIdentities.filter(
    (item) => item.nodeName.trim() || item.datacenter.trim()
  );

  data.serviceIdentities.forEach((item, index) => {
    if (!item.serviceName.trim() && item.datacenters.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["serviceIdentities", index, "serviceName"],
        message: "Service name is required"
      });
    }
    if (hasControlChar(item.serviceName) || hasControlChar(item.datacenters)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["serviceIdentities", index, "serviceName"],
        message: "Must not contain control characters"
      });
    }
  });

  data.nodeIdentities.forEach((item, index) => {
    if (item.nodeName.trim() && !item.datacenter.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["nodeIdentities", index, "datacenter"],
        message: "Datacenter is required"
      });
    }
    if (!item.nodeName.trim() && item.datacenter.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["nodeIdentities", index, "nodeName"],
        message: "Node name is required"
      });
    }
    if (hasControlChar(item.nodeName) || hasControlChar(item.datacenter)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["nodeIdentities", index, "nodeName"],
        message: "Must not contain control characters"
      });
    }
  });

  if (!policies.length && !roles.length && !services.length && !nodes.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["policies"], message: BINDING_REQUIRED });
  }
};

const consulCreateInputsSchema = z
  .object({
    ...consulInputFields,
    token: z
      .string()
      .trim()
      .min(1, "Management token is required")
      .max(4096)
      .refine(
        (value) => !hasControlChar(value),
        "Management token must not contain control characters"
      )
  })
  .superRefine((data, ctx) => {
    refineBindings(data, ctx);
  });

const consulEditInputsSchema = z
  .object({
    ...consulInputFields,
    token: z
      .string()
      .trim()
      .max(4096)
      .refine(
        (value) => !value || !hasControlChar(value),
        "Management token must not contain control characters"
      )
  })
  .superRefine((data, ctx) => {
    refineBindings(data, ctx);
  });

type TConsulFormInputs = z.infer<typeof consulEditInputsSchema>;

export type TConsulFormValues = TDynamicSecretProviderFormValues<TConsulFormInputs>;

type TConsulInputs = Extract<
  TDynamicSecretProvider,
  { type: DynamicSecretProviders.Consul }
>["inputs"];

export const consulCreateFormSchema = createDynamicSecretProviderFormSchema(
  consulCreateInputsSchema
) as z.ZodType<TConsulFormValues>;

export const consulEditFormSchema = editDynamicSecretProviderFormSchema(consulEditInputsSchema, {
  usernameTemplateSchema: z.string().trim().nullable().optional()
}) as z.ZodType<TConsulFormValues>;

// The backend merges an edit over the saved inputs, so an edit sends optional settings even when they are
// empty: an omitted field would keep its saved value. A blank management token is still omitted, since the
// edit form never shows the saved one.
const buildInputs = (inputs: TConsulFormValues["inputs"], isEdit: boolean): TConsulInputs => {
  const policies = inputs.policies.map((item) => item.name.trim()).filter(Boolean);
  const roles = inputs.roles.map((item) => item.name.trim()).filter(Boolean);
  const serviceIdentities = inputs.serviceIdentities.flatMap((item) => {
    const serviceName = item.serviceName.trim();
    if (!serviceName) return [];
    const datacenters = splitList(item.datacenters);
    return [{ serviceName, ...(datacenters.length ? { datacenters } : {}) }];
  });
  const nodeIdentities = inputs.nodeIdentities.flatMap((item) => {
    const nodeName = item.nodeName.trim();
    const datacenter = item.datacenter.trim();
    if (!nodeName || !datacenter) return [];
    return [{ nodeName, datacenter }];
  });
  const namespace = inputs.namespace.trim();
  const partition = inputs.partition.trim();
  const ca = inputs.ca.trim();
  const token = inputs.token.trim();

  return {
    url: inputs.url.trim(),
    ...(!isEdit || token ? { token } : {}),
    policies,
    roles,
    serviceIdentities,
    nodeIdentities,
    local: inputs.local,
    ...(isEdit || namespace ? { namespace } : {}),
    ...(isEdit || partition ? { partition } : {}),
    ...(isEdit || ca ? { ca } : {}),
    sslRejectUnauthorized: inputs.sslRejectUnauthorized
  };
};

const emptyBindings = {
  policies: [{ name: "" }],
  roles: [] as { name: string }[],
  serviceIdentities: [] as { serviceName: string; datacenters: string }[],
  nodeIdentities: [] as { nodeName: string; datacenter: string }[]
};

export const getConsulCreateDefaultValues = (
  context: TCreateDynamicSecretProviderFormContext
): TConsulFormValues => ({
  name: "",
  defaultTTL: "1h",
  maxTTL: "24h",
  environment: context.isSingleEnvironmentMode ? context.environments[0] : undefined,
  usernameTemplate: DEFAULT_DYNAMIC_SECRET_USERNAME_TEMPLATE,
  inputs: {
    url: "",
    token: "",
    ...emptyBindings,
    local: false,
    namespace: "",
    partition: "",
    ca: "",
    sslRejectUnauthorized: true
  }
});

export const getConsulEditDefaultValues = (
  context: TEditDynamicSecretProviderFormContext
): TConsulFormValues => {
  const inputs = context.dynamicSecret.inputs as TConsulInputs;
  const policies = (inputs.policies ?? []).map((name) => ({ name }));
  return {
    name: context.dynamicSecret.name,
    defaultTTL: context.dynamicSecret.defaultTTL,
    maxTTL: context.dynamicSecret.maxTTL,
    usernameTemplate:
      context.dynamicSecret.usernameTemplate || DEFAULT_DYNAMIC_SECRET_USERNAME_TEMPLATE,
    inputs: {
      url: inputs.url,
      token: "",
      policies: policies.length ? policies : [{ name: "" }],
      roles: (inputs.roles ?? []).map((name) => ({ name })),
      serviceIdentities: (inputs.serviceIdentities ?? []).map((item) => ({
        serviceName: item.serviceName,
        datacenters: (item.datacenters ?? []).join(", ")
      })),
      nodeIdentities: inputs.nodeIdentities ?? [],
      local: inputs.local ?? false,
      namespace: inputs.namespace ?? "",
      partition: inputs.partition ?? "",
      ca: inputs.ca ?? "",
      sslRejectUnauthorized: inputs.sslRejectUnauthorized ?? true
    }
  };
};

export const getConsulCreatePayload = (
  values: TConsulFormValues,
  context: TCreateDynamicSecretProviderFormContext
): TCreateDynamicSecretProviderDTO<DynamicSecretProviders.Consul> => ({
  provider: { type: DynamicSecretProviders.Consul, inputs: buildInputs(values.inputs, false) },
  maxTTL: values.maxTTL ?? undefined,
  name: values.name,
  path: context.secretPath,
  defaultTTL: values.defaultTTL,
  projectSlug: context.projectSlug,
  environmentSlug: values.environment?.slug ?? "",
  usernameTemplate: normalizeDynamicSecretUsernameTemplateForCreate(values.usernameTemplate)
});

export const getConsulEditPayload = (
  values: TConsulFormValues,
  context: TEditDynamicSecretProviderFormContext
): TUpdateDynamicSecretDTO => ({
  name: context.dynamicSecret.name,
  path: context.secretPath,
  projectSlug: context.projectSlug,
  environmentSlug: context.environment,
  data: {
    maxTTL: values.maxTTL || null,
    defaultTTL: values.defaultTTL,
    inputs: buildInputs(values.inputs, true),
    newName: values.name === context.dynamicSecret.name ? undefined : values.name,
    usernameTemplate: normalizeDynamicSecretUsernameTemplateForEdit(values.usernameTemplate)
  }
});
