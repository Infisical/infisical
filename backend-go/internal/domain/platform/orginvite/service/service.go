package service

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"log/slog"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	org "github.com/infisical/api/internal/domain/platform/organizations/models"
	perm "github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/orginvite/models"
	"github.com/infisical/api/internal/domain/platform/orginvite/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/password"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/validate"
)

type Organizations interface {
	FindAnyOrganization(context.Context, uuid.UUID) (*org.Organization, error)
}
type Permissions interface {
	GetOrgPermission(context.Context, *auth.Identity, uuid.UUID, perm.ActionScope) (*perm.Permission, error)
	BoundedRolePermissions(context.Context, uuid.UUID, []string) ([]perm.RolePermission, error)
	GrantPermissions(context.Context, ac.Actor, string, uuid.UUID) ([]*casl.Ability, error)
}
type Plans interface {
	GetPlan(context.Context, string) *license.Plan
	GetSeatUsage(context.Context, string) (license.SeatUsage, error)
}
type Policy interface {
	EmailLoginEnabled(context.Context) (bool, error)
	Projects(context.Context, uuid.UUID, []string) ([]models.Project, error)
	SSOSettings(context.Context, uuid.UUID) (enforced, adminBypass bool, err error)
}
type Mail interface {
	Send(context.Context, *models.User, string, string, string) error
}
type Deps struct {
	Store               store.Store
	Tx                  pgtx.Runner[store.Store]
	Organizations       Organizations
	Permissions         Permissions
	Plans               Plans
	Policy              Policy
	Mail                Mail
	SMTP, Cloud         bool
	SiteURL, AuthSecret string
	SignupLifetime      time.Duration
	SaltRounds          int
}
type Service struct {
	deps *Deps
	log  *slog.Logger
}

func New(_ context.Context, log *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, log: log}
}

func (s *Service) organization(ctx context.Context, id uuid.UUID) (*org.Organization, error) {
	o, err := s.deps.Organizations.FindAnyOrganization(ctx, id)
	if err == nil && o == nil {
		err = errutil.NotFound("Organization with ID '%s' not found", id)
	}
	return o, err
}

