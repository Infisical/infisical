package service

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// LDAPServer is a directory and the account searches are made with.
type LDAPServer struct {
	URL      string
	BindDN   string
	BindPass string
	// CACert, when set, is the only certificate authority trusted for the server.
	CACert string
}

// LDAPBind is one user's login against a directory.
type LDAPBind struct {
	Server       LDAPServer
	SearchBase   string
	SearchFilter string
	Username     string
	Password     string
}

// ErrLDAPBindRefused is a login the directory did not accept: an unknown user, a wrong password,
// or a server that cannot be reached or may not be connected to. It is what the lockout counts.
var ErrLDAPBindRefused = errors.New("LDAP authentication failed")

// LDAPDirectory talks to the LDAP server a config names.
type LDAPDirectory interface {
	// TestConnection reports whether the server accepts the bind account. The error is a
	// setting the caller must fix (an unreadable CA certificate, a refused address).
	TestConnection(ctx context.Context, server LDAPServer) (bool, error)
	// Authenticate finds the user with the search filter, binds as them and returns their
	// entry's attributes. A refused login wraps ErrLDAPBindRefused.
	Authenticate(ctx context.Context, bind *LDAPBind) (map[string]any, error)
}

// LockoutKey names one username's failed-login counter.
type LockoutKey struct {
	IdentityID string
	AuthMethod auth.IdentityAuthMethod
	Slug       string
}

// Lockouts is the failed-login state shared by every pod.
type Lockouts interface {
	// Find is nil when the username has no recent failure.
	Find(ctx context.Context, key LockoutKey) (*mi.LockoutState, error)
	Save(ctx context.Context, key LockoutKey, state mi.LockoutState, expirySeconds int64) error
	Clear(ctx context.Context, key LockoutKey) error
	// ClearForAuthMethod returns how many locked usernames it released.
	ClearForAuthMethod(ctx context.Context, identityID string, method auth.IdentityAuthMethod) (int, error)
	// WithLock runs work while holding the key's lock, so concurrent failures are all counted.
	WithLock(ctx context.Context, key LockoutKey, work func(ctx context.Context) error) error
}

// LDAPTemplate is the connection an LDAP auth template supplies. A field the template does not
// store is empty.
type LDAPTemplate struct {
	ID         uuid.UUID
	Name       string
	URL        string
	BindDN     string
	BindPass   string
	SearchBase string
	CACert     string
	// UpdatedAt is the version that was read; linking refuses a template changed since.
	UpdatedAt time.Time
}

// LDAPTemplateLink names the template a config is being linked to. AlreadyLinked skips the
// attach permission for a config that resends the template it has.
type LDAPTemplateLink struct {
	OrgID         string
	TemplateID    uuid.UUID
	AlreadyLinked bool
}

// LDAPTemplates resolves the auth templates a config can be linked to. Auth templates are an
// enterprise feature owned by another unit.
type LDAPTemplates interface {
	ResolveForLink(ctx context.Context, actor *auth.Identity, link LDAPTemplateLink) (*LDAPTemplate, error)
}

const (
	ldapLockedMessage           = "This identity auth method is temporarily locked, please try again later"
	ldapConnectionFailedMessage = "Failed to connect to LDAP server. Please ensure that the LDAP server is running and your credentials are correct."
	ldapNotAttachedMessage      = "The identity does not have LDAP Auth attached"
)

type LDAPLoginInput struct {
	IdentityID       string
	Username         string
	Password         string
	OrganizationSlug *string
}

type LDAPLogin struct {
	IssuedLogin
	Auth *models.LDAPAuth
	// User is the directory entry that logged in, for the login audit log.
	User map[string]any
}

