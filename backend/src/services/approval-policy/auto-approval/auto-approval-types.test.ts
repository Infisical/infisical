import { SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY } from "./auto-approval-types";

describe("SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY", () => {
  test("allows the current providers and conditions", () => {
    expect(SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY).toEqual({
      providers: {
        jira: {
          "submitted-ticket": [
            "assigned-to-requester",
            "approved",
            "status",
            "project",
            "type",
            "label",
            "created-after-change",
            "created-before-change",
            "not-used-before"
          ]
        },
        "incident-io": {
          requester: ["on-call"]
        }
      },
      requesterCheck: ["is-one-of"],
      ai: ["approves"]
    });
  });
});
