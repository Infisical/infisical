package store

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgresGateways struct{ conn pgtx.Conn }

// NewPostgresGateways returns the Gateways store backed by gateways_v2.
func NewPostgresGateways(conn pgtx.Conn) Gateways { return &postgresGateways{conn: conn} }

const gatewayColumns = `g.id::text AS id, g."orgId"::text AS "orgId", g."identityId"::text AS "identityId", g."relayId"::text AS "relayId",
	g.name, g.heartbeat, g."encryptedPamSessionKey", g."healthAlertedAt", g."tokenVersion", g."heartbeatTTL", g.capabilities,
	g."directAddress", g."directHeartbeat", g."cliVersion", g."cliVersionReportedAt", g."createdAt", g."updatedAt"`

type gatewayRow struct {
	ID                     string     `db:"id"`
	OrgID                  string     `db:"orgId"`
	IdentityID             *string    `db:"identityId"`
	RelayID                *string    `db:"relayId"`
	Name                   string     `db:"name"`
	Heartbeat              *time.Time `db:"heartbeat"`
	EncryptedPamSessionKey []byte     `db:"encryptedPamSessionKey"`
	HealthAlertedAt        *time.Time `db:"healthAlertedAt"`
	TokenVersion           int        `db:"tokenVersion"`
	HeartbeatTTL           *int       `db:"heartbeatTTL"`
	Capabilities           []byte     `db:"capabilities"`
	DirectAddress          *string    `db:"directAddress"`
	DirectHeartbeat        *time.Time `db:"directHeartbeat"`
	CLIVersion             *string    `db:"cliVersion"`
	CLIVersionReportedAt   *time.Time `db:"cliVersionReportedAt"`
	CreatedAt              time.Time  `db:"createdAt"`
	UpdatedAt              time.Time  `db:"updatedAt"`
}

