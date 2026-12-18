import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { generateCacheKeyFromData } from "@app/lib/crypto/cache";
import { chunkArray } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { classifySecretValue } from "@app/lib/secret-classification";

import { TSecretClassificationDALFactory } from "./secret-classification-dal";

const GATE_TTL_SECONDS = 25 * 60 * 60;
// The stream normally holds about a minute of classifications. The cap is headroom for a stalled flush.
const STREAM_MAX_LENGTH = 300_000;
const STREAM_ENTRY_MAX_SECRETS = 100;
const FLUSH_BATCH_SIZE = 1000;
const FLUSH_MAX_ENTRIES = 50_000;
// The flush is cut off before its lock can expire, so a slow run never overlaps the next one.
const FLUSH_TIMEOUT_MS = 4 * 60 * 1000;
const CONSUMER_LOCK_TTL_MS = 5 * 60 * 1000;

// A null type clears the secret's stored type.
type TClassifiedSecret = { secretId: string; type: string | null };

type TSecretClassificationQueueServiceFactoryDep = {
  secretClassificationDAL: Pick<TSecretClassificationDALFactory, "upsertTypes" | "deleteBySecretIds">;
  keyStore: Pick<
    TKeyStoreFactory,
    "setItemWithExpiryNX" | "deleteItem" | "streamAdd" | "streamCollect" | "streamTrim" | "acquireLock"
  >;
  cronJob: TCronJobFactory;
};

export type TSecretClassificationQueueServiceFactory = ReturnType<typeof secretClassificationQueueServiceFactory>;

export const secretClassificationQueueServiceFactory = ({
  secretClassificationDAL,
  keyStore,
  cronJob
}: TSecretClassificationQueueServiceFactoryDep) => {
  // Called without awaiting it wherever a secret's value is already in memory, so it never throws: a secret left
  // unclassified is better than failing or slowing the read or write that held its value. A write passes
  // `clearUnmatched`, so a value that no longer matches loses its type. A read only reports matches, once a day
  // per set of secrets, so a client polling the same folder costs one Redis call per read.
  const record = async (
    secrets: { id: string; value?: string | null }[],
    { clearUnmatched }: { clearUnmatched: boolean }
  ) => {
    if (!getConfig().isSecretClassificationEnabled) return;

    let gateKey: string | undefined;
    try {
      const classified = secrets.flatMap(({ id, value }): TClassifiedSecret[] => {
        const type = value ? classifySecretValue(value) : null;
        return type || clearUnmatched ? [{ secretId: id, type }] : [];
      });
      if (!classified.length) return;

      if (!clearUnmatched) {
        gateKey = KeyStorePrefixes.SecretClassificationGate(
          new Date().toISOString().slice(0, 10),
          generateCacheKeyFromData(classified)
        );
        if (!(await keyStore.setItemWithExpiryNX(gateKey, GATE_TTL_SECONDS, 1))) return;
      }

      for (const chunk of chunkArray(classified, STREAM_ENTRY_MAX_SECRETS)) {
        // eslint-disable-next-line no-await-in-loop
        await keyStore.streamAdd(
          KeyStorePrefixes.SecretClassificationStream,
          "*",
          { data: JSON.stringify(chunk) },
          STREAM_MAX_LENGTH
        );
      }
    } catch (error) {
      // Left in place, the gate would hide these secrets from every other read today.
      if (gateKey) await keyStore.deleteItem(gateKey).catch(() => undefined);
      logger.warn(error, "Failed to record secret classifications");
    }
  };

  // Entries are trimmed only after they are written, so a failed batch is retried on the next run; the upsert
  // makes the retry harmless.
  const $flushStream = async () => {
    const { entries, lastId } = await keyStore.streamCollect(
      KeyStorePrefixes.SecretClassificationStream,
      FLUSH_BATCH_SIZE,
      FLUSH_MAX_ENTRIES
    );
    if (!entries.length || !lastId) return;

    // Later entries win, so a secret written twice in the window keeps its latest type.
    const typeBySecretId = new Map<string, string | null>();
    entries.forEach(([, fields]) => {
      try {
        (JSON.parse(fields[fields.indexOf("data") + 1]) as TClassifiedSecret[]).forEach(({ secretId, type }) =>
          typeBySecretId.set(secretId, type)
        );
      } catch (error) {
        logger.error(error, "secret-classification: Skipping unparseable stream entry");
      }
    });

    const typed: { secretId: string; type: string }[] = [];
    const cleared: string[] = [];
    typeBySecretId.forEach((type, secretId) => (type ? typed.push({ secretId, type }) : cleared.push(secretId)));

    await secretClassificationDAL.upsertTypes(typed);
    await secretClassificationDAL.deleteBySecretIds(cleared);
    await keyStore.streamTrim(KeyStorePrefixes.SecretClassificationStream, lastId, true);
    logger.info(
      `secret-classification: Flushed stream [entries=${entries.length}] [typed=${typed.length}] [cleared=${cleared.length}]`
    );
  };

  // A run that finds the lock held skips and leaves the backlog to the next one.
  const $consumeStream = async () => {
    let lock;
    try {
      lock = await keyStore.acquireLock([KeyStorePrefixes.SecretClassificationConsumerLock], CONSUMER_LOCK_TTL_MS, {
        retryCount: 0
      });
    } catch {
      return;
    }
    try {
      await $flushStream();
    } finally {
      await lock.release();
    }
  };

  const init = () => {
    cronJob.register({
      name: CronJobName.SecretClassificationFlush,
      pattern: "* * * * *",
      runHashTtlS: 60 * 60,
      handlerTimeoutMs: FLUSH_TIMEOUT_MS,
      enabled: getConfig().isSecretClassificationEnabled && !getConfig().isSecondaryInstance,
      handler: $consumeStream
    });
  };

  return { init, record };
};
