package service

import (
	"context"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/membership/models"
	"github.com/infisical/api/internal/domain/pam/membership/store"
	permmodels "github.com/infisical/api/internal/domain/pam/permission/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// IdentityMember is a product member identity with its identity record.
type IdentityMember struct {
	models.Member
	Identity models.IdentityRecord
}

func (s *Service) ListProductMembers(ctx context.Context, actor *auth.Identity, projectID string) ([]models.Member, error) {
	if err := s.deps.Products.AssertRead(ctx, actor, projectID, "member"); err != nil {
		return nil, err
	}
	return s.deps.Members.ListProjectMembers(ctx, projectID)
}

func (s *Service) ListProductIdentities(ctx context.Context, actor *auth.Identity, projectID string) ([]IdentityMember, error) {
	if err := s.deps.Products.AssertRead(ctx, actor, projectID, "identity"); err != nil {
		return nil, err
	}
	all, err := s.deps.Members.ListProjectMembers(ctx, projectID)
	if err != nil {
		return nil, err
	}
	var ids []uuid.UUID
	for _, m := range all {
		if m.Subject.Kind == models.KindIdentity {
			ids = append(ids, m.Subject.ID)
		}
	}
	records, err := s.deps.Directory.Identities(ctx, ids)
	if err != nil {
		return nil, err
	}
	out := []IdentityMember{}
	for _, m := range all {
		if m.Subject.Kind != models.KindIdentity {
			continue
		}
		record, ok := records[m.Subject.ID]
		if !ok {
			record = models.IdentityRecord{ID: m.Subject.ID}
		}
		out = append(out, IdentityMember{Member: m, Identity: record})
	}
	return out, nil
}

func (s *Service) AddProductMember(ctx context.Context, actor *auth.Identity, projectID string, subject models.Subject, role string) (*Result, error) {
	if err := s.requireProductAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	if _, err := permmodels.ParseProductRole(role); err != nil {
		return nil, err
	}
	if err := s.validateActor(ctx, actor.OrgID, projectID, subject); err != nil {
		return nil, err
	}
	var result *Result
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := lockActorForGrant(ctx, st, actor.OrgID, subject); err != nil {
			return err
		}
		existing, err := st.Members.FindProjectMembership(ctx, projectID, subject)
		if err != nil {
			return err
		}
		if existing != nil {
			return models.AlreadyProductMember(subject.Kind)
		}
		result, err = createProductMembership(ctx, st, actor.OrgID, projectID, subject, role)
		return err
	})
	if err != nil {
		return nil, err
	}
	s.deps.Meter.PamIdentitiesChanged(ctx, actor.OrgID)
	s.deps.Events.Record(ctx, actor, projectID, Event{Kind: EventAdded, Subject: subject, Role: role})
	return result, nil
}

func createProductMembership(ctx context.Context, st Stores, orgID uuid.UUID, projectID string, subject models.Subject, role string) (*Result, error) {
	m, err := st.Members.Create(ctx, store.NewMembership{OrgID: orgID, ProjectID: projectID, Subject: subject})
	if err != nil {
		return nil, err
	}
	g, err := st.Members.AddRole(ctx, m.ID, role, nil)
	if err != nil {
		return nil, err
	}
	if subject.Kind == models.KindUser {
		if err := st.Members.DeleteAccessRequests(ctx, projectID, subject.ID); err != nil {
			return nil, err
		}
	}
	return &Result{MembershipID: m.ID, Subject: subject, Role: g.Role, CreatedAt: m.CreatedAt}, nil
}

// BulkResult lists the memberships created and the submitted identifiers that were already members.
type BulkResult struct {
	Memberships []Result
	Skipped     []string
}

func quoteAll(values []string) string {
	quoted := make([]string, len(values))
	for i, v := range values {
		quoted[i] = "'" + v + "'"
	}
	return strings.Join(quoted, ", ")
}

