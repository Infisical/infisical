import { Knex } from "knex";
import { v4 as uuidv4, v7 as uuidv7, version as uuidVersion } from "uuid";

import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TCronJobFactory } from "@app/lib/cron/cron-job";
import { delay } from "@app/lib/delay";
import { logger } from "@app/lib/logger";

import { certificateRequestDALFactory } from "./certificate-request-dal";
import {
  certificateRequestPartitionDALFactory,
  PartitionCreateResult,
  PartitionDropResult
} from "./certificate-request-partition-dal";
import { certificateRequestPartitionQueueFactory } from "./certificate-request-partition-queue";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ isSecondaryInstance: false })
}));

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

vi.mock("@app/lib/delay", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/delay")>()),
  delay: vi.fn(async () => undefined)
}));

const MONTH_START = (offset: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
};

const insertCertificate = async (db: Knex, projectId: string) => {
  const [row] = (await db(TableName.Certificate)
    .insert({
      status: "active",
      serialNumber: uuidv4(),
      friendlyName: "test",
      commonName: "test.example.com",
      notBefore: new Date(),
      notAfter: new Date(Date.now() + 86400000),
      projectId
    })
    .returning(["id", "updatedAt"])) as { id: string; updatedAt: Date }[];
  return row;
};

const countRequestRelationLocks = async (tx: Knex) => {
  const { rows } = await tx.raw<{ rows: { count: string }[] }>(
    `SELECT count(*) AS count FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
    WHERE l.pid = pg_backend_pid() AND c.relname LIKE 'certificate_requests%'`
  );
  return Number(rows[0].count);
};

describe("certificate request lookups on Postgres", () => {
  const h = setupIntegration();
  const requestDAL = () => certificateRequestDALFactory(h.db);

  test("a created request gets a v7 id from its createdAt, and findById opens only its partition", async () => {
    const { project } = await h.newTenant();
    const created = await requestDAL().create({ status: "pending", projectId: project.id });

    expect(uuidVersion(created.id)).toBe(7);
    expect(parseInt(created.id.replaceAll("-", "").slice(0, 12), 16)).toBe(created.createdAt.getTime());

    await h.db.transaction(async (tx) => {
      expect((await requestDAL().findById(created.id, tx)).id).toBe(created.id);
      expect(await countRequestRelationLocks(tx)).toBeLessThan(20);
    });
  });

  test("a request with a v4 id is still found by id", async () => {
    const { project } = await h.newTenant();
    const id = uuidv4();
    await h.db(TableName.CertificateRequests as string).insert({ id, status: "pending", projectId: project.id });

    expect((await requestDAL().findById(id)).id).toBe(id);
  });

  test("the database refuses a v7 id that does not match createdAt", async () => {
    const { project } = await h.newTenant();
    const createdAt = new Date();

    await expect(
      h.db(TableName.CertificateRequests as string).insert({
        id: uuidv7({ msecs: createdAt.getTime() }),
        createdAt: new Date(createdAt.getTime() + 5000),
        status: "pending",
        projectId: project.id
      })
    ).rejects.toThrow(/certificate_requests_v7_id_matches_created_at/);
  });

  test("a certificate's originating request is its earliest, however long before the certificate it was created", async () => {
    const { project } = await h.newTenant();
    const certificate = await insertCertificate(h.db, project.id);
    await requestDAL().create({
      status: "issued",
      projectId: project.id,
      certificateId: certificate.id,
      enrollmentType: "scep",
      createdAt: new Date(Date.now() - 120 * 24 * 3600000)
    });
    await requestDAL().create({
      status: "issued",
      projectId: project.id,
      certificateId: certificate.id,
      enrollmentType: "api"
    });

    expect(await requestDAL().findRequesterOfCertificate(certificate.id)).toMatchObject({ enrollmentType: "scep" });
  });
});

