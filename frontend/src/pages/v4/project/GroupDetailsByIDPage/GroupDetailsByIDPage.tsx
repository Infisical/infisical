import { PageTitle } from "@app/components/PageTitle";

import { AccessFrame } from "../../access/AccessFrame";
import { ProjectGroupDetail } from "../../access/project/group-detail";

export const GroupDetailsByIDPage = () => (
  <AccessFrame>
    <PageTitle title="Group" />
    <ProjectGroupDetail />
  </AccessFrame>
);