func (r *gatewayRow) model() *models.Gateway {
	return models.RestoreGateway(models.GatewayRecord{
		ID: r.ID, OrgID: r.OrgID, IdentityID: r.IdentityID, RelayID: r.RelayID, Name: r.Name, Heartbeat: r.Heartbeat,
		EncryptedPamSessionKey: r.EncryptedPamSessionKey, HealthAlertedAt: r.HealthAlertedAt, TokenVersion: r.TokenVersion,
		HeartbeatTTL: r.HeartbeatTTL, Capabilities: r.Capabilities, DirectAddress: r.DirectAddress,
		DirectHeartbeat: r.DirectHeartbeat, CLIVersion: r.CLIVersion, CLIVersionReportedAt: r.CLIVersionReportedAt,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func gatewayErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query gateways").WithErrf("gateway.%s: %w", op, err)
}

func oneGateway(rows pgx.Rows, queryErr error) (*models.Gateway, error) {
	if queryErr != nil {
		return nil, queryErr
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[gatewayRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see package doc
	}
	if err != nil {
		return nil, err
	}
	return r.model(), nil
}

func manyGateways(rows pgx.Rows, queryErr error) ([]*models.Gateway, error) {
	if queryErr != nil {
		return nil, queryErr
	}
	collected, err := pgx.CollectRows(rows, pgx.RowToStructByName[gatewayRow])
	if err != nil {
		return nil, err
	}
	gateways := make([]*models.Gateway, 0, len(collected))
	for i := range collected {
		gateways = append(gateways, collected[i].model())
	}
	return gateways, nil
}

func (s *postgresGateways) find(ctx context.Context, q pg.Querier, op, where string, args pgx.NamedArgs) (*models.Gateway, error) {
	rows, err := q.Query(ctx, `SELECT `+gatewayColumns+` FROM gateways_v2 g WHERE `+where+` LIMIT 1`, args)
	gateway, err := oneGateway(rows, err)
	if err != nil {
		return nil, gatewayErr(op, err)
	}
	return gateway, nil
}

func (s *postgresGateways) FindByID(ctx context.Context, id string, from pgtx.ReadFrom) (*models.Gateway, error) {
	if !isUUID(id) {
		return nil, nil //nolint:nilnil // see package doc
	}
	return s.find(ctx, s.conn.Reader(from), "FindByID", `g.id = @id`, pgx.NamedArgs{"id": id})
}

func (s *postgresGateways) FindWithOrgName(ctx context.Context, id string, from pgtx.ReadFrom) (*GatewayWithOrgName, error) {
	if !isUUID(id) {
		return nil, nil //nolint:nilnil // see package doc
	}
	type row struct {
		gatewayRow
		OrgName string `db:"orgName"`
	}
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+gatewayColumns+`, o.name AS "orgName"
		FROM gateways_v2 g JOIN organizations o ON o.id = g."orgId" WHERE g.id = @id LIMIT 1`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, gatewayErr("FindWithOrgName", err)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // see package doc
	}
	if err != nil {
		return nil, gatewayErr("FindWithOrgName", err)
	}
	return &GatewayWithOrgName{Gateway: r.model(), OrgName: r.OrgName}, nil
}

func (s *postgresGateways) FindInOrg(ctx context.Context, id, orgID string) (*models.Gateway, error) {
	if !isUUID(id) || !isUUID(orgID) {
		return nil, nil //nolint:nilnil // see package doc
	}
	return s.find(ctx, s.conn.Reader(pgtx.Replica), "FindInOrg", `g.id = @id AND g."orgId" = @orgId`, pgx.NamedArgs{"id": id, "orgId": orgID})
}

func (s *postgresGateways) FindByName(ctx context.Context, orgID, name string) (*models.Gateway, error) {
	if !isUUID(orgID) {
		return nil, nil //nolint:nilnil // see package doc
	}
	return s.find(ctx, s.conn.Reader(pgtx.Replica), "FindByName", `g."orgId" = @orgId AND g.name = @name`, pgx.NamedArgs{"orgId": orgID, "name": name})
}

func (s *postgresGateways) FindByIdentity(ctx context.Context, identityID, orgID string) (*models.Gateway, error) {
	if !isUUID(identityID) || (orgID != "" && !isUUID(orgID)) {
		return nil, nil //nolint:nilnil // see package doc
	}
	if orgID == "" {
		return s.find(ctx, s.conn.Reader(pgtx.Replica), "FindByIdentity", `g."identityId" = @identityId`, pgx.NamedArgs{"identityId": identityID})
	}
	return s.find(ctx, s.conn.Reader(pgtx.Replica), "FindByIdentity", `g."identityId" = @identityId AND g."orgId" = @orgId`,
		pgx.NamedArgs{"identityId": identityID, "orgId": orgID})
}

func (s *postgresGateways) ListByOrg(ctx context.Context, orgID string) ([]GatewayListItem, error) {
	if !isUUID(orgID) {
		return []GatewayListItem{}, nil
	}
	type row struct {
		gatewayRow
		IdentityName *string `db:"identityName"`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+gatewayColumns+`, i.name AS "identityName"
		FROM gateways_v2 g LEFT JOIN identities i ON i.id = g."identityId"
		WHERE g."orgId" = @orgId`, pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, gatewayErr("ListByOrg", err)
	}
	collected, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, gatewayErr("ListByOrg", err)
	}
	items := make([]GatewayListItem, 0, len(collected))
	for i := range collected {
		item := GatewayListItem{Gateway: collected[i].model()}
		if collected[i].IdentityID != nil && collected[i].IdentityName != nil {
			item.Identity = &GatewayIdentity{ID: *collected[i].IdentityID, Name: *collected[i].IdentityName}
		}
		items = append(items, item)
	}
	return items, nil
}

func (s *postgresGateways) ListByIDs(ctx context.Context, orgID string, ids []string, from pgtx.ReadFrom) ([]*models.Gateway, error) {
	valid := make([]string, 0, len(ids))
	for _, id := range ids {
		if isUUID(id) {
			valid = append(valid, id)
		}
	}
	if !isUUID(orgID) || len(valid) == 0 {
		return []*models.Gateway{}, nil
	}
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+gatewayColumns+` FROM gateways_v2 g
		WHERE g."orgId" = @orgId AND g.id = ANY(@ids::uuid[])`, pgx.NamedArgs{"orgId": orgID, "ids": valid})
	gateways, err := manyGateways(rows, err)
	if err != nil {
		return nil, gatewayErr("ListByIDs", err)
	}
	return gateways, nil
}

func (s *postgresGateways) ListByRelay(ctx context.Context, relayID string) ([]*models.Gateway, error) {
	if !isUUID(relayID) {
		return []*models.Gateway{}, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+gatewayColumns+` FROM gateways_v2 g WHERE g."relayId" = @relayId`,
		pgx.NamedArgs{"relayId": relayID})
	gateways, err := manyGateways(rows, err)
	if err != nil {
		return nil, gatewayErr("ListByRelay", err)
	}
	return gateways, nil
}

