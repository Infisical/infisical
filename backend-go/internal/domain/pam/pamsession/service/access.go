package service

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// GatewayConnector issues the mTLS material a client uses to reach a gateway for one session.
type GatewayConnector interface {
	Connect(ctx context.Context, in ConnectInput) (*GatewayConnection, error)
}

// errGatewayNeverConnected marks a gateway that has not registered a transport to connect through.
var errGatewayNeverConnected = errors.New("gateway has never connected")

type ConnectInput struct {
	GatewayID            uuid.UUID
	SessionID            uuid.UUID
	AccountType          string
	Host                 string
	Port                 int
	Duration             time.Duration
	Actor                models.Owner
	ActorName            string
	ClientSupportsDirect bool
}

type GatewayConnection struct {
	GatewayID                     string
	RelayHost                     string
	DirectAddress                 string
	RelayClientCertificate        string
	RelayClientPrivateKey         string
	RelayServerCertificateChain   string
	GatewayClientCertificate      string
	GatewayClientPrivateKey       string
	GatewayServerCertificateChain string
}

// LaunchLimitValues are the org's plan caps on launching sessions; nil means unlimited.
type LaunchLimitValues struct {
	CLISessionsPerUser     *int
	LivePostgresRecordings *int
	PostgresRecordingGB    *int
}

type LaunchLimits interface {
	PamLaunchLimits(ctx context.Context, orgID uuid.UUID) (LaunchLimitValues, error)
}

// ActorProfiles names the actor the way sessions and gateways show it.
type ActorProfiles interface {
	// Describe returns the user's email and "first last" name, or an identity's name with no email.
	Describe(ctx context.Context, actor *auth.Identity) (email, name string, err error)
}

type AccessInput struct {
	Path                 string
	Reason               *string
	Duration             *string
	MFASessionID         *string
	DeviceVerificationID *string
	AccessMethod         models.AccessMethod
	TargetHost           *string
}

type AccessResult struct {
	SessionID       uuid.UUID
	AccountID       uuid.UUID
	AccountName     string
	AccountType     string
	AccessMethod    models.AccessMethod
	Metadata        map[string]string
	SessionDuration time.Duration
	Connection      *GatewayConnection
	PamProjectID    string
}

const (
	bytesPerGB = int64(1024 * 1024 * 1024)
)

