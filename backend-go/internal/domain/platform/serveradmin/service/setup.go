package service

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	instanceconfigmodels "github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	orgmodels "github.com/infisical/api/internal/domain/platform/organizations/models"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	sessionservice "github.com/infisical/api/internal/domain/platform/usersession/service"
	"github.com/infisical/api/internal/platform/crypto/password"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Error names the web app matches on.
const (
	ErrorAuthMethodLockout     = "SUPER_ADMIN_AUTH_METHOD_LOCKOUT"
	ErrorInvalidSetupToken     = "SUPER_ADMIN_INVALID_SETUP_TOKEN"
	ErrorInstanceAlreadySetUp  = "SUPER_ADMIN_INSTANCE_ALREADY_SET_UP"
	defaultInitialOrganization = "Admin Org"
	bootstrapAdminFirstName    = "Admin"
	bootstrapAdminLastName     = "User"
)

type SetupInstanceConfig interface {
	GetSettings(ctx context.Context) (*instanceconfigmodels.Settings, error)
	ClaimSetup(ctx context.Context, tx *pgtx.Tx) error
	CompleteSetup(ctx context.Context, tx *pgtx.Tx, closeSignUp bool, adminIdentityID string) error
	RefreshSharedCopy(ctx context.Context) error
}

type SetupAccounts interface {
	FindByUsername(ctx context.Context, username string) (*usermodels.User, error)
	ListByEmail(ctx context.Context, email string) ([]*usermodels.User, error)
	CreateAccount(ctx context.Context, tx *pgtx.Tx, user *usermodels.User) (*usermodels.User, error)
	CreateAccountWithPasswordKeys(ctx context.Context, tx *pgtx.Tx, user *usermodels.User) (*usermodels.User, error)
}

// AdminIdentity is the machine identity a bootstrap creates, with its one access token.
type AdminIdentity struct {
	ID    string
	Name  string
	Token string
}

type SetupIdentities interface {
	CreateInstanceAdmin(ctx context.Context, tx *pgtx.Tx, orgID string) (*AdminIdentity, error)
}

type SetupOrganizations interface {
	CreateOrganization(ctx context.Context, tx *pgtx.Tx, creatorID uuid.UUID, name string) (*orgmodels.Created, error)
}

type SetupSessions interface {
	IssueUserTokens(ctx context.Context, in *sessionservice.IssueUserTokensInput) (*sessionservice.UserTokens, error)
}

type BreachedPasswords interface {
	Check(ctx context.Context, password string) error
}

type InstanceLicense interface {
	BindInstanceLicense(ctx context.Context)
}

type SetupDeps struct {
	// Tx holds the claim, the admin account, its organization and the completion in one transaction.
	Tx                pgtx.Runner[struct{}]
	InstanceConfig    SetupInstanceConfig
	Accounts          SetupAccounts
	Organizations     SetupOrganizations
	Identities        SetupIdentities
	Sessions          SetupSessions
	BreachedPasswords BreachedPasswords
	License           InstanceLicense

	IsCloud                 bool
	SaltRounds              int
	SetupToken              string
	InitialOrganizationName string
}

// Setup creates the instance's first admin and organization.
// Spec: adminSignUp and bootstrapInstance in backend/src/services/super-admin/super-admin-service.ts.
type Setup struct {
	logger *slog.Logger
	deps   *SetupDeps
}

func NewSetup(_ context.Context, logger *slog.Logger, deps *SetupDeps) *Setup {
	return &Setup{logger: logger, deps: deps}
}

type AdminSignUpInput struct {
	Email            string
	Password         string
	FirstName        string
	LastName         *string
	OrganizationName *string
	SetupToken       *string
	IP               string
	UserAgent        string
}

type AdminSignUp struct {
	User         *usermodels.User
	Organization *orgmodels.Created
	Tokens       *sessionservice.UserTokens
}

func (s *Setup) assertSetupToken(provided *string) error {
	if s.deps.SetupToken == "" {
		return nil
	}
	expected := sha256.Sum256([]byte(s.deps.SetupToken))
	if provided != nil {
		got := sha256.Sum256([]byte(strings.TrimSpace(*provided)))
		if subtle.ConstantTimeCompare(expected[:], got[:]) == 1 {
			return nil
		}
	}
	return errutil.Forbidden("The setup token is missing or incorrect.").WithName(ErrorInvalidSetupToken)
}

func (s *Setup) isInitialized(ctx context.Context) (bool, error) {
	settings, err := s.deps.InstanceConfig.GetSettings(ctx)
	if err != nil {
		return false, err
	}
	return settings.Initialized != nil && *settings.Initialized, nil
}

