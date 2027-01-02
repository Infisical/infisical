import { createServer } from "node:http";
import { AddressInfo } from "node:net";

import {
  ACMClient,
  CertificateStatus,
  DescribeCertificateCommand,
  GetCertificateCommand,
  ListCertificatesCommand,
  ListCertificatesCommandInput
} from "@aws-sdk/client-acm";
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";

import { ExternalSystemError } from "@app/domains/lib/errors";
import {
  AppConnectionProvider,
  AwsConnectionMethod,
  AWSRegion,
  TAwsConnection
} from "@app/domains/platform/app-connections/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { CrlReason } from "@app/services/certificate/certificate-types";

import {
  ACM_CREDENTIALS_REJECTED,
  ACM_JOB_HAS_NO_FIPS_REGION,
  ACM_JOB_REGIONS_NOT_ENABLED,
  ACM_NO_FIPS_ENDPOINT,
  ACM_REGION_NOT_ENABLED,
  ACM_SCAN_TIME_LIMIT_REACHED,
  MAX_ACM_CERTIFICATES_PER_PAIR,
  mapAcmError,
  MAX_ACM_LISTING_PAGES,
  openAcmAccountSession,
  readAcmPair,
  STS_ENDPOINT_UNRESOLVED,
  STS_UNEXPECTED_ERROR,
  STS_UNRESOLVED_IN_EVERY_REGION,
  TAcmAccountSession,
  TAcmPairSnapshot
} from "./pki-discovery-aws-acm-reader";

vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
// The reader paces itself to ACM's quotas; the tests skip the waits.
vi.mock("@app/lib/delay", () => ({ delay: vi.fn(async () => {}) }));

// Keeps every option as it ships and only makes the waits short enough to test.
vi.mock("@app/lib/aws/request-timeouts", async (importOriginal) => {
  const { AWS_BACKGROUND_REQUEST_TIMEOUTS } = await importOriginal<typeof import("@app/lib/aws/request-timeouts")>();
  return {
    AWS_BACKGROUND_REQUEST_TIMEOUTS: Object.fromEntries(
      Object.entries(AWS_BACKGROUND_REQUEST_TIMEOUTS).map(([name, value]) => [
        name,
        typeof value === "number" ? value / 300 : value
      ])
    )
  };
});

const ACCOUNT = "111122223333";
const REGION = AWSRegion.US_EAST_1;
const ROLE_ARN = "arn:aws:iam::111122223333:role/infisical-discovery";

const certArn = (id: string, { account = ACCOUNT, region = REGION as string } = {}) =>
  `arn:aws:acm:${region}:${account}:certificate/${id}`;

const awsError = (name: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(`${name}: User ${ROLE_ARN} is not authorized`), { name, $metadata: {}, ...extra });
// The SDK adds `$metadata` to a network error once its retries run out.
const networkError = (code: string) => Object.assign(new Error("socket"), { name: "Error", code, $metadata: {} });

type TFakeAcm = {
  primary: ({ arns: string[]; NextToken?: string } | Error)[] | Error;
  n2?: ({ arns: string[]; NextToken?: string } | Error)[] | Error;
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
      if (page instanceof Error) throw page;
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

const LATER = new Date("2999-01-01");

const fakeSession = (): TAcmAccountSession & Record<"renew" | "areCredentialsRejected", ReturnType<typeof vi.fn>> => {
  let generation = 0;
  return {
    connectionId: "connection-1",
    accountId: ACCOUNT,
    createClient: (region) => ({ client: new ACMClient({ region }), generation }),
    renew: vi.fn(async () => {
      generation += 1;
    }),
    areCredentialsRejected: vi.fn(async () => false)
  };
};

const reasonOf = ({ completeness }: TAcmPairSnapshot) => (completeness.kind === "complete" ? "" : completeness.reason);

const read = (fake: TFakeAcm, region: AWSRegion = REGION, session = fakeSession(), stopAt = LATER) => {
  stubAcm(fake);
  return readAcmPair(session, region, stopAt);
};

const connection = (method = AwsConnectionMethod.AccessKey, stsEndpoint?: string) =>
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
        : { roleArn: ROLE_ARN, stsEndpoint }
  }) as unknown as TAwsConnection;

