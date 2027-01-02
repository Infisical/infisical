package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Approvers drops a user or group from the approvers of the signer's approval policy, in the caller's transaction.
type Approvers interface {
	RemoveSignerApprover(ctx context.Context, tx *pgtx.Tx, projectID string, signerID uuid.UUID, member models.MemberRef) error
}

// MemberScope is the signer a membership request acts on, in the request's Certificate Manager project.
type MemberScope struct {
	ProjectID string
	SignerID  uuid.UUID
}

// memberSigner loads the signer in the request's project and asserts the actor may do the action on its members.
func (s *Service) memberSigner(ctx context.Context, actor *auth.Identity, scope MemberScope, action models.Action) (*models.Signer, error) {
	signer, err := s.deps.Store.FindByID(ctx, scope.SignerID)
	if err != nil {
		return nil, err
	}
	if signer == nil || signer.ProjectID() != scope.ProjectID {
		return nil, models.MemberNotFoundError(scope.SignerID)
	}
	perm, err := s.permission(ctx, actor, signer)
	if err != nil {
		return nil, err
	}
	if err := perm.Assert(action); err != nil {
		return nil, err
	}
	return signer, nil
}

// ListMembers returns the signer's memberships of one kind.
func (s *Service) ListMembers(ctx context.Context, actor *auth.Identity, scope MemberScope, kind models.MemberKind) ([]models.Member, error) {
	if _, err := s.memberSigner(ctx, actor, scope, models.ActionRead); err != nil {
		return nil, err
	}
	all, err := s.deps.Store.ListMembers(ctx, scope.ProjectID, scope.SignerID)
	if err != nil {
		return nil, err
	}
	out := []models.Member{}
	for i := range all {
		if all[i].Kind() == kind {
			out = append(out, all[i])
		}
	}
	return out, nil
}

// EffectiveMember is a user or identity that can act on the signer, with its details.
type EffectiveMember struct {
	models.EffectiveMember
	Details *models.MemberDetails
}

// ListEffectiveMembers returns the users (or identities) that can act on the signer directly or through a group.
func (s *Service) ListEffectiveMembers(ctx context.Context, actor *auth.Identity, scope MemberScope, kind models.MemberKind) ([]EffectiveMember, error) {
	if _, err := s.memberSigner(ctx, actor, scope, models.ActionRead); err != nil {
		return nil, err
	}
	members, err := s.deps.Store.ListMembers(ctx, scope.ProjectID, scope.SignerID)
	if err != nil {
		return nil, err
	}
	var groupIDs []uuid.UUID
	for i := range members {
		if members[i].ActorGroupID != nil {
			groupIDs = append(groupIDs, *members[i].ActorGroupID)
		}
	}
	expansions, err := s.deps.Store.GroupMembers(ctx, kind, groupIDs)
	if err != nil {
		return nil, err
	}
	effective := models.ResolveEffectiveMembers(kind, members, expansions)
	ids := make([]uuid.UUID, len(effective))
	for i := range effective {
		ids[i] = effective[i].ID
	}
	details, err := s.deps.Store.ActorDetails(ctx, kind, ids)
	if err != nil {
		return nil, err
	}
	out := []EffectiveMember{}
	for _, e := range effective {
		if d, ok := details[e.ID]; ok {
			out = append(out, EffectiveMember{EffectiveMember: e, Details: d})
		}
	}
	return out, nil
}

// AddMember gives a user, identity or group a role on the signer.
func (s *Service) AddMember(ctx context.Context, actor *auth.Identity, scope MemberScope, member models.MemberRef, roleSlug string) (*models.Member, error) {
	if _, err := s.memberSigner(ctx, actor, scope, models.ActionManageMembers); err != nil {
		return nil, err
	}
	role, err := models.ParseMemberRole(roleSlug)
	if err != nil {
		return nil, err
	}
	return s.addMember(ctx, actor, scope, member, role)
}

func (s *Service) addMember(ctx context.Context, actor *auth.Identity, scope MemberScope, member models.MemberRef, role models.Role) (*models.Member, error) {
	presence, err := s.deps.Store.OrgPresence(ctx, actor.OrgID, member)
	if err != nil {
		return nil, err
	}
	if err := presence.AssertCanJoin(member.Kind); err != nil {
		return nil, err
	}
	var created *models.Member
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		existing, err := st.Signers.FindMember(ctx, scope.ProjectID, scope.SignerID, member)
		if err != nil {
			return err
		}
		if existing != nil {
			return errutil.BadRequest("This %s is already a member of this Signer.", member.Kind.Label())
		}
		inProject, err := st.Signers.HasProjectMembership(ctx, scope.ProjectID, member)
		if err != nil {
			return err
		}
		if !inProject {
			return errutil.BadRequest("This %s can't be added here yet. Grant them access under Access Control first, then assign them to the signer.", member.Kind.AccessLabel())
		}
		if member.Kind != models.MemberGroup {
			if err := assertStillInOrg(ctx, st.Signers, actor.OrgID, member); err != nil {
				return err
			}
		}
		created, err = st.Signers.CreateMember(ctx, &store.NewMember{
			OrgID: actor.OrgID, ProjectID: scope.ProjectID, SignerID: scope.SignerID, Member: member, Role: role,
		})
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.withDetails(ctx, scope, member, created)
}

