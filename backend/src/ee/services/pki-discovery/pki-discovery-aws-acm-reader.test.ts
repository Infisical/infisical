import {
  ACMClient,
  CertificateStatus,
  DescribeCertificateCommand,
  GetCertificateCommand,
  ListCertificatesCommand,
  ListCertificatesCommandInput
} from "@aws-sdk/client-acm";
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";

import {
  AppConnectionProvider,
  AwsClient,
  AwsConnectionMethod,
  AWSRegion,
  TAwsConnection
} from "@app/domains/platform/app-connections/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";

import {
  ACM_NO_FIPS_ENDPOINT,
  ACM_REGION_NOT_ENABLED,
  MAX_ACM_CERTIFICATES_PER_PAIR,
  openAcmAccountSession,
  readAcmPair,
  TAcmAccountSession,
  TAcmPairSnapshot
} from "./pki-discovery-aws-acm-reader";

vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const ACCOUNT = "111122223333";
const REGION = AWSRegion.US_EAST_1;
const NO_PACING = { list: Infinity, describe: Infinity, get: Infinity };
const ROLE_ARN = "arn:aws:iam::111122223333:role/infisical-discovery";

const certArn = (id: string, { account = ACCOUNT, region = REGION as string } = {}) =>
  `arn:aws:acm:${region}:${account}:certificate/${id}`;

const awsError = (name: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(`${name}: User ${ROLE_ARN} is not authorized`), { name, $metadata: {}, ...extra });

type TFakeAcm = {
  primary: { arns: string[]; NextToken?: string }[] | Error;
  n2?: { arns: string[]; NextToken?: string }[] | Error;
  describe?: (arn: string) => Record<string, unknown> | Error;
  get?: (arn: string) => Record<string, unknown> | Error;
};

const listRequests: ListCertificatesCommandInput[] = [];
const acmCommands: string[] = [];

const stubAcm = (fake: TFakeAcm) => {
  const pageIndex = { primary: 0, n2: 0 };
  vi.spyOn(ACMClient.prototype, "send").mockImplementation((async (command: unknown) => {
    if (command instanceof ListCertificatesCommand) {
      acmCommands.push("ListCertificates");
      listRequests.push(command.input);
      const key = command.input.RootHierarchyTypes ? "n2" : "primary";
      const pages = fake[key] ?? [{ arns: [] }];
      if (pages instanceof Error) throw pages;
      const page = pages[Math.min(pageIndex[key], pages.length - 1)];
      pageIndex[key] += 1;
      return {
        CertificateSummaryList: page.arns.map((arn) => ({ CertificateArn: arn })),
        NextToken: page.NextToken
      };
    }
    if (command instanceof DescribeCertificateCommand) {
      acmCommands.push("DescribeCertificate");
      const arn = command.input.CertificateArn as string;
      const result = fake.describe?.(arn) ?? { Status: CertificateStatus.ISSUED, InUseBy: [] };
      if (result instanceof Error) throw result;
      return { Certificate: { CertificateArn: arn, ...result } };
    }
    if (command instanceof GetCertificateCommand) {
      acmCommands.push("GetCertificate");
      const arn = command.input.CertificateArn as string;
      const result = fake.get?.(arn) ?? { Certificate: `PEM ${arn}`, CertificateChain: "CHAIN" };
      if (result instanceof Error) throw result;
      return result;
    }
    throw new Error("unexpected ACM command");
  }) as never);
};

const fakeSession = (): TAcmAccountSession & { renew: ReturnType<typeof vi.fn> } => {
  let generation = 0;
  return {
    connectionId: "connection-1",
    accountId: ACCOUNT,
    createClient: (region) => ({ client: new ACMClient({ region }), generation }),
    renew: vi.fn(async () => {
      generation += 1;
    })
  };
};

const reasonOf = ({ completeness }: TAcmPairSnapshot) => (completeness.kind === "complete" ? "" : completeness.reason);

const read = (fake: TFakeAcm, region: AWSRegion = REGION, session = fakeSession()) => {
  stubAcm(fake);
  return readAcmPair(session, region, { requestRates: NO_PACING });
};

