package service

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/emaildomain/models"
	"github.com/infisical/api/internal/domain/platform/emaildomain/store"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Permissions interface {
	AssertEmailDomains(context.Context, *auth.Identity, string) error
}

type Plans interface {
	GetPlan(context.Context, string) *license.Plan
	GetResourceLimits(context.Context, string) license.ResourceLimits
	InstancePlan() *license.Plan
}

type DNS interface {
	LookupTXT(ctx context.Context, name string) ([]string, error)
}

type Organizations interface {
	Exists(context.Context, uuid.UUID) (bool, error)
}
type Memberships interface {
	ListUserOrgIDs(context.Context, uuid.UUID) ([]uuid.UUID, error)
}

type Deps struct {
	Store         store.Store
	Tx            pgtx.Runner[store.Store]
	Permissions   Permissions
	Plans         Plans
	DNS           DNS
	Organizations Organizations
	Memberships   Memberships
	IsCloud       bool
	Now           func() time.Time
}
type Service struct{ deps Deps }

func New(_ context.Context, _ *slog.Logger, deps *Deps) *Service {
	d := *deps
	if d.Now == nil {
		d.Now = time.Now
	}
	return &Service{deps: d}
}
func (s *Service) now() time.Time { return s.deps.Now().UTC().Truncate(time.Millisecond) }

func hasSSO(p *license.Plan) bool {
	return p.Has(license.FeatureSamlSso) || p.Has(license.FeatureLdap) || p.Has(license.FeatureOidcSso)
}

func addPlanError() error {
	return errutil.BadRequest("Failed to add email domain due to plan restriction. Upgrade plan to use email domain verification.")
}

func (s *Service) List(ctx context.Context, actor *auth.Identity) ([]*models.Domain, error) {
	if err := s.deps.Permissions.AssertEmailDomains(ctx, actor, "read"); err != nil {
		return nil, err
	}
	return s.deps.Store.ListByOrg(ctx, actor.OrgID, pgtx.Replica)
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, name string) (*models.Domain, error) {
	if err := s.deps.Permissions.AssertEmailDomains(ctx, actor, "create"); err != nil {
		return nil, err
	}
	org := actor.OrgID.String()
	if !hasSSO(s.deps.Plans.GetPlan(ctx, org)) {
		return nil, addPlanError()
	}
	limits := s.deps.Plans.GetResourceLimits(ctx, org)
	d, err := models.NewDomain(actor.OrgID, name, s.now())
	if err != nil {
		return nil, err
	}
	var saved *models.Domain
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if err := st.LockClaim(ctx); err != nil {
			return err
		}
		if limits.Max(license.ResourceEmailDomainsPerOrg) != nil {
			root := actor.RootOrgID
			if root == uuid.Nil {
				root = actor.OrgID
			}
			n, err := st.CountInOrgTree(ctx, root)
			if err != nil {
				return err
			}
			if err := limits.AssertWithin(license.ResourceEmailDomainsPerOrg, n, 1, func(maximum int) string {
				return fmt.Sprintf("Your organization and its sub-organizations already have the maximum of %d email domains. Delete email domains you no longer use before adding another.", maximum)
			}); err != nil {
				return err
			}
		}
		existing, err := st.ListByName(ctx, d.Name(), pgtx.Primary)
		if err != nil {
			return err
		}
		if err := models.AssertClaimable(actor.OrgID, existing); err != nil {
			return err
		}
		saved, err = st.Insert(ctx, d)
		return err
	})
	return saved, err
}

func (s *Service) findInOrg(ctx context.Context, org, id uuid.UUID) (*models.Domain, error) {
	d, err := s.deps.Store.Find(ctx, id, &org)
	if err == nil && d == nil {
		return nil, errutil.NotFound("Email domain not found.")
	}
	return d, err
}

