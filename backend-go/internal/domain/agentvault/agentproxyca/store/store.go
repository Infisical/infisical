// Package store persists each organization's Agent Proxy root CA in org_agent_proxy_config.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/agentproxyca/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Store reads and creates root CAs. A missing row is not an error.
type Store interface {
	FindByOrg(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error)
	Create(ctx context.Context, config *models.Config) (*models.Config, error)
	// LockOrgInit serialises root CA creation for one org until the transaction ends.
	LockOrgInit(ctx context.Context, orgID uuid.UUID) error
}
