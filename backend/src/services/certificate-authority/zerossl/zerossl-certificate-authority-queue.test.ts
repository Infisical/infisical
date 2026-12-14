import { logger } from "@app/lib/logger";
import { QueueName } from "@app/queue";

import { AcmeDnsProvider } from "../acme/acme-certificate-authority-enums";
import { ZEROSSL_DCV_CLEANUP_MAX_ATTEMPTS } from "./zerossl-certificate-authority-enums";
import { zeroSslCertificateAuthorityQueueServiceFactory } from "./zerossl-certificate-authority-queue";
import { TZeroSslDcvRecord } from "./zerossl-certificate-authority-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ isSecondaryInstance: false }) }));

const firstRecord: TZeroSslDcvRecord = {
  provider: AcmeDnsProvider.Cloudflare,
  appConnectionId: "66666666-6666-4666-8666-666666666666",
  hostedZoneId: "cf-zone-root",
  zoneName: "example.com",
  fqdn: "_abc.example.com",
  target: "abc.comodoca.com"
};
const secondRecord: TZeroSslDcvRecord = { ...firstRecord, fqdn: "_xyz.example.com", target: "xyz.comodoca.com" };

type TCleanupJob = {
  data: { records: TZeroSslDcvRecord[] };
  attemptsMade: number;
  opts: { attempts?: number };
  updateData: ReturnType<typeof vi.fn>;
};

const setup = () => {
  const retryDcvCleanup = vi.fn<(records: TZeroSslDcvRecord[]) => Promise<TZeroSslDcvRecord[]>>();
  let handler: ((job: TCleanupJob) => Promise<void>) | undefined;
  const start = vi.fn((name: QueueName, jobFn: (job: TCleanupJob) => Promise<void>) => {
    if (name === QueueName.ZeroSslDcvCleanup) handler = jobFn;
  });

  const queue = zeroSslCertificateAuthorityQueueServiceFactory({
    cronJob: { register: vi.fn() },
    queueService: { start },
    zerosslFns: { retryDcvCleanup }
  } as unknown as Parameters<typeof zeroSslCertificateAuthorityQueueServiceFactory>[0]);
  queue.init();

  const buildJob = (attemptsMade: number): TCleanupJob => ({
    data: { records: [firstRecord, secondRecord] },
    attemptsMade,
    opts: { attempts: ZEROSSL_DCV_CLEANUP_MAX_ATTEMPTS },
    updateData: vi.fn().mockResolvedValue(undefined)
  });

  return { retryDcvCleanup, getHandler: () => handler!, buildJob };
};

describe("ZeroSSL DNS CNAME cleanup worker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("stores the records still failing on the job and throws so BullMQ retries", async () => {
    const { retryDcvCleanup, getHandler, buildJob } = setup();
    retryDcvCleanup.mockResolvedValueOnce([secondRecord]);
    const job = buildJob(0);

    await expect(getHandler()(job)).rejects.toThrow(/ZeroSSL DNS CNAME/);

    expect(retryDcvCleanup).toHaveBeenCalledWith([firstRecord, secondRecord]);
    expect(job.updateData).toHaveBeenCalledWith({ records: [secondRecord] });
    expect(logger.error).not.toHaveBeenCalled();
  });

  test("resolves without updating the job when every record is deleted", async () => {
    const { retryDcvCleanup, getHandler, buildJob } = setup();
    retryDcvCleanup.mockResolvedValueOnce([]);
    const job = buildJob(0);

    await expect(getHandler()(job)).resolves.toBeUndefined();

    expect(job.updateData).not.toHaveBeenCalled();
  });

  test("logs every remaining record for manual deletion on the final attempt", async () => {
    const { retryDcvCleanup, getHandler, buildJob } = setup();
    retryDcvCleanup.mockResolvedValueOnce([firstRecord, secondRecord]);
    const job = buildJob(ZEROSSL_DCV_CLEANUP_MAX_ATTEMPTS - 1);

    await expect(getHandler()(job)).rejects.toThrow();

    expect(logger.error).toHaveBeenCalledTimes(1);
    const message = vi.mocked(logger.error).mock.calls[0][0] as unknown as string;
    expect(message).toContain("[fqdn=_abc.example.com] [zoneId=cf-zone-root] [provider=cloudflare]");
    expect(message).toContain("[fqdn=_xyz.example.com]");
    expect(message).toContain("deleted manually");
  });
});
