import { RuleViolationError } from "@app/domains/lib/errors";
import { ms } from "@app/lib/ms";

const FLOOR = "1h";

const parse = (ttl: string): number | null => {
  try {
    // ms() returns undefined rather than throwing for some invalid strings.
    const parsed = ms(ttl) as number | undefined;
    return parsed !== undefined && Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const isBelowFloor = (milliseconds: number) => milliseconds < ms(FLOOR);

// How long a KMIP server's certificate lives. The floor catches "1m", which reads as one minute rather than one month.
export class KmipServerCertificateTtl {
  static readonly DEFAULT = "1y";

  private constructor(private readonly millisecondsValue: number) {}

  // Refuses rather than clamping, so a wrong stored value surfaces instead of being silently altered.
  static create(ttl: string): KmipServerCertificateTtl {
    const milliseconds = parse(ttl);
    if (milliseconds === null) {
      throw new RuleViolationError({ message: `KMIP server certificate TTL '${ttl}' is not a valid duration.` });
    }
    if (isBelowFloor(milliseconds)) {
      throw new RuleViolationError({
        message: `KMIP server certificate TTL '${ttl}' is below the 1 hour minimum. Update the server's TTL before connecting.`
      });
    }
    return new KmipServerCertificateTtl(milliseconds);
  }

  static isAtLeastFloor(ttl: string): boolean {
    const milliseconds = parse(ttl);
    return milliseconds !== null && !isBelowFloor(milliseconds);
  }

  get milliseconds(): number {
    return this.millisecondsValue;
  }
}
