import { PageTitle } from "@app/components/PageTitle";

import { AccessFrame } from "../../access/AccessFrame";
import { ProjectIdentityDetail } from "../../access/project/identity-detail";

export const IdentityDetailsByIDPage = () => (
  <AccessFrame>
    <PageTitle title="Machine identity" />
    <ProjectIdentityDetail />
  </AccessFrame>
);
