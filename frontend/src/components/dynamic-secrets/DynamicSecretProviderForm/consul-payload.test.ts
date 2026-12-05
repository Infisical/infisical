import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { DynamicSecretProviders } from "@app/hooks/api/dynamicSecret/types";

import {
  consulCreateFormSchema,
  getConsulCreateDefaultValues,
  getConsulCreatePayload,
  getConsulEditDefaultValues,
  getConsulEditPayload,
  TConsulFormValues
} from "./providerDefinitions/consulContract";
import type {
  TCreateDynamicSecretProviderFormContext,
  TEditDynamicSecretProviderFormContext
} from "./types";

const createContext = {
  projectSlug: "project",
  secretPath: "/",
  environments: [{ name: "Development", slug: "dev" }],
  isSingleEnvironmentMode: true
} as unknown as TCreateDynamicSecretProviderFormContext;

const formValues = (inputs: Partial<TConsulFormValues["inputs"]>): TConsulFormValues => {
  const defaults = getConsulCreateDefaultValues(createContext);
  return {
    ...defaults,
    name: "consul-prod",
    inputs: { ...defaults.inputs, ...inputs }
  };
};

describe("consul dynamic secret payload", () => {
  it("maps bindings and omits empty enterprise scope", () => {
    const values = formValues({
      url: "https://consul.example.com:8501",
      token: "mgmt-token",
      policies: [{ name: "read" }, { name: "  " }],
      roles: [{ name: "db" }],
      serviceIdentities: [
        { serviceName: "web", datacenters: "dc1, dc2" },
        { serviceName: "api", datacenters: "" }
      ],
      nodeIdentities: [{ nodeName: "node-1", datacenter: "dc1" }],
      local: true,
      namespace: "",
      partition: "  "
    });

    assert.equal(consulCreateFormSchema.safeParse(values).success, true);
    const payload = getConsulCreatePayload(values, createContext);
    assert.equal(payload.provider.type, DynamicSecretProviders.Consul);
    assert.deepEqual(payload.provider.inputs, {
      url: "https://consul.example.com:8501",
      token: "mgmt-token",
      policies: ["read"],
      roles: ["db"],
      serviceIdentities: [
        { serviceName: "web", datacenters: ["dc1", "dc2"] },
        { serviceName: "api" }
      ],
      nodeIdentities: [{ nodeName: "node-1", datacenter: "dc1" }],
      local: true,
      sslRejectUnauthorized: true
    });
  });

  it("rejects a non-https URL and an empty binding set", () => {
    const defaults = getConsulCreateDefaultValues(createContext);
    assert.equal(
      consulCreateFormSchema.safeParse(
        formValues({ url: "http://consul.example.com", token: "mgmt-token" })
      ).success,
      false
    );
    assert.equal(
      consulCreateFormSchema.safeParse({
        ...defaults,
        name: "consul-prod",
        inputs: {
          ...defaults.inputs,
          url: "https://consul.example.com",
          token: "mgmt-token",
          policies: []
        }
      }).success,
      false
    );
  });

  it("keeps a blank management token out of an edit and restores saved bindings", () => {
    const context = {
      projectSlug: "project",
      secretPath: "/app",
      environment: "dev",
      dynamicSecret: {
        id: "ds-1",
        name: "consul-prod",
        type: DynamicSecretProviders.Consul,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        defaultTTL: "1h",
        maxTTL: "24h",
        usernameTemplate: "{{identity.name}}",
        inputs: {
          url: "https://consul.example.com:8501",
          policies: ["read"],
          roles: [],
          serviceIdentities: [{ serviceName: "web", datacenters: ["dc1"] }],
          nodeIdentities: [],
          local: false,
          namespace: "team-a"
        }
      }
    } as TEditDynamicSecretProviderFormContext;

    const defaults = getConsulEditDefaultValues(context);
    assert.equal(defaults.inputs.token, "");
    assert.deepEqual(defaults.inputs.serviceIdentities, [
      { serviceName: "web", datacenters: "dc1" }
    ]);
    assert.equal(defaults.inputs.namespace, "team-a");

    const payload = getConsulEditPayload(
      { ...defaults, inputs: { ...defaults.inputs, token: "" } },
      context
    );
    assert.equal("token" in (payload.data.inputs as object), false);
    assert.deepEqual((payload.data.inputs as { policies: string[] }).policies, ["read"]);
  });

  it("sends cleared optional settings on edit so the saved values are removed", () => {
    const context = {
      projectSlug: "project",
      secretPath: "/app",
      environment: "dev",
      dynamicSecret: {
        id: "ds-1",
        name: "consul-prod",
        type: DynamicSecretProviders.Consul,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        defaultTTL: "1h",
        maxTTL: "24h",
        usernameTemplate: "{{identity.name}}",
        inputs: {
          url: "https://consul.example.com:8501",
          policies: ["read"],
          roles: [],
          serviceIdentities: [],
          nodeIdentities: [],
          local: false,
          namespace: "team-a",
          partition: "part-a",
          ca: "-----BEGIN CERTIFICATE-----"
        }
      }
    } as TEditDynamicSecretProviderFormContext;

    const defaults = getConsulEditDefaultValues(context);
    const cleared = getConsulEditPayload(
      { ...defaults, inputs: { ...defaults.inputs, namespace: "", partition: "  ", ca: "" } },
      context
    ).data.inputs as Record<string, unknown>;
    assert.equal(cleared.namespace, "");
    assert.equal(cleared.partition, "");
    assert.equal(cleared.ca, "");
    assert.equal("token" in cleared, false);

    const unchanged = getConsulEditPayload(defaults, context).data.inputs as Record<
      string,
      unknown
    >;
    assert.equal(unchanged.namespace, "team-a");
    assert.equal(unchanged.partition, "part-a");
    assert.equal(unchanged.ca, "-----BEGIN CERTIFICATE-----");
  });
});
