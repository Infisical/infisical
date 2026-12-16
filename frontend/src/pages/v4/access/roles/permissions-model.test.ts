import { describe, expect, test } from "vitest";

import { ProjectPermissionSub } from "@app/context";
import { ProjectPermissionIacStateActions } from "@app/context/ProjectPermissionContext/types";
import type { TProjectPermission } from "@app/hooks/api/roles/types";

import { permissionsFromApi, permissionsToApi } from "./permissions-model";

const roundTrip = (permissions: TProjectPermission[]) =>
  permissionsToApi("project", permissionsFromApi("project", permissions)).map(
    ({ subject, action, inverted }) => ({ subject, action, inverted: Boolean(inverted) })
  );

describe("project role permissions", () => {
  test("should keep a Forbid rule on a subject without conditions when the role is saved", () => {
    const subject = ProjectPermissionSub.IacState;
    const saved = roundTrip([
      { subject, action: [ProjectPermissionIacStateActions.Read] },
      { subject, action: [ProjectPermissionIacStateActions.ReadRaw], inverted: true }
    ]);

    expect(saved).toEqual([
      { subject, action: [ProjectPermissionIacStateActions.Read], inverted: false },
      { subject, action: [ProjectPermissionIacStateActions.ReadRaw], inverted: true }
    ]);
  });

  test("should let a later Allow rule replace an earlier Forbid on the same action", () => {
    const subject = ProjectPermissionSub.IacState;
    const saved = roundTrip([
      { subject, action: [ProjectPermissionIacStateActions.ReadRaw], inverted: true },
      { subject, action: [ProjectPermissionIacStateActions.ReadRaw] }
    ]);

    expect(saved).toEqual([
      { subject, action: [ProjectPermissionIacStateActions.ReadRaw], inverted: false }
    ]);
  });
});
