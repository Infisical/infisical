package store

import (
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
)

// Postgres error codes the stores translate into messages a user can act on.
const (
	pgUniqueViolation     = "23505"
	pgForeignKeyViolation = "23503"
	pgQueryCanceled       = "57014"
)

func isPgCode(err error, code string) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == code
}

func isUUID(id string) bool { return uuid.Validate(id) == nil }

func fresh(probe string) string {
	return fmt.Sprintf(`(g.%q IS NOT NULL AND g.%q + make_interval(secs => COALESCE(g."heartbeatTTL", 0) + %d) > NOW())`,
		probe, probe, models.HeartbeatBufferSeconds)
}

// The SQL twins of the Gateway model's rules, over a gateways_v2 row aliased g.
var (
	// reachableSQL: any configured transport with a fresh probe, so a dual gateway stays up when one path breaks.
	reachableSQL = `(COALESCE(g."heartbeatTTL", 0) > 0 AND ((g."directAddress" IS NOT NULL AND ` + fresh("directHeartbeat") +
		`) OR (g."relayId" IS NOT NULL AND ` + fresh("heartbeat") + `)))`
	// probedSQL ignores which transports are configured now: a gateway whose relay was deleted still needs alerting.
	probedSQL   = `(g."directHeartbeat" IS NOT NULL OR g.heartbeat IS NOT NULL)`
	lastSeenSQL = `GREATEST(g.heartbeat, g."directHeartbeat")`
	offlineDue  = fmt.Sprintf(`%s AND NOT %s AND %s < NOW() - make_interval(secs => %d)
		AND (g."healthAlertedAt" IS NULL OR (g."healthAlertedAt" < %s AND g."healthAlertedAt" < NOW() - INTERVAL '1 hour'))`,
		probedSQL, reachableSQL, lastSeenSQL, models.OfflineAlertMinSilenceSeconds, lastSeenSQL)
)

// orgTreeSQL selects the ids of the org tree @orgId belongs to: its root org and that root's sub-orgs.
// Limits count over the tree because plans resolve at the root.
const orgTreeSQL = `SELECT o.id FROM organizations o
	JOIN (SELECT COALESCE("rootOrgId", id) AS root FROM organizations WHERE id = @orgId) r
	ON o.id = r.root OR o."rootOrgId" = r.root`
