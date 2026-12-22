import { listAlertsNamingResource, selectAlertIdsTargetingOnlyResource } from "./cert-manager-alert-fns";

const APPLICATION_ID = "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90";
const OTHER_ID = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";

const alertWith = (id: string, condition: unknown) => ({ id, condition });

describe("listAlertsNamingResource", () => {
  test("keeps only alerts whose applicationIds list names the application, compared lowercased", () => {
    const alerts = [
      alertWith("named-upper", { alertBefore: "30d", applicationIds: [APPLICATION_ID.toUpperCase()] }),
      alertWith("other-only", { applicationIds: [OTHER_ID] }),
      alertWith("no-list", { alertBefore: "30d" }),
      alertWith("not-an-array", { applicationIds: APPLICATION_ID }),
      alertWith("no-condition", null)
    ];

    expect(listAlertsNamingResource(alerts, "applicationIds", APPLICATION_ID)).toEqual([
      { alertId: "named-upper", otherResourceIds: [] }
    ]);
  });

  test("lists the other IDs the alert names, lowercased, without the application itself", () => {
    const alerts = [alertWith("a", { applicationIds: [APPLICATION_ID, OTHER_ID.toUpperCase(), "not-a-uuid"] })];

    expect(listAlertsNamingResource(alerts, "applicationIds", APPLICATION_ID.toUpperCase())).toEqual([
      { alertId: "a", otherResourceIds: [OTHER_ID, "not-a-uuid"] }
    ]);
  });
});

describe("listAlertsNamingResource, caIds", () => {
  test("reads the field it is given and ignores the others", () => {
    const alerts = [
      alertWith("ca", { caIds: [APPLICATION_ID, OTHER_ID] }),
      alertWith("application", { applicationIds: [APPLICATION_ID] })
    ];

    expect(listAlertsNamingResource(alerts, "caIds", APPLICATION_ID)).toEqual([
      { alertId: "ca", otherResourceIds: [OTHER_ID] }
    ]);
  });
});

describe("selectAlertIdsTargetingOnlyResource", () => {
  test("selects an alert whose other applications were all deleted, and keeps one naming a live application", () => {
    const named = [
      { alertId: "sole", otherResourceIds: [] },
      { alertId: "others-deleted", otherResourceIds: ["deleted-app"] },
      { alertId: "other-live", otherResourceIds: ["deleted-app", OTHER_ID] }
    ];

    expect(selectAlertIdsTargetingOnlyResource(named, new Set([OTHER_ID]))).toEqual(["sole", "others-deleted"]);
  });
});