func (s *postgresGateways) CountInOrgTree(ctx context.Context, orgID string) (int, error) {
	if !isUUID(orgID) {
		return 0, nil
	}
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(*)::int FROM gateways_v2 WHERE "orgId" IN (`+orgTreeSQL+`)`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&count)
	if err != nil {
		return 0, gatewayErr("CountInOrgTree", err)
	}
	return count, nil
}

func (s *postgresGateways) Insert(ctx context.Context, gateway *models.Gateway) (*models.Gateway, error) {
	rec := gateway.Record()
	rows, err := s.conn.Writer().Query(ctx, `INSERT INTO gateways_v2 AS g (id, "orgId", name, "identityId", "createdAt", "updatedAt")
		VALUES (@id, @orgId, @name, @identityId, @createdAt, @updatedAt) RETURNING `+gatewayColumns, pgx.NamedArgs{
		"id": rec.ID, "orgId": rec.OrgID, "name": rec.Name, "identityId": rec.IdentityID,
		"createdAt": rec.CreatedAt, "updatedAt": rec.UpdatedAt,
	})
	inserted, err := oneGateway(rows, err)
	if isPgCode(err, pgUniqueViolation) {
		return nil, errutil.BadRequest("A gateway named \"%s\" already exists", rec.Name)
	}
	if err != nil {
		return nil, gatewayErr("Insert", err)
	}
	return inserted, nil
}

func (s *postgresGateways) UpsertForIdentity(ctx context.Context, gateway *models.Gateway) (*models.Gateway, error) {
	rec := gateway.Record()
	rows, err := s.conn.Writer().Query(ctx, `INSERT INTO gateways_v2 AS g
		(id, "orgId", name, "identityId", "cliVersion", "cliVersionReportedAt", "relayId", "directAddress", "directHeartbeat", heartbeat)
		VALUES (@id, @orgId, @name, @identityId, @cliVersion, @cliVersionReportedAt, @relayId, @directAddress, NULL, NULL)
		ON CONFLICT ("identityId") DO UPDATE SET "orgId" = EXCLUDED."orgId", name = EXCLUDED.name,
			"cliVersion" = EXCLUDED."cliVersion", "cliVersionReportedAt" = EXCLUDED."cliVersionReportedAt",
			"relayId" = EXCLUDED."relayId", "directAddress" = EXCLUDED."directAddress",
			"directHeartbeat" = NULL, heartbeat = NULL
		RETURNING `+gatewayColumns, pgx.NamedArgs{
		"id": rec.ID, "orgId": rec.OrgID, "name": rec.Name, "identityId": rec.IdentityID, "cliVersion": rec.CLIVersion,
		"cliVersionReportedAt": rec.CLIVersionReportedAt, "relayId": rec.RelayID, "directAddress": rec.DirectAddress,
	})
	upserted, err := oneGateway(rows, err)
	if isPgCode(err, pgUniqueViolation) {
		return nil, errutil.BadRequest("A gateway with this name already exists")
	}
	if err != nil {
		return nil, gatewayErr("UpsertForIdentity", err)
	}
	return upserted, nil
}

func (s *postgresGateways) Rename(ctx context.Context, id, name string) (*models.Gateway, error) {
	if !isUUID(id) {
		return nil, nil //nolint:nilnil // see package doc
	}
	rows, err := s.conn.Writer().Query(ctx, `UPDATE gateways_v2 AS g SET name = @name WHERE g.id = @id RETURNING `+gatewayColumns,
		pgx.NamedArgs{"id": id, "name": name})
	renamed, err := oneGateway(rows, err)
	if isPgCode(err, pgUniqueViolation) {
		return nil, errutil.BadRequest("A gateway named \"%s\" already exists", name)
	}
	if err != nil {
		return nil, gatewayErr("Rename", err)
	}
	return renamed, nil
}

func (s *postgresGateways) WriteTransports(ctx context.Context, id string, tokenVersion int, write TransportWrite) (bool, error) {
	if !isUUID(id) {
		return false, nil
	}
	tag, err := s.conn.Writer().Exec(ctx, `UPDATE gateways_v2 SET
			"relayId" = @relayId, "directAddress" = @directAddress, heartbeat = @heartbeat, "directHeartbeat" = @directHeartbeat,
			"cliVersion" = CASE WHEN @writeCliVersion THEN @cliVersion ELSE "cliVersion" END,
			"cliVersionReportedAt" = CASE WHEN @writeCliVersion THEN @cliVersionReportedAt ELSE "cliVersionReportedAt" END,
			"healthAlertedAt" = CASE WHEN @rearm THEN NULL ELSE "healthAlertedAt" END
		WHERE id = @id AND "tokenVersion" = @tokenVersion`, pgx.NamedArgs{
		"id": id, "tokenVersion": tokenVersion, "relayId": write.RelayID, "directAddress": write.DirectAddress,
		"heartbeat": write.Heartbeat, "directHeartbeat": write.DirectHeartbeat, "writeCliVersion": write.WriteCLIVersion,
		"cliVersion": write.CLIVersion, "cliVersionReportedAt": write.CLIVersionReportedAt, "rearm": write.RearmOfflineAlert,
	})
	if err != nil {
		return false, gatewayErr("WriteTransports", err)
	}
	return tag.RowsAffected() > 0, nil
}

func (s *postgresGateways) exec(ctx context.Context, op, sql string, args pgx.NamedArgs) error {
	if _, err := s.conn.Writer().Exec(ctx, sql, args); err != nil {
		return gatewayErr(op, err)
	}
	return nil
}

func (s *postgresGateways) SaveAgentReport(ctx context.Context, id string, report AgentReport) error {
	if !isUUID(id) {
		return nil
	}
	capabilities := report.Capabilities
	if len(capabilities) == 0 {
		capabilities = []byte("{}")
	}
	return s.exec(ctx, "SaveAgentReport", `UPDATE gateways_v2 SET capabilities = @capabilities::jsonb, "cliVersion" = @cliVersion,
		"cliVersionReportedAt" = @cliVersionReportedAt WHERE id = @id`, pgx.NamedArgs{
		"id": id, "capabilities": string(capabilities), "cliVersion": report.CLIVersion,
		"cliVersionReportedAt": report.CLIVersionReportedAt,
	})
}

func (s *postgresGateways) RecordProbe(ctx context.Context, id string, probe Probe) error {
	if !isUUID(id) {
		return nil
	}
	return s.exec(ctx, "RecordProbe", `UPDATE gateways_v2 SET "heartbeatTTL" = @ttl,
		"directHeartbeat" = CASE WHEN @transport = 'direct' THEN @at ELSE "directHeartbeat" END,
		heartbeat = CASE WHEN @transport = 'relay' THEN @at ELSE heartbeat END
		WHERE id = @id`, pgx.NamedArgs{"id": id, "ttl": probe.HeartbeatTTL, "transport": string(probe.Transport), "at": probe.At})
}

func (s *postgresGateways) BumpTokenVersion(ctx context.Context, id string) (*int, error) {
	if !isUUID(id) {
		return nil, nil //nolint:nilnil // see package doc
	}
	var version int
	err := s.conn.Writer().QueryRow(ctx, `UPDATE gateways_v2 SET "tokenVersion" = "tokenVersion" + 1, heartbeat = NULL,
		"directHeartbeat" = NULL, "heartbeatTTL" = NULL WHERE id = @id RETURNING "tokenVersion"`, pgx.NamedArgs{"id": id}).Scan(&version)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // see package doc
	}
	if err != nil {
		return nil, gatewayErr("BumpTokenVersion", err)
	}
	return &version, nil
}

func (s *postgresGateways) ClearTransports(ctx context.Context, id string) error {
	if !isUUID(id) {
		return nil
	}
	return s.exec(ctx, "ClearTransports", `UPDATE gateways_v2 SET "relayId" = NULL, "directAddress" = NULL WHERE id = @id`, pgx.NamedArgs{"id": id})
}

func (s *postgresGateways) SaveEncryptedPamSessionKey(ctx context.Context, id string, encryptedKey []byte) error {
	if !isUUID(id) {
		return nil
	}
	return s.exec(ctx, "SaveEncryptedPamSessionKey", `UPDATE gateways_v2 SET "encryptedPamSessionKey" = @key WHERE id = @id`,
		pgx.NamedArgs{"id": id, "key": encryptedKey})
}

func (s *postgresGateways) Delete(ctx context.Context, id string) (*models.Gateway, error) {
	if !isUUID(id) {
		return nil, nil //nolint:nilnil // see package doc
	}
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM gateways_v2 AS g WHERE g.id = @id RETURNING `+gatewayColumns, pgx.NamedArgs{"id": id})
	deleted, err := oneGateway(rows, err)
	if isPgCode(err, pgForeignKeyViolation) {
		return nil, errutil.BadRequest("Failed to delete gateway because it is attached to active resources")
	}
	if err != nil {
		return nil, gatewayErr("Delete", err)
	}
	return deleted, nil
}

