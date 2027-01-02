package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgresPools struct{ conn pgtx.Conn }

// NewPostgresPools returns the Pools store backed by gateway_pools and gateway_pool_memberships.
func NewPostgresPools(conn pgtx.Conn) Pools { return &postgresPools{conn: conn} }

const poolColumns = `p.id::text AS id, p."orgId"::text AS "orgId", p.name, p."createdAt", p."updatedAt"`

type poolRow struct {
	ID        string    `db:"id"`
	OrgID     string    `db:"orgId"`
	Name      string    `db:"name"`
	CreatedAt time.Time `db:"createdAt"`
	UpdatedAt time.Time `db:"updatedAt"`
}

func (r *poolRow) model() *models.Pool {
	return models.RestorePool(models.PoolRecord{ID: r.ID, OrgID: r.OrgID, Name: r.Name, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt})
}

const membershipColumns = `id::text, "gatewayPoolId"::text, "gatewayId"::text, "createdAt", "updatedAt"`

func poolErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query gateway pools").WithErrf("gatewaypool.%s: %w", op, err)
}

func poolNameTaken(name string) error {
	return errutil.BadRequest("A gateway pool named \"%s\" already exists in this organization.", name)
}

func onePool(rows pgx.Rows, queryErr error) (*models.Pool, error) {
	if queryErr != nil {
		return nil, queryErr
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[poolRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see package doc
	}
	if err != nil {
		return nil, err
	}
	return r.model(), nil
}

func (s *postgresPools) FindByID(ctx context.Context, id string) (*models.Pool, error) {
	if !isUUID(id) {
		return nil, nil //nolint:nilnil // see package doc
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+poolColumns+` FROM gateway_pools p WHERE p.id = @id`, pgx.NamedArgs{"id": id})
	pool, err := onePool(rows, err)
	if err != nil {
		return nil, poolErr("FindByID", err)
	}
	return pool, nil
}

func (s *postgresPools) FindInOrg(ctx context.Context, id, orgID string) (*models.Pool, error) {
	if !isUUID(id) || !isUUID(orgID) {
		return nil, nil //nolint:nilnil // see package doc
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+poolColumns+` FROM gateway_pools p WHERE p.id = @id AND p."orgId" = @orgId`,
		pgx.NamedArgs{"id": id, "orgId": orgID})
	pool, err := onePool(rows, err)
	if err != nil {
		return nil, poolErr("FindInOrg", err)
	}
	return pool, nil
}

func (s *postgresPools) ListByOrgWithDetails(ctx context.Context, orgID string) ([]PoolDetails, error) {
	if !isUUID(orgID) {
		return []PoolDetails{}, nil
	}
	type row struct {
		poolRow
		MemberCount        int      `db:"memberCount"`
		HealthyMemberCount int      `db:"healthyMemberCount"`
		MemberGatewayIDs   []string `db:"memberGatewayIds"`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+poolColumns+`,
			COUNT(DISTINCT m."gatewayId")::int AS "memberCount",
			COUNT(DISTINCT CASE WHEN `+reachableSQL+` THEN m."gatewayId" END)::int AS "healthyMemberCount",
			COALESCE(array_agg(DISTINCT m."gatewayId"::text) FILTER (WHERE m."gatewayId" IS NOT NULL), '{}') AS "memberGatewayIds"
		FROM gateway_pools p
		LEFT JOIN gateway_pool_memberships m ON p.id = m."gatewayPoolId"
		LEFT JOIN gateways_v2 g ON m."gatewayId" = g.id
		WHERE p."orgId" = @orgId GROUP BY p.id ORDER BY p.name ASC`, pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, poolErr("ListByOrgWithDetails", err)
	}
	collected, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, poolErr("ListByOrgWithDetails", err)
	}
	details := make([]PoolDetails, 0, len(collected))
	for i := range collected {
		details = append(details, PoolDetails{
			Pool: collected[i].model(), MemberCount: collected[i].MemberCount,
			HealthyMemberCount: collected[i].HealthyMemberCount, MemberGatewayIDs: collected[i].MemberGatewayIDs,
		})
	}
	return details, nil
}