func (s *Setup) AdminSignUp(ctx context.Context, in *AdminSignUpInput) (*AdminSignUp, error) {
	initialized, err := s.isInitialized(ctx)
	if err != nil {
		return nil, err
	}
	if initialized {
		return nil, errutil.BadRequest("Admin account has already been set up").WithName(ErrorInstanceAlreadySetUp)
	}
	if err := s.assertSetupToken(in.SetupToken); err != nil {
		return nil, err
	}
	existing, err := s.deps.Accounts.FindByUsername(ctx, usermodels.NormalizeEmail(in.Email))
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, errutil.BadRequest("User already exists").WithName("Admin sign up")
	}
	if err := s.deps.BreachedPasswords.Check(ctx, in.Password); err != nil {
		return nil, err
	}
	// The breach lookup can take seconds, so another admin signup may have finished meanwhile.
	if initialized, err = s.isInitialized(ctx); err != nil {
		return nil, err
	}
	if initialized {
		return nil, errutil.BadRequest("Admin account has already been set up")
	}
	hashedPassword, err := password.Hash(in.Password, s.deps.SaltRounds)
	if err != nil {
		return nil, errutil.InternalServer("Failed to hash password").WithErrf("serveradmin.AdminSignUp: %w", err)
	}
	orgName := defaultInitialOrganization
	if in.OrganizationName != nil {
		orgName = *in.OrganizationName
	} else if s.deps.InitialOrganizationName != "" {
		orgName = s.deps.InitialOrganizationName
	}

	var result AdminSignUp
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, _ struct{}, tx *pgtx.Tx) error {
		if err := s.deps.InstanceConfig.ClaimSetup(ctx, tx); err != nil {
			return err
		}
		admin := usermodels.NewFirstServerAdmin(in.Email, in.FirstName, in.LastName, hashedPassword)
		user, err := s.deps.Accounts.CreateAccount(ctx, tx, admin)
		if err != nil {
			return err
		}
		userID, err := uuid.Parse(user.ID())
		if err != nil {
			return errutil.InternalServer("Failed to create admin account").WithErrf("serveradmin.AdminSignUp(userId=%s): %w", user.ID(), err)
		}
		org, err := s.deps.Organizations.CreateOrganization(ctx, tx, userID, orgName)
		if err != nil {
			return err
		}
		result.User, result.Organization = user, org
		return s.deps.InstanceConfig.CompleteSetup(ctx, tx, !s.deps.IsCloud, "")
	})
	if err != nil {
		return nil, err
	}
	if err := s.afterSetup(ctx); err != nil {
		return nil, err
	}

	result.Tokens, err = s.deps.Sessions.IssueUserTokens(ctx, &sessionservice.IssueUserTokensInput{
		UserID: result.User.ID(), AuthMethod: string(usermodels.AuthMethodEmail), IP: in.IP, UserAgent: in.UserAgent,
	})
	if err != nil {
		return nil, err
	}
	return &result, nil
}

type BootstrapInput struct {
	Email            string
	Password         string
	OrganizationName string
	SetupToken       *string
}

type Bootstrap struct {
	User         *usermodels.User
	Organization *orgmodels.Created
	Identity     *AdminIdentity
}

// Bootstrap sets the instance up without a browser: the admin account, its organization and an
// admin machine identity whose token the caller automates with.
func (s *Setup) Bootstrap(ctx context.Context, in *BootstrapInput) (*Bootstrap, error) {
	initialized, err := s.isInitialized(ctx)
	if err != nil {
		return nil, err
	}
	if initialized {
		return nil, errutil.BadRequest("Instance has already been set up").WithName(ErrorInstanceAlreadySetUp)
	}
	if err := s.assertSetupToken(in.SetupToken); err != nil {
		return nil, err
	}
	existing, err := s.deps.Accounts.ListByEmail(ctx, usermodels.NormalizeEmail(in.Email))
	if err != nil {
		return nil, err
	}
	if len(existing) > 0 {
		return nil, errutil.BadRequest("User already exists").WithName("Instance initialization")
	}
	hashedPassword, err := password.Hash(in.Password, s.deps.SaltRounds)
	if err != nil {
		return nil, errutil.InternalServer("Failed to hash password").WithErrf("serveradmin.Bootstrap: %w", err)
	}
	orgName := in.OrganizationName
	if orgName == "" {
		orgName = defaultInitialOrganization
	}

	var result Bootstrap
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, _ struct{}, tx *pgtx.Tx) error {
		if err := s.deps.InstanceConfig.ClaimSetup(ctx, tx); err != nil {
			return err
		}
		lastName := bootstrapAdminLastName
		admin := usermodels.NewFirstServerAdmin(in.Email, bootstrapAdminFirstName, &lastName, hashedPassword)
		user, err := s.deps.Accounts.CreateAccountWithPasswordKeys(ctx, tx, admin)
		if err != nil {
			return err
		}
		userID, err := uuid.Parse(user.ID())
		if err != nil {
			return errutil.InternalServer("Failed to create admin account").WithErrf("serveradmin.Bootstrap(userId=%s): %w", user.ID(), err)
		}
		org, err := s.deps.Organizations.CreateOrganization(ctx, tx, userID, orgName)
		if err != nil {
			return err
		}
		identity, err := s.deps.Identities.CreateInstanceAdmin(ctx, tx, org.ID.String())
		if err != nil {
			return err
		}
		result = Bootstrap{User: user, Organization: org, Identity: identity}
		return s.deps.InstanceConfig.CompleteSetup(ctx, tx, !s.deps.IsCloud, identity.ID)
	})
	if err != nil {
		return nil, err
	}
	if err := s.afterSetup(ctx); err != nil {
		return nil, err
	}
	return &result, nil
}

// afterSetup publishes the finished setup to every pod and binds the license to the new organization.
func (s *Setup) afterSetup(ctx context.Context) error {
	if err := s.deps.InstanceConfig.RefreshSharedCopy(ctx); err != nil {
		return err
	}
	// A slow License Server must not hold up setup; the call is bounded by the license client's timeout.
	go s.deps.License.BindInstanceLicense(context.WithoutCancel(ctx))
	return nil
}
