package service

import (
	"context"
	"fmt"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/membership/models"
	"github.com/infisical/api/internal/domain/pam/membership/store"
	permmodels "github.com/infisical/api/internal/domain/pam/permission/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func folder(id uuid.UUID) models.Resource {
	return models.Resource{Type: models.ResourceFolder, ID: id}
}
func account(id uuid.UUID) models.Resource {
	return models.Resource{Type: models.ResourceAccount, ID: id}
}

// assertManageMembers checks manage-members on the resource. An account is also managed through its folder.
func (s *Service) assertManageMembers(ctx context.Context, actor *auth.Identity, projectID string, r models.Resource, parentFolderID *uuid.UUID) error {
	caller, err := callerFrom(actor)
	if err != nil {
		return err
	}
	if parentFolderID != nil {
		p, err := s.deps.Permissions.GetPermission(ctx, caller, projectID, parentFolderID.String(), "")
		if err == nil && p.Assert(permmodels.ActionManageMembers) == nil {
			return nil
		}
	}
	folderID, accountID := r.ID.String(), ""
	if r.Type == models.ResourceAccount {
		folderID, accountID = "", r.ID.String()
	}
	p, err := s.deps.Permissions.GetPermission(ctx, caller, projectID, folderID, accountID)
	if err != nil {
		return err
	}
	return p.Assert(permmodels.ActionManageMembers)
}

// resolveResource checks the resource exists in the project and that the actor manages its members.
func (s *Service) resolveResource(ctx context.Context, actor *auth.Identity, projectID string, r models.Resource) error {
	if r.Type == models.ResourceFolder {
		ok, err := s.deps.Directory.FolderExists(ctx, projectID, r.ID)
		if err != nil {
			return err
		}
		if !ok {
			return errutil.NotFound("Folder with ID '%s' not found", r.ID)
		}
		return s.assertManageMembers(ctx, actor, projectID, r, nil)
	}
	a, err := s.deps.Directory.Account(ctx, r.ID)
	if err != nil {
		return err
	}
	if a == nil || a.ProjectID != projectID {
		return errutil.NotFound("Account with ID '%s' not found", r.ID)
	}
	return s.assertManageMembers(ctx, actor, projectID, r, a.FolderID)
}

func (s *Service) ListFolderMembers(ctx context.Context, actor *auth.Identity, projectID string, folderID uuid.UUID) ([]models.Member, error) {
	return s.listResourceMembers(ctx, actor, projectID, folder(folderID))
}

func (s *Service) ListAccountMembers(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID) ([]models.Member, error) {
	return s.listResourceMembers(ctx, actor, projectID, account(accountID))
}

func (s *Service) listResourceMembers(ctx context.Context, actor *auth.Identity, projectID string, r models.Resource) ([]models.Member, error) {
	if err := s.resolveResource(ctx, actor, projectID, r); err != nil {
		return nil, err
	}
	return s.deps.Members.ListResourceMembers(ctx, projectID, r)
}

func (s *Service) AddFolderMember(ctx context.Context, actor *auth.Identity, projectID string, folderID uuid.UUID, subject models.Subject, role string, expiry *string) (*Result, error) {
	return s.addResourceMember(ctx, actor, projectID, folder(folderID), subject, role, expiry)
}

func (s *Service) AddAccountMember(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, subject models.Subject, role string, expiry *string) (*Result, error) {
	return s.addResourceMember(ctx, actor, projectID, account(accountID), subject, role, expiry)
}

func memberLimit(t models.ResourceType) licensemodels.ResourceLimit {
	if t == models.ResourceFolder {
		return licensemodels.ResourcePamMembersPerFolder
	}
	return licensemodels.ResourcePamMembersPerAccount
}

