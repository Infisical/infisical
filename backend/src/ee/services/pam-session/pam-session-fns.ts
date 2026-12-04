import { Knex } from "knex";
import net from "net";
import { z } from "zod";

import type { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { EventBusServiceEvents } from "@app/ee/services/event-bus/event-bus-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { withGatewayV2Proxy } from "@app/lib/gateway-v2/gateway-v2";
import { GatewayProxyProtocol } from "@app/lib/gateway-v2/types";
import { logger } from "@app/lib/logger";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";
import { TUserDALFactory } from "@app/services/user/user-dal";

import {
  PAM_CANCELLATION_FLUSH_TIMEOUT_MS,
  PamAccessMethod,
  PamAccountType,
  PamSessionEndReason,
  PamSessionStatus
} from "../pam/pam-enums";
import { TPamSessionDALFactory } from "./pam-session-dal";

export const LIVE_PAM_SESSION_STATUSES = [PamSessionStatus.Active, PamSessionStatus.Starting];

export const isPamSessionLive = (session: { status: string; expiresAt: Date }) =>
  LIVE_PAM_SESSION_STATUSES.includes(session.status as PamSessionStatus) &&
  new Date(session.expiresAt).getTime() > Date.now();

export const pamSessionRemainingSeconds = (session: { expiresAt: Date }) =>
  Math.max(1, Math.floor((new Date(session.expiresAt).getTime() - Date.now()) / 1000));

export const resolvePamSessionDistinctId = async ({
  session,
  userDAL
}: {
  session: { actorEmail: string; actorName?: string | null; userId?: string | null };
  userDAL: Pick<TUserDALFactory, "findById">;
}) => {
  if (session.userId) {
    const user = await userDAL.findById(session.userId);
    if (user?.username) return user.username;
  }
  // Machine identity sessions have no email; fall back to the identity name
  return session.actorEmail || session.actorName || "unknown";
};

export const reportPamSessionEnded = async ({
  session,
  orgId,
  endReason,
  telemetryService,
  userDAL
}: {
  session: {
    accountType: string;
    actorEmail: string;
    userId?: string | null;
    accessMethod?: string | null;
    startedAt?: Date | null;
    endedAt?: Date | null;
  };
  orgId: string;
  endReason: PamSessionEndReason;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  userDAL: Pick<TUserDALFactory, "findById">;
}) => {
  // Callers fire this without awaiting, so it must never reject: the actor lookup hits the DB and an
  // unhandled rejection would take the process down in development.
  try {
    // Unstarted sessions have no meaningful length, so they report none rather than a "Starting" wait.
    const durationMs = session.startedAt
      ? Math.max(0, (session.endedAt ?? new Date()).getTime() - session.startedAt.getTime())
      : undefined;

    await telemetryService.sendPostHogEvents({
      event: PostHogEventTypes.PamSessionEnded,
      distinctId: await resolvePamSessionDistinctId({ session, userDAL }),
      organizationId: orgId,
      properties: {
        accountType: session.accountType,
        orgId,
        endReason,
        durationMs,
        accessMethod: session.accessMethod ?? PamAccessMethod.Cli
      }
    });
  } catch (err) {
    logger.error(err, "Failed to report PAM session ended telemetry");
  }
};

// Flipping a session row to terminated does not cut a live tunnel; only this ALPN signal does. Sent
// best-effort (fire-and-forget) so callers don't block on the gateway round-trip, and shared by every
// termination path (manual terminate, grant revocation, expiry) so they can't drift.
export const sendPamSessionCancellationSignal = ({
  sessionId,
  gatewayId,
  accountType,
  actorId,
  actorType = ActorType.USER,
  actorEmail,
  gatewayConnectionService
}: {
  sessionId: string;
  gatewayId: string;
  accountType: string;
  actorId: string;
  actorType?: ActorType.USER | ActorType.IDENTITY;
  actorEmail: string;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails">;
}) => {
  void (async () => {
    try {
      const certs = await gatewayConnectionService.getPAMConnectionDetails({
        gatewayId,
        sessionId,
        accountType: accountType as PamAccountType,
        host: "0.0.0.0",
        port: 0,
        actorMetadata: { id: actorId, type: actorType, name: actorEmail },
        clientSupportsDirect: true
      });
      if (!certs) {
        logger.error(
          { sessionId, gatewayId },
          `Failed to get gateway [gatewayId=${gatewayId}] connection details for PAM session [sessionId=${sessionId}] termination`
        );
        return;
      }
      await withGatewayV2Proxy(
        (port) =>
          new Promise<void>((resolve, reject) => {
            // The ALPN signal is the connection itself, so the tunnel must outlive the forward.
            const socket = net.connect(port, "127.0.0.1", () => {
              socket.end();
            });
            socket.setTimeout(PAM_CANCELLATION_FLUSH_TIMEOUT_MS, () => {
              socket.destroy();
              resolve();
            });
            socket.on("close", () => resolve());
            socket.on("error", reject);
          }),
        { ...certs, protocol: GatewayProxyProtocol.PamSessionCancellation }
      );
    } catch (err) {
      logger.error({ sessionId, err }, `Session [sessionId=${sessionId}] termination ALPN signal failed (best-effort)`);
    }
  })();
};

export const PamSessionTerminatedEventSchema = z.object({ sessionId: z.string().uuid() });
export type TPamSessionTerminatedEvent = z.infer<typeof PamSessionTerminatedEventSchema>;

// Not awaited so a stalled Redis cannot delay cancellation; browser sessions still notice on their next keepalive.
export const publishPamSessionTerminated = (eventBusService: Pick<TEventBusService, "publish">, sessionId: string) => {
  void eventBusService
    .publish<TPamSessionTerminatedEvent>(EventBusServiceEvents.PamSessionTerminated, { sessionId })
    .catch((err) => logger.error(err, `Failed to publish PAM session termination [sessionId=${sessionId}]`));
};

// Flips a set of session rows to terminated and returns the callback that cuts their live tunnels. The
// two halves are deliberately separate: the row update is undone by a rollback, the ALPN signal is not.
// A caller inside a transaction that can still fail (account deletion, which can be blocked by the
// rotationAccountId FK guard) must pass `tx` and invoke the returned callback only after COMMIT, or a
// failed operation kills privileged tunnels it then claims never to have touched. Callers with no
// transaction can invoke it immediately.
export const terminatePamSessions = async ({
  sessions,
  actorId,
  actorEmail,
  pamSessionDAL,
  gatewayConnectionService,
  eventBusService,
  tx
}: {
  sessions: { id: string; gatewayId?: string | null; accountType: string }[];
  actorId: string;
  actorEmail: string;
  pamSessionDAL: Pick<TPamSessionDALFactory, "update">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails">;
  eventBusService: Pick<TEventBusService, "publish">;
  tx?: Knex;
}) => {
  // One statement rather than one per session: callers run this inside a transaction, holding a connection.
  await pamSessionDAL.update(
    {
      $in: {
        id: sessions.map((session) => session.id),
        status: LIVE_PAM_SESSION_STATUSES
      }
    },
    { status: PamSessionStatus.Terminated, endedAt: new Date() },
    tx
  );

  return () => {
    for (const session of sessions) {
      publishPamSessionTerminated(eventBusService, session.id);
      if (session.gatewayId) {
        sendPamSessionCancellationSignal({
          sessionId: session.id,
          gatewayId: session.gatewayId,
          accountType: session.accountType,
          actorId,
          actorEmail,
          gatewayConnectionService
        });
      }
    }
  };
};
