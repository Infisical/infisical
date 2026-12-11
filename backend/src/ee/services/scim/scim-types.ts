import { ScimPatchOperation } from "scim-patch";

export type TUpdateScimUserDTO = {
  orgMembershipId: string;
  orgId: string;
  operations: ScimPatchOperation[];
};

export type TReplaceScimUserDTO = {
  orgMembershipId: string;
  active: boolean;
  orgId: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  externalId: string;
};

export type TDeleteScimUserDTO = {
  orgMembershipId: string;
  orgId: string;
};

export type TDeleteScimGroupDTO = {
  groupId: string;
  orgId: string;
};

export type TScimTokenJwtPayload = {
  scimTokenId: string;
  authTokenType: string;
};

export type TScimUser = {
  schemas: string[];
  id: string;
  userName: string;
  displayName: string;
  name: {
    givenName: string;
    middleName: null;
    familyName: string;
  };
  emails: {
    primary: boolean;
    value: string;
    type: string;
  }[];
  active: boolean;
  meta: {
    resourceType: string;
    created: Date;
    lastModified: Date;
  };
};

export type TScimUserChangeServiceFactory = {
  updateScimUser: (arg: TUpdateScimUserDTO) => Promise<TScimUser>;
  replaceScimUser: (arg: TReplaceScimUserDTO) => Promise<TScimUser>;
  deleteScimUser: (arg: TDeleteScimUserDTO) => Promise<object>;
  deleteScimGroup: (arg: TDeleteScimGroupDTO) => Promise<object>;
};
