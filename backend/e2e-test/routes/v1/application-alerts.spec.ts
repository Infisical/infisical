import { randomUUID } from "node:crypto";

import { OrgMembershipRole } from "@app/db/schemas";

import { createAlert, listAlerts } from "../../testUtils/alerts";
import { createActiveCertManagerProject } from "../../testUtils/cert-manager";
import { createIsolatedOrgAndProject } from "../../testUtils/fixtures";
import { request } from "../../testUtils/request";
import { addUserMembership, createUser, deleteUsers } from "../../testUtils/users";

const RESOURCE_TYPE = "cert-manager.application";
const EXPIRY_EVENT = "cert-manager.application.certificate.expiry";

describe("Application alerts API", () => {
  let authToken: string;
  let cleanup: () => Promise<void>;
  let recipient: { userId: string; username: string };
  let application: { id: string; name: string };

  beforeEach(async () => {
    let orgId: string;
    ({ orgId, authToken, cleanup } = await createIsolatedOrgAndProject("application-alerts"));
    recipient = await createUser("application-alert-recipient");
    await addUserMembership({ userId: recipient.userId, orgId, role: OrgMembershipRole.Member });

    const projectId = await createActiveCertManagerProject(authToken);
    const res = await request(
      {
        method: "POST",
        url: `/api/v1/cert-manager/applications?projectId=${projectId}`,
        headers: { authorization: `Bearer ${authToken}` },
        body: { name: `app-${randomUUID().slice(0, 8)}` }
      },
      (raw) => raw
    );
    expect(res.statusCode, res.payload).toBe(200);
    ({ application } = res.json<{ application: { id: string; name: string } }>());
  });

  afterEach(async () => {
    await cleanup();
    await deleteUsers([recipient.userId]);
  });

  const expiryAlert = (name: string, alertBefore: string) => ({
    name,
    resourceType: RESOURCE_TYPE,
    resourceId: application.id,
    eventType: EXPIRY_EVENT,
    condition: { alertBefore },
    channels: [
      {
        name: "Email",
        channelType: "email",
        config: {},
        recipients: [{ principalType: "user", principalId: recipient.userId }]
      }
    ]
  });

  test("an application can have several alerts of the same event", async () => {
    await createAlert({ body: expiryAlert("30 days", "30d"), authToken });
    await createAlert({ body: expiryAlert("7 days", "7d"), authToken });

    const alerts = await listAlerts({ resourceType: RESOURCE_TYPE, resourceId: application.id, authToken });
    expect(alerts.map((alert) => alert.name).sort()).toEqual(["30 days", "7 days"]);
  });

  test("parallel creates can't go past the limit", async () => {
    const responses = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        createAlert({ body: expiryAlert(`parallel ${i + 1}`, `${i + 1}d`), authToken }).raw()
      )
    );

    expect(responses.filter((res) => res.statusCode === 200)).toHaveLength(20);
    expect(responses.filter((res) => res.statusCode === 400)).toHaveLength(5);
    expect(await listAlerts({ resourceType: RESOURCE_TYPE, resourceId: application.id, authToken })).toHaveLength(20);
  });

  test("an application can have at most 20 alerts", async () => {
    for (let i = 1; i <= 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- the limit is checked against alerts already saved
      await createAlert({ body: expiryAlert(`alert ${i}`, `${i}d`), authToken });
    }

    const res = await createAlert({ body: expiryAlert("alert 21", "21d"), authToken }).raw();
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toBe(
      `'${application.name}' can have at most 20 alerts. Delete one before adding another.`
    );
  });
});
