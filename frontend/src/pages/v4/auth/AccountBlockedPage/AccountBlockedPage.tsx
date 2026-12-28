import { useState } from "react";
import { ErrorState } from "@infisical/cipher/patterns/error-state";

import { PageTitle } from "@app/components/PageTitle";
import { readAccountBlockedMessage } from "@app/helpers/blocklist";

const DEFAULT_MESSAGE =
  "Access to Infisical has been restricted for this account. Contact support@infisical.com if you believe this is a mistake.";

export const AccountBlockedPage = () => {
  const [message] = useState(() => readAccountBlockedMessage() || DEFAULT_MESSAGE);
  return (
    <>
      <PageTitle title="Account blocked" />
      <ErrorState
        preset="forbidden"
        layout="full-page"
        description={message}
        details={[{ label: "error", value: "403 AccountBlocked" }]}
        homeLink={{ to: "/login" }}
        homeLabel="Back to login"
      />
    </>
  );
};