const connection = (method = AwsConnectionMethod.AccessKey) =>
  ({
    id: "connection-1",
    orgId: "org-1",
    name: "prod-aws",
    app: AppConnectionProvider.AWS,
    method,
    version: 2,
    credentials:
      method === AwsConnectionMethod.AccessKey
        ? { accessKeyId: "AKIA", secretAccessKey: "secret" }
        : { roleArn: ROLE_ARN }
  }) as unknown as TAwsConnection;

const openSession = (regions: AWSRegion[], method = AwsConnectionMethod.AccessKey) =>
  openAcmAccountSession({
    connection: connection(method),
    regions,
    instanceConfigService: new FakeInstanceConfigService()
  });

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(logger.warn).mockClear();
  listRequests.length = 0;
  acmCommands.length = 0;
  vi.spyOn(crypto, "isFipsModeEnabled").mockReturnValue(false);
});

describe("openAcmAccountSession", () => {
  test("finds the account in the first job region whose STS answers, so a GovCloud-only connection resolves", async () => {
    const send = vi
      .spyOn(STSClient.prototype, "send")
      .mockRejectedValueOnce(awsError("InvalidClientTokenId") as never)
      .mockResolvedValueOnce({ Account: ACCOUNT } as never);

    const session = await openSession([AWSRegion.US_EAST_1, AWSRegion.US_GOV_WEST_1]);

    expect(session.accountId).toBe(ACCOUNT);
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("fails the whole connection with one readable reason when STS refuses, without trying every region", async () => {
    const send = vi.spyOn(STSClient.prototype, "send").mockRejectedValue(awsError("AccessDenied") as never);

    const opening = openSession([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]);

    await expect(opening).rejects.toThrow(/AWS STS could not confirm/);
    await expect(opening).rejects.not.toThrow(/arn:/);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("names the role's trust policy when AssumeRole is refused", async () => {
    vi.spyOn(STSClient.prototype, "send").mockImplementation((async (command: unknown) => {
      if (command instanceof AssumeRoleCommand) throw awsError("AccessDenied");
      throw new Error("unexpected STS command");
    }) as never);

    const opening = openSession([AWSRegion.US_EAST_1], AwsConnectionMethod.AssumeRole);

    await expect(opening).rejects.toThrow(/refused to let Infisical assume the AWS connection's role \(AccessDenied\)/);
    await expect(opening).rejects.not.toThrow(/arn:/);
  });

  test("assumes the role once and reuses its session for the account lookup", async () => {
    const commands: string[] = [];
    vi.spyOn(STSClient.prototype, "send").mockImplementation((async (command: unknown) => {
      if (command instanceof AssumeRoleCommand) {
        commands.push("AssumeRole");
        return { Credentials: { AccessKeyId: "ASIA", SecretAccessKey: "s", SessionToken: "t" } };
      }
      if (command instanceof GetCallerIdentityCommand) {
        commands.push("GetCallerIdentity");
        return { Account: ACCOUNT };
      }
      throw new Error("unexpected STS command");
    }) as never);

    const session = await openSession([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1], AwsConnectionMethod.AssumeRole);
    session.createClient(AWSRegion.EU_WEST_1);
    session.createClient(AWSRegion.US_EAST_1);

    expect(commands).toEqual(["AssumeRole", "GetCallerIdentity"]);
  });

  test("builds ACM clients with adaptive retry and the instance's FIPS setting", async () => {
    vi.spyOn(STSClient.prototype, "send").mockResolvedValue({ Account: ACCOUNT } as never);
    vi.mocked(crypto.isFipsModeEnabled).mockReturnValue(true);

    const { client } = (await openSession([AWSRegion.US_EAST_1])).createClient(AWSRegion.US_EAST_1);

    const { retryMode } = client.config;
    expect(typeof retryMode === "function" ? await retryMode() : retryMode).toBe("adaptive");
    expect(await client.config.maxAttempts()).toBe(6);
    expect(await client.config.useFipsEndpoint()).toBe(true);
  });

  test("renews the session in the region whose STS issued it, not the first job region", async () => {
    const assumedIn: string[] = [];
    vi.spyOn(STSClient.prototype, "send").mockImplementation(async function send(this: STSClient, command: unknown) {
      const region = await this.config.region();
      if (command instanceof AssumeRoleCommand) {
        assumedIn.push(region);
        if (region === AWSRegion.US_EAST_1) throw awsError("InvalidClientTokenId");
        return { Credentials: { AccessKeyId: "ASIA", SecretAccessKey: "s", SessionToken: "t" } };
      }
      if (command instanceof GetCallerIdentityCommand) return { Account: ACCOUNT };
      throw new Error("unexpected STS command");
    } as never);

    const session = await openSession([AWSRegion.US_EAST_1, AWSRegion.US_GOV_WEST_1], AwsConnectionMethod.AssumeRole);
    await session.renew(0);

    expect(session.accountId).toBe(ACCOUNT);
    expect(assumedIn).toEqual([AWSRegion.US_EAST_1, AWSRegion.US_GOV_WEST_1, AWSRegion.US_GOV_WEST_1]);
  });

  test("bounds every AssumeRole, at lookup and renewal, with a request timeout", async () => {
    vi.spyOn(STSClient.prototype, "send").mockResolvedValue({
      Credentials: { AccessKeyId: "ASIA", SecretAccessKey: "s", SessionToken: "t" },
      Account: ACCOUNT
    } as never);
    const getConfig = vi.spyOn(AwsClient.prototype, "getConfig");

    const session = await openSession([AWSRegion.US_EAST_1], AwsConnectionMethod.AssumeRole);
    await session.renew(0);

    expect(getConfig).toHaveBeenCalledTimes(2);
    getConfig.mock.calls.forEach((call) =>
      expect(call[1]?.stsRequestHandler).toMatchObject({ requestTimeout: expect.any(Number) as number })
    );
  });

  test("says Infisical's own AWS credentials are missing on a self-hosted instance without them", async () => {
    vi.spyOn(STSClient.prototype, "send").mockRejectedValue(
      Object.assign(new Error("Could not load credentials"), { name: "CredentialsProviderError" }) as never
    );

    await expect(openSession([AWSRegion.US_EAST_1], AwsConnectionMethod.AssumeRole)).rejects.toThrow(
      /could not load its own AWS credentials/
    );
  });
});

describe("readAcmPair listing", () => {
  test("asks for every key type, every key-pair origin and only importable statuses, then for Amazon N2 certificates", async () => {
    await read({ primary: [{ arns: [] }] });

    expect(listRequests).toHaveLength(2);
    const [primary, n2] = listRequests;
    expect(primary.CertificateStatuses).toEqual(["ISSUED", "EXPIRED", "INACTIVE"]);
    expect(primary.Includes?.keyTypes).toEqual(
      expect.arrayContaining([
        "EC_prime256v1",
        "EC_secp384r1",
        "EC_secp521r1",
        "RSA_1024",
        "RSA_2048",
        "RSA_3072",
        "RSA_4096"
      ])
    );
    expect(primary.CertificateKeyPairOrigins).toEqual(
      expect.arrayContaining(["ACME", "AWS_MANAGED", "CUSTOMER_PROVIDED"])
    );
    expect(primary.RootHierarchyTypes).toBeUndefined();
    expect(n2.RootHierarchyTypes).toEqual(expect.arrayContaining(["N2_AMAZON_MANAGED", "N2_SFG2_AMAZON_MANAGED"]));
    expect(n2.CertificateStatuses).toEqual(primary.CertificateStatuses);
  });

  test("dedupes a certificate both listings return", async () => {
    const snapshot = await read({ primary: [{ arns: [certArn("a")] }], n2: [{ arns: [certArn("a"), certArn("n2")] }] });

    expect(snapshot.certificates.map(({ arn }) => arn)).toEqual([certArn("a"), certArn("n2")]);
    expect(snapshot.completeness).toEqual({ kind: "complete" });
  });

  test("reads every page", async () => {
    const snapshot = await read({
      primary: [
        { arns: [certArn("a")], NextToken: "t1" },
        { arns: [certArn("b")], NextToken: "t2" },
        { arns: [certArn("c")] }
      ]
    });

    expect(snapshot.certificates).toHaveLength(3);
    expect(snapshot.completeness.kind).toBe("complete");
  });

  test("stops on a repeated page token instead of looping, and marks the region partial", async () => {
    const snapshot = await read({ primary: [{ arns: [certArn("a")], NextToken: "same" }] });

    expect(snapshot.completeness.kind).toBe("partial");
    expect(acmCommands.filter((command) => command === "ListCertificates").length).toBeLessThan(5);
  });

  test("stops past 5,000 certificates, logs a warning and marks the region partial", async () => {
    const arns = Array.from({ length: MAX_ACM_CERTIFICATES_PER_PAIR + 1 }, (_, i) => certArn(`c${i}`));
    const snapshot = await read({ primary: [{ arns }] });

    expect(snapshot.certificates).toHaveLength(MAX_ACM_CERTIFICATES_PER_PAIR);
    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/more than 5,000/);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/stopped listing at 5000/));
  });

  test("keeps what it read but marks the region partial when the Amazon N2 listing fails", async () => {
    const snapshot = await read({
      primary: [{ arns: [certArn("a")] }],
      n2: awsError("InternalFailure", { $fault: "server" })
    });

    expect(snapshot.certificates).toHaveLength(1);
    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/Amazon N2/);
  });

  test("drops a certificate deleted between the listing and its description, and stays complete", async () => {
    const snapshot = await read({
      primary: [{ arns: [certArn("a"), certArn("gone")] }],
      describe: (arn) => (arn.endsWith("gone") ? awsError("ResourceNotFoundException") : { Status: "ISSUED" })
    });

    expect(snapshot.certificates.map(({ arn }) => arn)).toEqual([certArn("a")]);
    expect(snapshot.completeness.kind).toBe("complete");
  });

  test("skips a certificate from another account or region and marks the region partial", async () => {
    const snapshot = await read({
      primary: [
        { arns: [certArn("a"), certArn("b", { account: "999988887777" }), certArn("c", { region: "eu-west-1" })] }
      ]
    });

    expect(snapshot.certificates.map(({ arn }) => arn)).toEqual([certArn("a")]);
    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/2 certificates from another account or region/);
  });
});

