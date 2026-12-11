import { createHmac } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";

import { EmailDispatchCache } from "../../data-access/email-dispatch-cache";
import { EmailDispatchPurpose } from "../../models/email-dispatch";
import { FakeCaptchaClient } from "../../testing/fake-captcha-client";
import { FakeEmailDispatchMetrics } from "../../testing/fake-email-dispatch-metrics";
import { CaptchaService } from "../captcha/service";
import { EmailDispatchService } from "./service";

const AUTH_SECRET = "test-secret-for-email-dispatch-unit-tests";
const NOW_MS = 1_700_000_000_000;
const DAVE = "dave@infisical.example";

const hmac = (value: string) => createHmac("sha256", AUTH_SECRET).update(value).digest("hex");

const arrange = () => {
  const clock = { now: NOW_MS };
  const keyStore = new InMemoryKeyStore(() => clock.now);
  const captchaClient = new FakeCaptchaClient();
  const metrics = new FakeEmailDispatchMetrics();
  const service = new EmailDispatchService(
    new EmailDispatchCache(keyStore),
    new CaptchaService(captchaClient, { secret: "captcha-secret", siteKey: "captcha-site-key" }),
    metrics,
    { authSecret: AUTH_SECRET }
  );
  return { keyStore, service, clock, captchaClient, metrics };
};

const cooldownKey = (purpose: EmailDispatchPurpose, mailbox: string) =>
  KeyStorePrefixes.EmailDispatchCooldown(purpose, hmac(mailbox));

const sendsKey = (purpose: EmailDispatchPurpose, mailbox: string) =>
  KeyStorePrefixes.EmailDispatchMailboxSends(purpose, hmac(mailbox));

describe("EmailDispatchService.hashAddress", () => {
  test("should key the code on the literal address and the throttles on the mailbox", () => {
    // Setup
    const { service } = arrange();

    // Action
    const { emailHash, mailboxHash } = service.hashAddress("dave+work@infisical.example");

    // Assert
    expect(emailHash).toBe(hmac("dave+work@infisical.example"));
    expect(mailboxHash).toBe(hmac(DAVE));
  });

  test("should keep dots outside Google, where they distinguish real people", () => {
    // Setup
    const { service } = arrange();

    // Action
    const { mailboxHash } = service.hashAddress("first.last@company.com");

    // Assert
    expect(mailboxHash).toBe(hmac("first.last@company.com"));
    expect(mailboxHash).not.toBe(hmac("firstlast@company.com"));
  });
});

