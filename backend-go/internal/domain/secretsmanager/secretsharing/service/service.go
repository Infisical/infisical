// Package service holds the shared-secret use cases. Permission checks run in the same order as the
// TypeScript service, because the order decides whether a caller sees 401, 403 or 404.
package service

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/password"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Stores struct{ Secrets store.Store }

// OrgAccess ports the org permission checks the service makes.
type OrgAccess interface {
	// AssertMember refuses an actor without a role in the organization.
	AssertMember(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) error
	// AssertManageSettings checks secret-share manage-settings at the parent-organization scope.
	AssertManageSettings(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) error
}

type Orgs interface {
	// Policy returns the sharing settings of orgID's root organization, nil when the org does not exist.
	Policy(ctx context.Context, orgID uuid.UUID) (*models.OrgPolicy, error)
	OrgName(ctx context.Context, orgID uuid.UUID) (string, error)
	MemberEmails(ctx context.Context, orgID uuid.UUID) (map[string]bool, error)
	HasActiveMembership(ctx context.Context, actor auth.ActorType, actorID, orgID uuid.UUID) (bool, error)
}

// Principals looks up users and machine identities; absent ones return nil.
type Principals interface {
	User(ctx context.Context, userID uuid.UUID) (*User, error)
	IdentityName(ctx context.Context, identityID uuid.UUID) (*string, error)
}

type User struct {
	Username string
	Email    string
}

type Plans interface {
	HasBranding(ctx context.Context, orgID uuid.UUID) (bool, error)
}

type RootCipher interface {
	EncryptWithRootKey(plaintext []byte) ([]byte, error)
	DecryptWithRootKey(ciphertext []byte) ([]byte, error)
}

// ShareNotice is the email telling a recipient a secret was shared with them.
type ShareNotice struct {
	Recipient           string
	Name                *string
	SenderUsername      *string
	URL                 string
	IsPasswordProtected bool
}

type Notifier interface {
	NotifyShared(ctx context.Context, notice ShareNotice) error
}

type Instance interface {
	PublicSharingDisabled(ctx context.Context) (bool, error)
}

