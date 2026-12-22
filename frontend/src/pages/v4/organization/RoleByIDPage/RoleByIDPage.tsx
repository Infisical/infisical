import { PageTitle } from "@app/components/PageTitle";

import { AccessFrame } from "../../access/AccessFrame";
import { RoleDetail } from "../../access/roles/role-detail";

export const RoleByIDPage = () => (
  <AccessFrame>
    <PageTitle title="Role" />
    <RoleDetail />
  </AccessFrame>
);