describe("readAcmPair errors", () => {
  test("a region that is not enabled fails only that region, after a successful account lookup", async () => {
    const snapshot = await read({ primary: awsError("UnrecognizedClientException") });

    expect(snapshot.completeness).toEqual({ kind: "failed", reason: ACM_REGION_NOT_ENABLED });
    expect(ACM_REGION_NOT_ENABLED).toMatch(/not enabled for this account/);
  });

  test("AccessDenied on the listing fails the region, names the actions to grant, and never quotes AWS's text", async () => {
    const snapshot = await read({ primary: awsError("AccessDeniedException") });

    expect(snapshot.completeness.kind).toBe("failed");
    expect(reasonOf(snapshot)).toMatch(/acm:ListCertificates, acm:DescribeCertificate and acm:GetCertificate/);
    expect(JSON.stringify(snapshot.completeness)).not.toMatch(/arn:/);
  });

  test("AccessDenied on some descriptions imports the rest and marks the region partial", async () => {
    const snapshot = await read({
      primary: [{ arns: [certArn("a"), certArn("denied")] }],
      describe: (arn) => (arn.endsWith("denied") ? awsError("AccessDeniedException") : { Status: "ISSUED" })
    });

    expect(snapshot.certificates.map(({ arn }) => arn)).toEqual([certArn("a")]);
    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/1 certificate could not be read.*acm:DescribeCertificate/);
  });

  test("throttling that outlasts the SDK's retries fails the region with AWS-limited wording", async () => {
    const snapshot = await read({ primary: awsError("ThrottlingException") });

    expect(snapshot.completeness.kind).toBe("failed");
    expect(reasonOf(snapshot)).toMatch(/AWS limited requests/);
  });

  test("an unreachable region fails with unreachable wording", async () => {
    const snapshot = await read({ primary: Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }) });

    expect(snapshot.completeness.kind).toBe("failed");
    expect(reasonOf(snapshot)).toMatch(/unreachable/);
  });

  test("on a FIPS instance, a region without an ACM FIPS endpoint fails without calling AWS", async () => {
    vi.mocked(crypto.isFipsModeEnabled).mockReturnValue(true);

    const failedRegion = await read({ primary: [{ arns: [certArn("a")] }] }, AWSRegion.EU_WEST_1);
    const fipsRegion = await read({ primary: [{ arns: [certArn("a")] }] }, AWSRegion.US_EAST_1);

    expect(failedRegion.completeness).toEqual({ kind: "failed", reason: ACM_NO_FIPS_ENDPOINT });
    expect(fipsRegion.completeness.kind).toBe("complete");
  });

  test.each([AWSRegion.US_GOV_WEST_1, AWSRegion.US_GOV_EAST_1])(
    "on a FIPS instance, %s is read: GovCloud's ACM endpoint is its FIPS endpoint",
    async (region) => {
      vi.mocked(crypto.isFipsModeEnabled).mockReturnValue(true);

      const snapshot = await read({ primary: [{ arns: [certArn("a", { region })] }] }, region);

      expect(acmCommands).toContain("ListCertificates");
      expect(snapshot.completeness).toEqual({ kind: "complete" });
    }
  );

  test("renews an expired session once and carries on", async () => {
    let expired = false;
    const session = fakeSession();
    const snapshot = await read(
      {
        primary: [{ arns: [certArn("a")] }],
        describe: () => {
          if (!expired) {
            expired = true;
            return awsError("ExpiredTokenException");
          }
          return { Status: "ISSUED" };
        }
      },
      REGION,
      session
    );

    expect(session.renew).toHaveBeenCalledTimes(1);
    expect(snapshot.completeness.kind).toBe("complete");
    expect(snapshot.certificates).toHaveLength(1);
  });

  test("a second expiry after renewing marks the region partial", async () => {
    const session = fakeSession();
    const snapshot = await read(
      { primary: [{ arns: [certArn("a")] }], describe: () => awsError("ExpiredTokenException") },
      REGION,
      session
    );

    expect(session.renew).toHaveBeenCalledTimes(1);
    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/session expired/);
  });
});