type Deps struct {
	Tx         pgtx.Runner[Stores]
	Secrets    store.Store
	Assets     store.AssetStore
	OrgAccess  OrgAccess
	Orgs       Orgs
	Principals Principals
	Plans      Plans
	Cipher     RootCipher
	Notifier   Notifier
	Instance   Instance
	SaltRounds int
	SiteURL    string
	Now        func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

type CreateInput struct {
	SecretValue         string
	Name                *string
	Password            *string
	AccessType          models.AccessType
	ExpiresIn           time.Duration
	MaxViews            *int
	Emails              []string
	AllowExternalEmails bool
}

// Created is a new share and the link to it.
type Created struct {
	Secret *models.SharedSecret
	Link   string
}

func (s *Service) link(secret *models.SharedSecret) (string, error) {
	id, err := secret.PublicID()
	if err != nil {
		return "", err
	}
	return s.deps.SiteURL + "/shared/secret/" + id, nil
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*Created, error) {
	if err := s.deps.OrgAccess.AssertMember(ctx, actor, actor.OrgID); err != nil {
		return nil, err
	}
	now := s.deps.Now()
	expiresAt := now.Add(in.ExpiresIn)
	if err := models.ValidateExpiry(expiresAt, now); err != nil {
		return nil, err
	}
	policy, err := s.deps.Orgs.Policy(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if policy == nil {
		return nil, errutil.BadRequest("Organization with id  %s not found", actor.OrgID)
	}
	if err := policy.CheckShare(in.AccessType, len(in.SecretValue), expiresAt.Sub(now), in.MaxViews); err != nil {
		return nil, err
	}
	var members []string
	if len(in.Emails) > 0 {
		memberEmails, err := s.deps.Orgs.MemberEmails(ctx, actor.OrgID)
		if err != nil {
			return nil, err
		}
		if members, err = policy.SplitRecipients(in.AccessType, in.Emails, memberEmails); err != nil {
			return nil, err
		}
	}
	if in.AllowExternalEmails && (in.Password == nil || *in.Password == "") {
		return nil, errutil.BadRequest("A password is required when sharing secrets with users outside of Infisical")
	}

	rec, err := s.newShare(in.SecretValue, in.Password, expiresAt, in.MaxViews, in.AccessType)
	if err != nil {
		return nil, err
	}
	rec.Name, rec.OrgID, rec.AuthorizedEmails, rec.AllowExternalEmails = in.Name, &actor.OrgID, in.Emails, in.AllowExternalEmails
	switch actor.Actor {
	case auth.ActorTypeUser:
		rec.UserID = &actor.ActorID
	case auth.ActorTypeIdentity:
		rec.IdentityID = &actor.ActorID
	}
	secret, err := s.deps.Secrets.Create(ctx, rec)
	if err != nil {
		return nil, err
	}
	link, err := s.link(secret)
	if err != nil {
		return nil, err
	}
	if len(in.Emails) > 0 {
		if err := s.notifyRecipients(ctx, actor, in, members, link); err != nil {
			return nil, err
		}
	}
	return &Created{Secret: secret, Link: link}, nil
}

func (s *Service) notifyRecipients(ctx context.Context, actor *auth.Identity, in CreateInput, members []string, link string) error {
	var sender *string
	switch actor.Actor {
	case auth.ActorTypeUser:
		user, err := s.deps.Principals.User(ctx, actor.ActorID)
		if err != nil {
			return err
		}
		if user == nil {
			return errutil.NotFound("User with ID '%s' not found", actor.ActorID)
		}
		sender = &user.Username
	case auth.ActorTypeIdentity:
		name, err := s.deps.Principals.IdentityName(ctx, actor.ActorID)
		if err != nil {
			return err
		}
		if name == nil {
			return errutil.NotFound("Identity with ID '%s' not found", actor.ActorID)
		}
		display := *name + " (Machine Identity)"
		sender = &display
	}
	isMember := make(map[string]bool, len(members))
	for _, email := range members {
		isMember[email] = true
	}
	for _, email := range in.Emails {
		notice := ShareNotice{
			Recipient: email, Name: in.Name, URL: link,
			IsPasswordProtected: in.AllowExternalEmails && in.Password != nil && *in.Password != "",
		}
		if isMember[email] {
			notice.SenderUsername = sender
		}
		if err := s.deps.Notifier.NotifyShared(ctx, notice); err != nil {
			s.logger.ErrorContext(ctx, "Failed to send shared secret URL to a recipient's email.", "error", err)
		}
	}
	return nil
}

func (s *Service) newShare(value string, pass *string, expiresAt time.Time, maxViews *int, access models.AccessType) (models.Record, error) {
	encrypted, err := s.deps.Cipher.EncryptWithRootKey([]byte(value))
	if err != nil {
		return models.Record{}, fmt.Errorf("secretsharing.newShare: encrypt: %w", err)
	}
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return models.Record{}, fmt.Errorf("secretsharing.newShare: identifier: %w", err)
	}
	identifier := hex.EncodeToString(raw)
	rec := models.Record{
		Identifier: &identifier, Type: models.TypeShare, AccessType: access, EncryptedSecret: encrypted,
		ExpiresAt: expiresAt, ExpiresAfterViews: maxViews,
	}
	if pass != nil && *pass != "" {
		hash, err := password.Hash(*pass, s.deps.SaltRounds)
		if err != nil {
			return models.Record{}, fmt.Errorf("secretsharing.newShare: hash password: %w", err)
		}
		rec.PasswordHash = &hash
	}
	return rec, nil
}

type PublicInput struct {
	SecretValue string
	Password    *string
	ExpiresIn   time.Duration
	MaxViews    *int
}

func (s *Service) CreatePublic(ctx context.Context, in PublicInput) (*models.SharedSecret, error) {
	disabled, err := s.deps.Instance.PublicSharingDisabled(ctx)
	if err != nil {
		return nil, err
	}
	if disabled {
		return nil, errutil.BadRequest("Public secret sharing is disabled on this instance")
	}
	now := s.deps.Now()
	expiresAt := now.Add(in.ExpiresIn)
	if err := models.ValidateExpiry(expiresAt, now); err != nil {
		return nil, err
	}
	rec, err := s.newShare(in.SecretValue, in.Password, expiresAt, in.MaxViews, models.AccessAnyone)
	if err != nil {
		return nil, err
	}
	return s.deps.Secrets.Create(ctx, rec)
}

func owner(actor *auth.Identity, kind models.Type) store.Owner {
	o := store.Owner{OrgID: actor.OrgID, Type: kind}
	switch actor.Actor {
	case auth.ActorTypeUser:
		o.UserID = &actor.ActorID
	case auth.ActorTypeIdentity:
		o.IdentityID = &actor.ActorID
	}
	return o
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, offset, limit int) ([]*models.SharedSecret, int, error) {
	if err := s.deps.OrgAccess.AssertMember(ctx, actor, actor.OrgID); err != nil {
		return nil, 0, err
	}
	o := owner(actor, models.TypeShare)
	secrets, err := s.deps.Secrets.ListByOwner(ctx, o, offset, limit)
	if err != nil {
		return nil, 0, err
	}
	total, err := s.deps.Secrets.CountByOwner(ctx, o)
	if err != nil {
		return nil, 0, err
	}
	return secrets, total, nil
}

// Viewer is whoever opens a share link: nil for an anonymous visitor.
type Viewer = *auth.Identity

func viewerOrg(v Viewer) (uuid.UUID, bool) {
	if v == nil || v.OrgID == uuid.Nil {
		return uuid.Nil, false
	}
	return v.OrgID, true
}

func (s *Service) find(ctx context.Context, secrets store.Store, publicID string) (*models.SharedSecret, error) {
	secret, err := secrets.FindShare(ctx, models.IdentifierFromPublicID(publicID), true)
	if err != nil {
		return nil, err
	}
	if secret == nil {
		return nil, errutil.NotFound("Shared secret with ID '%s' not found", publicID)
	}
	return secret, nil
}

// assertOrgAccess lets a viewer from the share's organization, or an active member of it from the same
// root organization, see an org-scoped share.
func (s *Service) assertOrgAccess(ctx context.Context, secretOrg, viewerOrg uuid.UUID, v Viewer) error {
	if secretOrg == viewerOrg {
		return nil
	}
	denied := errutil.Forbidden("You do not have access to this secret")
	viewerPolicy, err := s.deps.Orgs.Policy(ctx, viewerOrg)
	if err != nil {
		return err
	}
	secretPolicy, err := s.deps.Orgs.Policy(ctx, secretOrg)
	if err != nil {
		return err
	}
	if viewerPolicy == nil || secretPolicy == nil || viewerPolicy.RootOrgID != secretPolicy.RootOrgID {
		return denied
	}
	if v == nil || v.ActorID == uuid.Nil || v.Actor == "" {
		return errutil.Unauthorized("Authentication required to view this secret")
	}
	active, err := s.deps.Orgs.HasActiveMembership(ctx, v.Actor, v.ActorID, secretOrg)
	if err != nil {
		return err
	}
	if !active {
		return denied
	}
	return nil
}

func (s *Service) isAuthorizedEmail(ctx context.Context, secret *models.SharedSecret, v Viewer) (bool, error) {
	if !secret.HasRecipientList() {
		return true, nil
	}
	if v == nil || v.ActorID == uuid.Nil {
		return false, nil
	}
	user, err := s.deps.Principals.User(ctx, v.ActorID)
	if err != nil || user == nil {
		return false, err
	}
	return secret.IsAuthorizedEmail(user.Email), nil
}

// assertViewer runs the checks that do not change over a share's life: org scope and recipient list.
func (s *Service) assertViewer(ctx context.Context, secret *models.SharedSecret, v Viewer, missingOrg error) (bool, error) {
	if secret.IsOrgScoped() {
		org, ok := viewerOrg(v)
		if !ok {
			return false, missingOrg
		}
		if rec := secret.Record(); rec.OrgID != nil {
			if err := s.assertOrgAccess(ctx, *rec.OrgID, org, v); err != nil {
				return false, err
			}
		}
	}
	authorized, err := s.isAuthorizedEmail(ctx, secret, v)
	if err != nil {
		return false, err
	}
	return authorized, nil
}

// View is a share as its link page shows it, without the value.
type View struct {
	Secret           *models.SharedSecret
	IsAuthorizedUser bool
}

func (s *Service) Get(ctx context.Context, v Viewer, publicID string) (*View, error) {
	secret, err := s.find(ctx, s.deps.Secrets, publicID)
	if err != nil {
		return nil, err
	}
	if secret.IsOrgScoped() {
		if _, ok := viewerOrg(v); !ok {
			return nil, errutil.Unauthorized("Authentication required to view this secret")
		}
		if rec := secret.Record(); rec.OrgID != nil {
			if err := s.assertOrgAccess(ctx, *rec.OrgID, v.OrgID, v); err != nil {
				return nil, err
			}
		}
	}
	if err := secret.AssertNotSpent(s.deps.Now()); err != nil {
		if scrubErr := s.deps.Secrets.Scrub(ctx, secret.Record().ID); scrubErr != nil {
			return nil, scrubErr
		}
		return nil, err
	}
	authorized, err := s.isAuthorizedEmail(ctx, secret, v)
	if err != nil {
		return nil, err
	}
	if err := secret.AssertViewer(authorized, v != nil && v.ActorID != uuid.Nil); err != nil {
		return nil, err
	}
	return &View{Secret: secret, IsAuthorizedUser: authorized}, nil
}

// Revealed is a share with its decrypted value.
type Revealed struct {
	Secret  *models.SharedSecret
	Value   string
	OrgName *string
}

// Access reveals a share and uses up one view. The share's lock serialises concurrent reads so a view
// limit cannot be overrun; the scope and recipient checks run before it because they never change.
func (s *Service) Access(ctx context.Context, v Viewer, publicID string, pass *string) (*Revealed, error) {
	secret, err := s.find(ctx, s.deps.Secrets, publicID)
	if err != nil {
		return nil, err
	}
	authorized, err := s.assertViewer(ctx, secret, v, errutil.Unauthorized("You are not allowed to access this resource"))
	if err != nil {
		return nil, err
	}
	if err := secret.AssertViewer(authorized, v != nil && v.ActorID != uuid.Nil); err != nil {
		return nil, err
	}

	var value []byte
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Secrets.LockAccess(ctx, publicID); err != nil {
			return err
		}
		if secret, err = s.find(ctx, st.Secrets, publicID); err != nil {
			return err
		}
		// The TS service scrubs a spent share inside this transaction and then rolls it back, so the
		// row is left as it is.
		if err := secret.AssertNotSpent(s.deps.Now()); err != nil {
			return err
		}
		if err := s.checkPassword(secret, pass); err != nil {
			return err
		}
		if value, err = s.decrypt(secret); err != nil {
			return err
		}
		return st.Secrets.RecordView(ctx, secret.Record().ID)
	})
	if err != nil {
		return nil, err
	}

	revealed := &Revealed{Secret: secret, Value: string(value)}
	if rec := secret.Record(); rec.OrgID != nil && secret.IsOrgScoped() {
		if org, ok := viewerOrg(v); ok && org == *rec.OrgID {
			name, err := s.deps.Orgs.OrgName(ctx, org)
			if err != nil {
				return nil, err
			}
			revealed.OrgName = &name
		}
	}
	return revealed, nil
}