describe("certificate request partition maintenance on Postgres", () => {
  const h = setupIntegration({ freshDatabase: true });

  const runMaintenance = (certificateRequestPartitionDAL = certificateRequestPartitionDALFactory(h.db)) => {
    let handler: (() => Promise<void>) | undefined;
    certificateRequestPartitionQueueFactory({
      certificateRequestPartitionDAL,
      cronJob: {
        register: (job: { handler: () => Promise<void> }) => {
          handler = job.handler;
        }
      } as unknown as TCronJobFactory
    }).init();
    return (handler as () => Promise<void>)();
  };

  const rangePartitions = async () =>
    (await certificateRequestPartitionDALFactory(h.db).listPartitions()).filter(({ isDefault }) => !isDefault);

  const removeMonthPartition = async (offset: number) => {
    const partition = (await rangePartitions()).find(({ from }) => from?.getTime() === MONTH_START(offset).getTime());
    const name = `${partition?.schema}.${partition?.table}`;
    await h.db.raw(`ALTER TABLE ?? DETACH PARTITION ??`, [TableName.CertificateRequests, name]);
    await h.db.raw(`DROP TABLE ??`, [name]);
  };

  test("drops the empty far-future partitions 50 a run, keeps occupied ones and the current month and 3 after it", async () => {
    const horizon = MONTH_START(4);
    const { project } = await h.newTenant();
    await removeMonthPartition(3);
    const occupiedRequestId = uuidv4();
    await h.db(TableName.CertificateRequests as string).insert({
      id: occupiedRequestId,
      createdAt: new Date(MONTH_START(10).getTime() + 1000),
      status: "pending",
      projectId: project.id
    });
    const emptyPartitionName = (await rangePartitions()).find(
      ({ from }) => from?.getTime() === MONTH_START(11).getTime()
    )?.table;
    const farFuture = (await rangePartitions()).filter(({ from }) => from && from >= horizon).length;
    expect(farFuture).toBeGreaterThan(50);

    await runMaintenance();
    expect((await rangePartitions()).filter(({ from }) => from && from >= horizon)).toHaveLength(farFuture - 50);

    for (let run = 0; run < Math.ceil(farFuture / 50); run += 1) {
      // eslint-disable-next-line no-await-in-loop
      await runMaintenance();
    }
    const partitions = await certificateRequestPartitionDALFactory(h.db).listPartitions();
    expect(partitions.filter(({ from }) => from && from >= horizon).map(({ from }) => from?.getTime())).toEqual([
      MONTH_START(10).getTime()
    ]);
    expect(
      await h
        .db(TableName.CertificateRequests as string)
        .where({ id: occupiedRequestId })
        .first()
    ).toBeDefined();
    const { rows } = await h.db.raw<{ rows: { oid: string | null }[] }>(`SELECT to_regclass(?) AS oid`, [
      emptyPartitionName ?? ""
    ]);
    expect(rows[0].oid).toBeNull();
    expect(partitions.some(({ isDefault }) => isDefault)).toBe(true);
    expect(partitions.some(({ isAnalyticsViewSource }) => isAnalyticsViewSource)).toBe(true);
    const uncoveredMonths = [0, 1, 2, 3]
      .map(MONTH_START)
      .filter((month) => !partitions.some(({ from, to }) => to && (!from || from <= month) && to > month));
    expect(uncoveredMonths).toEqual([]);
  });

  test("drops far-future partitions even when creating a month fails, then reports the failure", async () => {
    const farFutureName = `${TableName.CertificateRequests}_create_failure_test`;
    const partitionDAL = certificateRequestPartitionDALFactory(h.db);

    try {
      await removeMonthPartition(2);
      await h.db.raw(
        `CREATE TABLE ?? PARTITION OF ?? FOR VALUES FROM ('${MONTH_START(300).toISOString()}') TO ('${MONTH_START(301).toISOString()}')`,
        [farFutureName, TableName.CertificateRequests]
      );

      const failingDrop = vi.fn(() => Promise.reject(new Error("drop failed")));
      await expect(
        runMaintenance({
          ...partitionDAL,
          createPartition: () => Promise.reject(new Error("create failed")),
          dropPartitionIfEmpty: failingDrop
        })
      ).rejects.toThrow("create failed");
      expect(failingDrop).toHaveBeenCalledWith({ schema: "public", table: farFutureName });
      await expect(
        runMaintenance({
          ...partitionDAL,
          createPartition: () => Promise.reject(new Error("create failed"))
        })
      ).rejects.toThrow("create failed");
      const { rows } = await h.db.raw<{ rows: { oid: string | null }[] }>(`SELECT to_regclass(?) AS oid`, [
        farFutureName
      ]);
      expect(rows[0].oid).toBeNull();
    } finally {
      await runMaintenance();
    }
  });

  test("defers an empty partition while a table its drop must lock is in use, then drops it once free", async () => {
    const partition = { schema: "public", table: `${TableName.CertificateRequests}_busy_reference_test` };
    const partitionDAL = certificateRequestPartitionDALFactory(h.db);
    await h.db.raw(
      `CREATE TABLE ?? PARTITION OF ?? FOR VALUES FROM ('${MONTH_START(302).toISOString()}') TO ('${MONTH_START(303).toISOString()}')`,
      [partition.table, TableName.CertificateRequests]
    );

    const projectReader = await h.db.transaction();
    try {
      await projectReader(TableName.Project).first("id");
      expect(await partitionDAL.dropPartitionIfEmpty(partition)).toBe(PartitionDropResult.Busy);
      await expect(runMaintenance()).rejects.toThrow("partition changes because tables they lock were in use");
    } finally {
      await projectReader.rollback();
    }
    expect((await rangePartitions()).some(({ table }) => table === partition.table)).toBe(true);

    const monthPartition = (await rangePartitions()).find(({ from }) => from?.getTime() === MONTH_START(1).getTime());
    const monthReader = await h.db.transaction();
    try {
      await monthReader.raw(`SELECT 1 FROM ??`, [`${monthPartition?.schema}.${monthPartition?.table}`]);
      expect(await partitionDAL.dropPartitionIfEmpty(partition)).toBe(PartitionDropResult.Dropped);
    } finally {
      await monthReader.rollback();
    }
    expect((await rangePartitions()).some(({ table }) => table === partition.table)).toBe(false);
  });

  test("keeps dropping other empty partitions while one of them is in use, succeeds while some drop, and fails once none can", async () => {
    const [busyPartition, freePartition] = [311, 310].map((offset) => ({
      offset,
      table: `${TableName.CertificateRequests}_busy_candidate_${offset}`
    }));
    for (const { offset, table } of [busyPartition, freePartition]) {
      // eslint-disable-next-line no-await-in-loop
      await h.db.raw(
        `CREATE TABLE ?? PARTITION OF ?? FOR VALUES FROM ('${MONTH_START(offset).toISOString()}') TO ('${MONTH_START(offset + 1).toISOString()}')`,
        [table, TableName.CertificateRequests]
      );
    }

    const partitionDAL = certificateRequestPartitionDALFactory(h.db);
    const testTables = [busyPartition.table, freePartition.table];
    const runOnTestPartitions = () =>
      runMaintenance({
        ...partitionDAL,
        listPartitions: async () =>
          (await partitionDAL.listPartitions()).filter(
            ({ from, table }) => !from || from < MONTH_START(4) || testTables.includes(table)
          )
      });

    const partitionReader = await h.db.transaction();
    try {
      await partitionReader.raw(`SELECT 1 FROM ??`, [busyPartition.table]);
      vi.mocked(logger.warn).mockClear();
      await expect(runOnTestPartitions()).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      vi.mocked(logger.warn).mockClear();
      await expect(runOnTestPartitions()).rejects.toThrow("partition changes because tables they lock were in use");
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await partitionReader.rollback();
    }
    const tables = (await rangePartitions()).map(({ table }) => table);
    expect(tables).toContain(busyPartition.table);
    expect(tables).not.toContain(freePartition.table);

    await runOnTestPartitions();
    expect((await rangePartitions()).map(({ table }) => table)).not.toContain(busyPartition.table);
  });

  test("fails the run when a missing month stays busy, even after dropping other partitions", async () => {
    const table = `${TableName.CertificateRequests}_create_busy_test`;
    const partitionDAL = certificateRequestPartitionDALFactory(h.db);
    try {
      await removeMonthPartition(2);
      await h.db.raw(
        `CREATE TABLE ?? PARTITION OF ?? FOR VALUES FROM ('${MONTH_START(320).toISOString()}') TO ('${MONTH_START(321).toISOString()}')`,
        [table, TableName.CertificateRequests]
      );

      await expect(
        runMaintenance({ ...partitionDAL, createPartition: () => Promise.resolve(PartitionCreateResult.Busy) })
      ).rejects.toThrow("partition changes because tables they lock were in use");
      expect((await rangePartitions()).map(({ table: name }) => name)).not.toContain(table);
    } finally {
      await runMaintenance();
    }
    expect((await rangePartitions()).map(({ from }) => from?.getTime())).toContain(MONTH_START(2).getTime());
  });

  test("leaves a missing month for the next run while a table the create must lock is being written", async () => {
    await removeMonthPartition(2);
    const projectWriter = await h.db.transaction();
    try {
      await projectWriter.raw(`LOCK TABLE ?? IN ROW EXCLUSIVE MODE`, [TableName.Project]);
      await expect(runMaintenance()).rejects.toThrow("partition changes because tables they lock were in use");
      expect((await rangePartitions()).map(({ from }) => from?.getTime())).not.toContain(MONTH_START(2).getTime());
    } finally {
      await projectWriter.rollback();
    }
    const metadataWriter = await h.db.transaction();
    try {
      await metadataWriter.raw(`LOCK TABLE ?? IN ROW EXCLUSIVE MODE`, [TableName.ResourceMetadata]);
      await expect(runMaintenance()).rejects.toThrow("partition changes because tables they lock were in use");
      expect((await rangePartitions()).map(({ from }) => from?.getTime())).not.toContain(MONTH_START(2).getTime());
    } finally {
      await metadataWriter.rollback();
    }

    await runMaintenance();
    expect((await rangePartitions()).map(({ from }) => from?.getTime())).toContain(MONTH_START(2).getTime());
  });

  test("creates a missing month in the same run once a table it must lock is freed between lock attempts", async () => {
    await removeMonthPartition(2);
    const projectWriter = await h.db.transaction();
    await projectWriter.raw(`LOCK TABLE ?? IN ROW EXCLUSIVE MODE`, [TableName.Project]);
    vi.mocked(delay).mockClear();
    vi.mocked(delay).mockImplementationOnce(async () => {
      await projectWriter.rollback();
    });

    try {
      await runMaintenance();
    } finally {
      if (!projectWriter.isCompleted()) await projectWriter.rollback();
    }

    expect(vi.mocked(delay)).toHaveBeenCalledTimes(1);
    expect((await rangePartitions()).map(({ from }) => from?.getTime())).toContain(MONTH_START(2).getTime());
  });

  test("skips a month whose requests already sit in the default partition and retries it on the next run", async () => {
    const { project } = await h.newTenant();
    await removeMonthPartition(2);
    await removeMonthPartition(3);
    const blockingRequestId = uuidv4();
    await h.db(TableName.CertificateRequests as string).insert({
      id: blockingRequestId,
      createdAt: new Date(MONTH_START(2).getTime() + 1000),
      status: "pending",
      projectId: project.id
    });
    vi.mocked(logger.error).mockClear();

    await runMaintenance();

    const starts = (await rangePartitions()).map(({ from }) => from?.getTime());
    expect(starts).not.toContain(MONTH_START(2).getTime());
    expect(starts).toContain(MONTH_START(3).getTime());
    expect(logger.error).toHaveBeenCalled();

    await h
      .db(TableName.CertificateRequests as string)
      .where({ id: blockingRequestId })
      .delete();
    await runMaintenance();

    expect((await rangePartitions()).map(({ from }) => from?.getTime())).toContain(MONTH_START(2).getTime());
  });

  test.each(["LOCK TABLE ONLY", "LOCK TABLE"])(
    "fails the run when it cannot take a lock held through %s, so the cron retries it",
    async (lockStatement) => {
      await removeMonthPartition(3);
      const lockHolder = await h.db.transaction();
      await lockHolder.raw(`${lockStatement} ?? IN ACCESS EXCLUSIVE MODE`, [TableName.CertificateRequests]);

      try {
        await expect(runMaintenance()).rejects.toThrow();
      } finally {
        await lockHolder.rollback();
      }

      await runMaintenance();
      expect((await rangePartitions()).map(({ from }) => from?.getTime())).toContain(MONTH_START(3).getTime());
    }
  );
});