// AddProductUsers adds users by id or email; each failure is reported with the identifier the caller sent.
func (s *Service) AddProductUsers(ctx context.Context, actor *auth.Identity, projectID string, userIDs []uuid.UUID, emails []string, role string) (*BulkResult, error) {
	if err := s.requireProductAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	if _, err := permmodels.ParseProductRole(role); err != nil {
		return nil, err
	}
	byEmail := map[string]uuid.UUID{}
	if len(emails) > 0 {
		found, ambiguous, err := s.deps.Directory.UsersByIdentifier(ctx, actor.OrgID, emails)
		if err != nil {
			return nil, err
		}
		if len(ambiguous) > 0 {
			return nil, errutil.BadRequest("Identifier(s) %s match more than one SSO account in this organization. Use the user's email address instead, or contact support to resolve the duplicate.", quoteAll(ambiguous))
		}
		byEmail = found
	}

	type candidate struct {
		userID uuid.UUID
		label  string
	}
	var unresolved []string
	for _, e := range emails {
		if _, ok := byEmail[e]; !ok {
			unresolved = append(unresolved, e)
		}
	}
	var candidates []candidate
	seen := map[uuid.UUID]bool{}
	for _, id := range userIDs {
		if !seen[id] {
			seen[id] = true
			candidates = append(candidates, candidate{userID: id, label: id.String()})
		}
	}
	for _, e := range emails {
		if id, ok := byEmail[e]; ok && !seen[id] {
			seen[id] = true
			candidates = append(candidates, candidate{userID: id, label: e})
		}
	}

	existing, err := s.deps.Members.ListProjectMembers(ctx, projectID)
	if err != nil {
		return nil, err
	}
	attached := map[uuid.UUID]bool{}
	for _, m := range existing {
		if m.Subject.Kind == models.KindUser {
			attached[m.Subject.ID] = true
		}
	}
	ids := make([]uuid.UUID, len(candidates))
	for i, c := range candidates {
		ids[i] = c.userID
	}
	active, err := s.deps.Members.ActiveOrgAccess(ctx, actor.OrgID, ids, []uuid.UUID{})
	if err != nil {
		return nil, err
	}
	skipped := []string{}
	var toCreate []uuid.UUID
	for _, c := range candidates {
		switch {
		case !active[c.userID]:
			unresolved = append(unresolved, c.label)
		case attached[c.userID]:
			skipped = append(skipped, c.label)
		default:
			toCreate = append(toCreate, c.userID)
		}
	}
	if len(unresolved) > 0 {
		return nil, errutil.BadRequest("Cannot add %s to Privileged Access Manager because they are not an active member of this organization. Invite them to the organization first.", quoteAll(unresolved))
	}

	created := []Result{}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if len(toCreate) > 0 {
			if err := st.Locks.OrgAccess(ctx, actor.OrgID, toCreate); err != nil {
				return err
			}
			stillActive, err := st.Members.ActiveOrgAccess(ctx, actor.OrgID, toCreate, []uuid.UUID{})
			if err != nil {
				return err
			}
			for _, id := range toCreate {
				if !stillActive[id] {
					return errutil.BadRequest("'%s' is no longer an active member of this organization, so access was not granted.", id)
				}
			}
		}
		for _, id := range toCreate {
			r, err := createProductMembership(ctx, st, actor.OrgID, projectID, models.User(id), role)
			if err != nil {
				return err
			}
			created = append(created, *r)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if len(created) > 0 {
		s.deps.Meter.PamIdentitiesChanged(ctx, actor.OrgID)
	}
	for _, r := range created {
		s.deps.Events.Record(ctx, actor, projectID, Event{Kind: EventAdded, Subject: r.Subject, Role: r.Role})
	}
	return &BulkResult{Memberships: created, Skipped: skipped}, nil
}

// assertRetainsAdmin refuses a change that leaves the product without another live admin.
func (s *Service) assertRetainsAdmin(ctx context.Context, st Stores, projectID string, changing uuid.UUID) error {
	if err := st.Locks.ProjectAdmins(ctx, projectID); err != nil {
		return err
	}
	others, changingIsAdmin, err := st.Members.LiveProjectAdmins(ctx, projectID, changing, s.deps.Now())
	if err != nil {
		return err
	}
	if others == 0 && changingIsAdmin > 0 {
		return errutil.BadRequest("%s", models.LastAdminRefusal)
	}
	return nil
}

func (s *Service) UpdateProductMemberRole(ctx context.Context, actor *auth.Identity, projectID string, subject models.Subject, role string) (*Result, error) {
	if err := s.requireProductAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	if err := subject.AssertNotSelf(actor.ActorID); err != nil {
		return nil, err
	}
	if _, err := permmodels.ParseProductRole(role); err != nil {
		return nil, err
	}
	var result *Result
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		m, err := st.Members.FindProjectMembership(ctx, projectID, subject)
		if err != nil {
			return err
		}
		if m == nil {
			return models.NotProductMember(subject.Kind)
		}
		if role != string(permmodels.ProductRoleAdmin) {
			if err := s.assertRetainsAdmin(ctx, st, projectID, m.ID); err != nil {
				return err
			}
		}
		if err := st.Members.SetRole(ctx, m.ID, role); err != nil {
			return err
		}
		result = &Result{MembershipID: m.ID, Subject: subject, Role: role}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.deps.Events.Record(ctx, actor, projectID, Event{Kind: EventUpdated, Subject: subject, Role: role})
	return result, nil
}

func (s *Service) RemoveProductMember(ctx context.Context, actor *auth.Identity, projectID string, subject models.Subject) (*Result, error) {
	if err := s.requireProductAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	if err := subject.AssertNotSelf(actor.ActorID); err != nil {
		return nil, err
	}
	if subject.Kind == models.KindIdentity {
		identity, err := s.deps.Directory.Identity(ctx, subject.ID)
		if err != nil {
			return nil, err
		}
		if identity != nil && identity.ProjectID != nil && *identity.ProjectID == projectID {
			return nil, errutil.BadRequest("This identity is managed by PAM. Delete the identity instead of removing its membership.")
		}
	}
	var result *Result
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		m, err := st.Members.FindProjectMembership(ctx, projectID, subject)
		if err != nil {
			return err
		}
		if m == nil {
			return models.NotProductMember(subject.Kind)
		}
		if err := s.assertRetainsAdmin(ctx, st, projectID, m.ID); err != nil {
			return err
		}
		if err := st.Members.DeleteResourceMembershipsOf(ctx, projectID, subject); err != nil {
			return err
		}
		if subject.Kind != models.KindIdentity {
			if err := s.deps.Approvals.RemoveFromFolderPolicies(ctx, tx, projectID, nil, subject); err != nil {
				return err
			}
		}
		if err := st.Members.Delete(ctx, m.ID); err != nil {
			return err
		}
		if err := s.closeSessionsLosingAccess(ctx, st, tx, projectID, actor.ActorID, subject); err != nil {
			return err
		}
		result = &Result{MembershipID: m.ID, Subject: subject}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.deps.Meter.PamIdentitiesChanged(ctx, actor.OrgID)
	s.deps.Events.Record(ctx, actor, projectID, Event{Kind: EventRemoved, Subject: subject})
	return result, nil
}

// Capabilities says which PAM areas the caller can administer or inspect.
type Capabilities struct {
	IsProductAdmin, IsResourceAdmin, CanViewSessions, CanViewAuditLogs bool
}

func (s *Service) Capabilities(ctx context.Context, actor *auth.Identity, projectID string) (*Capabilities, error) {
	isAdmin, err := s.deps.Products.IsAdmin(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	caller, err := callerFrom(actor)
	if err != nil {
		return nil, err
	}
	hasAny := func(action permmodels.Action) (bool, error) {
		ids, err := s.deps.Permissions.ResourceIDsWithActions(ctx, caller, projectID, permmodels.ActionFilter{AllOf: []permmodels.Action{action}})
		if err != nil {
			return false, err
		}
		return len(ids.FolderIDs)+len(ids.AccountIDs) > 0, nil
	}
	c := &Capabilities{IsProductAdmin: isAdmin}
	if c.IsResourceAdmin, err = hasAny(permmodels.ActionManageMembers); err != nil {
		return nil, err
	}
	if c.CanViewSessions, err = hasAny(permmodels.ActionViewSessions); err != nil {
		return nil, err
	}
	canViewResourceAuditLogs, err := hasAny(permmodels.ActionViewAuditLogs)
	if err != nil {
		return nil, err
	}
	c.CanViewAuditLogs = isAdmin || canViewResourceAuditLogs
	return c, nil
}
