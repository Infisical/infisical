// Package store reads secret access requests out of the shared approvals tables.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
)

type Filter struct {
	ProjectID   string
	PolicyID    *string
	RequesterID *string
	EnvSlug     *string
}

type Store interface {
	FindByID(ctx context.Context, requestID string) (*models.Request, error)
	Find(ctx context.Context, f Filter) ([]*models.Request, error)
	FindPending(ctx context.Context, policyID, requesterID string) ([]*models.Request, error)
	GrantsByRequestIDs(ctx context.Context, requestIDs []string) ([]models.Grant, error)
	ApprovalsByRequestIDs(ctx context.Context, requestIDs []string) ([]models.Approval, error)
	PrivilegesByGrantIDs(ctx context.Context, grantIDs []string) ([]models.Privilege, error)
	GroupMembers(ctx context.Context, groupIDs []string) ([]models.GroupMember, error)
	UsersByIDs(ctx context.Context, userIDs []string) ([]models.User, error)
	OrgMemberships(ctx context.Context, orgID string, userIDs []string) ([]models.OrgMembership, error)
}
