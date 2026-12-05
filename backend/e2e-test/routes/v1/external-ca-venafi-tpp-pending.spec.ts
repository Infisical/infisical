import { randomUUID } from "node:crypto";


import { TableName } from "@app/db/schemas";
import { CaStatus } from "@app/services/certificate-authority/certificate-authority-enums";
import { CertKeyAlgorithm, CertSignatureAlgorithm } from "@app/services/certificate/certificate-types";

import {
  createActiveCertManagerProject,
  createApplicationWithApiProfile,
  createCertificateProfile
} from "../../testUtils/cert-manager";
import { createIsolatedOrgAndProject } from "../../testUtils/fixtures";
import { overrideLicenseFeatures } from "../../testUtils/license";
import { pollUntil } from "../../testUtils/poll";
import { POLICY_DN, Ready, startFakeTpp } from "../../mocks/venafi-tpp";

const RECHECK_WAIT_MS = 45_000;


type TRequestView = {
  status: string;
  pendingMessage: string | null;
  errorMessage: string | null;
  certificate: string | null;
  certificateId: string | null;
};

describe("Venafi TPP issuance does not hold the worker while the vendor is pending (PKI-628)", () => {
  let authToken: string;
  let projectId: string;
  let cleanupOrg: (() => Promise<void>) | undefined;
  let restoreLicense: (() => void) | undefined;
  let tpp: Awaited<ReturnType<typeof startFakeTpp>>;
  let profileId: string;
  let applicationId: string;
  const previousTlsSetting = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

  const auth = () => ({ authorization: `Bearer ${authToken}` });

  const getRequest = async (requestId: string) => {
    const res = await testServer.inject({
      method: "GET",
      url: `/api/v1/cert-manager/certificates/certificate-requests/${requestId}`,
      headers: auth()
    });
    expect(res.statusCode, res.payload).toBe(200);
    return res.json<TRequestView>();
  };

  const rowOf = async (requestId: string) =>
    testDb(TableName.CertificateRequests).where({ id: requestId }).first().then((row) => row!);

  const orderCertificate = async (commonName: string) => {
    const res = await testServer.inject({
      method: "POST",
      url: "/api/v1/cert-manager/certificates",
      headers: auth(),
      body: {
        profileId,
        applicationId,
        attributes: {
          commonName,
          ttl: "1d",
          keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
          signatureAlgorithm: CertSignatureAlgorithm.ECDSA_SHA256
        }
      }
    });
    expect(res.statusCode, res.payload).toBe(200);
    const body = res.json<{ certificate: unknown; certificateRequestId: string }>();
    expect(body.certificate).toBeNull();
    return body.certificateRequestId;
  };

  const waitForPendingMessage = (requestId: string) =>
    pollUntil({
      describe: `request ${requestId} to wait on Venafi TPP`,
      read: () => getRequest(requestId),
      done: (view) => Boolean(view.pendingMessage?.startsWith("Waiting for Venafi TPP")),
      timeoutMs: 30_000
    });

  const waitForStatus = (requestId: string, statuses: string[]) =>
    pollUntil({
      describe: `request ${requestId} to reach ${statuses.join(" or ")}`,
      read: () => getRequest(requestId),
      done: (view) => statuses.includes(view.status),
      timeoutMs: RECHECK_WAIT_MS
    });

  beforeAll(async () => {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    restoreLicense = overrideLicenseFeatures({ pkiEnterpriseCaIntegrations: true, maxCas: 100, maxInternalCas: 100 });
    tpp = await startFakeTpp();

    const isolated = await createIsolatedOrgAndProject("venafi-pending");
    authToken = isolated.authToken;
    cleanupOrg = isolated.cleanup;
    projectId = await createActiveCertManagerProject(authToken);

    const connectionRes = await testServer.inject({
      method: "POST",
      url: "/api/v1/app-connections/venafi-tpp",
      headers: auth(),
      body: {
        name: `tpp-${randomUUID().slice(0, 8)}`,
        method: "oauth",
        credentials: { tppUrl: tpp.url, clientId: "infisical", username: "e2e", password: "pw" }
      }
    });
    expect(connectionRes.statusCode, connectionRes.payload).toBe(200);
    const connectionId = connectionRes.json().appConnection.id as string;

    const caRes = await testServer.inject({
      method: "POST",
      url: "/api/v1/cert-manager/ca/venafi-tpp",
      headers: auth(),
      body: {
        projectId,
        name: `venafi-${randomUUID().slice(0, 8)}`,
        status: CaStatus.ACTIVE,
        configuration: { appConnectionId: connectionId, policyDN: POLICY_DN }
      }
    });
    expect(caRes.statusCode, caRes.payload).toBe(200);

    const profile = await createCertificateProfile({
      projectId,
      caId: caRes.json().id as string,
      commonNames: ["pending-a.example.com", "pending-b.example.com", "pending-c.example.com", "pending-d.example.com"],
      authToken
    });
    profileId = profile.id;
    const application = await createApplicationWithApiProfile({ projectId, profileId, authToken });
    applicationId = application.id;
  });

  afterAll(async () => {
    if (previousTlsSetting === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousTlsSetting;
    restoreLicense?.();
    await tpp?.close();
    await cleanupOrg?.();
  });

  test("R5/R7: vendor answers in progress once, request stays pending with a waiting message, then issues with the key generated before submit", async () => {
    tpp.state.nextReady = Ready.AfterOnePending;
    const submittedBefore = tpp.state.submittedBodies.length;

    const requestId = await orderCertificate("pending-a.example.com");
    const waiting = await waitForPendingMessage(requestId);

    expect(waiting.status).toBe("pending");
    expect(waiting.pendingMessage).toContain(`${POLICY_DN}\\pending-a.example.com`);
    const savedRow = await rowOf(requestId);
    expect(JSON.parse(savedRow.metadata as string).venafiTpp.certificateDN).toBe(`${POLICY_DN}\\pending-a.example.com`);
    expect(savedRow.encryptedPrivateKey).toBeTruthy();
    expect(tpp.state.submittedBodies[submittedBefore].WorkToDoTimeout).toBe(5);

    const issued = await waitForStatus(requestId, ["issued", "failed"]);
    expect(issued.status, issued.errorMessage ?? "").toBe("issued");
    expect(issued.certificate).toBeTruthy();
    expect(issued.certificateId).toBeTruthy();
    expect(tpp.state.certificates.get(`${POLICY_DN}\\pending-a.example.com`)?.retrievals).toBeGreaterThanOrEqual(2);
    expect(tpp.state.submittedBodies.length - submittedBefore).toBe(1);
  }, 90_000);

  test("R5: while one request waits on the vendor, another request is submitted and reaches its own wait", async () => {
    tpp.state.nextReady = Ready.Never;
    const first = await orderCertificate("pending-b.example.com");
    await waitForPendingMessage(first);

    const startedAt = Date.now();
    const second = await orderCertificate("pending-c.example.com");
    const secondWaiting = await waitForPendingMessage(second);

    expect(Date.now() - startedAt).toBeLessThan(25_000);
    expect(secondWaiting.pendingMessage).toContain("pending-c.example.com");

    await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/certificates/certificate-requests/${first}/cancel`,
      headers: auth()
    });
    await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/certificates/certificate-requests/${second}/cancel`,
      headers: auth()
    });
  }, 90_000);

  test("R5: cancel while waiting ends the request as cancelled, stops polling the vendor and stores no certificate", async () => {
    tpp.state.nextReady = Ready.Never;
    const requestId = await orderCertificate("pending-d.example.com");
    await waitForPendingMessage(requestId);

    const cancelRes = await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/certificates/certificate-requests/${requestId}/cancel`,
      headers: auth()
    });
    expect(cancelRes.statusCode, cancelRes.payload).toBe(200);

    const retrievesAtCancel = tpp.state.retrieveCalls;
    await new Promise((resolve) => {
      setTimeout(resolve, 15_000);
    });

    const view = await getRequest(requestId);
    expect(view.status).toBe("failed");
    expect(view.errorMessage).toMatch(/^Cancelled by user/);
    expect(view.certificate).toBeNull();
    expect(view.certificateId).toBeNull();
    expect(tpp.state.retrieveCalls).toBe(retrievesAtCancel);
    const row = await rowOf(requestId);
    expect(row.encryptedPrivateKey).toBeNull();
    const certificates = await testDb(TableName.Certificate).where({ projectId, commonName: "pending-d.example.com" });
    expect(certificates).toHaveLength(0);
  }, 90_000);

  test("R5: past the CA's limit the request fails with the Venafi timeout message", async () => {
    tpp.state.nextReady = Ready.Never;
    const requestId = await orderCertificate("pending-a.example.com");
    await waitForPendingMessage(requestId);

    const row = await rowOf(requestId);
    const metadata = JSON.parse(row.metadata as string);
    metadata.venafiTpp.waitStartedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    await testDb(TableName.CertificateRequests)
      .where({ id: requestId })
      .update({ metadata: JSON.stringify(metadata) });

    const failed = await waitForStatus(requestId, ["failed", "issued"]);
    expect(failed.status).toBe("failed");
    expect(failed.errorMessage).toContain("submitted to Venafi TPP");
    expect(failed.errorMessage).toContain("within 4 minutes");
    expect(failed.certificate).toBeNull();
    expect((await rowOf(requestId)).encryptedPrivateKey).toBeNull();
  }, 90_000);

  test("R5: a certificate whose public key differs from the saved key fails the request with a readable message", async () => {
    tpp.state.nextReady = Ready.OtherKey;
    const requestId = await orderCertificate("pending-b.example.com");

    const failed = await waitForStatus(requestId, ["failed", "issued"]);
    expect(failed.status).toBe("failed");
    expect(failed.errorMessage).toContain("public key doesn't match this request's key");
    expect(failed.certificate).toBeNull();
    const certificates = await testDb(TableName.Certificate).where({ projectId, commonName: "pending-b.example.com" });
    expect(certificates).toHaveLength(0);
  }, 90_000);

  test("a Venafi TPP outage during the wait keeps the request waiting, and it issues once TPP is back", async () => {
    tpp.state.nextReady = Ready.AfterOnePending;
    const submittedBefore = tpp.state.submittedBodies.length;
    const requestId = await orderCertificate("pending-c.example.com");
    await waitForPendingMessage(requestId);

    tpp.state.authUnavailable = true;
    await new Promise((resolve) => {
      setTimeout(resolve, 15_000);
    });
    const duringOutage = await getRequest(requestId);
    tpp.state.authUnavailable = false;
    expect(duringOutage.status, duringOutage.errorMessage ?? "").toBe("pending");

    const issued = await waitForStatus(requestId, ["issued", "failed"]);
    expect(issued.status, issued.errorMessage ?? "").toBe("issued");
    expect(tpp.state.submittedBodies.length - submittedBefore).toBe(1);
  }, 90_000);

  test("a submit answered without a certificate DN fails once instead of submitting again", async () => {
    tpp.state.nextReady = Ready.AfterOnePending;
    tpp.state.omitCertificateDN = true;
    const submittedBefore = tpp.state.submittedBodies.length;
    try {
      const requestId = await orderCertificate("pending-d.example.com");
      const failed = await waitForStatus(requestId, ["failed", "issued"]);
      expect(failed.status).toBe("failed");
      expect(failed.errorMessage).toContain("returned neither a certificate nor its DN");
      expect(tpp.state.submittedBodies.length - submittedBefore).toBe(1);
    } finally {
      tpp.state.omitCertificateDN = false;
    }
  }, 90_000);
});
