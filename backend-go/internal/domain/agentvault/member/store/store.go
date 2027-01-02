// Package store reads an Agent Vault project's members and the organization's actors who could join it.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/agentvault/member/models"
)

type ListFilter struct {
	ProjectID string
	OrgID     string
	// Types is never empty: the service answers an empty set itself.
	Types  []models.Type
	Search string
	Limit  int
	Offset int
}

type Store interface {
	ListMembers(ctx context.Context, f ListFilter) ([]models.Member, int, error)
	// ListAvailable lists the organization's active actors who are not members yet. Ghost users and identities
	// scoped to any project are left out.
	ListAvailable(ctx context.Context, f ListFilter) ([]models.Actor, int, error)
}
