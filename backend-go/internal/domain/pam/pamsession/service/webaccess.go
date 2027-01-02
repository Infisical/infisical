package service

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// WebAccessTicketIssuer stores the one-time ticket a browser trades for a web access socket.
type WebAccessTicketIssuer interface {
	IssueWebAccessTicket(ctx context.Context, userID uuid.UUID, payload string) (code string, err error)
}

// MaxWebSessionsPerUser bounds a user's live browser sessions in one PAM project.
const MaxWebSessionsPerUser = 5

// webAccessAccountTypes are the account types with a browser session handler.
var webAccessAccountTypes = map[string]bool{
	"postgres": true, "cockroachdb": true, "mysql": true, "mssql": true, "redis": true,
	"snowflake": true, "clickhouse": true, "ssh": true, "windows": true, "windows-ad": true,
}

type WebAccessTicketInput struct {
	AccountID            uuid.UUID
	Reason               *string
	MFASessionID         *string
	DeviceVerificationID *string
	SelectedHost         *string
}

type WebAccessTicket struct {
	Ticket       string
	PamProjectID string
	AccountName  string
}

// webAccessTicketPayload is what the socket handler reads back when it consumes the ticket.
type webAccessTicketPayload struct {
	AccountID            uuid.UUID       `json:"accountId"`
	ProjectID            string          `json:"projectId"`
	OrgID                uuid.UUID       `json:"orgId"`
	AccountName          string          `json:"accountName"`
	AccountType          string          `json:"accountType"`
	ActorEmail           string          `json:"actorEmail"`
	ActorName            string          `json:"actorName"`
	TokenVersionID       uuid.UUID       `json:"tokenVersionId"`
	AuditLogInfo         ticketAuditInfo `json:"auditLogInfo"`
	Reason               *string         `json:"reason"`
	MaxSessionDurationMs int64           `json:"maxSessionDurationMs"`
	SelectedHost         *string         `json:"selectedHost"`
	GrantID              *uuid.UUID      `json:"grantId"`
	AIAccess             string          `json:"aiAccess"`
}

type ticketAuditInfo struct {
	IPAddress     string           `json:"ipAddress"`
	UserAgent     string           `json:"userAgent"`
	UserAgentType string           `json:"userAgentType"`
	Actor         ticketAuditActor `json:"actor"`
}

type ticketAuditActor struct {
	Type     string         `json:"type"`
	Metadata map[string]any `json:"metadata"`
}

// IssueWebAccessTicket runs the launch checks for a browser session and returns its one-time ticket.
func (s *Service) IssueWebAccessTicket(ctx context.Context, actor *auth.Identity, in WebAccessTicketInput) (*WebAccessTicket, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	account, err := s.deps.AccountSecrets.FindByID(ctx, in.AccountID)
	if err != nil {
		return nil, err
	}
	if account == nil || account.ProjectID != projectID {
		return nil, errutil.NotFound("Account with ID '%s' not found", in.AccountID)
	}
	if !webAccessAccountTypes[account.AccountType] {
		return nil, errutil.BadRequest("Web access is not supported for this account type")
	}
	policy := models.ResolveAccessControls(account.TemplatePolicies)
	if err := s.deps.Permission.AssertAccountAccess(ctx, actor, projectID, account.ID, account.FolderID, ActionLaunchSessions); err != nil {
		return nil, err
	}
	if policy.RequiresApproval {
		return nil, errutil.NotImplemented("Launching PAM accounts that require approval is not available yet")
	}
	if models.RequiresExternalRecording(account.AccountType) && !s.hasExternalRecording(account) {
		return nil, errutil.BadRequest("S3 recording must be configured before launching this account")
	}
	limits, err := s.deps.Limits.PamLaunchLimits(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if err := s.assertPostgresRecordingQuota(ctx, actor, account, limits); err != nil {
		return nil, err
	}
	if account.GatewayID != nil {
		if err := s.assertGatewayCanServe(ctx, *account.GatewayID, account); err != nil {
			return nil, err
		}
	}
	if account.AccountType == "clickhouse" {
		if _, hasHTTPPort := account.ConnectionDetails["port"]; !hasHTTPPort {
			return nil, errutil.BadRequest("Web access needs ClickHouse's HTTP interface. Set an HTTP port on this account, or connect with a native client through the CLI.")
		}
	}
	selectedHost, err := models.ResolveSelectedHost(account.AccountType, account.ConnectionDetails, in.SelectedHost)
	if err != nil {
		return nil, err
	}
	var reason *string
	if in.Reason != nil {
		if trimmed := strings.TrimSpace(*in.Reason); trimmed != "" {
			reason = &trimmed
		}
	}
	if policy.RequireReason && reason == nil {
		return nil, errutil.BadRequest("A reason is required to access this account").WithName("PAM_REASON_REQUIRED")
	}
	if policy.RequiresDevicePosture {
		return nil, errutil.NotImplemented("Device posture verification for PAM accounts is not available yet")
	}
	if policy.RequireMFA {
		return nil, errutil.NotImplemented("MFA verification for PAM accounts is not available yet")
	}

	actorEmail, actorName, err := s.deps.Actors.Describe(ctx, actor)
	if err != nil {
		return nil, err
	}
	if _, err := s.deps.Store.EndExpiredWebSessions(ctx, actor.ActorID, projectID); err != nil {
		return nil, err
	}
	live, err := s.deps.Store.CountLiveWebSessions(ctx, actor.ActorID, projectID)
	if err != nil {
		return nil, err
	}
	if live >= MaxWebSessionsPerUser {
		return nil, errutil.BadRequest("You have reached the maximum of %d active web access sessions. Close an existing session and try again.", MaxWebSessionsPerUser)
	}

	payload, err := json.Marshal(webAccessTicketPayload{
		AccountID: account.ID, ProjectID: projectID, OrgID: actor.OrgID, AccountName: account.Name, AccountType: account.AccountType,
		ActorEmail: actorEmail, ActorName: actorName, TokenVersionID: actor.TokenVersionID,
		AuditLogInfo: ticketAuditInfo{
			IPAddress: actor.IPAddress, UserAgent: actor.UserAgent, UserAgentType: actor.UserAgentType,
			Actor: ticketAuditActor{Type: "user", Metadata: map[string]any{"email": actorEmail, "userId": actor.ActorID}},
		},
		Reason: reason, MaxSessionDurationMs: policy.MaxSessionDurationOrDefault().Milliseconds(), SelectedHost: selectedHost,
		AIAccess: aiAccessNoModel,
	})
	if err != nil {
		return nil, errutil.InternalServer("Failed to issue web access ticket").WithErr(err)
	}
	code, err := s.deps.Tickets.IssueWebAccessTicket(ctx, actor.ActorID, string(payload))
	if err != nil {
		return nil, err
	}
	return &WebAccessTicket{Ticket: actor.ActorID.String() + ":" + code, PamProjectID: projectID, AccountName: account.Name}, nil
}

// aiAccessNoModel keeps AI query assist off in browser sessions until the org AI settings are ported.
const aiAccessNoModel = "no-model"
