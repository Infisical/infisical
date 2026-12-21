// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";

import { CreateDynamicSecretFlow } from "./create-dynamic-secret-flow";

vi.mock("./dynamic-secret/registry", () => ({
  dynamicSecretDocsSlug: () => "totp",
  dynamicSecretFlowProviders: [
    {
      provider: "totp",
      label: "TOTP",
      schema: z.object({ name: z.string() }),
      getDefaultValues: () => ({ name: "" }),
      toPayload: ({ name }: { name: string }) => ({
        name,
        environmentSlug: "dev",
        path: "/",
        defaultTTL: "1h",
        provider: { type: "totp", inputs: {} }
      }),
      commonFields: { environment: { isVisible: false } },
      submitLabel: "Submit"
    }
  ]
}));
vi.mock("./dynamic-secret/fields", () => ({ ProviderFormItems: () => null }));
vi.mock("../row-actions/permissions", () => ({
  useCreateBlock: () => undefined,
  useManagedBlock: () => () => undefined
}));
vi.mock("@infisical/cipher/patterns/tile-picker", () => ({
  TilePicker: ({ onSelect }: { onSelect: (value: string) => void }) => (
    <button type="button" onClick={() => onSelect("totp")}>
      Pick TOTP
    </button>
  )
}));
vi.mock("@app/pages/v4/components/picker-back-title", () => ({
  PickerBackTitle: ({ children }: React.PropsWithChildren) => <div>{children}</div>
}));
vi.mock("@infisical/cipher/ui/sheet", () => {
  const Section = ({ children }: React.PropsWithChildren) => <div>{children}</div>;
  return {
    Sheet: ({
      children,
      onOpenChange
    }: React.PropsWithChildren<{ onOpenChange: (open: boolean) => void }>) => (
      <div>
        <button type="button" onClick={() => onOpenChange(false)}>
          Dismiss
        </button>
        {children}
      </div>
    ),
    SheetBody: Section,
    SheetContent: Section,
    SheetDescription: Section,
    SheetFooter: Section,
    SheetHeader: Section,
    SheetTitle: Section
  };
});

let host: HTMLDivElement;
let root: Root;
const onCreate = vi.fn();
const onOpenChange = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.clearAllMocks();
});
afterEach(() => {
  React.act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const click = (label: string) =>
  React.act(async () => {
    const found = [...host.querySelectorAll("button")].find((item) => item.textContent === label);
    expect(found, `Missing button: ${label}`).toBeDefined();
    found!.click();
  });
const nameInput = () => host.querySelector<HTMLInputElement>('input[name="name"]');
const submit = () =>
  React.act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

it("keeps the entered values when creation fails, and closes once a retry succeeds", async () => {
  let respond: (saved: boolean) => void = () => {};
  onCreate.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        respond = resolve;
      })
  );
  await React.act(async () =>
    root.render(
      <CreateDynamicSecretFlow
        open
        onOpenChange={onOpenChange}
        scope={{ project: "project-1", path: "/", environments: [], visibleEnvironments: [] }}
        resources={[]}
        onCreate={onCreate}
        onError={vi.fn()}
        onNotice={vi.fn()}
        onUploadSecrets={vi.fn()}
      />
    )
  );
  await click("Pick TOTP");
  await React.act(async () => {
    await new Promise((resolve) => {
      window.setTimeout(resolve, 0);
    });
  });
  await React.act(async () => {
    const input = nameInput()!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "my-db");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await submit();
  await click("Dismiss");
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("Discard Dynamic Secret Setup?");

  await React.act(async () => respond(false));
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(nameInput()?.value).toBe("my-db");

  await submit();
  await React.act(async () => respond(true));
  expect(onCreate).toHaveBeenCalledTimes(2);
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
