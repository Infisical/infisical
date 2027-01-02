package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Actions on models.SubMember.
const (
	memberActionCreate = "create"
	memberActionEdit   = "edit"
	memberActionDelete = "delete"
)

// MemberView is a member with what identifies it; Details is nil when the actor is gone.
type MemberView struct {
	models.Member
	ApplicationName string
	Details         *models.MemberDetails
}

// MemberRef names one member of an application.
type MemberRef struct {
	ProjectID     string
	ApplicationID uuid.UUID
	Kind          models.MemberKind
	ActorID       uuid.UUID
}

func (s *Service) assertMembers(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID, action string) error {
	return s.AssertApplication(ctx, actor, projectID, applicationID, models.SubMember, action)
}

func (s *Service) details(ctx context.Context, m models.Member) (*models.MemberDetails, error) {
	found, err := s.deps.Members.Details(ctx, m.Kind, []uuid.UUID{m.ActorID})
	if err != nil {
		return nil, err
	}
	if d, ok := found[m.ActorID]; ok {
		return &d, nil
	}
	return nil, nil
}

func (s *Service) view(ctx context.Context, app *models.Application, m models.Member) (*MemberView, error) {
	details, err := s.details(ctx, m)
	if err != nil {
		return nil, err
	}
	return &MemberView{Member: m, ApplicationName: app.Name(), Details: details}, nil
}

// ListMembers lists the application's direct members of one kind.
func (s *Service) ListMembers(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID, kind models.MemberKind) ([]MemberView, error) {
	app, err := s.mustFind(ctx, projectID, applicationID)
	if err != nil {
		return nil, err
	}
	if err := s.assertApplication(ctx, actor, projectID, applicationID, models.ActionRead); err != nil {
		return nil, err
	}
	members, err := s.deps.Store.ListMembers(ctx, projectID, applicationID, &kind)
	if err != nil {
		return nil, err
	}
	ids := make([]uuid.UUID, len(members))
	for i, m := range members {
		ids[i] = m.ActorID
	}
	details := map[uuid.UUID]models.MemberDetails{}
	if len(ids) > 0 {
		if details, err = s.deps.Members.Details(ctx, kind, ids); err != nil {
			return nil, err
		}
	}
	views := make([]MemberView, len(members))
	for i, m := range members {
		views[i] = MemberView{Member: m, ApplicationName: app.Name()}
		if d, ok := details[m.ActorID]; ok {
			views[i].Details = &d
		}
	}
	return views, nil
}

func (s *Service) assertRoomForMembers(ctx context.Context, st Stores, limits license.ResourceLimits, applicationID uuid.UUID, adding int) error {
	if limits.Max(license.ResourcePkiMembersPerApplication) == nil {
		return nil
	}
	used, err := st.Applications.CountActiveMembers(ctx, applicationID)
	if err != nil {
		return err
	}
	return limits.AssertWithin(license.ResourcePkiMembersPerApplication, used, adding, models.MemberLimitMessage(used, adding))
}

