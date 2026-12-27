import { PermissionDeniedError } from "@app/domains/lib/errors";
import { ProjectPermissionCmekActions } from "@app/domains/platform/projects/ce/module";

import { permissionAllowing } from "../../testing/permission-fixture";
import { assertCanReadPublicKeyInfo } from "./public-key-access";

const { Read, Sign, Verify, Encapsulate, Decapsulate } = ProjectPermissionCmekActions;

describe("assertCanReadPublicKeyInfo", () => {
  test.each([
    ["signing", false, [Read, Sign, Verify]],
    ["key encapsulation", true, [Read, Encapsulate, Decapsulate]]
  ])(
    "should accept reading keys or either use of a %s key, and no other action",
    (_, isForKeyEncapsulation, expected) => {
      // Setup
      const allows = (action: ProjectPermissionCmekActions) => {
        try {
          assertCanReadPublicKeyInfo(permissionAllowing(action), { isForKeyEncapsulation });
          return true;
        } catch (err) {
          expect(err).toBeInstanceOf(PermissionDeniedError);
          expect(err).toMatchObject({ denial: { action: Read } });
          return false;
        }
      };

      // Action
      const accepted = Object.values(ProjectPermissionCmekActions).filter(allows);

      // Assert
      expect(accepted.sort()).toEqual([...expected].sort());
    }
  );
});