describe("EmailDispatchService cooldown", () => {
  // Varying dots, +tags or case must not sidestep the cooldown, so every variant lands on one bucket.
  test.each([
    ["t.a.y.l.or.qu.i.n.n.5.1.2+8bc4e8@googlemail.com", "taylorquinn512@gmail.com"],
    ["taylor.qui.nn512+4fb26f@gmail.com", "taylorquinn512@gmail.com"],
    ["TAYLORQUINN512@gmail.com", "taylorquinn512@gmail.com"],
    ["DAVE@infisical.example", DAVE],
    ["Dave+reset@infisical.Example", DAVE]
  ])("should share the bucket of %s with %s", async (variant, mailbox) => {
    // Setup
    const { keyStore, service } = arrange();
    const { mailboxHash } = service.hashAddress(mailbox);
    await service.startMailboxCooldown({ purpose: EmailDispatchPurpose.Signup, mailboxHash });

    // Action
    const result = service.checkMailboxCooldown({ purpose: EmailDispatchPurpose.Signup, email: variant });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    expect(await keyStore.ttl(cooldownKey(EmailDispatchPurpose.Signup, mailbox))).toBe(
      KeyStoreTtls.EmailDispatchCooldownInSeconds
    );
  });

  test("should not share a bucket between signup and recovery", async () => {
    // Setup
    const { service } = arrange();
    const { mailboxHash } = service.hashAddress(DAVE);
    await service.startMailboxCooldown({ purpose: EmailDispatchPurpose.Signup, mailboxHash });

    // Action
    const result = await service.checkMailboxCooldown({ purpose: EmailDispatchPurpose.AccountRecovery, email: DAVE });

    // Assert
    expect(result.cooldownSeconds).toBe(KeyStoreTtls.EmailDispatchCooldownInSeconds);
  });

  test("should report the remaining cooldown", async () => {
    // Setup
    const { service, clock } = arrange();
    const { mailboxHash } = service.hashAddress(DAVE);
    await service.startMailboxCooldown({ purpose: EmailDispatchPurpose.Signup, mailboxHash });
    clock.now += 30_000;

    // Action
    const result = service.checkMailboxCooldown({ purpose: EmailDispatchPurpose.Signup, email: DAVE });

    // Assert
    await expect(result).rejects.toMatchObject({ details: { cooldownSeconds: 30 } });
  });

  test("should leave no state behind when only checking", async () => {
    // Setup
    const { keyStore, service } = arrange();

    // Action
    await service.checkMailboxCooldown({ purpose: EmailDispatchPurpose.Signup, email: DAVE });

    // Assert
    expect(await keyStore.ttl(cooldownKey(EmailDispatchPurpose.Signup, DAVE))).toBe(-2);
  });

  test("should lose the race gracefully when another request armed the cooldown first", async () => {
    // Setup
    const { service, clock } = arrange();
    const { mailboxHash } = service.hashAddress(DAVE);
    await service.startMailboxCooldown({ purpose: EmailDispatchPurpose.Signup, mailboxHash });
    clock.now += 18_000;

    // Action
    const result = service.startMailboxCooldown({ purpose: EmailDispatchPurpose.Signup, mailboxHash });

    // Assert
    await expect(result).rejects.toMatchObject({ details: { cooldownSeconds: 42 } });
  });

  test("should treat a cooldown with no expiry as active and report at least one second", async () => {
    // Setup
    const { keyStore, service } = arrange();
    await keyStore.incrementBy(cooldownKey(EmailDispatchPurpose.Signup, DAVE), 1);

    // Action
    const result = service.checkMailboxCooldown({ purpose: EmailDispatchPurpose.Signup, email: DAVE });

    // Assert
    await expect(result).rejects.toMatchObject({ details: { cooldownSeconds: 1 } });
  });
});

describe("EmailDispatchService.consumeMailboxAllowance", () => {
  test("should allow five sends and refuse the sixth", async () => {
    // Setup
    const { service } = arrange();
    const { mailboxHash } = service.hashAddress(DAVE);
    const input = { purpose: EmailDispatchPurpose.Signup, mailboxHash };

    // Action
    const results: boolean[] = [];
    for (let i = 0; i < 6; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      results.push(await service.consumeMailboxAllowance(input));
    }

    // Assert
    expect(results).toEqual([true, true, true, true, true, false]);
  });

  test("should keep the count under the frozen key for the frozen window", async () => {
    // Setup
    const { keyStore, service } = arrange();
    const { mailboxHash } = service.hashAddress(DAVE);

    // Action
    await service.consumeMailboxAllowance({ purpose: EmailDispatchPurpose.Signup, mailboxHash });

    // Assert
    const key = sendsKey(EmailDispatchPurpose.Signup, DAVE);
    expect(await keyStore.getItem(key)).toBe("1");
    expect(await keyStore.ttl(key)).toBe(KeyStoreTtls.EmailDispatchMailboxWindowInSeconds);
  });

  test("should not extend the window on a refusal", async () => {
    // Setup
    const { keyStore, service, clock } = arrange();
    const { mailboxHash } = service.hashAddress(DAVE);
    const input = { purpose: EmailDispatchPurpose.Signup, mailboxHash };
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await service.consumeMailboxAllowance(input);
    }
    clock.now += 3_600_000;

    // Action
    const allowed = await service.consumeMailboxAllowance(input);

    // Assert
    expect(allowed).toBe(false);
    expect(await keyStore.ttl(sendsKey(EmailDispatchPurpose.Signup, DAVE))).toBe(
      KeyStoreTtls.EmailDispatchMailboxWindowInSeconds - 3600
    );
  });
});