// AddMember gives a user, identity or group that holds access to the project a role on the application.
func (s *Service) AddMember(ctx context.Context, actor *auth.Identity, ref MemberRef, role string) (*MemberView, error) {
	app, err := s.mustFind(ctx, ref.ProjectID, ref.ApplicationID)
	if err != nil {
		return nil, err
	}
	if err := s.assertMembers(ctx, actor, ref.ProjectID, ref.ApplicationID, memberActionCreate); err != nil {
		return nil, err
	}
	if err := models.ValidateMemberRole(role); err != nil {
		return nil, err
	}
	limits, err := s.deps.Limits.ResourceLimits(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	return s.addMember(ctx, actor, app, ref, role, limits)
}

// addMember adds the member once the caller is allowed to; limits is NoResourceLimits when the caller
// already checked the cap for a batch.
func (s *Service) addMember(ctx context.Context, actor *auth.Identity, app *models.Application, ref MemberRef, role string, limits license.ResourceLimits) (*MemberView, error) {
	presence, err := s.deps.Store.OrgPresence(ctx, actor.OrgID, ref.Kind, ref.ActorID)
	if err != nil {
		return nil, err
	}
	if err := presence.AssertCanJoin(); err != nil {
		return nil, err
	}

	var added *models.Member
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		existing, err := st.Applications.FindMember(ctx, ref.ProjectID, ref.ApplicationID, ref.Kind, ref.ActorID)
		if err != nil {
			return err
		}
		if existing != nil {
			return models.AlreadyMember(ref.Kind)
		}
		if err := s.assertRoomForMembers(ctx, st, limits, ref.ApplicationID, 1); err != nil {
			return err
		}
		inProject, err := st.Applications.ProjectMembers(ctx, ref.ProjectID, ref.Kind, []uuid.UUID{ref.ActorID})
		if err != nil {
			return err
		}
		if !inProject[ref.ActorID] {
			return models.NoProjectAccess(ref.Kind)
		}
		if ref.Kind != models.MemberGroup {
			if err := st.Applications.LockOrgAccess(ctx, actor.OrgID, []uuid.UUID{ref.ActorID}); err != nil {
				return err
			}
			presence, err := st.Applications.OrgPresence(ctx, actor.OrgID, ref.Kind, ref.ActorID)
			if err != nil {
				return err
			}
			if presence != models.InOrg {
				return models.LostOrgAccess(ref.ActorID)
			}
		}
		added, err = st.Applications.AddMember(ctx, models.NewMember{
			OrgID: actor.OrgID, ProjectID: ref.ProjectID, ApplicationID: ref.ApplicationID, Kind: ref.Kind, ActorID: ref.ActorID, Role: role,
		})
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.view(ctx, app, *added)
}

type AddUsersInput struct {
	ProjectID     string
	ApplicationID uuid.UUID
	UserIDs       []uuid.UUID
	Emails        []string
	Role          string
}

// AddUsersResult lists the memberships created, the users that already were members and the ids
// or emails that match no user holding access to the project.
type AddUsersResult struct {
	Memberships []MemberView
	Skipped     []string
	Unresolved  []string
}

// AddUserMembers adds project users by id or email, skipping those already members.
func (s *Service) AddUserMembers(ctx context.Context, actor *auth.Identity, in AddUsersInput) (*AddUsersResult, error) {
	if err := models.ValidateMemberRole(in.Role); err != nil {
		return nil, err
	}
	app, err := s.mustFind(ctx, in.ProjectID, in.ApplicationID)
	if err != nil {
		return nil, err
	}
	if err := s.assertMembers(ctx, actor, in.ProjectID, in.ApplicationID, memberActionCreate); err != nil {
		return nil, err
	}

	byEmail := map[string]uuid.UUID{}
	if len(in.Emails) > 0 {
		if byEmail, err = s.deps.Members.UserIDsByUsername(ctx, in.Emails); err != nil {
			return nil, err
		}
	}
	result := &AddUsersResult{Memberships: []MemberView{}, Skipped: []string{}, Unresolved: []string{}}
	for _, email := range in.Emails {
		if _, ok := byEmail[email]; !ok {
			result.Unresolved = append(result.Unresolved, email)
		}
	}

	userKind := models.MemberUser
	existing, err := s.deps.Store.ListMembers(ctx, in.ProjectID, in.ApplicationID, &userKind)
	if err != nil {
		return nil, err
	}
	attached := map[uuid.UUID]bool{}
	for _, m := range existing {
		attached[m.ActorID] = true
	}

	type candidate struct {
		userID uuid.UUID
		label  string
	}
	var candidates []candidate
	seen := map[uuid.UUID]bool{}
	for _, id := range in.UserIDs {
		if !seen[id] {
			seen[id] = true
			candidates = append(candidates, candidate{userID: id, label: id.String()})
		}
	}
	for _, email := range in.Emails {
		if id, ok := byEmail[email]; ok && !seen[id] {
			seen[id] = true
			candidates = append(candidates, candidate{userID: id, label: email})
		}
	}
	ids := make([]uuid.UUID, len(candidates))
	for i, c := range candidates {
		ids[i] = c.userID
	}
	inProject, err := s.deps.Store.ProjectMembers(ctx, in.ProjectID, models.MemberUser, ids)
	if err != nil {
		return nil, err
	}
	var targets []candidate
	additions := 0
	for _, c := range candidates {
		if !inProject[c.userID] {
			result.Unresolved = append(result.Unresolved, c.label)
			continue
		}
		targets = append(targets, c)
		if !attached[c.userID] {
			additions++
		}
	}
	if additions > 0 {
		limits, err := s.deps.Limits.ResourceLimits(ctx, actor.OrgID)
		if err != nil {
			return nil, err
		}
		if err := s.assertRoomForMembers(ctx, Stores{Applications: s.deps.Store}, limits, in.ApplicationID, additions); err != nil {
			return nil, err
		}
	}

	for _, t := range targets {
		if attached[t.userID] {
			result.Skipped = append(result.Skipped, t.label)
			continue
		}
		ref := MemberRef{ProjectID: in.ProjectID, ApplicationID: in.ApplicationID, Kind: models.MemberUser, ActorID: t.userID}
		if err := s.assertMembers(ctx, actor, in.ProjectID, in.ApplicationID, memberActionCreate); err != nil {
			return nil, err
		}
		view, err := s.addMember(ctx, actor, app, ref, in.Role, license.NoResourceLimits())
		if err != nil {
			return nil, err
		}
		result.Memberships = append(result.Memberships, *view)
		attached[t.userID] = true
	}
	return result, nil
}

func (s *Service) mustFindMember(ctx context.Context, ref MemberRef) (*models.Member, error) {
	member, err := s.deps.Store.FindMember(ctx, ref.ProjectID, ref.ApplicationID, ref.Kind, ref.ActorID)
	if err != nil {
		return nil, err
	}
	if member == nil {
		return nil, models.MemberNotFound(ref.Kind, ref.ActorID, ref.ApplicationID)
	}
	return member, nil
}

func approverIDs(m models.Member) (userID, groupID *uuid.UUID) {
	return m.ActorOf(models.MemberUser), m.ActorOf(models.MemberGroup)
}

// UpdateMemberRole gives the member another built-in role; an auditor approves nothing.
func (s *Service) UpdateMemberRole(ctx context.Context, actor *auth.Identity, ref MemberRef, role string) (*MemberView, error) {
	app, err := s.mustFind(ctx, ref.ProjectID, ref.ApplicationID)
	if err != nil {
		return nil, err
	}
	if err := s.assertMembers(ctx, actor, ref.ProjectID, ref.ApplicationID, memberActionEdit); err != nil {
		return nil, err
	}
	if err := models.ValidateMemberRole(role); err != nil {
		return nil, err
	}
	member, err := s.mustFindMember(ctx, ref)
	if err != nil {
		return nil, err
	}
	var updated *models.Member
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		var err error
		if updated, err = st.Applications.SetMemberRole(ctx, member.MembershipID, role); err != nil {
			return err
		}
		if role == models.RoleAuditor && ref.Kind.RemovesApprover() {
			userID, groupID := approverIDs(*member)
			return s.deps.Approvals.RemoveApplicationApprover(ctx, tx, ref.ProjectID, ref.ApplicationID, userID, groupID)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, models.MemberNotFound(ref.Kind, ref.ActorID, ref.ApplicationID)
	}
	return s.view(ctx, app, *updated)
}

// RemoveMember deletes the membership, and the member from the application's approval policies.
func (s *Service) RemoveMember(ctx context.Context, actor *auth.Identity, ref MemberRef) (*MemberView, error) {
	app, err := s.mustFind(ctx, ref.ProjectID, ref.ApplicationID)
	if err != nil {
		return nil, err
	}
	if err := s.assertMembers(ctx, actor, ref.ProjectID, ref.ApplicationID, memberActionDelete); err != nil {
		return nil, err
	}
	member, err := s.mustFindMember(ctx, ref)
	if err != nil {
		return nil, err
	}
	view, err := s.view(ctx, app, *member)
	if err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if ref.Kind.RemovesApprover() {
			userID, groupID := approverIDs(*member)
			if err := s.deps.Approvals.RemoveApplicationApprover(ctx, tx, ref.ProjectID, ref.ApplicationID, userID, groupID); err != nil {
				return err
			}
		}
		return st.Applications.RemoveMember(ctx, member.MembershipID)
	})
	if err != nil {
		return nil, err
	}
	return view, nil
}