const openSession = (regions: AWSRegion[], method = AwsConnectionMethod.AccessKey, stsEndpoint?: string) =>
  openAcmAccountSession({
    connection: connection(method, stsEndpoint),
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

    await expect(opening).rejects.toThrow(
      "AWS STS rejected the AWS connection's session when Infisical looked up its account (AccessDenied). Check the connection's credentials or role. The next scan reads the connection's regions again."
    );
    await expect(opening).rejects.not.toThrow(/arn:|GetCallerIdentity/);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("an STS endpoint set on the connection that does not resolve says to check it, without trying other regions", async () => {
    const send = vi.spyOn(STSClient.prototype, "send").mockRejectedValue(networkError("ENOTFOUND") as never);

    const opening = openSession(
      [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1],
      AwsConnectionMethod.AssumeRole,
      "https://sts.us-east-1.amazonaws.com"
    );

    await expect(opening).rejects.toThrow(STS_ENDPOINT_UNRESOLVED);
    await expect(opening).rejects.not.toThrow(/try again later/i);
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("without an STS endpoint on the connection, an unresolved STS host moves on to the next region", async () => {
    const send = vi
      .spyOn(STSClient.prototype, "send")
      .mockRejectedValueOnce(networkError("ENOTFOUND") as never)
      .mockResolvedValueOnce({ Account: ACCOUNT } as never);

    const session = await openSession([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]);

    expect(session.accountId).toBe(ACCOUNT);
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("says AWS STS could not be resolved, not to try later, when no job region's STS host resolves", async () => {
    vi.spyOn(STSClient.prototype, "send").mockRejectedValue(networkError("ENOTFOUND") as never);

    await expect(openSession([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1])).rejects.toThrow(
      STS_UNRESOLVED_IN_EVERY_REGION
    );
  });

  test.each([
    ["ExternalSystemError", new ExternalSystemError({ message: "AWS STS did not return the connection's account ID" })],
    ["TypeError", new TypeError("Cannot read properties of undefined")]
  ])("an error of Infisical's own (%s) reads as unexpected and never names the class", async (name, error) => {
    vi.spyOn(STSClient.prototype, "send").mockRejectedValue(error as never);

    const opening = openSession([AWSRegion.US_EAST_1]);

    await expect(opening).rejects.toThrow(STS_UNEXPECTED_ERROR);
    await expect(opening).rejects.not.toThrow(name);
    expect(logger.warn).toHaveBeenCalledWith(error, expect.stringContaining(name));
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

  describe("against an AWS endpoint that stops answering", () => {
    let stopServer = () => {};
    // Answers AssumeRole when told to, and every other request with silence, or with headers and a body that never ends.
    const startServer = async (bodyStalls: boolean, answersAssumeRole: boolean) => {
      const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          if (answersAssumeRole && Buffer.concat(chunks).toString().includes("Action=AssumeRole")) {
            response.end(
              "<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>ASIA</AccessKeyId><SecretAccessKey>s</SecretAccessKey><SessionToken>t</SessionToken></Credentials></AssumeRoleResult></AssumeRoleResponse>"
            );
          } else if (bodyStalls) {
            response.writeHead(200, { "content-length": "1000" });
            response.write("<");
          }
        });
      });
      const { promise, resolve } = Promise.withResolvers<void>();
      server.listen(0, "127.0.0.1", resolve);
      await promise;
      vi.stubEnv("AWS_ENDPOINT_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      stopServer = () => {
        server.closeAllConnections();
        server.close();
      };
    };

    beforeEach(() => {
      // The SDK prefers a developer's own profile over the keys below, and signs in to it with no timeout.
      vi.stubEnv("AWS_PROFILE", undefined);
      vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIA");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
      vi.stubEnv("AWS_MAX_ATTEMPTS", "1");
    });
    afterEach(() => {
      stopServer();
      vi.unstubAllEnvs();
    });

    const failures = [
      ["never answers", false],
      ["stalls inside the body", true]
    ] as const;

    test.each(failures)("AssumeRole ends when AWS %s", async (_failure, bodyStalls) => {
      await startServer(bodyStalls, false);

      await expect(openSession([REGION], AwsConnectionMethod.AssumeRole)).rejects.toThrow(
        /could not reach AWS STS in any of the job's regions \((TimeoutError|ETIMEDOUT)\)/
      );
    });

    test.each(failures)("GetCallerIdentity ends when AWS %s", async (_failure, bodyStalls) => {
      await startServer(bodyStalls, true);

      await expect(openSession([REGION], AwsConnectionMethod.AssumeRole)).rejects.toThrow(
        /could not reach AWS STS in any of the job's regions \((TimeoutError|ETIMEDOUT)\)/
      );
    });

    test.each(failures)(
      "an ACM call ends when AWS %s",
      async (_failure, bodyStalls) => {
        const lookup = vi.spyOn(STSClient.prototype, "send").mockResolvedValue({ Account: ACCOUNT } as never);
        const session = await openSession([REGION]);
        lookup.mockRestore();
        await startServer(bodyStalls, false);

        const snapshot = await readAcmPair(session, REGION, LATER);

        expect(snapshot.completeness.kind).toBe("failed");
        expect(reasonOf(snapshot)).toMatch(
          /could not reach AWS Certificate Manager in this region \((TimeoutError|ETIMEDOUT)\)/
        );
      },
      20_000
    );
  });

  test.each([
    ["AWS no longer accepts the key", awsError("InvalidClientTokenId"), true],
    ["STS is unavailable", awsError("ServiceUnavailable", { $fault: "server" }), false],
    ["the key still works", undefined, false]
  ])(
    "asks STS where the account was found whether the credentials are rejected: %s",
    async (_case, error, rejected) => {
      const regions: string[] = [];
      let opened = false;
      vi.spyOn(STSClient.prototype, "send").mockImplementation(async function send(this: STSClient) {
        const region = await this.config.region();
        if (!opened && region === AWSRegion.US_EAST_1) throw awsError("InvalidClientTokenId");
        if (opened) regions.push(region);
        if (opened && error) throw error;
        return { Account: ACCOUNT };
      } as never);
      const session = await openSession([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]);
      opened = true;

      expect(await session.areCredentialsRejected()).toBe(rejected);
      expect(regions).toEqual([AWSRegion.EU_WEST_1]);
    }
  );

  test("tries the next job region when STS throttles in the first", async () => {
    const send = vi
      .spyOn(STSClient.prototype, "send")
      .mockRejectedValueOnce(awsError("ThrottlingException") as never)
      .mockResolvedValueOnce({ Account: ACCOUNT } as never);

    const session = await openSession([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]);

    expect(session.accountId).toBe(ACCOUNT);
    expect(send).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["ThrottlingException", awsError("ThrottlingException")],
    ["ServiceUnavailable", awsError("ServiceUnavailable", { $fault: "server", $metadata: { httpStatusCode: 503 } })]
  ])(
    "says AWS STS is temporarily unavailable, not that the credentials are wrong, when every region answers %s",
    async (name, error) => {
      const send = vi.spyOn(STSClient.prototype, "send").mockRejectedValue(error as never);

      const opening = openSession([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]);

      await expect(opening).rejects.toThrow(
        `AWS STS is temporarily unavailable (${name}). The next scan reads the connection's regions again.`
      );
      await expect(opening).rejects.not.toThrow(/credentials|trust policy/);
      expect(send).toHaveBeenCalledTimes(2);
    }
  );

  test("says the job's regions are likely not enabled when STS refuses every region as disabled", async () => {
    vi.spyOn(STSClient.prototype, "send").mockRejectedValue(awsError("RegionDisabledException") as never);

    const opening = openSession([AWSRegion.AF_SOUTH_1, AWSRegion.AP_EAST_1]);

    await expect(opening).rejects.toThrow(ACM_JOB_REGIONS_NOT_ENABLED);
    await expect(opening).rejects.not.toThrow(/this region/);
    await expect(opening).rejects.not.toThrow(/sts:GetCallerIdentity/);
  });

  test("still blames the credentials when every region rejects the access key itself", async () => {
    vi.spyOn(STSClient.prototype, "send").mockRejectedValue(awsError("InvalidClientTokenId") as never);

    await expect(openSession([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1])).rejects.toThrow(
      /Check the connection's credentials/
    );
  });

  const unavailable = () => awsError("ServiceUnavailable", { $fault: "server", $metadata: { httpStatusCode: 503 } });

  test.each([
    [
      "a network error and a rejected key",
      [networkError("ECONNRESET"), awsError("InvalidClientTokenId")],
      "AWS STS rejected the AWS connection's session when Infisical looked up its account (InvalidClientTokenId). Check the connection's credentials or role. The next scan reads the connection's regions again."
    ],
    [
      "a throttle and a denial",
      [awsError("ThrottlingException"), awsError("AccessDenied")],
      "AWS STS rejected the AWS connection's session when Infisical looked up its account (AccessDenied). Check the connection's credentials or role. The next scan reads the connection's regions again."
    ],
    [
      "a network error and a timeout",
      [networkError("ECONNRESET"), awsError("TimeoutError")],
      "Infisical could not reach AWS STS in any of the job's regions (TimeoutError). The next scan reads the connection's regions again."
    ],
    [
      "a network error and a throttle",
      [networkError("ECONNRESET"), awsError("ThrottlingException")],
      "AWS STS is temporarily unavailable (ThrottlingException). The next scan reads the connection's regions again."
    ],
    [
      "a disabled region and a network error",
      [awsError("RegionDisabledException"), networkError("ECONNRESET")],
      "AWS STS is temporarily unavailable (ECONNRESET). The next scan reads the connection's regions again."
    ]
  ])("reports what the regions said when STS fails with %s", async (_, errors, message) => {
    vi.spyOn(STSClient.prototype, "send").mockImplementation(async function send(this: STSClient) {
      throw errors[(await this.config.region()) === AWSRegion.US_EAST_1 ? 0 : 1];
    } as never);

    await expect(openSession([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1])).rejects.toThrow(message);
  });

  const stsByRegion = (
    fail: (command: "AssumeRole" | "GetCallerIdentity", region: string, call: number) => Error | undefined
  ) => {
    const calls: string[] = [];
    vi.spyOn(STSClient.prototype, "send").mockImplementation(async function send(this: STSClient, command: unknown) {
      const region = await this.config.region();
      const name = command instanceof AssumeRoleCommand ? "AssumeRole" : "GetCallerIdentity";
      calls.push(`${name}@${region}`);
      const error = fail(name, region, calls.length);
      if (error) throw error;
      return name === "AssumeRole"
        ? { Credentials: { AccessKeyId: "ASIA", SecretAccessKey: "s", SessionToken: "t" } }
        : { Account: ACCOUNT };
    } as never);
    return calls;
  };

  test("renews first in the region whose account lookup answered", async () => {
    const calls = stsByRegion((command, region) =>
      region === AWSRegion.US_EAST_1 && command === "GetCallerIdentity" ? unavailable() : undefined
    );

    const session = await openSession([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1], AwsConnectionMethod.AssumeRole);
    calls.length = 0;
    await session.renew(0);

    expect(calls).toEqual([`AssumeRole@${AWSRegion.EU_WEST_1}`]);
  });

  test("renews in the job's other regions, in order, when STS is down where the lookup answered", async () => {
    const regions = [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1, AWSRegion.AP_SOUTHEAST_1];
    const calls = stsByRegion((command, region, call) =>
      command === "AssumeRole" && call > 2 && region !== AWSRegion.AP_SOUTHEAST_1 ? unavailable() : undefined
    );

    const session = await openSession(regions, AwsConnectionMethod.AssumeRole);
    await session.renew(0);
    const { generation } = session.createClient(REGION);

    expect(calls.slice(2)).toEqual(regions.map((region) => `AssumeRole@${region}`));
    expect(generation).toBe(1);
  });

  test("renews in the job's next region when STS's host does not resolve where the lookup answered", async () => {
    const regions = [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1];
    const calls = stsByRegion((command, region, call) =>
      command === "AssumeRole" && call > 2 && region === AWSRegion.US_EAST_1 ? networkError("ENOTFOUND") : undefined
    );

    const session = await openSession(regions, AwsConnectionMethod.AssumeRole);
    await session.renew(0);

    expect(calls.slice(2)).toEqual(regions.map((region) => `AssumeRole@${region}`));
    expect(session.createClient(REGION).generation).toBe(1);
  });

  test.each([
    ["a regional host", "https://sts.us-east-1.amazonaws.com", 1, STS_ENDPOINT_UNRESOLVED],
    ["the global host, which the client never calls", "https://sts.amazonaws.com", 2, STS_UNRESOLVED_IN_EVERY_REGION]
  ])(
    "a renewal whose STS host does not resolve tries the other regions only when the connection's STS endpoint is not a custom one (%s)",
    async (_, stsEndpoint, renewals, message) => {
      const calls = stsByRegion((command, _region, call) =>
        command === "AssumeRole" && call > 2 ? networkError("ENOTFOUND") : undefined
      );

      const session = await openSession(
        [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1],
        AwsConnectionMethod.AssumeRole,
        stsEndpoint
      );

      await expect(session.renew(0)).rejects.toThrow(message);
      expect(calls.slice(2)).toHaveLength(renewals);
    }
  );

  test("the global STS endpoint on the connection is not a custom one, so an unresolved STS host moves on to the next region", async () => {
    stsByRegion((_command, region) => (region === AWSRegion.US_EAST_1 ? networkError("ENOTFOUND") : undefined));

    const session = await openSession(
      [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1],
      AwsConnectionMethod.AssumeRole,
      "https://sts.amazonaws.com"
    );

    expect(session.accountId).toBe(ACCOUNT);
  });

  test("a refused renewal does not try the other regions", async () => {
    const calls = stsByRegion((command, _, call) =>
      command === "AssumeRole" && call > 2 ? awsError("AccessDenied") : undefined
    );

    const session = await openSession([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1], AwsConnectionMethod.AssumeRole);

    await expect(session.renew(0)).rejects.toThrow("AccessDenied");
    expect(calls.slice(2)).toEqual([`AssumeRole@${AWSRegion.US_EAST_1}`]);
  });

  test("on a FIPS instance, a job of GovCloud plus a non-FIPS region looks the account up only in GovCloud", async () => {
    vi.mocked(crypto.isFipsModeEnabled).mockReturnValue(true);
    const regions: string[] = [];
    vi.spyOn(STSClient.prototype, "send").mockImplementation(async function send(this: STSClient) {
      regions.push(await this.config.region());
      return { Account: ACCOUNT };
    } as never);

    await openSession([AWSRegion.EU_WEST_1, AWSRegion.US_GOV_WEST_1]);

    expect(regions).toEqual([AWSRegion.US_GOV_WEST_1]);
  });

  test("on a FIPS instance, a job with no ACM FIPS region fails with the FIPS reason without calling STS", async () => {
    vi.mocked(crypto.isFipsModeEnabled).mockReturnValue(true);
    const send = vi.spyOn(STSClient.prototype, "send").mockResolvedValue({ Account: ACCOUNT } as never);

    await expect(openSession([AWSRegion.EU_WEST_1, AWSRegion.AP_SOUTHEAST_1])).rejects.toThrow(
      ACM_JOB_HAS_NO_FIPS_REGION
    );
    expect(send).not.toHaveBeenCalled();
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
    expect(listRequests.map(({ MaxItems }) => MaxItems)).toEqual([1000, 1000]);
    expect(primary.CertificateStatuses).toEqual(["ISSUED", "EXPIRED", "INACTIVE", "REVOKED"]);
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

  test("stops after its page budget when ACM keeps sending new page tokens for certificates it already listed", async () => {
    const pages = Array.from({ length: MAX_ACM_LISTING_PAGES * 3 }, (_, i) => ({
      arns: [certArn("a")],
      NextToken: `t${i}`
    }));
    const snapshot = await read({ primary: pages });

    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toContain(
      `ListCertificates kept returning a next page after ${MAX_ACM_LISTING_PAGES} pages`
    );
    expect(reasonOf(snapshot)).toContain("removed nothing");
    expect(snapshot.certificates.map(({ arn }) => arn)).toEqual([certArn("a")]);
    expect(acmCommands.filter((command) => command === "ListCertificates")).toHaveLength(MAX_ACM_LISTING_PAGES);
  });

  test("stops past 20,000 certificates, logs a warning and marks the region partial", async () => {
    const arns = Array.from({ length: MAX_ACM_CERTIFICATES_PER_PAIR + 1 }, (_, i) => certArn(`c${i}`));
    const snapshot = await read({ primary: [{ arns }] });

    expect(snapshot.certificates).toHaveLength(MAX_ACM_CERTIFICATES_PER_PAIR);
    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/more than 20,000/);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/stopped listing at 20000/));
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

  test.each(["ValidationException", "InvalidArgsException"])(
    "a region that refuses the Amazon N2 filter with %s has no Amazon N2 certificates, so it is complete",
    async (name) => {
      const region = AWSRegion.US_GOV_WEST_1;
      const snapshot = await read({ primary: [{ arns: [certArn("a", { region })] }], n2: awsError(name) }, region);

      expect(snapshot.certificates).toHaveLength(1);
      expect(snapshot.completeness).toEqual({ kind: "complete" });
    }
  );

  test.each(["AccessDeniedException", "ThrottlingException"])(
    "an Amazon N2 listing refused with %s leaves the region partial",
    async (name) => {
      const region = AWSRegion.US_GOV_WEST_1;
      const snapshot = await read({ primary: [{ arns: [certArn("a", { region })] }], n2: awsError(name) }, region);

      expect(snapshot.completeness.kind).toBe("partial");
      expect(reasonOf(snapshot)).toMatch(/Amazon N2 certificates could not be listed, so Infisical removed nothing/);
    }
  );

  test("an Amazon N2 listing that breaks off after its first page leaves the region partial", async () => {
    const snapshot = await read({
      primary: [{ arns: [certArn("a")] }],
      n2: [{ arns: [certArn("n2")], NextToken: "t1" }, awsError("ValidationException")]
    });

    expect(snapshot.certificates).toHaveLength(2);
    expect(snapshot.completeness.kind).toBe("partial");
  });

  test("an input error on the main listing is never read as an empty region", async () => {
    const snapshot = await read({ primary: awsError("ValidationException") });

    expect(snapshot.completeness.kind).toBe("failed");
  });

  test("starts no region once the scan's time is up, and calls AWS for nothing", async () => {
    const snapshot = await read({ primary: [{ arns: [certArn("a")] }] }, REGION, fakeSession(), new Date(0));

    expect(snapshot.completeness).toEqual({ kind: "failed", reason: ACM_SCAN_TIME_LIMIT_REACHED });
    expect(acmCommands).toEqual([]);
  });

  test("stops describing once the scan's time is up, keeps what it read and removes nothing", async () => {
    const stopAt = new Date(LATER);
    const snapshot = await read(
      {
        primary: [{ arns: Array.from({ length: 30 }, (_, i) => certArn(`c${i}`)) }],
        describe: () => {
          stopAt.setTime(0);
          return { Status: "ISSUED" };
        }
      },
      REGION,
      fakeSession(),
      stopAt
    );

    expect(snapshot.completeness).toEqual({ kind: "partial", reason: ACM_SCAN_TIME_LIMIT_REACHED });
    expect(acmCommands.filter((command) => command === "DescribeCertificate").length).toBeLessThan(30);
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

  test.each(["UnrecognizedClientException", "InvalidClientTokenId"])(
    "a region that answers %s first is only called not enabled while STS still accepts the credentials",
    async (name) => {
      const session = fakeSession();
      session.areCredentialsRejected.mockResolvedValue(true);

      const snapshot = await read({ primary: awsError(name) }, REGION, session);

      expect(snapshot.completeness).toEqual({ kind: "failed", reason: ACM_CREDENTIALS_REJECTED });
      expect(ACM_CREDENTIALS_REJECTED).toMatch(/rejected the connection's credentials/);
    }
  );

  const many = Array.from({ length: 30 }, (_, i) => certArn(`c${i}`));
  test.each<[string, TFakeAcm]>([
    ["a later page", { primary: [{ arns: many, NextToken: "t1" }, awsError("UnrecognizedClientException")] }],
    ["the Amazon N2 listing", { primary: [{ arns: many }], n2: awsError("UnrecognizedClientException") }],
    ["a description", { primary: [{ arns: many }], describe: () => awsError("UnrecognizedClientException") }],
    ["a download", { primary: [{ arns: many }], get: () => awsError("InvalidClientTokenId") }]
  ])(
    "a key rejected on %s, after the region answered, ends the read as rejected credentials, not a region that is off",
    async (_step, fake) => {
      const snapshot = await read(fake);

      expect(snapshot.completeness).toEqual({ kind: "partial", reason: ACM_CREDENTIALS_REJECTED });
      expect(JSON.stringify(snapshot)).not.toContain("not enabled");
      expect(acmCommands.filter((command) => command !== "ListCertificates").length).toBeLessThan(15);
    }
  );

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

  test("a listing that fails after the first page keeps what it read and says nothing was removed", async () => {
    const snapshot = await read({
      primary: [{ arns: [certArn("a")], NextToken: "t1" }, awsError("ServiceUnavailable", { $fault: "server" })]
    });

    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/could not all be listed, so Infisical removed nothing/);
  });

  test("throttling that outlasts the SDK's retries fails the region with AWS-limited wording", async () => {
    const snapshot = await read({ primary: awsError("ThrottlingException") });

    expect(snapshot.completeness.kind).toBe("failed");
    expect(reasonOf(snapshot)).toMatch(/AWS limited requests/);
  });

  test("an unreachable region fails with unreachable wording", async () => {
    const snapshot = await read({ primary: networkError("ECONNRESET") });

    expect(snapshot.completeness).toEqual({
      kind: "failed",
      reason:
        "Infisical could not reach AWS Certificate Manager in this region (ECONNRESET). The next scan reads this region again."
    });
  });

  test("an ACM host that does not resolve is not reported as temporary", async () => {
    const snapshot = await read({ primary: networkError("ENOTFOUND") });

    expect(snapshot.completeness).toEqual({
      kind: "failed",
      reason:
        "Infisical could not resolve AWS Certificate Manager's endpoint in this region (ENOTFOUND). Ask your instance administrator to check that Infisical can resolve AWS hostnames."
    });
  });

  test("an error of Infisical's own reads as unexpected and never names the class", async () => {
    const snapshot = await read({ primary: new TypeError("Cannot read properties of undefined") });

    expect(snapshot.completeness).toEqual({
      kind: "failed",
      reason:
        "Infisical hit an unexpected error while calling acm:ListCertificates. The next scan reads this region again. Contact support if it keeps failing."
    });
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

  test("renews as many times as a large region outlasts its session", async () => {
    const session = fakeSession();
    let calls = 0;
    const arns = Array.from({ length: 40 }, (_, i) => certArn(`c${i}`));
    const snapshot = await read(
      {
        primary: [{ arns }],
        describe: () => {
          calls += 1;
          return calls % 10 === 0 ? awsError("ExpiredTokenException") : { Status: "ISSUED" };
        }
      },
      REGION,
      session
    );

    expect(session.renew.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(snapshot.completeness).toEqual({ kind: "complete" });
    expect(snapshot.certificates).toHaveLength(40);
  });

  test("a renewal that STS throttles says STS is temporarily unavailable", async () => {
    const session = fakeSession();
    session.renew.mockRejectedValue(awsError("ThrottlingException"));
    const snapshot = await read(
      { primary: [{ arns: [certArn("a")] }], describe: () => awsError("ExpiredTokenException") },
      REGION,
      session
    );

    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/AWS STS is temporarily unavailable \(ThrottlingException\)/);
  });

  test("a renewal whose STS host resolves in no job region gives that reason, not a temporary one", async () => {
    const session = fakeSession();
    session.renew.mockRejectedValue(new BadRequestError({ message: STS_UNRESOLVED_IN_EVERY_REGION }));
    const snapshot = await read(
      { primary: [{ arns: [certArn("a")] }], describe: () => awsError("ExpiredTokenException") },
      REGION,
      session
    );

    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toContain(`could not be renewed. ${STS_UNRESOLVED_IN_EVERY_REGION}`);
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

describe("readAcmPair early stop", () => {
  const arns = Array.from({ length: 30 }, (_, i) => certArn(`c${i}`));
  const outage = () => awsError("ServiceUnavailable", { $fault: "server" });
  const count = (command: string) => acmCommands.filter((sent) => sent === command).length;

  test("stops starting descriptions once ACM keeps failing, and removes nothing", async () => {
    const snapshot = await read({ primary: [{ arns }], describe: outage });

    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/kept failing.*ServiceUnavailable.*removed nothing/);
    expect(count("DescribeCertificate")).toBeLessThan(30);
  });

  test("stops starting downloads once GetCertificate keeps failing", async () => {
    const snapshot = await read({ primary: [{ arns }], get: outage });

    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/kept failing.*removed nothing/);
    expect(count("GetCertificate")).toBeLessThan(30);
  });

  test("a success between failures resets the count, so the read goes on", async () => {
    let calls = 0;
    const snapshot = await read({
      primary: [{ arns }],
      describe: () => {
        calls += 1;
        return calls === 10 || calls > 19 ? { Status: "ISSUED" } : outage();
      }
    });

    expect(reasonOf(snapshot)).not.toMatch(/kept failing/);
    expect(count("DescribeCertificate")).toBe(30);
  });

  test("a denial between outage failures does not reset the count, so the outage still stops the read", async () => {
    const many = Array.from({ length: 200 }, (_, i) => certArn(`m${i}`));
    let calls = 0;
    const snapshot = await read({
      primary: [{ arns: many }],
      describe: () => {
        calls += 1;
        return calls % 10 === 0 ? awsError("AccessDeniedException") : outage();
      }
    });

    expect(reasonOf(snapshot)).toMatch(/kept failing/);
    expect(count("DescribeCertificate")).toBeLessThan(50);
  });

  test("a certificate described by a call in flight when the stop fires keeps its row but gets no body", async () => {
    const slow = Promise.withResolvers<void>();
    stubAcm({ primary: [{ arns }], describe: outage });
    const send = vi.spyOn(ACMClient.prototype, "send");
    const answer = send.getMockImplementation()! as (command: unknown) => Promise<unknown>;
    send.mockImplementation((async (command: unknown) => {
      if (!(command instanceof DescribeCertificateCommand) || command.input.CertificateArn !== arns[0]) {
        return answer(command);
      }
      await slow.promise;
      return { Certificate: { CertificateArn: arns[0], Status: "ISSUED", InUseBy: [] } };
    }) as never);
    vi.mocked(logger.warn).mockImplementation((message: unknown) => {
      if (typeof message === "string" && message.includes("stopped reading")) slow.resolve();
    });

    const snapshot = await readAcmPair(fakeSession(), REGION, LATER);

    expect(snapshot.completeness.kind).toBe("partial");
    expect(snapshot.certificates).toHaveLength(1);
    expect(snapshot.certificates[0]).toMatchObject({ arn: arns[0], pem: null });
    expect(count("GetCertificate")).toBe(0);
  });

  test("an unresolvable ACM host on every description also stops the read, and says so without asking to try later", async () => {
    const snapshot = await read({ primary: [{ arns }], describe: () => networkError("ENOTFOUND") });

    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/could not resolve.*removed nothing/);
    expect(reasonOf(snapshot)).not.toMatch(/try again later/i);
    expect(count("DescribeCertificate")).toBeLessThan(30);
  });

  test("descriptions without a status on every certificate also stop the read, and remove nothing", async () => {
    const snapshot = await read({ primary: [{ arns }], describe: () => ({ Status: undefined }) });

    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/DescribeCertificate returned no status.*stopped reading.*removed nothing/);
    expect(count("DescribeCertificate")).toBeLessThan(30);
  });

  test("downloads without a body on every certificate also stop the read", async () => {
    const snapshot = await read({ primary: [{ arns }], get: () => ({}) });

    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/returned no certificate body.*stopped reading.*removed nothing/);
    expect(count("GetCertificate")).toBeLessThan(30);
  });

  test.each([
    ["returns no body for them", () => ({})],
    ["refuses them for their state", () => awsError("RequestInProgressException")]
  ])("revoked certificates never stop the read or count as failed downloads when ACM %s", async (_case, get) => {
    const snapshot = await read({ primary: [{ arns }], describe: () => ({ Status: "REVOKED" }), get });

    expect(snapshot.completeness).toEqual({ kind: "complete" });
    expect(snapshot.certificates).toHaveLength(30);
    expect(snapshot.certificates.every(({ pem, revocation }) => pem === null && revocation?.bodyWithheld)).toBe(true);
    expect(snapshot.notes).toEqual([]);
  });

  test.each([
    ["AccessDeniedException", /is not allowed to call acm:GetCertificate/],
    ["ThrottlingException", /AWS limited requests/]
  ])("a revoked certificate whose download fails with %s keeps that message", async (name, message) => {
    const snapshot = await read({
      primary: [{ arns: [certArn("a")] }],
      describe: () => ({ Status: "REVOKED" }),
      get: () => awsError(name)
    });

    expect(snapshot.notes).toEqual([expect.stringMatching(message)]);
    expect(snapshot.certificates[0].revocation?.bodyWithheld).toBe(false);
  });

  test("AccessDenied on every description is not an outage and never stops the read", async () => {
    const snapshot = await read({ primary: [{ arns }], describe: () => awsError("AccessDeniedException") });

    expect(reasonOf(snapshot)).not.toMatch(/kept failing/);
    expect(count("DescribeCertificate")).toBe(30);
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
      expect.stringMatching(/^1 certificate could not be downloaded, so it was not imported\. .*acm:GetCertificate/)
    ]);
  });

  test("a note for several failed downloads speaks of them in the plural", async () => {
    const snapshot = await read({
      primary: [{ arns: [certArn("a"), certArn("b")] }],
      get: () => awsError("AccessDeniedException")
    });

    expect(snapshot.notes).toEqual([
      expect.stringMatching(/^2 certificates could not be downloaded, so they were not imported\. /)
    ]);
  });

  test("keeps expired, inactive and revoked certificates, and drops one that is not issued", async () => {
    const statuses: Record<string, string> = { e: "EXPIRED", i: "INACTIVE", r: "REVOKED", p: "PENDING_VALIDATION" };
    const snapshot = await read({
      primary: [{ arns: [certArn("e"), certArn("i"), certArn("r"), certArn("p")] }],
      describe: (arn) => ({ Status: statuses[arn.slice(-1)] })
    });

    expect(snapshot.certificates.map(({ arn, revocation }) => ({ arn, revoked: revocation !== null }))).toEqual([
      { arn: certArn("e"), revoked: false },
      { arn: certArn("i"), revoked: false },
      { arn: certArn("r"), revoked: true }
    ]);
    expect(snapshot.completeness).toEqual({ kind: "complete" });
  });

  test("carries the date AWS gives for a revoked certificate", async () => {
    const revokedAt = new Date("2026-12-01T10:00:00Z");
    const snapshot = await read({
      primary: [{ arns: [certArn("a"), certArn("bare")] }],
      describe: (arn) =>
        arn.endsWith("bare")
          ? { Status: "REVOKED" }
          : { Status: "REVOKED", RevokedAt: revokedAt, RevocationReason: "KEY_COMPROMISE" }
    });

    expect(snapshot.certificates.map(({ revocation }) => revocation)).toEqual([
      { revokedAt, reason: CrlReason.KEY_COMPROMISE, bodyWithheld: false },
      { revokedAt: null, reason: CrlReason.UNSPECIFIED, bodyWithheld: false }
    ]);
  });

  test.each(["ISSUED", "REVOKED"])(
    "carries the identity of an entry that is %s, downloaded or not, only when AWS gives all of it",
    async (Status) => {
      const [NotBefore, NotAfter] = [new Date("2026-01-01T00:00:00Z"), new Date("2027-01-01T00:00:00Z")];
      const whole = { Status, Serial: "0a:1b:2c", NotBefore, NotAfter };
      const described: Record<string, Record<string, unknown>> = {
        [certArn("a")]: whole,
        [certArn("denied")]: whole,
        [certArn("no-serial")]: { ...whole, Serial: undefined },
        [certArn("no-start")]: { ...whole, NotBefore: undefined },
        [certArn("no-end")]: { ...whole, NotAfter: undefined }
      };
      const snapshot = await read({
        primary: [{ arns: Object.keys(described) }],
        describe: (arn) => described[arn],
        get: (arn) =>
          arn.endsWith("denied") ? awsError("AccessDeniedException") : { Certificate: "PEM", CertificateChain: "" }
      });

      const identity = { serialNumber: "0a:1b:2c", notBefore: NotBefore, notAfter: NotAfter };
      expect(snapshot.certificates.map((certificate) => certificate.identity)).toEqual([
        identity,
        identity,
        null,
        null,
        null
      ]);
    }
  );

  test.each([
    ...Object.values(CrlReason).map((reason): [string | undefined, CrlReason] => [reason, reason]),
    ["SUPERCEDED", CrlReason.SUPERSEDED],
    ["REMOVE_FROM_CRL", CrlReason.UNSPECIFIED],
    ["SOMETHING_NEW", CrlReason.UNSPECIFIED],
    [undefined, CrlReason.UNSPECIFIED]
  ])("reads AWS's revocation reason %s as %s", async (awsReason, reason) => {
    const snapshot = await read({
      primary: [{ arns: [certArn("a")] }],
      describe: () => ({ Status: "REVOKED", RevocationReason: awsReason })
    });

    expect(snapshot.certificates[0].revocation?.reason).toBe(reason);
  });

  test("a description without a status keeps the certificate's rows: the region is partial, not complete", async () => {
    const snapshot = await read({
      primary: [{ arns: [certArn("a"), certArn("blank")] }],
      describe: (arn) => (arn.endsWith("blank") ? { Status: undefined } : { Status: "ISSUED" })
    });

    expect(snapshot.completeness.kind).toBe("partial");
    expect(reasonOf(snapshot)).toMatch(/1 certificate could not be read.*no status/);
    expect(snapshot.certificates.map(({ arn }) => arn)).toEqual([certArn("a")]);
  });

  test("carries InUseBy and the domain name from each description", async () => {
    const alb = "arn:aws:elasticloadbalancing:us-east-1:111122223333:loadbalancer/app/web/1";
    const snapshot = await read({
      primary: [{ arns: [certArn("a")] }],
      describe: () => ({ Status: "ISSUED", InUseBy: [alb], DomainName: "api.acme.com" })
    });

    expect(snapshot.certificates[0]).toMatchObject({ inUseBy: [alb], domainName: "api.acme.com" });
  });
});

// A scan that skips a region can still complete, and the next scan reads the region again by itself, so no note may ask the
// user to try again.
describe("notes on a skipped region or connection", () => {
  const regionNotes = [
    awsError("ExpiredTokenException"),
    awsError("ThrottlingException"),
    networkError("ECONNRESET"),
    new TypeError("x is undefined"),
    awsError("InternalFailure", { $fault: "server" })
  ].map((error) => mapAcmError(error, "acm:ListCertificates", REGION));

  test.each(regionNotes)("say the next scan reads the region again: %s", (note) => {
    expect(note).not.toMatch(/try again/i);
    expect(note).toContain("The next scan reads this region again.");
  });

  test.each([STS_ENDPOINT_UNRESOLVED, STS_UNRESOLVED_IN_EVERY_REGION, STS_UNEXPECTED_ERROR])(
    "say the next scan reads the connection's regions again: %s",
    (note) => {
      expect(note).not.toMatch(/try again/i);
      expect(note).toContain("The next scan reads the connection's regions again.");
    }
  );
});