describe("EmailDispatchService.clearMailboxThrottle", () => {
  test("should drop the cooldown and the send counter for that purpose only", async () => {
    // Setup
    const { keyStore, service } = arrange();
    const { mailboxHash } = service.hashAddress(DAVE);
    await service.startMailboxCooldown({ purpose: EmailDispatchPurpose.AccountRecovery, mailboxHash });
    await service.consumeMailboxAllowance({ purpose: EmailDispatchPurpose.AccountRecovery, mailboxHash });
    await service.startMailboxCooldown({ purpose: EmailDispatchPurpose.Signup, mailboxHash });
    await service.consumeMailboxAllowance({ purpose: EmailDispatchPurpose.Signup, mailboxHash });

    // Action
    await service.clearMailboxThrottle({ purpose: EmailDispatchPurpose.AccountRecovery, email: DAVE });

    // Assert
    expect(await keyStore.ttl(cooldownKey(EmailDispatchPurpose.AccountRecovery, DAVE))).toBe(-2);
    expect(await keyStore.ttl(sendsKey(EmailDispatchPurpose.AccountRecovery, DAVE))).toBe(-2);
    expect(await keyStore.ttl(cooldownKey(EmailDispatchPurpose.Signup, DAVE))).toBeGreaterThan(0);
    expect(await keyStore.ttl(sendsKey(EmailDispatchPurpose.Signup, DAVE))).toBeGreaterThan(0);
  });
});

describe("EmailDispatchService.verifyPublicEmailCaptcha", () => {
  test("should record a captcha-rejected request for the address when the captcha is refused", async () => {
    // Setup
    const { service, metrics } = arrange();

    // Action
    const result = service.verifyPublicEmailCaptcha({ purpose: EmailDispatchPurpose.Signup, email: DAVE });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "Captcha Required" });
    expect(metrics.requests).toEqual([
      { purpose: EmailDispatchPurpose.Signup, email: DAVE, outcome: "captcha-rejected" }
    ]);
  });

  test("should record nothing when the captcha is accepted", async () => {
    // Setup
    const { service, metrics, captchaClient } = arrange();
    captchaClient.accepted.add("good-token");

    // Action
    await service.verifyPublicEmailCaptcha({
      purpose: EmailDispatchPurpose.Signup,
      email: DAVE,
      captchaToken: "good-token"
    });

    // Assert
    expect(metrics.requests).toEqual([]);
  });
});

describe("EmailDispatchService.probeTraffic", () => {
  test("should report a new source and mailbox once, then neither", async () => {
    // Setup
    const { service } = arrange();
    const { mailboxHash } = service.hashAddress(DAVE);
    const input = { purpose: EmailDispatchPurpose.Signup, mailboxHash, ip: "203.0.113.7" };

    // Action
    const first = await service.probeTraffic(input);
    const second = await service.probeTraffic(input);

    // Assert
    expect(first).toEqual({ isNewSource: true, isNewMailbox: true });
    expect(second).toEqual({ isNewSource: false, isNewMailbox: false });
  });

  test("should record a new source and a new mailbox only the first time", async () => {
    // Setup
    const { service, metrics } = arrange();
    const { mailboxHash } = service.hashAddress(DAVE);
    const input = { purpose: EmailDispatchPurpose.Signup, mailboxHash, ip: "203.0.113.7" };

    // Action
    await service.probeTraffic(input);
    await service.probeTraffic(input);

    // Assert
    expect(metrics.distinct).toEqual([
      { purpose: EmailDispatchPurpose.Signup, dimension: "source" },
      { purpose: EmailDispatchPurpose.Signup, dimension: "mailbox" }
    ]);
  });

  test("should probe under HMACs of the source and the mailbox, never the address or the IP", async () => {
    // Setup
    const { keyStore, service } = arrange();
    const { mailboxHash } = service.hashAddress(DAVE);
    const probed: string[] = [];
    const original = keyStore.probeDistinctMember;
    keyStore.probeDistinctMember = async (key, member, expiry) => {
      probed.push(member);
      return original(key, member, expiry);
    };

    // Action
    await service.probeTraffic({ purpose: EmailDispatchPurpose.Signup, mailboxHash, ip: "203.0.113.7" });

    // Assert
    expect(probed.sort()).toEqual([hmac("203.0.113.7"), hmac(DAVE)].sort());
  });

  test("should open a new window every probe period", async () => {
    // Setup
    const { service } = arrange();
    const { mailboxHash } = service.hashAddress(DAVE);
    const input = { purpose: EmailDispatchPurpose.Signup, mailboxHash, ip: "203.0.113.7" };
    const now = vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
    await service.probeTraffic(input);
    now.mockReturnValue(NOW_MS + KeyStoreTtls.EmailDispatchAbuseProbeInSeconds * 1000);

    // Action
    const result = await service.probeTraffic(input);

    // Assert
    expect(result).toEqual({ isNewSource: true, isNewMailbox: true });
    now.mockRestore();
  });
});
