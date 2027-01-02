package handler

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
)

// AuditRecorder writes an audit log without ever failing the caller.
type AuditRecorder interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

// LoginAudit records the audits of a machine identity login, as the identity on
// its organization. Every auth method's login route uses it.
type LoginAudit struct {
	recorder AuditRecorder
}

func NewLoginAudit(recorder AuditRecorder) *LoginAudit { return &LoginAudit{recorder: recorder} }

// RefusedLogin is what a failed login audit says about the refusal.
type RefusedLogin struct {
	IdentityID string
	ReasonCode string
	Message    string
}

func (a *LoginAudit) Succeeded(ctx context.Context, identity *models.Identity, event auditlog.Event) {
	a.record(ctx, identity.ID(), identity.Name(), identity.OrgID(), event)
}

// Refused audits only a refusal that names the identity and its organization;
// the rest have no organization to record it in.
func (a *LoginAudit) Refused(ctx context.Context, err error, toEvent func(RefusedLogin) auditlog.Event) {
	details := models.LoginRefusalOf(err)
	if details == nil || details.OrgID == "" || details.IdentityID == "" || details.IdentityName == "" {
		return
	}
	message := err.Error()
	if apiErr, ok := errutilOf(err); ok {
		message = apiErr.Message
	}
	a.record(ctx, details.IdentityID, details.IdentityName, details.OrgID,
		toEvent(RefusedLogin{IdentityID: details.IdentityID, ReasonCode: details.ReasonCode, Message: message}))
}

func (a *LoginAudit) record(ctx context.Context, identityID, name, orgID string, event auditlog.Event) {
	org, err := uuid.Parse(orgID)
	if err != nil {
		return
	}
	client := reqctx.ClientFrom(ctx)
	a.recorder.Record(ctx, &auth.Identity{OrgID: org}, &auditlog.RecordInput{
		Event:         event,
		Actor:         &auditlog.Actor{Type: auditlog.ActorTypeIdentity, Metadata: auditlog.IdentityActorMetadata{IdentityID: identityID, Name: name}},
		IPAddress:     client.IP,
		UserAgent:     client.UserAgent,
		UserAgentType: string(auditlog.GetUserAgentType(client.UserAgent)),
	})
}