// assertStillInOrg re-checks the actor's organization access under the org access locks, so a concurrent removal
// from the organization cannot leave a signer membership behind.
func assertStillInOrg(ctx context.Context, st store.Store, orgID uuid.UUID, member models.MemberRef) error {
	if err := st.LockOrgAccess(ctx, orgID, member.ID); err != nil {
		return err
	}
	presence, err := st.OrgPresence(ctx, orgID, member)
	if err != nil {
		return err
	}
	if !presence.ActiveAccess {
		return errutil.BadRequest("'%s' is no longer an active member of this organization, so access was not granted.", member.ID)
	}
	return nil
}

// withDetails reads the membership back with its details; a membership removed meanwhile keeps what was written.
func (s *Service) withDetails(ctx context.Context, scope MemberScope, member models.MemberRef, written *models.Member) (*models.Member, error) {
	found, err := s.deps.Store.FindMember(ctx, scope.ProjectID, scope.SignerID, member)
	if err != nil {
		return nil, err
	}
	if found == nil {
		return written, nil
	}
	out := *written
	out.Details = found.Details
	return &out, nil
}

// BulkAddResult is the outcome of adding users by id and email.
type BulkAddResult struct {
	Members    []models.Member
	Skipped    []string
	Unresolved []string
}

// AddUserMembers adds project members to the signer by id or email. Users already on the signer are skipped; unknown
// emails and users outside the project are unresolved.
func (s *Service) AddUserMembers(ctx context.Context, actor *auth.Identity, scope MemberScope, userIDs []uuid.UUID, emails []string, roleSlug string) (*BulkAddResult, error) {
	role, err := models.ParseMemberRole(roleSlug)
	if err != nil {
		return nil, err
	}
	if _, err := s.memberSigner(ctx, actor, scope, models.ActionManageMembers); err != nil {
		return nil, err
	}
	usersByEmail, err := s.deps.Store.UserIDsByUsername(ctx, emails)
	if err != nil {
		return nil, err
	}
	existing, err := s.deps.Store.ListMembers(ctx, scope.ProjectID, scope.SignerID)
	if err != nil {
		return nil, err
	}
	onSigner := map[uuid.UUID]bool{}
	for i := range existing {
		if existing[i].ActorUserID != nil {
			onSigner[*existing[i].ActorUserID] = true
		}
	}
	candidates := append([]uuid.UUID(nil), userIDs...)
	for _, id := range usersByEmail {
		candidates = append(candidates, id)
	}
	inProject, err := s.deps.Store.ProjectUserMembers(ctx, scope.ProjectID, candidates)
	if err != nil {
		return nil, err
	}
	plan := models.PlanUserBulkAdd(userIDs, emails, usersByEmail, inProject, onSigner)
	result := &BulkAddResult{Members: []models.Member{}, Skipped: plan.Skipped, Unresolved: plan.Unresolved}
	for _, member := range plan.Add {
		added, err := s.addMember(ctx, actor, scope, member, role)
		if err != nil {
			return nil, err
		}
		result.Members = append(result.Members, *added)
	}
	return result, nil
}

// UpdateMemberRole replaces a member's role. Making a user or group an auditor also drops it from the signer's
// approvers.
func (s *Service) UpdateMemberRole(ctx context.Context, actor *auth.Identity, scope MemberScope, member models.MemberRef, roleSlug string) (*models.Member, error) {
	if _, err := s.memberSigner(ctx, actor, scope, models.ActionManageMembers); err != nil {
		return nil, err
	}
	role, err := models.ParseMemberRole(roleSlug)
	if err != nil {
		return nil, err
	}
	found, err := s.deps.Store.FindMember(ctx, scope.ProjectID, scope.SignerID, member)
	if err != nil {
		return nil, err
	}
	if found == nil {
		return nil, models.NotMemberError(member, scope.SignerID)
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := st.Signers.UpdateMemberRole(ctx, found.MembershipID, role); err != nil {
			return err
		}
		if role == models.RoleAuditor && member.Kind.RemovesApprover() {
			return s.deps.Approvers.RemoveSignerApprover(ctx, tx, scope.ProjectID, scope.SignerID, member)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	updated := *found
	updated.Role = string(role)
	updated.CustomRoleID = nil
	return &updated, nil
}

// RemoveMember removes a member from the signer and from the signer's approvers.
func (s *Service) RemoveMember(ctx context.Context, actor *auth.Identity, scope MemberScope, member models.MemberRef) (*models.Member, error) {
	if _, err := s.memberSigner(ctx, actor, scope, models.ActionManageMembers); err != nil {
		return nil, err
	}
	found, err := s.deps.Store.FindMember(ctx, scope.ProjectID, scope.SignerID, member)
	if err != nil {
		return nil, err
	}
	if found == nil {
		return nil, models.NotMemberError(member, scope.SignerID)
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if member.Kind.RemovesApprover() {
			if err := s.deps.Approvers.RemoveSignerApprover(ctx, tx, scope.ProjectID, scope.SignerID, member); err != nil {
				return err
			}
		}
		return st.Signers.DeleteMember(ctx, found.MembershipID)
	})
	if err != nil {
		return nil, err
	}
	return found, nil
}