func (s *postgresGateways) ListOfflineDue(ctx context.Context) ([]OfflineCandidate, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT g.id::text, g."orgId"::text, g.name FROM gateways_v2 g WHERE `+offlineDue)
	if err != nil {
		return nil, gatewayErr("ListOfflineDue", err)
	}
	candidates, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (OfflineCandidate, error) {
		var c OfflineCandidate
		return c, row.Scan(&c.ID, &c.OrgID, &c.Name)
	})
	if err != nil {
		return nil, gatewayErr("ListOfflineDue", err)
	}
	return candidates, nil
}

// offlineClaimTimeoutMs bounds a claim so a lock held on a gateway row cannot stall the health cron.
const offlineClaimTimeoutMs = 30000

func (s *postgresGateways) ClaimOfflineAlerts(ctx context.Context, ids []string) ([]OfflineClaim, error) {
	valid := make([]string, 0, len(ids))
	for _, id := range ids {
		if isUUID(id) {
			valid = append(valid, id)
		}
	}
	if len(valid) == 0 {
		return []OfflineClaim{}, nil
	}
	timedOut := errutil.GatewayTimeout("Claiming gateway offline alerts timed out. The next health check run will retry.")
	if _, err := s.conn.Writer().Exec(ctx, `SELECT set_config('statement_timeout', @timeout, true)`,
		pgx.NamedArgs{"timeout": strconv.Itoa(offlineClaimTimeoutMs)}); err != nil {
		return nil, gatewayErr("ClaimOfflineAlerts", err)
	}
	rows, err := s.conn.Writer().Query(ctx, `UPDATE gateways_v2 AS g SET "healthAlertedAt" = NOW()
		WHERE g.id = ANY(@ids::uuid[]) AND `+offlineDue+`
		RETURNING g.id::text, g."orgId"::text, g.name, `+lastSeenSQL, pgx.NamedArgs{"ids": valid})
	if err != nil {
		if isPgCode(err, pgQueryCanceled) {
			return nil, timedOut.WithErr(err)
		}
		return nil, gatewayErr("ClaimOfflineAlerts", err)
	}
	claims, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (OfflineClaim, error) {
		var c OfflineClaim
		return c, row.Scan(&c.ID, &c.OrgID, &c.Name, &c.LastSeenAt)
	})
	if err != nil {
		if isPgCode(err, pgQueryCanceled) {
			return nil, timedOut.WithErr(err)
		}
		return nil, gatewayErr("ClaimOfflineAlerts", err)
	}
	return claims, nil
}

func (s *postgresGateways) ListUsageByRootOrg(ctx context.Context) ([]RootOrgUsage, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT COALESCE(o."rootOrgId", o.id)::text,
			count(*)::int,
			(count(*) FILTER (WHERE `+reachableSQL+`))::int,
			(count(*) FILTER (WHERE g."directAddress" IS NOT NULL AND g."relayId" IS NULL))::int,
			(count(*) FILTER (WHERE g."directAddress" IS NULL AND g."relayId" IS NOT NULL))::int,
			(count(*) FILTER (WHERE g."directAddress" IS NOT NULL AND g."relayId" IS NOT NULL))::int,
			(count(*) FILTER (WHERE g."cliVersion" IS NULL AND g."cliVersionReportedAt" IS NOT NULL))::int,
			(count(*) FILTER (WHERE g."cliVersion" IS NULL AND g."cliVersionReportedAt" IS NULL))::int,
			COALESCE(array_agg(DISTINCT g."cliVersion") FILTER (WHERE g."cliVersion" IS NOT NULL), '{}')
		FROM gateways_v2 g JOIN organizations o ON o.id = g."orgId"
		GROUP BY COALESCE(o."rootOrgId", o.id)`)
	if err != nil {
		return nil, gatewayErr("ListUsageByRootOrg", err)
	}
	usage, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (RootOrgUsage, error) {
		var u RootOrgUsage
		return u, row.Scan(&u.RootOrgID, &u.Gateways, &u.ReachableGateways, &u.DirectOnlyGateways, &u.RelayOnlyGateways,
			&u.DirectAndRelayGateways, &u.GatewaysWithUnreportedCLIVersion, &u.GatewaysWithUnknownCLIVersion, &u.CLIVersions)
	})
	if err != nil {
		return nil, gatewayErr("ListUsageByRootOrg", err)
	}
	return usage, nil
}