func (s *Service) LoginLDAP(ctx context.Context, in *LDAPLoginInput) (*LDAPLogin, error) {
	orgID, found, err := s.deps.Directory.FindIdentityOrg(ctx, in.IdentityID)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errutil.NotFound("Identity with ID '%s' not found", in.IdentityID)
	}
	ldapAuth, err := s.deps.Stores.LDAP.FindByIdentityID(ctx, in.IdentityID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if ldapAuth == nil {
		return nil, errutil.NotFound("LDAP auth with ID '%s' not found", in.IdentityID)
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}

	var user map[string]any
	issued, err := s.deps.Login.Login(ctx, &LoginInput{
		IdentityID: in.IdentityID, AuthMethod: auth.IdentityAuthMethodLDAP, OrganizationSlug: in.OrganizationSlug,
		Policy: ldapAuth.Policy(),
		Verify: func(ctx context.Context, verified *mi.Identity) (*VerifiedLogin, error) {
			user, err = s.bindUnderLockout(ctx, ldapAuth, verified, in.Username, func(ctx context.Context) (map[string]any, error) {
				server, err := storedLDAPServer(cipher, ldapAuth)
				if err != nil {
					return nil, err
				}
				entry, err := s.deps.LDAP.Authenticate(ctx, &LDAPBind{
					Server: *server, SearchBase: ldapAuth.SearchBase(), SearchFilter: ldapAuth.SearchFilter(),
					Username: in.Username, Password: in.Password,
				})
				if err != nil {
					return nil, err
				}
				if refusal := ldapAuth.UserRefusal(entry); refusal != "" {
					return nil, errors.Join(ErrLDAPBindRefused, errors.New(refusal))
				}
				return entry, nil
			})
			if err != nil {
				return nil, err
			}
			allowed, err := s.deps.Plan.AllowsLDAP(ctx, verified.OrgID())
			if err != nil {
				return nil, err
			}
			if !allowed {
				return nil, errutil.BadRequest("Failed to login to identity due to plan restriction. Upgrade plan to login to use LDAP authentication.")
			}
			return &VerifiedLogin{}, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &LDAPLogin{IssuedLogin: *issued, Auth: ldapAuth, User: user}, nil
}

func storedLDAPServer(cipher Cipher, ldapAuth *models.LDAPAuth) (*LDAPServer, error) {
	bindDN, err := cipher.Decrypt(ldapAuth.EncryptedBindDN())
	if err != nil {
		return nil, err
	}
	bindPass, err := cipher.Decrypt(ldapAuth.EncryptedBindPass())
	if err != nil {
		return nil, err
	}
	caCert, err := decryptOptional(cipher, ldapAuth.EncryptedCACertificate())
	if err != nil {
		return nil, err
	}
	return &LDAPServer{URL: ldapAuth.URL(), BindDN: string(bindDN), BindPass: string(bindPass), CACert: caCert}, nil
}

// bindUnderLockout refuses a locked username before binding, and counts a refused bind under
// the lockout's lock, re-reading the count there so concurrent failures are not lost. A refused
// bind always answers "Invalid credentials", whatever the directory said, so a caller cannot
// tell an unknown user from a wrong password.
func (s *Service) bindUnderLockout(
	ctx context.Context, ldapAuth *models.LDAPAuth, identity *mi.Identity, username string,
	bind func(ctx context.Context) (map[string]any, error),
) (map[string]any, error) {
	policy := ldapAuth.LockoutPolicy()
	key := LockoutKey{IdentityID: identity.ID(), AuthMethod: auth.IdentityAuthMethodLDAP, Slug: models.LDAPLockoutSlug(username)}
	locked := func() error { return identity.LoginRefusal(ldapLockedMessage, "temporarily_locked", "") }

	lockout, err := s.deps.Lockouts.Find(ctx, key)
	if err != nil {
		return nil, err
	}
	if policy.Refuses(lockout) {
		return nil, locked()
	}

	user, err := bind(ctx)
	if err != nil {
		if !errors.Is(err, ErrLDAPBindRefused) {
			return nil, err
		}
		if policy.IsEnabled() {
			err := s.deps.Lockouts.WithLock(ctx, key, func(ctx context.Context) error {
				latest, err := s.deps.Lockouts.Find(ctx, key)
				if err != nil {
					return err
				}
				if latest != nil && latest.LockedOut {
					return locked()
				}
				next, expirySeconds := policy.RecordFailure(latest)
				return s.deps.Lockouts.Save(ctx, key, next, expirySeconds)
			})
			if err != nil {
				return nil, err
			}
		}
		return nil, identity.LoginRefusal("Invalid credentials", "invalid_credentials", "")
	}
	if lockout != nil {
		if err := s.deps.Lockouts.Clear(ctx, key); err != nil {
			return nil, err
		}
	}
	return user, nil
}

// LDAPConfig is a config with the organization it was reached through. BindDN and CACert are
// filled only when the config is read.
type LDAPConfig struct {
	Auth   *models.LDAPAuth
	OrgID  string
	BindDN string
	CACert string
}

type LDAPLockoutInput struct {
	Enabled             *bool
	Threshold           *int
	DurationSeconds     *int
	CounterResetSeconds *int
}

// LDAPAttachInput: URL, BindDN, BindPass and SearchBase are ignored when a template supplies
// the connection.
type LDAPAttachInput struct {
	IdentityID    string
	TemplateID    *uuid.UUID
	URL           string
	BindDN        string
	BindPass      string
	SearchBase    string
	SearchFilter  string
	CACert        string
	AllowedFields []models.LDAPAllowedField
	Lockout       mi.LockoutPolicyRecord
	Policy        PolicyInput
}

func (s *Service) AttachLDAP(ctx context.Context, actor *auth.Identity, in *LDAPAttachInput) (*LDAPConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to add LDAP auth to identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if managed.has(auth.IdentityAuthMethodLDAP) {
		return nil, errutil.BadRequest("Failed to add LDAP Auth to already configured identity")
	}
	if err := s.assertPlanHasLDAP(ctx, managed.OrgID, "Failed to add LDAP Auth to identity due to plan restriction. Upgrade plan to add LDAP Auth."); err != nil {
		return nil, err
	}
	policy, err := s.newPolicy(ctx, managed.OrgID, in.Policy)
	if err != nil {
		return nil, err
	}

	server := LDAPServer{URL: in.URL, BindDN: in.BindDN, BindPass: in.BindPass, CACert: in.CACert}
	searchBase := in.SearchBase
	var template *LDAPTemplate
	if in.TemplateID != nil {
		template, err = s.deps.LDAPTemplates.ResolveForLink(ctx, actor, LDAPTemplateLink{OrgID: managed.OrgID, TemplateID: *in.TemplateID})
		if err != nil {
			return nil, err
		}
		if template.BindDN == "" || template.BindPass == "" || template.SearchBase == "" || template.URL == "" {
			return nil, errutil.BadRequest("LDAP auth template '%s' is missing a bind DN, bind password, search base, or URL. Update the template before attaching it to an identity.", template.Name)
		}
		server = LDAPServer{URL: template.URL, BindDN: template.BindDN, BindPass: template.BindPass, CACert: template.CACert}
		searchBase = template.SearchBase
	} else if server.BindDN == "" || server.BindPass == "" || searchBase == "" || server.URL == "" {
		return nil, errutil.BadRequest("Invalid request. Missing bind DN, bind pass, search base, or URL.")
	}

	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	settings := models.LDAPSettings{
		URL: server.URL, SearchBase: searchBase, SearchFilter: in.SearchFilter,
		AllowedFields: in.AllowedFields, TemplateID: in.TemplateID, Lockout: in.Lockout,
	}
	if settings.EncryptedBindDN, err = cipher.Encrypt([]byte(server.BindDN)); err != nil {
		return nil, err
	}
	if settings.EncryptedBindPass, err = cipher.Encrypt([]byte(server.BindPass)); err != nil {
		return nil, err
	}
	if server.CACert != "" {
		if settings.EncryptedCACertificate, err = cipher.Encrypt([]byte(server.CACert)); err != nil {
			return nil, err
		}
	}
	ldapAuth := models.NewLDAPAuth(managed.Identity.ID(), policy, &settings, time.Now())

	if err := s.assertLDAPConnects(ctx, server); err != nil {
		return nil, err
	}
	config := &LDAPConfig{OrgID: managed.OrgID}
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodLDAP, changeAdded, func(ctx context.Context, stores Stores) error {
		if template != nil {
			if err := assertTemplateUnchanged(ctx, stores.TemplateLocks, template.ID, template.Name, template.UpdatedAt); err != nil {
				return err
			}
		}
		config.Auth, err = stores.LDAP.Insert(ctx, ldapAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return config, nil
}

// LDAPUpdateInput is a partial update: a nil or empty field keeps its value. A nil TemplateID
// unlinks the template the config had.
type LDAPUpdateInput struct {
	IdentityID    string
	TemplateID    *uuid.UUID
	URL           string
	BindDN        string
	BindPass      string
	SearchBase    string
	SearchFilter  *string
	AllowedFields []models.LDAPAllowedField
	Lockout       LDAPLockoutInput
	Policy        PolicyInput
}

func (s *Service) UpdateLDAP(ctx context.Context, actor *auth.Identity, in *LDAPUpdateInput) (*LDAPConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to update LDAP auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	var ldapAuth *models.LDAPAuth
	if managed.has(auth.IdentityAuthMethodLDAP) {
		// The update is compared against the row version, so it starts from the primary's copy.
		if ldapAuth, err = s.deps.Stores.LDAP.FindByIdentityID(ctx, in.IdentityID, pgtx.Primary); err != nil {
			return nil, err
		}
	}
	if ldapAuth == nil {
		return nil, errutil.NotFound("%s", ldapNotAttachedMessage)
	}
	if err := s.assertPlanHasLDAP(ctx, managed.OrgID, "Failed to update LDAP Auth due to plan restriction. Upgrade plan to update LDAP Auth."); err != nil {
		return nil, err
	}
	policy, err := s.changedPolicy(ctx, managed.OrgID, ldapAuth.Policy(), in.Policy)
	if err != nil {
		return nil, err
	}

	next := LDAPServer{URL: in.URL, BindDN: in.BindDN, BindPass: in.BindPass}
	searchBase := in.SearchBase
	var templateName *string
	var template *LDAPTemplate
	if in.TemplateID != nil {
		current := ldapAuth.TemplateID()
		template, err = s.deps.LDAPTemplates.ResolveForLink(ctx, actor, LDAPTemplateLink{
			OrgID: managed.OrgID, TemplateID: *in.TemplateID, AlreadyLinked: current != nil && *current == *in.TemplateID,
		})
		if err != nil {
			return nil, err
		}
		next = LDAPServer{URL: template.URL, BindDN: template.BindDN, BindPass: template.BindPass, CACert: template.CACert}
		searchBase, templateName = template.SearchBase, &template.Name
	}
	if err := ldapAuth.AssertMayMoveTo(next.URL, next.BindPass, templateName); err != nil {
		return nil, err
	}

	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	stored, err := storedLDAPServer(cipher, ldapAuth)
	if err != nil {
		return nil, err
	}
	err = s.assertLDAPConnects(ctx, LDAPServer{
		URL: orStored(next.URL, stored.URL), BindDN: orStored(next.BindDN, stored.BindDN),
		BindPass: orStored(next.BindPass, stored.BindPass), CACert: orStored(next.CACert, stored.CACert),
	})
	if err != nil {
		return nil, err
	}

	changes := models.LDAPChanges{
		SearchFilter: in.SearchFilter, AllowedFields: in.AllowedFields, TemplateID: in.TemplateID,
		LockoutEnabled: in.Lockout.Enabled, LockoutThreshold: in.Lockout.Threshold,
		LockoutDurationSeconds: in.Lockout.DurationSeconds, LockoutCounterResetSeconds: in.Lockout.CounterResetSeconds,
	}
	if next.URL != "" {
		changes.URL = &next.URL
	}
	if searchBase != "" {
		changes.SearchBase = &searchBase
	}
	if next.BindDN != "" {
		if changes.EncryptedBindDN, err = cipher.Encrypt([]byte(next.BindDN)); err != nil {
			return nil, err
		}
	}
	if next.BindPass != "" {
		if changes.EncryptedBindPass, err = cipher.Encrypt([]byte(next.BindPass)); err != nil {
			return nil, err
		}
	}
	if next.CACert != "" {
		if changes.EncryptedCACertificate, err = cipher.Encrypt([]byte(next.CACert)); err != nil {
			return nil, err
		}
	}
	ldapAuth.Update(&changes, policy)

	config := &LDAPConfig{OrgID: managed.OrgID}
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodLDAP, changeUpdated, func(ctx context.Context, stores Stores) error {
		if template != nil {
			if err := assertTemplateUnchanged(ctx, stores.TemplateLocks, template.ID, template.Name, template.UpdatedAt); err != nil {
				return err
			}
		}
		config.Auth, err = stores.LDAP.Update(ctx, ldapAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return config, nil
}

func orStored(next, stored string) string {
	if next != "" {
		return next
	}
	return stored
}

func (s *Service) GetLDAP(ctx context.Context, actor *auth.Identity, identityID string) (*LDAPConfig, error) {
	managed, err := s.assertCanAccess(ctx, actor, identityID, ActionRead)
	if err != nil {
		return nil, err
	}
	var ldapAuth *models.LDAPAuth
	if managed.has(auth.IdentityAuthMethodLDAP) {
		if ldapAuth, err = s.deps.Stores.LDAP.FindByIdentityID(ctx, identityID, pgtx.Replica); err != nil {
			return nil, err
		}
	}
	if ldapAuth == nil {
		return nil, errutil.BadRequest("%s", ldapNotAttachedMessage)
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	server, err := storedLDAPServer(cipher, ldapAuth)
	if err != nil {
		return nil, err
	}
	return &LDAPConfig{Auth: ldapAuth, OrgID: managed.OrgID, BindDN: server.BindDN, CACert: server.CACert}, nil
}

func (s *Service) RevokeLDAP(ctx context.Context, actor *auth.Identity, identityID string) (*LDAPConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, identityID, ActionRevokeAuth, "Failed to revoke LDAP auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if !managed.has(auth.IdentityAuthMethodLDAP) {
		return nil, errutil.BadRequest("%s", ldapNotAttachedMessage)
	}
	config := &LDAPConfig{OrgID: managed.OrgID}
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodLDAP, changeRemoved, func(ctx context.Context, stores Stores) error {
		if config.Auth, err = stores.LDAP.DeleteByIdentityID(ctx, identityID); err != nil {
			return err
		}
		if config.Auth == nil {
			return errutil.BadRequest("%s", ldapNotAttachedMessage)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return config, nil
}

// LDAPLockoutsCleared is how many locked usernames were released.
type LDAPLockoutsCleared struct {
	Deleted    int
	IdentityID string
	OrgID      string
}

func (s *Service) ClearLDAPLockouts(ctx context.Context, actor *auth.Identity, identityID string) (*LDAPLockoutsCleared, error) {
	managed, err := s.assertCanAccess(ctx, actor, identityID, ActionEdit)
	if err != nil {
		return nil, err
	}
	if !managed.has(auth.IdentityAuthMethodLDAP) {
		return nil, errutil.BadRequest("The identity does not have ldap auth")
	}
	deleted, err := s.deps.Lockouts.ClearForAuthMethod(ctx, managed.Identity.ID(), auth.IdentityAuthMethodLDAP)
	if err != nil {
		return nil, err
	}
	return &LDAPLockoutsCleared{Deleted: deleted, IdentityID: identityID, OrgID: managed.OrgID}, nil
}

func (s *Service) assertPlanHasLDAP(ctx context.Context, orgID, message string) error {
	allowed, err := s.deps.Plan.AllowsLDAP(ctx, orgID)
	if err != nil {
		return err
	}
	if !allowed {
		return errutil.BadRequest("%s", message)
	}
	return nil
}

func (s *Service) assertLDAPConnects(ctx context.Context, server LDAPServer) error {
	connected, err := s.deps.LDAP.TestConnection(ctx, server)
	if err != nil {
		return err
	}
	if !connected {
		return errutil.BadRequest("%s", ldapConnectionFailedMessage)
	}
	return nil
}
