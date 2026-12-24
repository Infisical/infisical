import { describe, expect, it } from "vitest";

import { itemAccess, resolvePickerList, selectionState } from "./pickerList";

const ca = (id: string) => ({ id });

describe("resolvePickerList", () => {
  it("reports a load failure when a list has no data and failed", () => {
    const error = new Error("403");
    expect(
      resolvePickerList([{ data: [ca("a")] }, { data: undefined, error }], () => ({
        all: [],
        usable: []
      }))
    ).toEqual({ kind: "load-failed", error });
  });

  it("keeps cached data when a background refetch fails", () => {
    expect(
      resolvePickerList(
        [
          { data: [ca("a")], error: new Error("500") },
          { data: [ca("a")], error: new Error("500") }
        ],
        () => ({ all: [ca("a")], usable: [ca("a")] })
      )
    ).toEqual({ kind: "ok", options: [ca("a")] });
  });

  it("is loading while any list has no data and no error", () => {
    expect(
      resolvePickerList([{ data: [] }, { data: undefined, error: null }], () => ({
        all: [],
        usable: []
      }))
    ).toEqual({ kind: "loading" });
  });

  it("prefers the failure over loading when lists are in both states", () => {
    const error = new Error("timeout");
    expect(
      resolvePickerList([{ data: undefined }, { data: undefined, error }], () => ({
        all: [],
        usable: []
      }))
    ).toEqual({ kind: "load-failed", error });
  });

  it("says none exist when the full list is empty", () => {
    expect(
      resolvePickerList([{ data: [] }, { data: [] }], () => ({ all: [], usable: [] }))
    ).toEqual({ kind: "none-exist" });
  });

  it("says none are usable when some exist but the caller can use none", () => {
    expect(
      resolvePickerList([{ data: [ca("a")] }, { data: [] }], () => ({
        all: [ca("a")],
        usable: []
      }))
    ).toEqual({ kind: "none-usable" });
  });

  it("offers the usable options", () => {
    expect(
      resolvePickerList([{ data: [ca("a"), ca("b")] }, { data: [ca("b")] }], () => ({
        all: [ca("a"), ca("b")],
        usable: [ca("b")]
      }))
    ).toEqual({ kind: "ok", options: [ca("b")] });
  });
});

describe("resolvePickerList with group members that load separately", () => {
  const warning = "Some group members could not be loaded.";
  const error = new Error("403");

  it("offers what loaded and warns when one group's members failed", () => {
    expect(
      resolvePickerList(
        [{ data: [ca("a")] }],
        () => ({ all: [ca("a"), ca("b")], usable: [ca("a"), ca("b")] }),
        { partial: { sources: [{ data: [ca("b")] }, { data: undefined, error }], warning } }
      )
    ).toEqual({ kind: "ok", options: [ca("a"), ca("b")], warning });
  });

  it("has no warning when every group loaded", () => {
    expect(
      resolvePickerList([{ data: [ca("a")] }], () => ({ all: [ca("a")], usable: [ca("a")] }), {
        partial: { sources: [{ data: [] }], warning }
      })
    ).toEqual({ kind: "ok", options: [ca("a")] });
  });

  it("waits for groups still loading", () => {
    expect(
      resolvePickerList([{ data: [ca("a")] }], () => ({ all: [ca("a")], usable: [ca("a")] }), {
        partial: { sources: [{ data: undefined, error: null }], warning }
      })
    ).toEqual({ kind: "loading" });
  });

  it("fails when nothing usable loaded and a group failed", () => {
    expect(
      resolvePickerList([{ data: [] }], () => ({ all: [], usable: [] }), {
        partial: { sources: [{ data: undefined, error }], warning }
      })
    ).toEqual({ kind: "load-failed", error });
  });

  it("still fails when a required list failed", () => {
    expect(
      resolvePickerList([{ data: undefined, error }], () => ({ all: [], usable: [] }), {
        partial: { sources: [{ data: [ca("b")] }], warning }
      })
    ).toEqual({ kind: "load-failed", error });
  });
});

