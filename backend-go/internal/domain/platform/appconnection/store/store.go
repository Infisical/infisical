// Package store persists app connections (app_connections, github_app_connections) and answers
// what else still uses a connection.
// Spec: backend/src/domains/platform/app-connections/ce/data-access/{app-connection-store,connection-usage-store}.ts.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Filter narrows FindByIDs; zero fields do not filter.
type Filter struct {
	OrgID    uuid.UUID
	Provider models.Provider
}

// ListScope selects one project's connections (ProjectID set) or an organization's (OrgID).
type ListScope struct {
	OrgID     uuid.UUID
	ProjectID string
}

// GatewayTarget is one gateway or one gateway pool; exactly one field is set.
type GatewayTarget struct {
	GatewayID     uuid.UUID
	GatewayPoolID uuid.UUID
}

// Store is the app_connections table. Lookups return (nil, nil) when the row is absent.
type Store interface {
	// FindByID reads the replica unless from says otherwise.
	FindByID(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.AppConnection, error)
	FindByIDs(ctx context.Context, ids []uuid.UUID, filter Filter) ([]*models.AppConnection, error)
	// FindByName looks in the project when projectID is set, else among the org's own connections.
	FindByName(ctx context.Context, name string, orgID uuid.UUID, projectID string) (*models.AppConnection, error)
	// ListByProvider lists a project's connections, or the org's own (not its projects') ones.
	ListByProvider(ctx context.Context, provider models.Provider, scope ListScope) ([]*models.AppConnection, error)
	// ListWithDetails lists a project's connections, or every connection of the org including its
	// projects', skipping projects scheduled for deletion. An empty provider lists all.
	ListWithDetails(ctx context.Context, scope ListScope, provider models.Provider) ([]models.Listing, error)

	// Insert refuses a name already taken in the scope with a 400.
	Insert(ctx context.Context, connection *models.AppConnection) (*models.AppConnection, error)
	// Save writes the connection's changed fields. With ifCredentials set it is a compare-and-swap:
	// nothing is written, and nil returned, unless the stored ciphertext still equals it.
	Save(ctx context.Context, connection *models.AppConnection, ifCredentials []byte) (*models.AppConnection, error)
	// Delete refuses with a 400 saying what still uses the connection.
	Delete(ctx context.Context, id uuid.UUID) (*models.AppConnection, error)
	LockForUpdate(ctx context.Context, id uuid.UUID) error
	// LockExistingForKeyShare returns the ids that still exist, locked against deletion until the transaction ends.
	LockExistingForKeyShare(ctx context.Context, ids []uuid.UUID) ([]uuid.UUID, error)

	ListByGateway(ctx context.Context, target GatewayTarget) ([]models.GatewayConnection, error)
	CountByGateway(ctx context.Context, target GatewayTarget) (int, error)
	// CountInOrgTree counts the connections of a root org and its sub-orgs, skipping projects
	// scheduled for deletion. It guards a limit, so it reads the primary.
	CountInOrgTree(ctx context.Context, rootOrgID uuid.UUID) (int, error)
	CountByProject(ctx context.Context, projectID string) (int, error)

	// LinkGitHubApp mirrors the GitHub App a connection's credentials pick; nil removes the link
	// (the instance's shared app has no row). A deleted app is refused with a 400.
	LinkGitHubApp(ctx context.Context, connectionID uuid.UUID, gitHubAppID *uuid.UUID) error
	// CountConnectionsPerGitHubApp counts an org's connections per linked app. The uuid.Nil key
	// counts the GitHub App connections with no link, which use the instance's shared app.
	CountConnectionsPerGitHubApp(ctx context.Context, orgID uuid.UUID) (map[uuid.UUID]int, error)
}

// UsageStore answers what still uses a connection where no foreign key does. It reads other
// products' tables because none of their owners can answer inside our delete transaction yet.
type UsageStore interface {
	FindDevicePostureTemplateNames(ctx context.Context, connectionID uuid.UUID) ([]string, error)
	HasExternalCAValidatingThrough(ctx context.Context, connectionID uuid.UUID) (bool, error)
	FindPendingCertificateRequestIDsValidatingThrough(ctx context.Context, connectionID uuid.UUID, limit int) ([]string, error)
	CountUnrevokedHoneyTokens(ctx context.Context, connectionID uuid.UUID) (int, error)
}
