package service

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	templatemodels "github.com/infisical/api/internal/domain/pam/accounttemplate/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// RotationView is an account's rotation schedule, its rotation account and the last rotation's outcome.
type RotationView struct {
	Enabled              bool
	IntervalSeconds      *int
	PasswordRequirements json.RawMessage
	RotationAccountID    *uuid.UUID
	RotationAccountName  *string
	LastRotatedAt        *time.Time
	RotationStatus       *string
	LastRotationError    *string
	IsReady              bool
	SharedIdentity       []SharedIdentity
}

// SharedIdentity is another managed account that signs in as the same login, so rotating one breaks the other.
type SharedIdentity struct {
	ID               uuid.UUID
	Name             string
	DiscoverySources []string
}

func (s *Service) GetRotation(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*RotationView, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor)
	if err != nil {
		return nil, err
	}
	d, err := s.deps.Store.FindDetail(ctx, id)
	if err != nil {
		return nil, err
	}
	if d == nil || !d.Account.BelongsTo(projectID) {
		return nil, errutil.NotFound("%s", models.NotFoundMessage(id))
	}
	if err := s.deps.Permissions.AssertAccountAccess(ctx, actor, projectID, id, d.Account.FolderID(), ActionReadAccounts); err != nil {
		return nil, err
	}
	state := d.Account.Rotation()
	view := &RotationView{LastRotatedAt: state.LastRotatedAt, RotationStatus: state.Status, IsReady: d.RotationReady(),
		RotationAccountID: state.AccountID}
	if schedule := templatemodels.ParseSettings(d.Template.Settings).Rotation; schedule != nil {
		view.Enabled, view.IntervalSeconds = schedule.Enabled, schedule.IntervalSeconds
	}
	var settings struct {
		PasswordRequirements json.RawMessage `json:"passwordRequirements"`
	}
	if json.Unmarshal(d.Template.Settings, &settings) == nil && len(settings.PasswordRequirements) > 0 && string(settings.PasswordRequirements) != "null" {
		view.PasswordRequirements = settings.PasswordRequirements
	}

	switch {
	case d.Account.RotatesItself():
		name := d.Account.Name()
		view.RotationAccountName = &name
	case state.AccountID != nil:
		name, err := s.readableAccountName(ctx, actor, projectID, *state.AccountID)
		if err != nil {
			return nil, err
		}
		if name == nil {
			view.RotationAccountID = nil
		}
		view.RotationAccountName = name
	}

	if state.Status != nil && *state.Status == models.RotationStatusFailed && len(state.EncryptedLastRotationMsg) > 0 {
		plain, err := s.deps.Secrets.Decrypt(ctx, projectID, state.EncryptedLastRotationMsg)
		if err != nil {
			return nil, err
		}
		var msg struct {
			Message *string `json:"message"`
		}
		if json.Unmarshal(plain, &msg) == nil {
			view.LastRotationError = msg.Message
		}
	}

	view.SharedIdentity, err = s.sharedIdentity(ctx, actor, projectID, d)
	if err != nil {
		return nil, err
	}
	return view, nil
}

// readableAccountName is the account's name when the caller may read it, and nil otherwise.
func (s *Service) readableAccountName(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) (*string, error) {
	other, err := s.deps.Store.FindDetail(ctx, id)
	if err != nil || other == nil {
		return nil, err
	}
	if s.deps.Permissions.AssertAccountAccess(ctx, actor, projectID, id, other.Account.FolderID(), ActionReadAccounts) != nil {
		return nil, nil
	}
	name := other.Account.Name()
	return &name, nil
}

func (s *Service) identityKey(ctx context.Context, projectID string, d *models.Detail) (string, error) {
	conn, err := s.decryptJSON(ctx, projectID, d.Account.EncryptedConnectionDetails())
	if err != nil {
		return "", err
	}
	creds, err := s.decryptJSON(ctx, projectID, d.Account.EncryptedCredentials())
	if err != nil {
		return "", err
	}
	username, _ := creds["username"].(string)
	return models.IdentityKey(d.Template.Type, conn, username), nil
}

type sharedRef struct {
	id       uuid.UUID
	name     string
	folderID *uuid.UUID
	sources  []string
}

// sharedIdentity lists the other accounts on this account's login that the caller can read: accounts discovered
// from the same directory object, and accounts discovery sources sign in with. Source names show only to a PAM
// admin.
func (s *Service) sharedIdentity(ctx context.Context, actor *auth.Identity, projectID string, d *models.Detail) ([]SharedIdentity, error) {
	if !d.Template.Type.Rotatable() {
		return []SharedIdentity{}, nil
	}
	key, err := s.identityKey(ctx, projectID, d)
	if err != nil || key == "" {
		return []SharedIdentity{}, err
	}

	var refs []*sharedRef
	byID := map[uuid.UUID]*sharedRef{}
	if fp := d.Account.DiscoveryFingerprint(); fp != nil {
		siblings, err := s.deps.Store.ListByDiscoveryFingerprint(ctx, projectID, *fp)
		if err != nil {
			return nil, err
		}
		for _, sib := range siblings {
			if sib.ID() == d.Account.ID() {
				continue
			}
			ref := &sharedRef{id: sib.ID(), name: sib.Name(), folderID: sib.FolderID(), sources: []string{}}
			refs, byID[ref.id] = append(refs, ref), ref
		}
	}

	sources, err := s.deps.Store.ListDiscoveryCredentials(ctx, projectID)
	if err != nil {
		return nil, err
	}
	sameIdentity := map[uuid.UUID]*models.Detail{}
	for _, src := range sources {
		for _, credID := range src.AccountIDs() {
			if credID == d.Account.ID() {
				continue
			}
			cred, ok := sameIdentity[credID]
			if !ok {
				cred = s.sameIdentityAccount(ctx, projectID, credID, d, key)
				sameIdentity[credID] = cred
			}
			if cred == nil {
				continue
			}
			ref := byID[credID]
			if ref == nil {
				ref = &sharedRef{id: credID, name: cred.Account.Name(), folderID: cred.Account.FolderID(), sources: []string{}}
				refs, byID[credID] = append(refs, ref), ref
			}
			ref.sources = append(ref.sources, src.SourceName)
		}
	}
	if len(refs) == 0 {
		return []SharedIdentity{}, nil
	}

	isAdmin, err := s.deps.Membership.IsProductAdmin(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	out := []SharedIdentity{}
	for _, ref := range refs {
		if s.deps.Permissions.AssertAccountAccess(ctx, actor, projectID, ref.id, ref.folderID, ActionReadAccounts) != nil {
			continue
		}
		shown := SharedIdentity{ID: ref.id, Name: ref.name, DiscoverySources: []string{}}
		if isAdmin {
			shown.DiscoverySources = ref.sources
		}
		out = append(out, shown)
	}
	return out, nil
}

// sameIdentityAccount loads a discovery credential account of the target's type and returns it when it signs in as
// the target's login. One that is missing or cannot be decrypted cannot be compared and is skipped.
func (s *Service) sameIdentityAccount(ctx context.Context, projectID string, id uuid.UUID, target *models.Detail, key string) *models.Detail {
	cred, err := s.deps.Store.FindDetail(ctx, id)
	if err != nil || cred == nil || cred.Template.Type != target.Template.Type {
		return nil
	}
	credKey, err := s.identityKey(ctx, projectID, cred)
	if err != nil || credKey != key {
		return nil
	}
	return cred
}
