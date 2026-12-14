import { ScimError, scimPatch, ScimPatchOperation, ScimResource } from "scim-patch";

import { ScimRequestError } from "@app/lib/errors";

import { TScimUser } from "./scim-types";

// A PATCH value is not validated by the route schema, and Entra sends booleans as "True"/"False".
export const isScimActive = (active: unknown) => String(active).toLowerCase() === "true";

export const applyScimPatch = <T extends ScimResource>(resource: T, operations: ScimPatchOperation[]) => {
  try {
    return scimPatch(resource, operations);
  } catch (err) {
    if (err instanceof ScimError) {
      throw new ScimRequestError({ detail: err.message, status: 400, scimType: err.scimCode, error: err });
    }
    throw err;
  }
};

export const buildScimUser = ({
  orgMembershipId,
  username,
  email,
  firstName,
  lastName,
  active,
  createdAt,
  updatedAt
}: {
  orgMembershipId: string;
  username: string;
  email?: string | null;
  firstName: string | null | undefined;
  lastName: string | null | undefined;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}): TScimUser => {
  const scimUser = {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
    id: orgMembershipId,
    userName: username,
    displayName: `${firstName} ${lastName}`,
    name: {
      givenName: firstName || "",
      middleName: null,
      familyName: lastName || ""
    },
    emails: email
      ? [
          {
            primary: true,
            value: email,
            type: "work"
          }
        ]
      : [],
    active,
    meta: {
      resourceType: "User",
      created: createdAt,
      lastModified: updatedAt
    }
  };

  return scimUser;
};
