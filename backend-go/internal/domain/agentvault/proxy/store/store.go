// Package store reads and writes agent_vault_proxies rows of type proxy.
package store

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ErrNameTaken is returned when a write hits the (projectId, type, name) unique index.
var ErrNameTaken = errors.New("agent vault proxy name taken")

type OrderBy string

const (
	OrderByName      OrderBy = "name"
	OrderByCreatedAt OrderBy = "createdAt"
)

type ListFilter struct {
	ProjectID  string
	Search     string
	OrderBy    OrderBy
	Descending bool
	Limit      int
	Offset     int
}

// Store holds proxies. Lookups return (nil, nil) when the row is absent.
type Store interface {
	Create(ctx context.Context, proxy *models.Proxy) (*models.Proxy, error)
	FindInProject(ctx context.Context, id uuid.UUID, projectID string, from pgtx.ReadFrom) (*models.Proxy, error)
	FindByName(ctx context.Context, projectID, name string) (*models.Proxy, error)
	CountByProject(ctx context.Context, projectID string) (int, error)
	List(ctx context.Context, filter ListFilter) ([]*models.Proxy, int, error)
	Save(ctx context.Context, proxy *models.Proxy) (*models.Proxy, error)
	Delete(ctx context.Context, id uuid.UUID) error
	// LockProjectForCreate serialises creates in one project so two can't both slip under the cap.
	LockProjectForCreate(ctx context.Context, projectID string) error
}