func (s *Service) addResourceMember(ctx context.Context, actor *auth.Identity, projectID string, r models.Resource, subject models.Subject, role string, expiryInput *string) (*Result, error) {
	if err := s.resolveResource(ctx, actor, projectID, r); err != nil {
		return nil, err
	}
	if _, err := permmodels.ParseResourceRole(role); err != nil {
		return nil, err
	}
	expiry, err := models.ParseExpiry(expiryInput)
	if err != nil {
		return nil, err
	}
	if err := s.validateActor(ctx, actor.OrgID, projectID, subject); err != nil {
		return nil, err
	}
	productMember, err := s.deps.Members.FindProjectMembership(ctx, projectID, subject)
	if err != nil {
		return nil, err
	}
	if productMember == nil {
		return nil, errutil.BadRequest("Must be a PAM product member first")
	}
	limits := s.deps.Limits.ResourceLimits(ctx, actor.OrgID)
	limit := memberLimit(r.Type)

	var result *Result
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := lockActorForGrant(ctx, st, actor.OrgID, subject); err != nil {
			return err
		}
		now := s.deps.Now()
		existing, err := st.Members.FindResourceMembership(ctx, projectID, r, subject)
		if err != nil {
			return err
		}
		if existing != nil {
			if existing.LiveAt(now) {
				return models.AlreadyResourceMember(subject.Kind, r.Type)
			}
			if err := st.Members.Delete(ctx, existing.ID); err != nil {
				return err
			}
		}
		if limits.Max(limit) != nil {
			lapsed, err := st.Members.DeleteLapsedResourceMembers(ctx, r, now)
			if err != nil {
				return err
			}
			if r.Type == models.ResourceFolder {
				for _, m := range lapsed {
					if m.Kind == models.KindIdentity {
						continue
					}
					if err := s.deps.Approvals.RemoveFromFolderPolicies(ctx, tx, projectID, &r.ID, m); err != nil {
						return err
					}
				}
			}
			used, err := st.Members.CountLiveResourceMembers(ctx, r, now)
			if err != nil {
				return err
			}
			err = limits.AssertWithin(limit, used, 1, func(max int) string {
				return fmt.Sprintf("This %s already has the maximum of %d members. Remove members who no longer need access before adding another.", r.Type.Label(), max)
			})
			if err != nil {
				return err
			}
		}
		m, err := st.Members.Create(ctx, store.NewMembership{OrgID: actor.OrgID, ProjectID: projectID, Resource: &r, Subject: subject})
		if err != nil {
			return err
		}
		var temporary *models.TemporaryGrant
		if expiry != nil {
			t := expiry.StartingAt(s.deps.Now())
			temporary = &t
		}
		g, err := st.Members.AddRole(ctx, m.ID, role, temporary)
		if err != nil {
			return err
		}
		result = &Result{MembershipID: m.ID, Subject: subject, Role: g.Role, CreatedAt: m.CreatedAt, ExpiresAt: g.EndsAt}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.deps.Events.Record(ctx, actor, projectID, Event{Kind: EventAdded, Resource: &r, Subject: subject, Role: role, Expiry: expiryInput})
	return result, nil
}

func (s *Service) UpdateFolderMemberRole(ctx context.Context, actor *auth.Identity, projectID string, folderID uuid.UUID, subject models.Subject, role string) (*Result, error) {
	return s.updateResourceMemberRole(ctx, actor, projectID, folder(folderID), subject, role)
}

func (s *Service) UpdateAccountMemberRole(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, subject models.Subject, role string) (*Result, error) {
	return s.updateResourceMemberRole(ctx, actor, projectID, account(accountID), subject, role)
}

func (s *Service) updateResourceMemberRole(ctx context.Context, actor *auth.Identity, projectID string, r models.Resource, subject models.Subject, role string) (*Result, error) {
	if err := s.resolveResource(ctx, actor, projectID, r); err != nil {
		return nil, err
	}
	if _, err := permmodels.ParseResourceRole(role); err != nil {
		return nil, err
	}
	if err := subject.AssertNotSelf(actor.ActorID); err != nil {
		return nil, err
	}
	var result *Result
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		m, err := st.Members.FindResourceMembership(ctx, projectID, r, subject)
		if err != nil {
			return err
		}
		if m == nil {
			return models.NotResourceMember(subject.Kind, r.Type)
		}
		if err := st.Members.SetRole(ctx, m.ID, role); err != nil {
			return err
		}
		if err := s.closeSessionsLosingAccess(ctx, st, tx, projectID, actor.ActorID, subject); err != nil {
			return err
		}
		result = &Result{MembershipID: m.ID, Subject: subject, Role: role}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.deps.Events.Record(ctx, actor, projectID, Event{Kind: EventUpdated, Resource: &r, Subject: subject, Role: role})
	return result, nil
}

func (s *Service) RemoveFolderMember(ctx context.Context, actor *auth.Identity, projectID string, folderID uuid.UUID, subject models.Subject) (*Result, error) {
	return s.removeResourceMember(ctx, actor, projectID, folder(folderID), subject)
}

func (s *Service) RemoveAccountMember(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, subject models.Subject) (*Result, error) {
	return s.removeResourceMember(ctx, actor, projectID, account(accountID), subject)
}

func (s *Service) removeResourceMember(ctx context.Context, actor *auth.Identity, projectID string, r models.Resource, subject models.Subject) (*Result, error) {
	if err := s.resolveResource(ctx, actor, projectID, r); err != nil {
		return nil, err
	}
	if err := subject.AssertNotSelf(actor.ActorID); err != nil {
		return nil, err
	}
	m, err := s.deps.Members.FindResourceMembership(ctx, projectID, r, subject)
	if err != nil {
		return nil, err
	}
	if m == nil {
		return nil, models.NotResourceMember(subject.Kind, r.Type)
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := st.Members.Lock(ctx, m.ID); err != nil {
			return err
		}
		if err := st.Members.Delete(ctx, m.ID); err != nil {
			return err
		}
		if r.Type == models.ResourceFolder && subject.Kind != models.KindIdentity {
			if err := s.deps.Approvals.RemoveFromFolderPolicies(ctx, tx, projectID, &r.ID, subject); err != nil {
				return err
			}
		}
		return s.closeSessionsLosingAccess(ctx, st, tx, projectID, actor.ActorID, subject)
	})
	if err != nil {
		return nil, err
	}
	s.deps.Events.Record(ctx, actor, projectID, Event{Kind: EventRemoved, Resource: &r, Subject: subject})
	return &Result{MembershipID: m.ID, Subject: subject}, nil
}
