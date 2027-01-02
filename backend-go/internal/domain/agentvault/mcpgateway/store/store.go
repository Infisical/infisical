// Package store reads and writes agent_vault_proxies rows of type mcp-gateway.
package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/mcpgateway/models"
	proxystore "github.com/infisical/api/internal/domain/agentvault/proxy/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ErrNameTaken is returned when a write hits the (projectId, type, name) unique index.
var ErrNameTaken = errors.New("agent vault MCP gateway name taken")

type ListFilter struct {
	ProjectID      string
	Search         string
	OrderBy        proxystore.OrderBy
	Descending     bool
	Limit          int
	Offset         int
	ExcludeManaged bool
	From           pgtx.ReadFrom
}

// Store holds MCP gateways. Lookups return (nil, nil) when the row is absent.
type Store interface {
	Create(ctx context.Context, gateway *models.Gateway) (*models.Gateway, error)
	FindInProject(ctx context.Context, id uuid.UUID, projectID string, from pgtx.ReadFrom) (*models.Gateway, error)
	FindByName(ctx context.Context, projectID, name string) (*models.Gateway, error)
	// FindProjectUsingPublicURL names the project of another MCP gateway in the org at publicURL, "" when none is.
	FindProjectUsingPublicURL(ctx context.Context, orgID, publicURL string, excludeID *uuid.UUID) (string, error)
	// CountByProject counts self-hosted gateways: the managed one is not counted against the cap.
	CountByProject(ctx context.Context, projectID string) (int, error)
	List(ctx context.Context, filter ListFilter) ([]*models.Gateway, int, error)
	// EnsureManaged creates the project's managed MCP gateway when it has none, reporting whether it did.
	EnsureManaged(ctx context.Context, projectID string) (bool, error)
	Save(ctx context.Context, gateway *models.Gateway) (*models.Gateway, error)
	// LockForUpdate locks the row, reporting whether it exists.
	LockForUpdate(ctx context.Context, id uuid.UUID) (bool, error)
	Delete(ctx context.Context, id uuid.UUID) error
	// LockProjectForCreate serialises creates in one project so two can't both slip under the cap.
	LockProjectForCreate(ctx context.Context, projectID string) error
	// LockOrgPublicURLs serialises writes that set a public URL in one org: nothing in the schema makes a URL
	// unique within an org, since the row has no org column.
	LockOrgPublicURLs(ctx context.Context, orgID string) error
}

// AppSessions revokes the app sessions signed in through an MCP gateway.
type AppSessions interface {
	RevokeActiveByMcpGateway(ctx context.Context, gatewayID uuid.UUID, at time.Time) (int, error)
}
