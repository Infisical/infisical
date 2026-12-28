import { PageTitle } from "@app/components/PageTitle";

import { AccessFrame } from "../../access/AccessFrame";
import { RoleDetail } from "../../access/roles/role-detail";

export const RoleDetailsBySlugPage = () => (
  <AccessFrame>
    <PageTitle title="Role" />
    <RoleDetail />
  </AccessFrame>
);
