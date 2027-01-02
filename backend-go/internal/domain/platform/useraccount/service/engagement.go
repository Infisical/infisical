package service

import (
	"context"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Wish is a user's feature request as the support desk files it.
type Wish struct {
	Title          string
	BodyHTML       string
	RequesterEmail string
	RequesterName  string
}

// SupportDesk is the external system wishes are filed with.
type SupportDesk interface {
	IsConfigured() bool
	FileWish(ctx context.Context, wish Wish) error
}

// OrgNames resolves an organization's display name; found is false when it does not exist.
type OrgNames interface {
	FindOrgName(ctx context.Context, orgID string) (name string, found bool, err error)
}

func (s *Service) FileWish(ctx context.Context, userID, orgID, text string) error {
	user, err := s.deps.Store.FindByID(ctx, userID, pgtx.Replica)
	if err != nil {
		return err
	}
	orgName, orgFound, err := s.deps.Orgs.FindOrgName(ctx, orgID)
	if err != nil {
		return err
	}
	if user == nil {
		return errutil.NotFound("User with ID '%s' not found", userID)
	}
	if !orgFound {
		return errutil.NotFound("Organization with ID '%s' not found", orgID)
	}
	if !s.deps.SupportDesk.IsConfigured() {
		return errutil.InternalServer("Pylon is not configured.")
	}
	requesterName := user.FullName() + " (" + orgName + ")"
	if err := s.deps.SupportDesk.FileWish(ctx, Wish{
		Title:          "New Wish From: " + requesterName,
		BodyHTML:       text,
		RequesterEmail: user.Email(),
		RequesterName:  requesterName,
	}); err != nil {
		return errutil.InternalServer("Failed to file the wish").WithErr(err)
	}
	return nil
}
