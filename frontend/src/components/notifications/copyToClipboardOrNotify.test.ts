import { beforeEach, describe, expect, it, vi } from "vitest";

import { copyToClipboard } from "@app/helpers/clipboard";

import { copyToClipboardOrNotify } from "./copyToClipboardOrNotify";
import { createNotification } from "./Notifications";

vi.mock("@app/helpers/clipboard", () => ({ copyToClipboard: vi.fn() }));
vi.mock("./Notifications", () => ({ createNotification: vi.fn() }));

describe("copyToClipboardOrNotify", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resolves true without a notification when the copy succeeds", async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(undefined);

    await expect(copyToClipboardOrNotify("value")).resolves.toBe(true);

    expect(copyToClipboard).toHaveBeenCalledWith("value");
    expect(createNotification).not.toHaveBeenCalled();
  });

  it("resolves false and shows an error notification when the copy fails", async () => {
    vi.mocked(copyToClipboard).mockRejectedValue(new Error("Clipboard access is unavailable"));

    await expect(copyToClipboardOrNotify("value")).resolves.toBe(false);

    expect(createNotification).toHaveBeenCalledWith({
      type: "error",
      text: "Couldn't copy to clipboard"
    });
  });

  it("uses the failure text it is given", async () => {
    vi.mocked(copyToClipboard).mockRejectedValue(new Error("Clipboard access is unavailable"));

    await copyToClipboardOrNotify("value", "Couldn't copy the key");

    expect(createNotification).toHaveBeenCalledWith({
      type: "error",
      text: "Couldn't copy the key"
    });
  });
});
