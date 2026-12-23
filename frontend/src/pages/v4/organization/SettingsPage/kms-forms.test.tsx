// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ExternalKmsProvider, type Kms } from "@app/hooks/api/kms/types";

import { AzureKmsForm, type KmsFormHandle, type KmsFormMode } from "./kms-forms";

const calls = vi.hoisted(() => ({
  add: vi.fn(),
  update: vi.fn(),
  failed: vi.fn(),
  saved: vi.fn()
}));

vi.mock("../../data/adapters", () => ({
  useV4Adapter: () => ({
    useAddExternalKms: () => ({ mutateAsync: calls.add }),
    useUpdateExternalKms: () => ({ mutateAsync: calls.update })
  })
}));
vi.mock("../../access/toast", () => ({ failed: calls.failed, saved: calls.saved }));
vi.mock("@infisical/cipher/ui/sheet", () => {
  const Section = ({ children }: React.PropsWithChildren) => <div>{children}</div>;
  return {
    SheetBody: Section,
    SheetFooter: Section,
    SheetHeader: Section,
    SheetTitle: Section,
    SheetSections: ({
      header,
      footer,
      children
    }: React.PropsWithChildren<{ header?: React.ReactNode; footer?: React.ReactNode }>) => (
      <div>
        {header}
        {children}
        {footer}
      </div>
    )
  };
});

const TENANT_ID = "7f1c2a40-5b6d-4e8f-9a01-2b3c4d5e6f70";
const CLIENT_ID = "0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d";
const VAULT_BASE_URL = "https://acme-payments.vault.azure.net";
const KEY_NAME = "infisical-kms";
const STORED_SECRET = "stored-secret-a-read-must-never-return";

// The API never returns the client secret. This fixture carries one anyway, to prove the form would not use it.
const kms: Kms = {
  id: "c4d7e9f1-2b3a-4c5d-8e6f-7a8b9c0d1e24",
  name: "payments-azure",
  description: "Wraps project keys",
  orgId: "org",
  externalKms: {
    id: "ext",
    status: "Active",
    statusDetails: "",
    provider: ExternalKmsProvider.Azure,
    configuration: {
      credential: {
        type: "client-secret",
        data: { tenantId: TENANT_ID, clientId: CLIENT_ID, clientSecret: STORED_SECRET }
      },
      vaultBaseUrl: VAULT_BASE_URL,
      keyName: KEY_NAME
    }
  }
};

const SUBMIT_LABEL: Record<KmsFormMode, string> = {
  create: "Add KMS",
  details: "Save",
  credentials: "Update credentials"
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let mode: KmsFormMode;
const handle = React.createRef<KmsFormHandle>();
const onCancel = vi.fn();
const onDone = vi.fn();
const onPendingChange = vi.fn();

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.resetAllMocks();
});
afterEach(() => {
  React.act(() => root.unmount());
  host.remove();
});

const render = (formMode: KmsFormMode, loaded?: Kms) => {
  mode = formMode;
  React.act(() =>
    root.render(
      <AzureKmsForm
        ref={handle}
        kms={loaded}
        mode={formMode}
        onCancel={onCancel}
        onDone={onDone}
        onPendingChange={onPendingChange}
      />
    )
  );
};
const labelOf = (item: HTMLLabelElement) => item.textContent?.replace(" (optional)", "").trim();
const labels = () => [...host.querySelectorAll("label")].map(labelOf);
const control = (label: string) => {
  const found = [...host.querySelectorAll("label")].find((item) => labelOf(item) === label);
  expect(found, `Missing field: ${label}`).toBeDefined();
  const field = document.getElementById(found!.htmlFor);
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement))
    throw new Error(`Field "${label}" has no text control`);
  return field;
};
const errorOf = (label: string) =>
  (control(label).getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id))
    .find((note) => note?.getAttribute("role") === "alert")?.textContent;
