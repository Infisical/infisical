import { listAlertsNamingResources, selectAlertIdsTargetingOnlyResource } from "./cert-manager-alert-fns";

const APPLICATION_ID = "7b0a6b54-3c1e-4f3a-9d5e-2f1b8c4d6e90";
const OTHER_ID = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";

const alertWith = (id: string, condition: unknown) => ({ id, condition });

describe("listAlertsNamingResources", () => {
  test("keeps only alerts whose applicationIds list names the application, compared lowercased", () => {
    const alerts = [
      alertWith("named-upper", { alertBefore: "30d", applicationIds: [APPLICATION_ID.toUpperCase()] }),
      alertWith("other-only", { applicationIds: [OTHER_ID] }),
      alertWith("no-list", { alertBefore: "30d" }),
      alertWith("not-an-array", { applicationIds: APPLICATION_ID }),
      alertWith("no-condition", null)
    ];

    expect(listAlertsNamingResources(alerts, "applicationIds", [APPLICATION_ID])).toEqual([
      { alertId: "named-upper", otherResourceIds: [] }
    ]);
  });

  test("lists the other IDs the alert names, lowercased, without the application itself", () => {
    const alerts = [alertWith("a", { applicationIds: [APPLICATION_ID, OTHER_ID.toUpperCase(), "not-a-uuid"] })];

    expect(listAlertsNamingResources(alerts, "applicationIds", [APPLICATION_ID.toUpperCase()])).toEqual([
      { alertId: "a", otherResourceIds: [OTHER_ID, "not-a-uuid"] }
    ]);
  });
});

describe("listAlertsNamingResources, caIds", () => {
  test("reads the field it is given and ignores the others", () => {
    const alerts = [
      alertWith("ca", { caIds: [APPLICATION_ID, OTHER_ID] }),
      alertWith("application", { applicationIds: [APPLICATION_ID] })
    ];

    expect(listAlertsNamingResources(alerts, "caIds", [APPLICATION_ID])).toEqual([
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

describe("listAlertsNamingResources, syncIds", () => {
  test("excludes every deleted resource ID at once so cascade-deleted syncs reap alerts listing all of them", () => {
    const syncA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const syncB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const syncC = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const alerts = [
      alertWith("only-deleted-pair", { syncIds: [syncA, syncB.toUpperCase()] }),
      alertWith("has-surviving", { syncIds: [syncA, syncC] }),
      alertWith("unrelated", { syncIds: [syncC] })
    ];

    const named = listAlertsNamingResources(alerts, "syncIds", [syncA, syncB]);
    expect(named).toEqual([
      { alertId: "only-deleted-pair", otherResourceIds: [] },
      { alertId: "has-surviving", otherResourceIds: [syncC] }
    ]);
    expect(selectAlertIdsTargetingOnlyResource(named, new Set([syncC]))).toEqual(["only-deleted-pair"]);
  });
});
