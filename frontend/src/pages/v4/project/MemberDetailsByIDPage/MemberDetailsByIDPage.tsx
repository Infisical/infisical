import { PageTitle } from "@app/components/PageTitle";

import { AccessFrame } from "../../access/AccessFrame";
import { ProjectMemberDetail } from "../../access/project/member-detail";

export const MemberDetailsByIDPage = () => (
  <AccessFrame>
    <PageTitle title="User" />
    <ProjectMemberDetail />
  </AccessFrame>
);