describe("readAcmPair certificates", () => {
  test("a failed download leaves the certificate without a body, adds a note, and keeps the region complete", async () => {
    const snapshot = await read({
      primary: [{ arns: [certArn("a"), certArn("b")] }],
      get: (arn) => (arn.endsWith("b") ? awsError("AccessDeniedException") : { Certificate: "PEM" })
    });

    expect(snapshot.completeness.kind).toBe("complete");
    expect(snapshot.certificates.find(({ arn }) => arn.endsWith("b"))?.pem).toBeNull();
    expect(snapshot.notes).toEqual([
      expect.stringMatching(/1 certificate could not be downloaded.*acm:GetCertificate/)
    ]);
  });

  test("keeps expired and inactive certificates with ACM's status, and drops one revoked since the listing", async () => {
    const statuses: Record<string, string> = { e: "EXPIRED", i: "INACTIVE", r: "REVOKED" };
    const snapshot = await read({
      primary: [{ arns: [certArn("e"), certArn("i"), certArn("r")] }],
      describe: (arn) => ({ Status: statuses[arn.slice(-1)] })
    });

    expect(snapshot.certificates.map(({ status }) => status)).toEqual(["EXPIRED", "INACTIVE"]);
    expect(listRequests[0].CertificateStatuses).not.toContain("REVOKED");
  });

  test("carries InUseBy from each description", async () => {
    const alb = "arn:aws:elasticloadbalancing:us-east-1:111122223333:loadbalancer/app/web/1";
    const snapshot = await read({
      primary: [{ arns: [certArn("a")] }],
      describe: () => ({ Status: "ISSUED", InUseBy: [alb] })
    });

    expect(snapshot.certificates[0].inUseBy).toEqual([alb]);
  });
});
