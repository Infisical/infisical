package apiauth

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

// ScimToken is the part of a scim_tokens row token validation reads.
type ScimToken struct {
	ID        string
	OrgID     string
	TTLDays   int64
	CreatedAt time.Time
}

// IsExpired ports ScimToken.isExpired: a ttl of zero or less never expires.
func (t *ScimToken) IsExpired(now time.Time) bool {
	if t.TTLDays <= 0 {
		return false
	}
	return now.After(t.CreatedAt.Add(time.Duration(t.TTLDays) * 24 * time.Hour))
}

// ResourceToken is the row a gateway, relay, KMIP server or Agent Vault proxy
// token is checked against. OrgID is empty for an instance relay.
type ResourceToken struct {
	ID           string
	OrgID        string
	TokenVersion int
}

// ResourceTokenStore reads the rows non-user, non-identity tokens are checked
// against. Lookups return (nil, nil) when the row is absent.
type ResourceTokenStore interface {
	FindScimToken(ctx context.Context, id string) (*ScimToken, error)
	FindGateway(ctx context.Context, id string) (*ResourceToken, error)
	FindRelay(ctx context.Context, id string) (*ResourceToken, error)
	FindKmipServer(ctx context.Context, id, orgID string) (*ResourceToken, error)
	// FindAgentVaultProxy leaves out managed MCP gateways, which a proxy
	// token never authenticates as (getProxyForAuth).
	FindAgentVaultProxy(ctx context.Context, id string) (*ResourceToken, error)
}

// TODO(port): user-federation, gateway, kmip, agent-vault — these read the
// owners' tables directly until their domains expose a token lookup.
type postgresResourceTokenStore struct{ db pg.DB }

func NewPostgresResourceTokenStore(db pg.DB) ResourceTokenStore {
	return &postgresResourceTokenStore{db: db}
}

func (s *postgresResourceTokenStore) FindScimToken(ctx context.Context, id string) (*ScimToken, error) {
	var t ScimToken
	err := s.db.Replica().QueryRow(ctx,
		`SELECT id, "orgId"::text, "ttlDays", "createdAt" FROM scim_tokens WHERE id = @id`,
		pgx.NamedArgs{"id": id}).Scan(&t.ID, &t.OrgID, &t.TTLDays, &t.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find SCIM token").WithErrf("FindScimToken(id=%s): %w", id, err)
	}
	return &t, nil
}

func (s *postgresResourceTokenStore) FindGateway(ctx context.Context, id string) (*ResourceToken, error) {
	return s.findResource(ctx, "FindGateway",
		`SELECT id::text, "orgId"::text, "tokenVersion" FROM gateways_v2 WHERE id::text = @id`, pgx.NamedArgs{"id": id})
}

func (s *postgresResourceTokenStore) FindRelay(ctx context.Context, id string) (*ResourceToken, error) {
	return s.findResource(ctx, "FindRelay",
		`SELECT id::text, COALESCE("orgId"::text, ''), "tokenVersion" FROM relays WHERE id::text = @id`, pgx.NamedArgs{"id": id})
}

func (s *postgresResourceTokenStore) FindKmipServer(ctx context.Context, id, orgID string) (*ResourceToken, error) {
	return s.findResource(ctx, "FindKmipServer",
		`SELECT id::text, "orgId"::text, "tokenVersion" FROM kmip_servers WHERE id::text = @id AND "orgId"::text = @orgId`,
		pgx.NamedArgs{"id": id, "orgId": orgID})
}

func (s *postgresResourceTokenStore) FindAgentVaultProxy(ctx context.Context, id string) (*ResourceToken, error) {
	return s.findResource(ctx, "FindAgentVaultProxy", `
		SELECT p.id::text, projects."orgId"::text, p."tokenVersion"
		FROM agent_vault_proxies p JOIN projects ON projects.id = p."projectId"
		WHERE p.id::text = @id AND p.hosting <> 'managed'`, pgx.NamedArgs{"id": id})
}

func (s *postgresResourceTokenStore) findResource(ctx context.Context, op, query string, args pgx.NamedArgs) (*ResourceToken, error) {
	var r ResourceToken
	err := s.db.Replica().QueryRow(ctx, query, args).Scan(&r.ID, &r.OrgID, &r.TokenVersion)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to authenticate token").WithErrf("%s(id=%s): %w", op, args["id"], err)
	}
	return &r, nil
}