func (s *Service) Invite(ctx context.Context, actor *auth.Identity, emails []string, role string, projects []string, pam bool) (*models.Result, error) {
	if validate.IsDisposableEmail(emails...) {
		return nil, errutil.BadRequest("Disposable emails are not allowed")
	}
	o, err := s.organization(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	var candidates []string
	seen := make(map[string]bool)
	for _, address := range emails {
		email := validate.NormalizeEmail(address)
		if seen[email] {
			continue
		}
		seen[email] = true
		user, err := s.deps.Store.FindUser(ctx, email)
		if err != nil {
			return nil, err
		}
		if user != nil {
			m, err := s.deps.Store.FindMembership(ctx, o.ID(), user.ID)
			if err != nil {
				return nil, err
			}
			if m != nil {
				continue
			}
		}
		candidates = append(candidates, email)
	}
	if len(candidates) == 0 {
		return s.projectResult(ctx, o.ID(), projects, pam, nil)
	}
	p, err := s.deps.Permissions.GetOrgPermission(ctx, actor, o.ID(), perm.ScopeAny)
	if err != nil {
		return nil, err
	}
	if err := p.Assert(perm.MemberActionCreate, perm.SubjectMember, nil); err != nil {
		return nil, err
	}
	bounds, err := s.deps.Permissions.BoundedRolePermissions(ctx, o.ID(), []string{role})
	if err != nil {
		return nil, err
	}
	target := make([]casl.RolePermission, 0, len(bounds))
	for _, b := range bounds {
		target = append(target, casl.RolePermission{RoleSlug: b.Slug, Permission: b.Permission})
	}
	if err := p.AssertCanGrant(casl.BoundsCheck{Actions: []string{perm.MemberActionGrantPrivileges}, Subject: perm.SubjectMember,
		Message: "Failed to assign the requested role to a new org member"}, target); err != nil {
		return nil, err
	}
	plan := s.deps.Plans.GetPlan(ctx, o.ID().String())
	if plan.IsLimited(license.LimitIdentities) {
		usage, err := s.deps.Plans.GetSeatUsage(ctx, o.ID().String())
		if err != nil {
			return nil, err
		}
		if err := usage.AssertAvailable(plan, ""); err != nil {
			return nil, err
		}
		if plan.Exceeds(license.LimitIdentities, usage.IdentitiesUsed, len(candidates)) {
			return nil, errutil.BadRequest("Not enough identity seats to invite these users")
		}
	}
	if !o.IsSubOrg() && len(candidates) > 10 {
		return nil, errutil.BadRequest("You can invite up to 10 new members at a time.").WithName("InviteUser")
	}
	enforced, _, err := s.deps.Policy.SSOSettings(ctx, o.ID())
	if err != nil {
		return nil, err
	}
	if enforced || o.IsSubOrg() || s.deps.Cloud && !plan.IsPaid() {
		return nil, errutil.NotImplemented("Invitation policy for this organization is not available")
	}
	custom := make(ac.CustomRoleIDs)
	if !slices.Contains(perm.BuiltInSlugs, role) {
		if !plan.Has(license.FeatureRbac) {
			return nil, errutil.BadRequest("Failed to set custom default role due to plan RBAC restriction. Upgrade plan to set custom default org membership role.")
		}
		for _, b := range bounds {
			if b.Role != nil {
				custom[role] = b.Role.ID()
			}
		}
		if len(custom) == 0 {
			return nil, errutil.NotFound("One or more custom roles not found")
		}
	}
	enabled, err := s.deps.Policy.EmailLoginEnabled(ctx)
	if err != nil {
		return nil, err
	}
	inviter, err := s.deps.Store.FindUserByID(ctx, actor.ActorID)
	if err != nil {
		return nil, err
	}
	type prepared struct{ email, plain, hash string }
	batch := make([]prepared, 0, len(candidates))
	for _, email := range candidates {
		item := prepared{email: email}
		if enabled {
			item.plain, item.hash, err = s.newCode()
			if err != nil {
				return nil, err
			}
		}
		batch = append(batch, item)
	}
	links := make([]models.Link, 0, len(batch))
	mails := make([]models.Link, 0, len(batch))
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if err := st.LockOrganization(ctx, o.ID()); err != nil {
			return err
		}
		for _, item := range batch {
			user, err := st.EnsureUser(ctx, item.email)
			if err != nil {
				return err
			}
			prior, err := st.FindMembership(ctx, o.ID(), user.ID)
			if err != nil {
				return err
			}
			if prior != nil {
				continue
			}
			status := ac.OrgMembershipAccepted
			var inviteEmail *string
			if enabled {
				status = ac.OrgMembershipInvited
				if user.Email != "" {
					inviteEmail = &user.Email
				}
			}
			now := time.Now()
			m, err := ac.NewMembership(ac.NewMembershipInput{Scope: ac.OrgScope(o.ID()), Actor: ac.Actor{ID: user.ID, Kind: ac.ActorUser},
				Roles: []ac.RoleInput{{Role: role}}, CustomRoleIDs: custom, Status: status, InviteEmail: inviteEmail}, now)
			if err != nil {
				return err
			}
			if err := st.InsertMembership(ctx, m); err != nil {
				return err
			}
			if enabled {
				if err := st.ReplaceCode(ctx, o.ID(), user.ID, item.hash, now.Add(codeLifetime)); err != nil {
					return err
				}
				if user.Email != "" {
					if s.deps.SMTP {
						mails = append(mails, models.Link{Email: user.Email, URL: s.link(o.ID(), user.Email, item.plain, true)})
					} else {
						links = append(links, models.Link{Email: user.Email, URL: s.link(o.ID(), user.Email, item.plain, false)})
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	for _, item := range mails {
		if err := s.deps.Mail.Send(ctx, inviter, o.Name(), item.Email, item.URL); err != nil {
			s.log.WarnContext(ctx, "Could not send organization invitation")
		}
	}
	return s.projectResult(ctx, o.ID(), projects, pam, &links)
}
func (s *Service) projectResult(ctx context.Context, orgID uuid.UUID, ids []string, pam bool, links *[]models.Link) (*models.Result, error) {
	result := &models.Result{Links: links, FailedProjects: append([]string{}, ids...), PAMFailed: pam}
	if len(ids) > 0 {
		var err error
		result.Projects, err = s.deps.Policy.Projects(ctx, orgID, ids)
		if err != nil {
			return nil, err
		}
	}
	return result, nil
}
func (s *Service) Resend(ctx context.Context, actor *auth.Identity, raw string) (*models.Link, error) {
	p, err := s.deps.Permissions.GetOrgPermission(ctx, actor, actor.OrgID, perm.ScopeParentOrganization)
	if err != nil {
		return nil, err
	}
	if err := p.Assert(perm.MemberActionCreate, perm.SubjectMember, nil); err != nil {
		return nil, err
	}
	missing := errutil.NotFound("Organization membership with ID '%s' not found", raw)
	id, err := uuid.Parse(raw)
	if err != nil {
		return nil, missing
	}
	m, err := s.deps.Store.FindMembershipByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if m == nil || m.Scope() != ac.OrgScope(actor.OrgID) || m.Actor().Kind != ac.ActorUser {
		return nil, missing
	}
	invitee, err := s.deps.Store.FindUserByID(ctx, m.Actor().ID)
	if err != nil {
		return nil, err
	}
	if invitee == nil {
		return nil, missing
	}
	if !m.IsPendingInvitation() {
		return nil, errutil.BadRequest("Organization invitation already accepted")
	}
	grants, err := s.deps.Permissions.GrantPermissions(ctx, m.Actor(), invitee.Username, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if len(grants) > 0 {
		targets := make([]casl.RolePermission, 0, len(grants))
		for _, g := range grants {
			targets = append(targets, casl.RolePermission{Permission: g})
		}
		if err := p.AssertOutranks(casl.BoundsCheck{Actions: []string{perm.MemberActionGrantPrivileges}, Subject: perm.SubjectMember,
			Message: "Failed to resend the invitation of this org member"}, targets); err != nil {
			return nil, err
		}
	}
	o, err := s.organization(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	enforced, _, err := s.deps.Policy.SSOSettings(ctx, o.ID())
	if err != nil {
		return nil, err
	}
	if enforced || s.deps.Cloud && s.deps.SMTP && !s.deps.Plans.GetPlan(ctx, o.ID().String()).IsPaid() {
		return nil, errutil.NotImplemented("Invitation policy for this organization is not available")
	}
	enabled, err := s.deps.Policy.EmailLoginEnabled(ctx)
	if err != nil {
		return nil, err
	}
	if !enabled && !m.AssignsRole(perm.RoleAdmin) {
		return nil, errutil.BadRequest("Failed to resend the invitation because email login is disabled on this instance. The invitee can join by signing in with one of the enabled login methods.")
	}
	inviter, err := s.deps.Store.FindUserByID(ctx, actor.ActorID)
	if err != nil {
		return nil, err
	}
	plain, hash, err := s.newCode()
	if err != nil {
		return nil, err
	}
	if invitee.Email == "" {
		return nil, errutil.BadRequest("Invitee has no email address")
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if err := st.LockOrganization(ctx, o.ID()); err != nil {
			return err
		}
		current, err := st.FindMembershipByID(ctx, id)
		if err != nil {
			return err
		}
		if current == nil {
			return missing
		}
		if !current.IsPendingInvitation() {
			return errutil.BadRequest("Organization invitation already accepted")
		}
		return st.ReplaceCode(ctx, o.ID(), invitee.ID, hash, time.Now().Add(codeLifetime))
	})
	if err != nil {
		return nil, err
	}
	link := s.link(o.ID(), invitee.Email, plain, s.deps.SMTP)
	if !s.deps.SMTP {
		return &models.Link{Email: invitee.Email, URL: link}, nil
	}
	if err := s.deps.Mail.Send(ctx, inviter, o.Name(), invitee.Email, link); err != nil {
		return nil, err
	}
	return nil, s.deps.Store.MarkInvited(ctx, id)
}

const codeLifetime = 72 * time.Hour
const dummyHash = "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy"

func (s *Service) Verify(ctx context.Context, email, rawOrg, code string) (organizationName, signupToken string, err error) {
	user, err := s.deps.Store.FindUser(ctx, email)
	if err != nil {
		return "", "", err
	}
	if user == nil {
		return "", "", errutil.NotFound("User not found")
	}
	id, err := uuid.Parse(rawOrg)
	if err != nil {
		return "", "", errutil.NotFound("No pending invitation found")
	}
	member, err := s.deps.Store.FindMembership(ctx, id, user.ID)
	if err != nil {
		return "", "", err
	}
	if err := pending(member); err != nil {
		return "", "", err
	}
	row, err := s.deps.Store.FindCode(ctx, id, user.ID)
	if err != nil {
		return "", "", err
	}
	hash := dummyHash
	if row != nil {
		hash = row.Hash
	}
	valid, err := password.Compare(code, hash)
	if err != nil {
		return "", "", err
	}
	invalid := errutil.BadRequest("Invalid token")
	if row == nil {
		return "", "", invalid
	}
	if time.Now().After(row.ExpiresAt) {
		if _, err := s.deps.Store.DeleteCode(ctx, row.ID); err != nil {
			return "", "", err
		}
		return "", "", invalid
	}
	if !valid {
		return "", "", invalid
	}
	o, err := s.organization(ctx, id)
	if err != nil {
		return "", "", err
	}
	signup := ""
	if !user.Accepted {
		admin := member.AssignsRole(perm.RoleAdmin)
		enabled := admin
		if !admin {
			enabled, err = s.deps.Policy.EmailLoginEnabled(ctx)
			if err != nil {
				return "", "", err
			}
		}
		enforced, bypass, err := s.deps.Policy.SSOSettings(ctx, o.ID())
		if err != nil {
			return "", "", err
		}
		if enabled && (!enforced || (admin && bypass)) {
			now := time.Now()
			signup, err = jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
				"authTokenType": auth.AuthTokenTypeSignupToken, "userId": user.ID.String(), "organizationId": o.ID().String(),
				"iat": now.Unix(), "exp": now.Add(s.deps.SignupLifetime).Unix(),
			}).SignedString([]byte(s.deps.AuthSecret))
			if err != nil {
				return "", "", errutil.InternalServer("Failed to sign signup token").WithErr(err)
			}
		}
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if err := st.LockOrganization(ctx, id); err != nil {
			return err
		}
		current, err := st.FindMembership(ctx, id, user.ID)
		if err != nil {
			return err
		}
		if err := pending(current); err != nil {
			return err
		}
		if current.ID() != member.ID() || current.AssignsRole(perm.RoleAdmin) != member.AssignsRole(perm.RoleAdmin) {
			return invalid
		}
		deleted, err := st.DeleteCode(ctx, row.ID)
		if err != nil {
			return err
		}
		if !deleted {
			return invalid
		}
		return st.MarkVerified(ctx, user.ID)
	})
	if err != nil {
		return "", "", err
	}
	return o.Name(), signup, nil
}
func pending(m *ac.Membership) error {
	if m != nil && m.IsPendingInvitation() {
		return nil
	}
	if m != nil && m.IsAccepted() {
		return errutil.BadRequest("User is already a member of this organization")
	}
	return errutil.NotFound("No pending invitation found")
}
func (s *Service) newCode() (plain, hash string, err error) {
	var b [16]byte
	if _, err = rand.Read(b[:]); err != nil {
		return "", "", errutil.InternalServer("Failed to issue invitation").WithErr(err)
	}
	plain = hex.EncodeToString(b[:])
	hash, err = password.Hash(plain, s.deps.SaltRounds)
	if err != nil {
		return "", "", errutil.InternalServer("Failed to issue invitation").WithErr(err)
	}
	return plain, hash, nil
}
func (s *Service) link(orgID uuid.UUID, email, code string, encode bool) string {
	if encode {
		email = strings.ReplaceAll(url.QueryEscape(email), "+", "%20")
	}
	return s.deps.SiteURL + "/signupinvite?token=" + code + "&to=" + email + "&organization_id=" + orgID.String()
}