func (s *postgresPools) ListMembers(ctx context.Context, poolID string) ([]PoolMember, error) {
	if !isUUID(poolID) {
		return []PoolMember{}, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT g.id::text, g.name, g."relayId"::text, g.heartbeat, g."heartbeatTTL",
			g."directAddress", g."directHeartbeat"
		FROM gateway_pool_memberships m JOIN gateways_v2 g ON m."gatewayId" = g.id
		WHERE m."gatewayPoolId" = @poolId`, pgx.NamedArgs{"poolId": poolID})
	if err != nil {
		return nil, poolErr("ListMembers", err)
	}
	members, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (PoolMember, error) {
		var m PoolMember
		return m, row.Scan(&m.ID, &m.Name, &m.RelayID, &m.Heartbeat, &m.HeartbeatTTL, &m.DirectAddress, &m.DirectHeartbeat)
	})
	if err != nil {
		return nil, poolErr("ListMembers", err)
	}
	return members, nil
}

func (s *postgresPools) ListHealthyMembers(ctx context.Context, poolID string) ([]*models.Gateway, error) {
	if !isUUID(poolID) {
		return []*models.Gateway{}, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+gatewayColumns+`
		FROM gateway_pool_memberships m JOIN gateways_v2 g ON m."gatewayId" = g.id
		WHERE m."gatewayPoolId" = @poolId AND `+reachableSQL, pgx.NamedArgs{"poolId": poolID})
	gateways, err := manyGateways(rows, err)
	if err != nil {
		return nil, poolErr("ListHealthyMembers", err)
	}
	return gateways, nil
}

func (s *postgresPools) ListPoolIDsForGateway(ctx context.Context, gatewayID string) ([]string, error) {
	if !isUUID(gatewayID) {
		return []string{}, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT "gatewayPoolId"::text FROM gateway_pool_memberships WHERE "gatewayId" = @gatewayId`,
		pgx.NamedArgs{"gatewayId": gatewayID})
	if err != nil {
		return nil, poolErr("ListPoolIDsForGateway", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, poolErr("ListPoolIDsForGateway", err)
	}
	return ids, nil
}

func (s *postgresPools) Insert(ctx context.Context, pool *models.Pool) (*models.Pool, error) {
	rec := pool.Record()
	rows, err := s.conn.Writer().Query(ctx, `INSERT INTO gateway_pools AS p (id, "orgId", name, "createdAt", "updatedAt")
		VALUES (@id, @orgId, @name, @createdAt, @updatedAt) RETURNING `+poolColumns, pgx.NamedArgs{
		"id": rec.ID, "orgId": rec.OrgID, "name": rec.Name, "createdAt": rec.CreatedAt, "updatedAt": rec.UpdatedAt,
	})
	inserted, err := onePool(rows, err)
	if isPgCode(err, pgUniqueViolation) {
		return nil, poolNameTaken(rec.Name)
	}
	if err != nil {
		return nil, poolErr("Insert", err)
	}
	return inserted, nil
}

func (s *postgresPools) CountInOrgTree(ctx context.Context, orgID string) (int, error) {
	if !isUUID(orgID) {
		return 0, nil
	}
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(id)::int FROM gateway_pools WHERE "orgId" IN (`+orgTreeSQL+`)`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&count)
	if err != nil {
		return 0, poolErr("CountInOrgTree", err)
	}
	return count, nil
}

func (s *postgresPools) Rename(ctx context.Context, id, name string) (*models.Pool, error) {
	if !isUUID(id) {
		return nil, nil //nolint:nilnil // see package doc
	}
	rows, err := s.conn.Writer().Query(ctx, `UPDATE gateway_pools AS p SET name = @name WHERE p.id = @id RETURNING `+poolColumns,
		pgx.NamedArgs{"id": id, "name": name})
	renamed, err := onePool(rows, err)
	if isPgCode(err, pgUniqueViolation) {
		return nil, poolNameTaken(name)
	}
	if err != nil {
		return nil, poolErr("Rename", err)
	}
	return renamed, nil
}

func (s *postgresPools) Delete(ctx context.Context, pool *models.Pool) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM gateway_pools WHERE id = @id`, pgx.NamedArgs{"id": pool.ID()})
	if isPgCode(err, pgForeignKeyViolation) {
		return errutil.BadRequest("Cannot delete pool \"%s\" because it is referenced by one or more consumer configurations. Remove the pool reference from those configs first.", pool.Name())
	}
	if err != nil {
		return poolErr("Delete", err)
	}
	return nil
}

func scanMembership(row pgx.CollectableRow) (models.PoolMembership, error) {
	var m models.PoolMembership
	return m, row.Scan(&m.ID, &m.GatewayPoolID, &m.GatewayID, &m.CreatedAt, &m.UpdatedAt)
}

func (s *postgresPools) AddMember(ctx context.Context, poolID, gatewayID string) (*models.PoolMembership, error) {
	rows, err := s.conn.Writer().Query(ctx, `INSERT INTO gateway_pool_memberships ("gatewayPoolId", "gatewayId")
		VALUES (@poolId, @gatewayId) RETURNING `+membershipColumns, pgx.NamedArgs{"poolId": poolID, "gatewayId": gatewayID})
	if err == nil {
		var membership models.PoolMembership
		membership, err = pgx.CollectExactlyOneRow(rows, scanMembership)
		if err == nil {
			return &membership, nil
		}
	}
	if isPgCode(err, pgUniqueViolation) {
		return nil, errutil.BadRequest("This gateway is already a member of the pool.")
	}
	return nil, poolErr("AddMember", err)
}

func (s *postgresPools) RemoveMember(ctx context.Context, poolID, gatewayID string) (*models.PoolMembership, error) {
	if !isUUID(poolID) || !isUUID(gatewayID) {
		return nil, nil //nolint:nilnil // see package doc
	}
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM gateway_pool_memberships WHERE "gatewayPoolId" = @poolId AND "gatewayId" = @gatewayId
		RETURNING `+membershipColumns, pgx.NamedArgs{"poolId": poolID, "gatewayId": gatewayID})
	if err != nil {
		return nil, poolErr("RemoveMember", err)
	}
	membership, err := pgx.CollectExactlyOneRow(rows, scanMembership)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // see package doc
	}
	if err != nil {
		return nil, poolErr("RemoveMember", err)
	}
	return &membership, nil
}
