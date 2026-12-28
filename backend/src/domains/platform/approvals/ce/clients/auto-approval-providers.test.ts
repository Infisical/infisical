import {
  AUTO_APPROVAL_UNUSED_CONSTRAINT,
  SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY
} from "../models/auto-approval-types";
import { AUTO_APPROVAL_PROVIDER_REGISTRY } from "./auto-approval-providers";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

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
        },
        linear: {
          "submitted-issue": [
            "assigned-to-requester",
            "status",
            "team",
            "label",
            "status-set-by",
            "created-after-change",
            "created-before-change",
            "not-used-before"
          ]
        }
      },
      requesterCheck: ["is-one-of"],
      ai: ["approves"]
    });
  });

  test("lists only checks the providers offer, together with the checks they require", () => {
    Object.entries(SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY.providers).forEach(([app, subjects]) => {
      Object.entries(subjects).forEach(([subjectId, constraintIds]) => {
        const subject =
          AUTO_APPROVAL_PROVIDER_REGISTRY[app as keyof typeof AUTO_APPROVAL_PROVIDER_REGISTRY]?.subjects[subjectId];
        expect(subject, `${app} ${subjectId}`).toBeDefined();

        constraintIds
          .filter((constraintId) => constraintId !== AUTO_APPROVAL_UNUSED_CONSTRAINT)
          .forEach((constraintId) => {
            const constraint = subject?.constraints[constraintId];
            expect(constraint, `${app} ${subjectId} ${constraintId}`).toBeDefined();
            (constraint?.requires ?? []).forEach(({ constraint: required }) =>
              expect(constraintIds, `${app} ${constraintId} requires ${required}`).toContain(required)
            );
          });
      });
    });
  });
});