const type = (label: string, value: string) => {
  const field = control(label);
  const prototype =
    field instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  React.act(() => {
    // Assigning field.value directly is recorded by React's own value tracker, which then drops the input event.
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const submitButton = () => {
  const found = [...host.querySelectorAll("button")].find((item) => item.type === "submit");
  expect(found?.textContent, "Missing submit button").toContain(SUBMIT_LABEL[mode]);
  return found!;
};
const submit = () => React.act(async () => submitButton().click());
const fillCreate = () => {
  type("Alias", "payments-azure");
  type("Description", "Wraps project keys");
  type("Tenant ID", ` ${TENANT_ID} `);
  type("Client ID", CLIENT_ID);
  type("Client secret", " new-client-secret ");
  type("Vault base URL", ` ${VAULT_BASE_URL} `);
  type("Key name", ` ${KEY_NAME} `);
};
const deferred = () => {
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<never>((_, fail) => {
    reject = fail;
  });
  return { promise, reject };
};

describe("what each mode sends", () => {
  it("creates with the alias, the description and the whole configuration", async () => {
    render("create");
    expect(handle.current?.dirty).toBe(false);
    fillCreate();
    expect(handle.current?.dirty).toBe(true);
    await submit();

    expect(calls.add.mock.calls).toStrictEqual([
      [
        {
          name: "payments-azure",
          description: "Wraps project keys",
          configuration: {
            type: "azure",
            inputs: {
              credential: {
                type: "client-secret",
                data: {
                  tenantId: TENANT_ID,
                  clientId: CLIENT_ID,
                  clientSecret: "new-client-secret"
                }
              },
              vaultBaseUrl: VAULT_BASE_URL,
              keyName: KEY_NAME
            }
          }
        }
      ]
    ]);
    expect(calls.update).not.toHaveBeenCalled();
    expect(onPendingChange.mock.calls).toEqual([[true], [false]]);
    expect(calls.saved.mock.calls).toEqual([["Azure external KMS created"]]);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(calls.failed).not.toHaveBeenCalled();
  });

  it("updates details with the alias and the description only", async () => {
    render("details", kms);
    expect(labels()).toEqual(["Alias", "Description"]);
    expect(control("Alias").value).toBe("payments-azure");
    type("Alias", "payments-azure-renamed");
    type("Description", "Wraps payment project keys");
    await submit();

    expect(calls.update.mock.calls).toStrictEqual([
      [
        {
          kmsId: kms.id,
          provider: "azure",
          name: "payments-azure-renamed",
          description: "Wraps payment project keys"
        }
      ]
    ]);
    expect(calls.add).not.toHaveBeenCalled();
    expect(calls.saved.mock.calls).toEqual([["Azure external KMS details updated"]]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("updates credentials with the credential only", async () => {
    render("credentials", kms);
    expect(labels()).toEqual([
      "Tenant ID",
      "Client ID",
      "Client secret",
      "Vault base URL",
      "Key name"
    ]);
    expect(control("Tenant ID").value).toBe(TENANT_ID);
    expect(control("Client ID").value).toBe(CLIENT_ID);
    type("Client secret", " rotated-client-secret ");
    await submit();

    expect(calls.update.mock.calls).toStrictEqual([
      [
        {
          kmsId: kms.id,
          provider: "azure",
          configuration: {
            type: "azure",
            inputs: {
              credential: {
                type: "client-secret",
                data: {
                  tenantId: TENANT_ID,
                  clientId: CLIENT_ID,
                  clientSecret: "rotated-client-secret"
                }
              }
            }
          }
        }
      ]
    ]);
    expect(calls.add).not.toHaveBeenCalled();
    expect(calls.saved.mock.calls).toEqual([["Azure external KMS credentials updated"]]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});

describe("the vault and the key in credentials mode", () => {
  it.each([
    { label: "Vault base URL", value: VAULT_BASE_URL },
    { label: "Key name", value: KEY_NAME }
  ])("locks $label on its stored value", ({ label, value }) => {
    render("credentials", kms);
    const field = control(label);

    expect(field.value).toBe(value);
    expect(field.readOnly).toBe(true);
    expect(field.getAttribute("aria-disabled")).toBe("true");
    type(label, "changed");
    expect(control(label).value).toBe(value);
    expect(handle.current?.dirty).toBe(false);
  });

  it("leaves both editable when creating", () => {
    render("create");

    expect(control("Vault base URL").readOnly).toBe(false);
    expect(control("Key name").readOnly).toBe(false);
  });
});

describe("a client secret that came with the loaded KMS", () => {
  it.each([
    { formMode: "details", label: "Alias", value: "payments-azure-renamed" },
    { formMode: "credentials", label: "Client secret", value: "rotated-client-secret" }
  ] as const)("is never shown or sent in $formMode mode", async ({ formMode, label, value }) => {
    render(formMode, kms);
    const shown = () =>
      [...host.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].map(
        (field) => field.value
      );

    expect(host.innerHTML).not.toContain(STORED_SECRET);
    expect(shown().join("\n")).not.toContain(STORED_SECRET);
    if (formMode === "credentials") expect(control("Client secret").value).toBe("");
    type(label, value);
    await submit();

    expect(calls.update).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(calls.update.mock.calls)).not.toContain(STORED_SECRET);
    expect(host.innerHTML).not.toContain(STORED_SECRET);
    expect(shown().join("\n")).not.toContain(STORED_SECRET);
  });
});

describe("validation", () => {
  const nothingSent = () => {
    expect(calls.add).not.toHaveBeenCalled();
    expect(calls.update).not.toHaveBeenCalled();
    expect(onPendingChange).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    expect(calls.saved).not.toHaveBeenCalled();
    expect(calls.failed).not.toHaveBeenCalled();
  };

  it("puts a message on every required field of an empty create form and sends nothing", async () => {
    render("create");
    await submit();

    expect(errorOf("Alias")).toContain("Alias");
    expect(errorOf("Description")).toBeUndefined();
    expect(errorOf("Tenant ID")).toBe("Tenant ID must be a UUID.");
    expect(errorOf("Client ID")).toBe("Client ID must be a UUID.");
    expect(errorOf("Client secret")).toBe("Client secret is required.");
    expect(errorOf("Vault base URL")).toBe("Vault base URL is required.");
    expect(errorOf("Key name")).toBe("Key name is required.");
    expect(control("Tenant ID").getAttribute("aria-invalid")).toBe("true");
    nothingSent();
  });

  it("clears the message of the field being edited and keeps the others", async () => {
    render("create");
    await submit();
    type("Tenant ID", TENANT_ID);

    expect(errorOf("Tenant ID")).toBeUndefined();
    expect(control("Tenant ID").getAttribute("aria-invalid")).toBeNull();
    expect(errorOf("Client ID")).toBe("Client ID must be a UUID.");
    nothingSent();
  });

  it("refuses a create with one bad field, on that field alone", async () => {
    render("create");
    fillCreate();
    type("Vault base URL", `${VAULT_BASE_URL}/keys/${KEY_NAME}`);
    await submit();

    expect(errorOf("Vault base URL")).toContain("Enter only the vault URL");
    for (const label of ["Alias", "Tenant ID", "Client ID", "Client secret", "Key name"])
      expect(errorOf(label), label).toBeUndefined();
    nothingSent();
  });

  it("refuses credentials with a bad tenant ID and no new client secret", async () => {
    render("credentials", kms);
    type("Tenant ID", "contoso.onmicrosoft.com");
    await submit();

    expect(errorOf("Tenant ID")).toBe("Tenant ID must be a UUID.");
    expect(errorOf("Client secret")).toBe("Client secret is required.");
    expect(errorOf("Client ID")).toBeUndefined();
    nothingSent();
  });

  it("refuses details without an alias", async () => {
    render("details", kms);
    type("Alias", "");
    await submit();

    expect(errorOf("Alias")).toContain("Alias");
    nothingSent();
  });
});

describe("a save the server refuses", () => {
  const refuse = async (mock: typeof calls.add) => {
    const request = deferred();
    mock.mockReturnValueOnce(request.promise);
    await submit();
    expect(mock).toHaveBeenCalledTimes(1);
    expect(onPendingChange.mock.calls).toEqual([[true]]);
    expect(submitButton().getAttribute("aria-busy")).toBe("true");

    const error = new Error("Azure refused the client secret");
    await React.act(async () => request.reject(error));
    return error;
  };
  const reported = (title: string, error: Error) => {
    expect(calls.failed.mock.calls).toEqual([[title, error]]);
    expect(onPendingChange.mock.calls).toEqual([[true], [false]]);
    expect(submitButton().getAttribute("aria-busy")).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
    expect(calls.saved).not.toHaveBeenCalled();
  };

  it("reports a failed create, stops waiting and keeps the form open for another try", async () => {
    render("create");
    fillCreate();
    const error = await refuse(calls.add);

    reported("Failed to create Azure external KMS", error);
    expect(handle.current?.dirty).toBe(true);

    await submit();
    expect(calls.add).toHaveBeenCalledTimes(2);
    expect(calls.add.mock.calls[1]).toStrictEqual(calls.add.mock.calls[0]);
    expect(onPendingChange.mock.calls).toEqual([[true], [false], [true], [false]]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it.each([
    { formMode: "details", label: "Alias", value: "payments-azure-renamed" },
    { formMode: "credentials", label: "Client secret", value: "rotated-client-secret" }
  ] as const)(
    "reports a failed $formMode update and stops waiting",
    async ({ formMode, label, value }) => {
      render(formMode, kms);
      type(label, value);
      const error = await refuse(calls.update);

      reported("Failed to update Azure external KMS", error);
      expect(handle.current?.dirty).toBe(true);
    }
  );
});
