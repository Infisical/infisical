package service

import (
	"context"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/emaildomain/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func emailDomain(email string) string {
	_, rest, ok := strings.Cut(email, "@")
	if !ok {
		return ""
	}
	d, _, _ := strings.Cut(rest, "@")
	return models.Normalize(d)
}

func (s *Service) HasVerifiedDomain(ctx context.Context, org uuid.UUID) (bool, error) {
	// SSO config requests must see the verification that just committed.
	n, err := s.deps.Store.CountVerified(ctx, org, pgtx.Primary)
	return n > 0, err
}

func (s *Service) ListVerifiedDomains(ctx context.Context, org uuid.UUID, from pgtx.ReadFrom) ([]string, error) {
	rows, err := s.deps.Store.ListByRootOrgOf(ctx, org, from)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(rows))
	for _, d := range rows {
		if d.IsVerified() {
			out = append(out, strings.ToLower(d.Name()))
		}
	}
	return out, nil
}

func (s *Service) FindVerifiedDomainOrgID(ctx context.Context, name string) (*uuid.UUID, error) {
	rows, err := s.deps.Store.ListByName(ctx, models.Normalize(name), pgtx.Replica)
	if err != nil {
		return nil, err
	}
	for _, d := range rows {
		if d.IsVerified() {
			id := d.OrgID()
			return &id, nil
		}
	}
	return nil, nil
}

func (s *Service) IsDomainSSOEnforced(ctx context.Context, name string) (bool, error) {
	org, err := s.FindVerifiedDomainOrgID(ctx, name)
	if err != nil || org == nil {
		return false, err
	}
	flags, err := s.deps.Store.OrgFlags(ctx, []uuid.UUID{*org}, pgtx.Replica)
	return len(flags) > 0 && flags[0].SSO, err
}

func (s *Service) IsEmailDomainOwnedBy(ctx context.Context, email string, org uuid.UUID) (bool, error) {
	name := emailDomain(email)
	if name == "" {
		return false, nil
	}
	d, err := s.findVerifiedInOrg(ctx, name, org)
	return d != nil, err
}

func (s *Service) VerifyEmailDomainOwnership(ctx context.Context, email string, org uuid.UUID) (*models.Domain, error) {
	name := emailDomain(email)
	if name == "" {
		return nil, errutil.BadRequest("Invalid email address")
	}
	d, err := s.findVerifiedInOrg(ctx, name, org)
	if err == nil && d == nil {
		return nil, errutil.BadRequest("The email you attempted to login in with is not a part of the accepted domains of the selected organization. Please consult with your organization admin for further assistance.")
	}
	return d, err
}

func (s *Service) findVerifiedInOrg(ctx context.Context, name string, org uuid.UUID) (*models.Domain, error) {
	rows, err := s.deps.Store.ListByName(ctx, name, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	for _, d := range rows {
		if d.IsVerified() && d.OrgID() == org {
			return d, nil
		}
	}
	return nil, nil
}

func (s *Service) FindManagedEmailReason(ctx context.Context, user uuid.UUID, username string) (string, error) {
	ids, err := s.deps.Memberships.ListUserOrgIDs(ctx, user)
	if err != nil || len(ids) == 0 {
		return "", err
	}
	flags, err := s.deps.Store.OrgFlags(ctx, ids, pgtx.Replica)
	if err != nil {
		return "", err
	}
	var enforced []uuid.UUID
	for _, org := range flags {
		if org.SCIM {
			return "Email changes are disabled because SCIM is enabled for one or more of your organizations", nil
		}
		if org.SSO {
			enforced = append(enforced, org.ID)
		}
	}
	if len(enforced) == 0 {
		return "", nil
	}
	name := emailDomain(username)
	if name == "" {
		return "", nil
	}
	rows, err := s.deps.Store.ListByName(ctx, name, pgtx.Replica)
	if err != nil {
		return "", err
	}
	for _, d := range rows {
		if d.IsVerified() && slices.Contains(enforced, d.OrgID()) {
			return "Email changes are disabled because your address is on a domain belonging to an organization that enforces SSO. Your email address is managed by your identity provider.", nil
		}
	}
	return "", nil
}
