import { listAlertsNamingApplication, selectAlertIdsTargetingOnlyApplication } from "./cert-manager-alert-fns";

const APPLICATION_ID = "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90";
const OTHER_ID = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";

const alertWith = (id: string, condition: unknown) => ({ id, condition });

describe("listAlertsNamingApplication", () => {
  test("keeps only alerts whose applicationIds list names the application, compared lowercased", () => {
    const alerts = [
      alertWith("named-upper", { alertBefore: "30d", applicationIds: [APPLICATION_ID.toUpperCase()] }),
      alertWith("other-only", { applicationIds: [OTHER_ID] }),
      alertWith("no-list", { alertBefore: "30d" }),
      alertWith("not-an-array", { applicationIds: APPLICATION_ID }),
      alertWith("no-condition", null)
    ];

    expect(listAlertsNamingApplication(alerts, APPLICATION_ID)).toEqual([
      { alertId: "named-upper", otherApplicationIds: [] }
    ]);
  });

  test("lists the other IDs the alert names, lowercased, without the application itself", () => {
    const alerts = [alertWith("a", { applicationIds: [APPLICATION_ID, OTHER_ID.toUpperCase(), "not-a-uuid"] })];

    expect(listAlertsNamingApplication(alerts, APPLICATION_ID.toUpperCase())).toEqual([
      { alertId: "a", otherApplicationIds: [OTHER_ID, "not-a-uuid"] }
    ]);
  });
});

describe("selectAlertIdsTargetingOnlyApplication", () => {
  test("selects an alert whose other applications were all deleted, and keeps one naming a live application", () => {
    const named = [
      { alertId: "sole", otherApplicationIds: [] },
      { alertId: "others-deleted", otherApplicationIds: ["deleted-app"] },
      { alertId: "other-live", otherApplicationIds: ["deleted-app", OTHER_ID] }
    ];

    expect(selectAlertIdsTargetingOnlyApplication(named, new Set([OTHER_ID]))).toEqual(["sole", "others-deleted"]);
  });
});
