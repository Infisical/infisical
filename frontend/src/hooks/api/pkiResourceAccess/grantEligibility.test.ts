import { describe, expect, it } from "vitest";

import {
  isGroupGrantRefused,
  isPrincipalGrantRefused,
  type PkiCandidateOption,
  type PkiProductRole,
  type PkiProjectGroup,
  resolveUserCandidates
} from "./grantEligibility";
import type { PickerListState } from "./pickerList";

const NOW = new Date("2026-06-01T00:00:00.000Z");
const ID = "principal-1";
const member = { role: "member", isTemporary: false };
const noAccess = { role: "no-access", isTemporary: false };
const expired = {
  role: "member",
  isTemporary: true,
  temporaryAccessEndTime: "2026-05-01T00:00:00.000Z"
};
const unexpired = {
  role: "member",
  isTemporary: true,
  temporaryAccessEndTime: "2026-07-01T00:00:00.000Z"
};
const group = (roles: PkiProductRole[], memberIds?: string[]): PkiProjectGroup => ({
  roles,
  memberIds: memberIds && new Set(memberIds)
});

const refused = (
  ownRoles: PkiProductRole[],
  groups: PkiProjectGroup[] | undefined,
  isOrgMembershipActive?: boolean
) => isPrincipalGrantRefused(ID, { isOrgMembershipActive, ownRoles, groups }, NOW);

describe("isPrincipalGrantRefused", () => {
  it("leaves out a member whose direct temporary role expired and who is in no group", () => {
    expect(refused([expired], [])).toBe(true);
  });

  it("leaves out a member whose direct role expired when a group they're not in has a live role", () => {
    expect(refused([expired], [group([member], ["someone-else"])])).toBe(true);
  });

  it("leaves out a member whose only role is No Access", () => {
    expect(refused([noAccess], [])).toBe(true);
  });

  it("leaves out a member deactivated in the organization, whatever their roles", () => {
    expect(refused([member], [], false)).toBe(true);
  });

  it("leaves out an org member who isn't in Certificate Manager", () => {
    expect(refused([], [group([member], ["someone-else"])])).toBe(true);
  });

  it("leaves out a member only in a group whose role expired or is No Access", () => {
    expect(refused([], [group([expired], [ID])])).toBe(true);
    expect(refused([], [group([noAccess], [ID])])).toBe(true);
  });

  it("offers a member only in a group with a live role", () => {
    expect(refused([], [group([member], [ID])])).toBe(false);
  });

  it("offers a member whose direct role expired but whose group's role is live", () => {
    expect(refused([expired], [group([member], [ID])])).toBe(false);
  });

  it("offers a member with a permanent or unexpired temporary role", () => {
    expect(refused([member], [])).toBe(false);
    expect(refused([unexpired], [])).toBe(false);
  });

  it("doesn't offer a member with no live role of their own until a loaded group shows them in a live one", () => {
    expect(refused([expired], undefined)).toBe(true);
    expect(refused([expired], [group([member])])).toBe(true);
  });
});

describe("resolveUserCandidates", () => {
  const WARNING = "Some users in groups could not be loaded, so this list may be incomplete.";
  const userRow = (id: string, roles: PkiProductRole[]) => ({
    user: { id, username: id, email: `${id}@example.com`, isOrgMembershipActive: true },
    roles
  });
  const users = { data: [userRow("live", [member]), userRow("expired", [expired])] };
  const groups = { data: [{ group: { id: "g" }, roles: [member] }] };
  const resolve = (groupUserIds: { groupId: string; data?: string[]; error?: unknown }[]) =>
    resolveUserCandidates({
      users,
      groups,
      groupUserIds,
      existingIds: new Set(),
      warning: WARNING,
      now: NOW
    });
  const offered = (state: PickerListState<PkiCandidateOption>) =>
    state.kind === "ok" ? state.options.map((option) => option.value) : [];

  it("offers a user with a live role of their own while group members load, and not one without", () => {
    const state = resolve([{ groupId: "g" }]);
    expect(offered(state)).toEqual(["live"]);
    expect(state.kind === "ok" && state.warning).toBeFalsy();
  });

  it("offers a user with no live role of their own once a loaded live group lists them", () => {
    expect(offered(resolve([{ groupId: "g", data: ["expired"] }]))).toEqual(["live", "expired"]);
  });

  it("leaves out such a user and warns when the group's members failed to load", () => {
    const state = resolve([{ groupId: "g", error: new Error("403") }]);
    expect(offered(state)).toEqual(["live"]);
    expect(state.kind === "ok" && state.warning).toBe(WARNING);
  });

  it("leaves out such a user while the project's groups load", () => {
    expect(
      offered(
        resolveUserCandidates({
          users,
          groups: {},
          groupUserIds: [],
          existingIds: new Set(),
          warning: WARNING,
          now: NOW
        })
      )
    ).toEqual(["live"]);
  });
});

describe("isGroupGrantRefused", () => {
  it("leaves out a group whose role expired or is No Access, and offers one with a live role", () => {
    expect(isGroupGrantRefused({ roles: [expired] }, NOW)).toBe(true);
    expect(isGroupGrantRefused({ roles: [noAccess] }, NOW)).toBe(true);
    expect(isGroupGrantRefused({ roles: [expired, member] }, NOW)).toBe(false);
  });
});
