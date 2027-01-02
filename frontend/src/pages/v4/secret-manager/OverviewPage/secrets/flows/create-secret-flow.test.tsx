// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Resource, Secret } from "../../secrets-model";
import { CreateSecretFlow } from "./create-secret-flow";
import type { AddFlowProps, NewResource } from "./types";

vi.mock("../secret-references", () => ({
  ReferenceEditor: ({
    value,
    onValueChange,
    children
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children: (control: React.ComponentProps<"textarea">) => React.ReactNode;
  }) => children({ value, onChange: (event) => onValueChange(event.target.value) })
}));
vi.mock("./password-generator", () => ({ PasswordGenerator: () => null }));

const environments = [
  { value: "dev", label: "Development" },
  { value: "prod", label: "Production" }
];

const stored = (resource: NewResource): Secret =>
  ({
    ...resource,
    id: `${resource.environment}-${resource.name}`,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z"
  }) as Secret;

const onCreate = vi.fn<AddFlowProps["onCreate"]>();
const onError = vi.fn();
const onOpenChange = vi.fn();
let root: Root;

const render = (resources: Resource[] = []) =>
  React.act(async () =>
    root.render(
      <CreateSecretFlow
        open
        onOpenChange={onOpenChange}
        scope={{ project: "project", path: "/", environments, visibleEnvironments: environments }}
        resources={resources}
        initial={{ name: "API_KEY", environments: ["dev", "prod"] }}
        onCreate={onCreate}
        onError={onError}
        onNotice={vi.fn()}
        onUploadSecrets={vi.fn()}
      />
    )
  );
const submit = () =>
  React.act(async () => {
    document
      .getElementById("create-secret-flow")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
const typeValue = (value: string) =>
  React.act(async () => {
    const field = document.querySelector<HTMLTextAreaElement>("textarea[id$='-value']")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      value
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
const saveOnlyDev = () =>
  onCreate.mockImplementationOnce(async (created, _feedback, onSecretApplied) => {
    onSecretApplied?.(stored(created.find(({ environment }) => environment === "dev")!));
    return false;
  });
const submittedEnvironments = (call: number) =>
  onCreate.mock.calls[call][0].map(({ environment }) => environment);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();

      unobserve = vi.fn();

      disconnect = vi.fn();
    }
  );
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
  );
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await React.act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("closes after a retry saves the environments that failed", async () => {
  saveOnlyDev();
  onCreate.mockResolvedValueOnce(true);
  await render();
  await submit();
  expect(onOpenChange).not.toHaveBeenCalled();

  await render([stored(onCreate.mock.calls[0][0][0])]);
  await submit();

  expect(submittedEnvironments(1)).toEqual(["prod"]);
  expect(onError).not.toHaveBeenCalled();
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it("reports an edit made after an environment was already saved", async () => {
  saveOnlyDev();
  onCreate.mockResolvedValueOnce(true);
  await render();
  await submit();
  await typeValue("changed");
  await submit();

  expect(submittedEnvironments(1)).toEqual(["prod"]);
  expect(onError).toHaveBeenCalledWith(
    expect.objectContaining({ description: "API_KEY already exists in dev." })
  );
  expect(onOpenChange).not.toHaveBeenCalled();
});

it("blocks edits while a save is in flight", async () => {
  let finish: (saved: boolean) => void = () => undefined;
  onCreate.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  await render();
  const isInert = () => Boolean(document.getElementById("create-secret-flow")!.closest("[inert]"));
  expect(isInert()).toBe(false);
  await submit();
  expect(isInert()).toBe(true);
  await React.act(async () => finish(false));
  expect(isInert()).toBe(false);
});
