// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { copyToClipboard } from "./clipboard";

// jsdom has neither the Clipboard API nor execCommand, which is the insecure-context case under test.
const stubExecCommand = (copied = true) => {
  const parents: (HTMLElement | null)[] = [];
  const execCommand = vi.fn(() => {
    parents.push(document.activeElement?.parentElement ?? null);
    return copied;
  });
  Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });
  return { execCommand, parents };
};

const addButton = (container: HTMLElement) => {
  const button = document.createElement("button");
  container.appendChild(button);
  return button;
};

afterEach(() => {
  document.body.innerHTML = "";
  Reflect.deleteProperty(document, "execCommand");
  Reflect.deleteProperty(navigator, "clipboard");
});

describe("copyToClipboard", () => {
  it("uses the Clipboard API when it is available", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { execCommand } = stubExecCommand();

    await copyToClipboard("value");

    expect(writeText).toHaveBeenCalledWith("value");
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("falls back to execCommand when the Clipboard API rejects", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { execCommand } = stubExecCommand();

    await copyToClipboard("value");

    expect(execCommand).toHaveBeenCalledWith("copy");
  });

  it("copies next to the trigger when one is given", async () => {
    const dialog = document.body.appendChild(document.createElement("div"));
    const trigger = addButton(dialog);
    const { parents } = stubExecCommand();

    await copyToClipboard("value", trigger);

    expect(parents).toEqual([dialog]);
    expect(dialog.querySelector("textarea")).toBeNull();
  });

  it("copies next to the focused element when the trigger has left the page", async () => {
    const closedMenu = document.createElement("div");
    const trigger = addButton(closedMenu);
    const page = document.body.appendChild(document.createElement("div"));
    addButton(page).focus();
    const { parents } = stubExecCommand();

    await copyToClipboard("value", trigger);

    expect(parents).toEqual([page]);
  });

  it("copies next to the focused element when no trigger is given", async () => {
    const dialog = document.body.appendChild(document.createElement("div"));
    const focused = addButton(dialog);
    focused.focus();
    const { parents } = stubExecCommand();

    await copyToClipboard("value");

    expect(parents).toEqual([dialog]);
    expect(document.activeElement).toBe(focused);
  });

  it("copies from the body when nothing is focused", async () => {
    const { parents } = stubExecCommand();

    await copyToClipboard("value");

    expect(parents).toEqual([document.body]);
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("rejects when the browser refuses the copy", async () => {
    stubExecCommand(false);

    await expect(copyToClipboard("value")).rejects.toThrow("Clipboard access is unavailable");
  });

  it("rejects when no copy mechanism exists", async () => {
    await expect(copyToClipboard("value")).rejects.toThrow("Clipboard access is unavailable");
  });
});