func (s *Service) Verify(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Domain, error) {
	if err := s.deps.Permissions.AssertEmailDomains(ctx, actor, "verify-domain"); err != nil {
		return nil, err
	}
	if !hasSSO(s.deps.Plans.GetPlan(ctx, actor.OrgID.String())) {
		return nil, errutil.BadRequest("Failed to verify email domain due to plan restriction. Upgrade plan to use email domain verification.").WithName("EMAIL_DOMAIN_PLAN_RESTRICTED")
	}
	d, err := s.findInOrg(ctx, actor.OrgID, id)
	if err != nil {
		return nil, err
	}
	active, err := d.StartVerification(s.now())
	if err != nil {
		return nil, err
	}
	if !active {
		if _, err := s.deps.Store.Save(ctx, d); err != nil {
			return nil, err
		}
		return nil, models.VerificationExpired()
	}
	txt, err := s.deps.DNS.LookupTXT(ctx, d.RecordName())
	if err != nil {
		return nil, errutil.BadRequest("Failed to resolve DNS records for the domain. Please verify the DNS TXT record exists and try again. DNS changes may take time to propagate.").WithName("EMAIL_DOMAIN_DNS_LOOKUP_FAILED").WithErr(err)
	}
	if err := d.Confirm(txt, s.now()); err != nil {
		return nil, err
	}
	var saved *models.Domain
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if err := st.LockClaim(ctx); err != nil {
			return err
		}
		existing, err := st.ListByName(ctx, d.Name(), pgtx.Primary)
		if err != nil {
			return err
		}
		if err := models.AssertUnverified(existing); err != nil {
			return errutil.BadRequest("This domain is already verified by an organization.").WithName(models.AlreadyVerified)
		}
		saved, err = st.Save(ctx, d)
		if err == nil && saved == nil {
			return errutil.InternalServer("Email domain disappeared during verification")
		}
		return err
	})
	return saved, err
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Domain, error) {
	if err := s.deps.Permissions.AssertEmailDomains(ctx, actor, "delete"); err != nil {
		return nil, err
	}
	d, err := s.findInOrg(ctx, actor.OrgID, id)
	if err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if d.IsVerified() {
			if err := st.LockClaim(ctx); err != nil {
				return err
			}
			flags, err := st.OrgFlags(ctx, []uuid.UUID{actor.OrgID}, pgtx.Primary)
			if err != nil {
				return err
			}
			if len(flags) > 0 && flags[0].SSO {
				n, err := st.CountVerified(ctx, actor.OrgID, pgtx.Primary)
				if err != nil {
					return err
				}
				if n <= 1 {
					return errutil.BadRequest("Email domain '%s' is the organization's only verified domain and SSO enforcement is on. Turn off SSO enforcement before deleting it.", d.Name())
				}
			}
		}
		return st.Delete(ctx, id)
	})
	if err != nil {
		return nil, err
	}
	return d, nil
}

func (s *Service) ListAdmin(ctx context.Context, actor *auth.Identity, q store.Query) ([]store.AdminEntry, int, error) {
	if err := auth.RequireSuperAdmin(actor); err != nil {
		return nil, 0, err
	}
	return s.deps.Store.ListAdmin(ctx, q)
}

func (s *Service) CreateAdmin(ctx context.Context, actor *auth.Identity, org uuid.UUID, name string) (*models.Domain, error) {
	if err := auth.RequireSuperAdmin(actor); err != nil {
		return nil, err
	}
	ok, err := s.deps.Organizations.Exists(ctx, org)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errutil.NotFound("Organization with ID '%s' not found", org)
	}
	if !s.deps.IsCloud && !hasSSO(s.deps.Plans.InstancePlan()) {
		return nil, addPlanError()
	}
	d := models.NewAdminDomain(org, name, s.now())
	var saved *models.Domain
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if err := st.LockClaim(ctx); err != nil {
			return err
		}
		existing, err := st.ListByName(ctx, d.Name(), pgtx.Primary)
		if err != nil {
			return err
		}
		if err := models.AssertUnverified(existing); err != nil {
			return err
		}
		saved, err = st.Insert(ctx, d)
		return err
	})
	return saved, err
}
func (s *Service) DeleteAdmin(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Domain, error) {
	if err := auth.RequireSuperAdmin(actor); err != nil {
		return nil, err
	}
	d, err := s.deps.Store.Find(ctx, id, nil)
	if err != nil {
		return nil, err
	}
	if d == nil {
		return nil, errutil.NotFound("Email domain with ID '%s' not found", id)
	}
	if err := s.deps.Store.Delete(ctx, id); err != nil {
		return nil, err
	}
	return d, nil
}
