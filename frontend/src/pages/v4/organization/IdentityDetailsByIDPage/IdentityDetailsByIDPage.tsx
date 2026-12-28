import { PageTitle } from "@app/components/PageTitle";

import { AccessFrame } from "../../access/AccessFrame";
import { OrgIdentityDetail } from "../../access/org/identity-detail";

export const IdentityDetailsByIDPage = () => (
  <AccessFrame>
    <PageTitle title="Machine identity" />
    <OrgIdentityDetail />
  </AccessFrame>
);
