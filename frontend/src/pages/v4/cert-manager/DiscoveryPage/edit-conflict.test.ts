// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { AxiosError, AxiosHeaders, type AxiosResponse, isAxiosError } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useSaveEdit } from "./edit-conflict";

type Job = { editVersion: string; description: string };

const STALE =
  "This discovery job changed after you opened it. Your changes weren't saved. Review the latest version and save again.";
const RACE =
  "The discovery job changed while your edit was being saved. Reload the job and try again.";

const refusal = (status: number, message: string, error?: string) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    data: { statusCode: status, error, message },
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() }
  } as AxiosResponse);

const mountSheet = (loaded: Job, reload: () => Promise<Job | undefined>) => {
  const sent: { expectedEditVersion: string | undefined; description: string }[] = [];
  const responses: (Error | undefined)[] = [];
  const state = {
    draft: loaded.description,
    saved: undefined as string | undefined,
    save: async () => undefined as unknown
  };
  const Sheet = () => {
    const edit = useSaveEdit({
      job: loaded,
      reload,
      onReloaded: (latest) => {
        state.draft = latest.description;
      },
      send: async (expectedEditVersion) => {
        sent.push({ expectedEditVersion, description: state.draft });
        const response = responses.shift();
        if (response) throw response;
      }
    });
    state.save = edit.save;
    state.saved = edit.savedJob?.description;
    return null;
  };
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Sheet)));
  return {
    sent,
    responses,
    state,
    save: async () => {
      let thrown: unknown;
      await act(async () => {
        await state.save().catch((error: unknown) => {
          thrown = error;
        });
      });
      return thrown;
    },
    unmount: () => act(() => root.unmount())
  };
};

describe("useSaveEdit", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  it("sends the edit version the sheet loaded", async () => {
    const sheet = mountSheet({ editVersion: "v1", description: "mine" }, async () => undefined);
    expect(await sheet.save()).toBeUndefined();
    expect(sheet.sent).toEqual([{ expectedEditVersion: "v1", description: "mine" }]);
    sheet.unmount();
  });

  it("after a 409, resets to the saved job and never sends the stale draft again", async () => {
    const reload = vi.fn(async () => ({ editVersion: "v2", description: "theirs" }));
    const sheet = mountSheet({ editVersion: "v1", description: "mine" }, reload);
    sheet.state.draft = "my stale edit";
    sheet.responses.push(refusal(409, STALE, "StaleDiscoveryJobEdit"));

    const error = await sheet.save();
    expect(isAxiosError(error) && error.response?.data?.message).toBe(STALE);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(sheet.state.draft).toBe("theirs");
    expect(sheet.state.saved).toBe("theirs");

    expect(await sheet.save()).toBeUndefined();
    expect(sheet.sent).toEqual([
      { expectedEditVersion: "v1", description: "my stale edit" },
      { expectedEditVersion: "v2", description: "theirs" }
    ]);
    sheet.unmount();
  });

  it("reloads instead of sending when the reload after a 409 failed", async () => {
    const reload = vi
      .fn<() => Promise<Job | undefined>>()
      .mockRejectedValueOnce(new Error("Network Error"))
      .mockResolvedValueOnce({ editVersion: "v2", description: "theirs" });
    const sheet = mountSheet({ editVersion: "v1", description: "mine" }, reload);
    sheet.responses.push(refusal(409, STALE, "StaleDiscoveryJobEdit"));

    await sheet.save();
    expect(sheet.state.draft).toBe("mine");

    const error = await sheet.save();
    expect(error).toEqual(
      new Error(
        "This discovery job was reloaded with its latest saved version. Review it and save again."
      )
    );
    expect(sheet.sent).toHaveLength(1);
    expect(sheet.state.draft).toBe("theirs");

    await sheet.save();
    expect(sheet.sent.at(-1)).toEqual({ expectedEditVersion: "v2", description: "theirs" });
    sheet.unmount();
  });

  it("keeps the draft after the 409 for a save that raced another one, so the user can save again", async () => {
    const reload = vi.fn(async () => ({ editVersion: "v2", description: "theirs" }));
    const sheet = mountSheet({ editVersion: "v1", description: "mine" }, reload);
    sheet.state.draft = "my edit";
    sheet.responses.push(refusal(409, RACE, "Conflict"));

    const error = await sheet.save();
    expect(isAxiosError(error) && error.response?.data?.message).toBe(RACE);
    expect(reload).not.toHaveBeenCalled();
    expect(sheet.state.draft).toBe("my edit");

    await sheet.save();
    expect(sheet.sent.at(-1)).toEqual({ expectedEditVersion: "v1", description: "my edit" });
    sheet.unmount();
  });

  it("keeps the draft and the version after any other refusal", async () => {
    const reload = vi.fn(async () => ({ editVersion: "v2", description: "theirs" }));
    const sheet = mountSheet({ editVersion: "v1", description: "mine" }, reload);
    sheet.responses.push(refusal(403, "You can't use the AWS connection 'prod'."));

    await sheet.save();
    expect(reload).not.toHaveBeenCalled();
    expect(sheet.state.draft).toBe("mine");

    await sheet.save();
    expect(sheet.sent.map((entry) => entry.expectedEditVersion)).toEqual(["v1", "v1"]);
    sheet.unmount();
  });
});