// Access launches a CLI session on an account addressed by "folderName/accountName" and returns the
// gateway connection material for it. The checks run in TS order, so the first failing one is reported.
func (s *Service) Access(ctx context.Context, actor *auth.Identity, in AccessInput) (*AccessResult, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	account, err := s.accountByPath(ctx, projectID, in.Path)
	if err != nil {
		return nil, err
	}
	isUser := actor.Actor != auth.ActorTypeIdentity
	policy := models.ResolveAccessControls(account.TemplatePolicies)
	if err := s.deps.Permission.AssertAccountAccess(ctx, actor, projectID, account.ID, account.FolderID, ActionLaunchSessions); err != nil {
		return nil, err
	}
	var reason *string
	if in.Reason != nil {
		if trimmed := strings.TrimSpace(*in.Reason); trimmed != "" {
			reason = &trimmed
		}
	}
	if account.AccountType == "aws-iam" {
		return nil, errutil.NotImplemented("Launching AWS IAM account sessions is not available yet")
	}

	limits, err := s.deps.Limits.PamLaunchLimits(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if err := s.assertLaunchQuotas(ctx, actor, account, limits); err != nil {
		return nil, err
	}

	if policy.RequiresDevicePosture {
		return nil, errutil.NotImplemented("Device posture verification for PAM accounts is not available yet")
	}
	if policy.RequireMFA {
		if !isUser {
			return nil, errutil.Forbidden("This account requires MFA verification, which machine identities cannot perform. Remove the MFA policy from the account's template to allow machine identity access.")
		}
		return nil, errutil.NotImplemented("MFA verification for PAM accounts is not available yet")
	}

	sessionDuration := policy.MaxSessionDurationOrDefault()
	if in.Duration != nil && *in.Duration != "" {
		parsed, ok := models.ParseDuration(*in.Duration)
		if !ok || parsed <= 0 {
			return nil, errutil.BadRequest("Invalid duration format")
		}
		sessionDuration = min(parsed, sessionDuration)
	}
	if policy.RequiresApproval {
		return nil, errutil.NotImplemented("Launching PAM accounts that require approval is not available yet")
	}
	if policy.RequireReason && reason == nil {
		return nil, errutil.BadRequest("A reason is required to access this account").WithName("PAM_REASON_REQUIRED")
	}

	if models.RequiresExternalRecording(account.AccountType) && !s.hasExternalRecording(account) {
		return nil, errutil.BadRequest("External recording storage (S3 or Azure Blob Storage) must be configured on this account's template before it can be launched")
	}
	gatewayID, err := s.launchGateway(ctx, actor, account)
	if err != nil {
		return nil, err
	}
	if err := s.assertGatewayCanServe(ctx, gatewayID, account); err != nil {
		return nil, err
	}

	target, err := models.ResolveGatewayTarget(account.AccountType, account.ConnectionDetails, s.deps.LookupSRV)
	if err != nil {
		return nil, err
	}
	selectedHost, err := models.ResolveSelectedHost(account.AccountType, account.ConnectionDetails, in.TargetHost)
	if err != nil {
		return nil, err
	}
	connectHost := target.Host
	if selectedHost != nil {
		connectHost = *selectedHost
	}
	actorEmail, actorName, err := s.deps.Actors.Describe(ctx, actor)
	if err != nil {
		return nil, err
	}

	owner := models.Owner{Kind: ownerKind(actor), ID: actor.ActorID}
	expiresAt := s.deps.Now().Add(sessionDuration)
	session, err := s.deps.Store.Create(ctx, models.NewGatewaySession(models.NewInput{
		ProjectID: projectID, AccountID: account.ID, AccountType: account.AccountType, AccountName: account.Name,
		FolderName: account.FolderName, Owner: owner, ActorName: actorName, ActorEmail: actorEmail,
		ActorIP: actor.IPAddress, ActorUserAgent: actor.UserAgent, AccessMethod: models.AccessMethodCLI,
		ExpiresAt: expiresAt, Reason: reason, GatewayID: &gatewayID, SelectedHost: &connectHost,
	}))
	if err != nil {
		return nil, err
	}

	connection, err := s.connectSession(ctx, session, gatewayID, account, target.Port, connectHost, sessionDuration, owner, actorEmail, actorName, in.AccessMethod, actor.UserAgent)
	if err != nil {
		return nil, err
	}
	activated, err := s.deps.Store.Activate(ctx, session.ID())
	if err != nil {
		return nil, err
	}
	if activated == nil {
		return nil, errutil.Forbidden("This session was ended before it started. Start a new session.")
	}
	return &AccessResult{
		SessionID: session.ID(), AccountID: account.ID, AccountName: account.Name, AccountType: account.AccountType,
		AccessMethod: models.AccessMethodCLI, SessionDuration: sessionDuration, Connection: connection, PamProjectID: projectID,
		Metadata: models.LaunchMetadata(account.AccountType, account.ConnectionDetails, account.Credentials, expiresAt),
	}, nil
}

func (s *Service) accountByPath(ctx context.Context, projectID, path string) (*Account, error) {
	folderName, accountName, found := strings.Cut(path, "/")
	if !found || folderName == "" || accountName == "" {
		return nil, errutil.BadRequest("Path must be in the format 'folderName/accountName'")
	}
	account, folderFound, err := s.deps.AccountSecrets.FindByPath(ctx, projectID, folderName, accountName)
	if err != nil {
		return nil, err
	}
	if !folderFound {
		return nil, errutil.NotFound("Folder '%s' not found", folderName)
	}
	if account == nil {
		return nil, errutil.NotFound("Account '%s' not found in folder '%s'", accountName, folderName)
	}
	return account, nil
}

func (s *Service) assertLaunchQuotas(ctx context.Context, actor *auth.Identity, account *Account, limits LaunchLimitValues) error {
	if limits.CLISessionsPerUser != nil {
		owner := models.Owner{Kind: ownerKind(actor), ID: actor.ActorID}
		used, err := s.deps.Store.CountLiveCLISessionsForOwner(ctx, owner, actor.RootOrgID)
		if err != nil {
			return err
		}
		if max := *limits.CLISessionsPerUser; used >= max {
			return errutil.BadRequest("You already have the maximum of %d active PAM CLI sessions. Close a session you no longer need, or wait for one to expire, before starting another.", max).
				WithName("ResourceLimitExceeded").
				WithDetails(resourceLimitDetails{Limit: "pamCliSessionsPerUser", Max: max, Used: used, Adding: 1})
		}
	}
	return s.assertPostgresRecordingQuota(ctx, actor, account, limits)
}

func (s *Service) assertPostgresRecordingQuota(ctx context.Context, actor *auth.Identity, account *Account, limits LaunchLimitValues) error {
	if !s.recordsToPostgres(account) {
		return nil
	}
	if max := limits.LivePostgresRecordings; max != nil {
		live, err := s.deps.Store.CountLivePostgresRecordingInOrgTree(ctx, actor.RootOrgID)
		if err != nil {
			return err
		}
		if live >= *max {
			return errutil.BadRequest("Your organization already has the maximum of %d sessions recording to Infisical at the same time. Wait for one to end, or ask a PAM admin to set an external recording storage location (AWS S3 or Azure Blob Storage) on this account's template.", *max).
				WithName("ResourceLimitExceeded").
				WithDetails(map[string]any{"limit": "pamActivePostgresRecordingSessionsPerOrg", "max": *max})
		}
	}
	if capGB := limits.PostgresRecordingGB; capGB != nil {
		used, err := s.deps.Chunks.SumPostgresBytesInOrgTree(ctx, actor.RootOrgID)
		if err != nil {
			return err
		}
		if used >= int64(*capGB)*bytesPerGB {
			return errutil.BadRequest("Your organization has used all %d GB of session recording storage included with Infisical. To start new sessions on this account, a PAM admin must set an external recording storage location (AWS S3 or Azure Blob Storage) on its template.", *capGB).
				WithName("ResourceLimitExceeded").
				WithDetails(map[string]any{"limit": "pamPostgresRecordingStorageGbPerOrg", "max": *capGB})
		}
	}
	return nil
}

type resourceLimitDetails struct {
	Limit  string `json:"limit"`
	Max    int    `json:"max"`
	Used   int    `json:"used"`
	Adding int    `json:"adding"`
}

func (s *Service) recordsToPostgres(account *Account) bool {
	backend := models.RecordingBackendFromSettings(account.TemplateSettings)
	if backend == models.StoragePostgres {
		return true
	}
	return account.RecordingConnectionID == nil ||
		!models.RecordingLocationConfigured(backend, account.SettingsOverrides, account.TemplateSettings)
}

func (s *Service) hasExternalRecording(account *Account) bool {
	backend := models.RecordingBackendFromSettings(account.TemplateSettings)
	return account.RecordingConnectionID != nil &&
		models.RecordingLocationConfigured(backend, account.SettingsOverrides, account.TemplateSettings)
}

// launchGateway returns the gateway the session runs through, refusing one outside the actor's org.
func (s *Service) launchGateway(ctx context.Context, actor *auth.Identity, account *Account) (uuid.UUID, error) {
	if account.GatewayID == nil {
		if account.GatewayPoolID != nil {
			return uuid.Nil, errutil.NotImplemented("Launching PAM accounts through a gateway pool is not available yet")
		}
		return uuid.Nil, errutil.BadRequest("Gateway not configured for this account")
	}
	gateway, err := s.deps.GatewayDirectory.FindGateway(ctx, *account.GatewayID)
	if err != nil {
		return uuid.Nil, err
	}
	if gateway == nil || gateway.OrgID != actor.OrgID {
		return uuid.Nil, errutil.NotFound("Gateway with ID '%s' not found", account.GatewayID)
	}
	return *account.GatewayID, nil
}

// connectSession schedules the session's expiry and fetches its gateway material; on failure the
// session is deleted so a launch the actor never received does not count against their limits.
func (s *Service) connectSession(ctx context.Context, session *models.Session, gatewayID uuid.UUID, account *Account,
	port int, host string, duration time.Duration, owner models.Owner, actorEmail, actorName string,
	method models.AccessMethod, userAgent string,
) (*GatewayConnection, error) {
	connection, err := func() (*GatewayConnection, error) {
		if err := s.ScheduleExpiration(ctx, session.ID(), session.ExpiresAt()); err != nil {
			return nil, err
		}
		gateway, err := s.deps.GatewayDirectory.FindGateway(ctx, gatewayID)
		if err != nil {
			return nil, err
		}
		if gateway != nil && gateway.NeverConnected {
			return nil, errGatewayNeverConnected
		}
		name := actorName
		if owner.Kind == models.OwnerUser && actorEmail != "" {
			name = actorEmail
		}
		connection, err := s.deps.Connector.Connect(ctx, ConnectInput{
			GatewayID: gatewayID, SessionID: session.ID(), AccountType: models.GatewayAccountType(account.AccountType),
			Host: host, Port: port, Duration: duration, Actor: owner, ActorName: name,
			ClientSupportsDirect: method == models.AccessMethodWeb || models.CLISupportsDirectTransport(userAgent),
		})
		if err != nil {
			return nil, err
		}
		if connection == nil {
			return nil, errutil.BadRequest("Failed to obtain gateway connection details")
		}
		return connection, nil
	}()
	if err == nil {
		return connection, nil
	}
	if deleteErr := s.deps.Store.Delete(context.WithoutCancel(ctx), session.ID()); deleteErr != nil {
		s.logger.ErrorContext(ctx, fmt.Sprintf("Failed to remove PAM session after a failed launch [sessionId=%s]", session.ID()), "error", deleteErr)
	}
	if errors.Is(err, errGatewayNeverConnected) {
		name := gatewayID.String()
		if gateway, findErr := s.deps.GatewayDirectory.FindGateway(ctx, gatewayID); findErr == nil && gateway != nil {
			name = gateway.Name
		}
		return nil, errutil.BadRequest("%s", neverConnectedMessage(name))
	}
	return nil, err
}