describe("resolvePickerList when the groups list itself fails", () => {
  const warning = "Some group members could not be loaded.";
  const groupsError = new Error("403 groups");
  const failedGroups = { data: undefined, error: groupsError };

  it("offers the direct identities with the warning on the identity tab", () => {
    expect(
      resolvePickerList([{ data: [ca("a")] }], () => ({ all: [ca("a")], usable: [ca("a")] }), {
        partial: { sources: [failedGroups], warning }
      })
    ).toEqual({ kind: "ok", options: [ca("a")], warning });
  });

  it("fails on the identity tab when there are no direct identities", () => {
    expect(
      resolvePickerList([{ data: [] }], () => ({ all: [], usable: [] }), {
        partial: { sources: [failedGroups], warning }
      })
    ).toEqual({ kind: "load-failed", error: groupsError });
  });

  it("fails on the groups tab, where the groups list is required", () => {
    expect(resolvePickerList([failedGroups], () => ({ all: [], usable: [] }))).toEqual({
      kind: "load-failed",
      error: groupsError
    });
  });
});

describe("resolvePickerList with a full list needed only to explain an empty picker", () => {
  const error = new Error("403");

  it("offers usable options while the full list failed", () => {
    expect(
      resolvePickerList([{ data: [ca("b")] }], () => ({ all: [], usable: [ca("b")] }), {
        explainEmpty: [{ data: undefined, error }]
      })
    ).toEqual({ kind: "ok", options: [ca("b")] });
  });

  it("offers usable options while the full list is still loading", () => {
    expect(
      resolvePickerList([{ data: [ca("b")] }], () => ({ all: [], usable: [ca("b")] }), {
        explainEmpty: [{ data: undefined, error: null }]
      })
    ).toEqual({ kind: "ok", options: [ca("b")] });
  });

  it("fails when nothing is usable and the full list failed", () => {
    expect(
      resolvePickerList([{ data: [] }], () => ({ all: [], usable: [] }), {
        explainEmpty: [{ data: undefined, error }]
      })
    ).toEqual({ kind: "load-failed", error });
  });

  it("waits for the full list when nothing is usable", () => {
    expect(
      resolvePickerList([{ data: [] }], () => ({ all: [], usable: [] }), {
        explainEmpty: [{ data: undefined, error: null }]
      })
    ).toEqual({ kind: "loading" });
  });

  it("tells none exist from none usable once the full list loaded", () => {
    expect(
      resolvePickerList([{ data: [] }], () => ({ all: [], usable: [] }), {
        explainEmpty: [{ data: [] }]
      })
    ).toEqual({ kind: "none-exist" });
    expect(
      resolvePickerList([{ data: [] }], () => ({ all: [ca("a")], usable: [] }), {
        explainEmpty: [{ data: [ca("a")] }]
      })
    ).toEqual({ kind: "none-usable" });
  });
});

describe("itemAccess", () => {
  const roles = { data: { rolesByResourceId: { b: "operator" } } };

  it("answers from the caller's roles for an id the loaded page doesn't hold", () => {
    expect(itemAccess("b", roles, [ca("a")])).toBe("usable");
    expect(itemAccess("c", roles, [ca("a")])).toBe("unusable");
  });

  it("trusts an offered option without waiting on roles", () => {
    expect(itemAccess("a", {}, [ca("a")])).toBe("usable");
  });

  it("tells a pending roles load from a failed one", () => {
    expect(itemAccess("c", {})).toBe("pending");
    expect(itemAccess("c", { error: new Error("500") })).toBe("unknown");
  });
});

describe("selectionState", () => {
  it("is loading while the selected item outside the shown options is still being fetched", () => {
    expect(selectionState("c", [ca("a")], {})).toBe("loading");
  });

  it("fails when fetching the selected item failed", () => {
    expect(selectionState("c", [ca("a")], { error: new Error("500") })).toBe("failed");
  });

  it("is ready once the selected item is fetched or already shown", () => {
    expect(selectionState("c", [ca("a")], { data: ca("c") })).toBe("ready");
    expect(selectionState("a", [ca("a")], { error: new Error("500") })).toBe("ready");
  });
});
