import type { TDashboardStats } from "@app/hooks/api/certificates/types";

export type TCertStatusHistory = {
  periods: {
    period: string;
    total: number;
    active: number;
    expiringSoon: number;
    expired: number;
    revoked: number;
  }[];
};

type StatusKey = Exclude<keyof TCertStatusHistory["periods"][number], "period">;

const DAYS = 30;

const shape: Record<StatusKey, { growth: number; swing: number; seed: number }> = {
  total: { growth: 0.08, swing: 0.01, seed: 1 },
  active: { growth: 0.05, swing: 0.03, seed: 2 },
  expiringSoon: { growth: -0.2, swing: 0.18, seed: 3 },
  expired: { growth: 0.12, swing: 0.04, seed: 4 },
  revoked: { growth: 0.1, swing: 0.08, seed: 5 }
};

// No endpoint serves per-day status counts yet, so every series is synthesized to end at today's real count.
export const mockStatusHistory = (totals: TDashboardStats["totals"]): TCertStatusHistory => {
  const today = new Date();
  return {
    periods: Array.from({ length: DAYS }, (_, index) => {
      const daysAgo = DAYS - 1 - index;
      const date = new Date(today);
      date.setDate(today.getDate() - daysAgo);
      const point = (key: StatusKey) => {
        const end = totals[key];
        if (daysAgo === 0) return end;
        const { growth, swing, seed } = shape[key];
        const wobble = Math.sin(index * 0.7 + seed) * 0.6 + Math.sin(index * 0.23 + seed * 2) * 0.4;
        return Math.max(0, Math.round(end * (1 - (growth * daysAgo) / DAYS + swing * wobble)));
      };
      return {
        period: date.toISOString().slice(0, 10),
        total: point("total"),
        active: point("active"),
        expiringSoon: point("expiringSoon"),
        expired: point("expired"),
        revoked: point("revoked")
      };
    })
  };
};