func (s *Service) checkPassword(secret *models.SharedSecret, pass *string) error {
	if !secret.IsPasswordProtected() {
		return nil
	}
	if pass == nil || *pass == "" {
		return errutil.Unauthorized("Password is required to access this secret")
	}
	ok, err := password.Compare(*pass, *secret.Record().PasswordHash)
	if err != nil {
		return fmt.Errorf("secretsharing.checkPassword: %w", err)
	}
	if !ok {
		return errutil.Unauthorized("Invalid credentials")
	}
	return nil
}

func (s *Service) decrypt(secret *models.SharedSecret) ([]byte, error) {
	encrypted := secret.Record().EncryptedSecret
	if encrypted == nil {
		return nil, errutil.BadRequest("Secret has no value specified")
	}
	value, err := s.deps.Cipher.DecryptWithRootKey(encrypted)
	if err != nil {
		return nil, fmt.Errorf("secretsharing.decrypt: %w", err)
	}
	return value, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, publicID string) (*models.SharedSecret, error) {
	if err := s.deps.OrgAccess.AssertMember(ctx, actor, actor.OrgID); err != nil {
		return nil, err
	}
	secret, err := s.deps.Secrets.FindShare(ctx, models.IdentifierFromPublicID(publicID), false)
	if err != nil {
		return nil, err
	}
	if secret == nil {
		return nil, errutil.NotFound("Shared secret with ID '%s' not found", publicID)
	}
	var userID, identityID *uuid.UUID
	switch actor.Actor {
	case auth.ActorTypeUser:
		userID = &actor.ActorID
	case auth.ActorTypeIdentity:
		identityID = &actor.ActorID
	}
	if err := secret.AssertOwner(userID, identityID, actor.OrgID); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Secrets.Delete(ctx, secret.Record().ID)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, errutil.NotFound("Shared secret with ID '%s' not found", publicID)
	}
	return deleted, nil
}

// OrgOf returns the organization a share belongs to, nil for a missing or public share.
func (s *Service) OrgOf(ctx context.Context, publicID string) (*uuid.UUID, error) {
	secret, err := s.deps.Secrets.FindShare(ctx, models.IdentifierFromPublicID(publicID), true)
	if err != nil || secret == nil {
		return nil, err
	}
	return secret.Record().OrgID, nil
}
