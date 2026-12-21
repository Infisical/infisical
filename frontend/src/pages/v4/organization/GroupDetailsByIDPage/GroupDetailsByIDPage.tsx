import { PageTitle } from "@app/components/PageTitle";

import { AccessFrame } from "../../access/AccessFrame";
import { OrgGroupDetail } from "../../access/org/group-detail";

export const GroupDetailsByIDPage = () => (
  <AccessFrame>
    <PageTitle title="Group" />
    <OrgGroupDetail />
  </AccessFrame>
);
