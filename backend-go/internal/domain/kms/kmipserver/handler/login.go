package handler

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmipserver/service"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	ramodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
)

func (h *Handler) login(ctx context.Context, req *loginReq) (*loginRes, error) {
	switch ramodels.MethodType(req.Body.Method) {
	case ramodels.MethodAws:
		return h.loginWithAws(ctx, req)
	case ramodels.MethodToken:
		if req.Body.Token == nil {
			return nil, errutil.Invalid("Required", "token")
		}
		if *req.Body.Token == "" {
			return nil, errutil.Invalid("String must contain at least 1 character(s)", "token")
		}
		login, err := h.svc.LoginWithToken(ctx, *req.Body.Token)
		if err != nil {
			return nil, err
		}
		serverID := login.Server.ID.String()
		h.recordLogin(ctx, login.Server.OrgID, serverID, auditlog.UserAgentTypeCLI, auditlog.EventTypeResourceAuthMethodLogin,
			auditlog.ResourceAuthMethodLoginEventMetadata{
				ResourceType: resourceTypeKmip, ResourceID: serverID, ResourceName: &login.Server.Name,
				Method: string(ramodels.MethodToken), MethodConfigID: serverID, EnrollmentTokenID: &login.EnrollmentTokenID,
			})
		return loggedIn(login), nil
	default:
		return nil, errutil.Invalid("Invalid discriminator value. Expected 'aws' | 'token'", "method")
	}
}

func loggedIn(login *service.Login) *loginRes {
	return &loginRes{AccessToken: login.AccessToken, KmipServerID: login.Server.ID.String(), TokenType: "Bearer"}
}

func signedRequest(req *loginReq) (awssts.SignedRequest, error) {
	signed := awssts.SignedRequest{HTTPRequestMethod: "POST"}
	if req.Body.IamHTTPRequestMethod != nil {
		method := strings.TrimSpace(*req.Body.IamHTTPRequestMethod)
		if len(method) > 8 {
			return signed, errutil.Invalid("String must contain at most 8 character(s)", "iamHttpRequestMethod")
		}
		// The verifier compares the method case-insensitively, so lowercase "post" stays accepted.
		if strings.ToUpper(method) != "POST" {
			return signed, errutil.Invalid("Only POST is supported", "iamHttpRequestMethod")
		}
		signed.HTTPRequestMethod = method
	}
	if req.Body.IamRequestBody == nil {
		return signed, errutil.Invalid("Required", "iamRequestBody")
	}
	if len(*req.Body.IamRequestBody) > awsSignedRequestBodyMaxLength {
		return signed, errutil.Invalid("String must contain at most 1024 character(s)", "iamRequestBody")
	}
	if req.Body.IamRequestHeaders == nil {
		return signed, errutil.Invalid("Required", "iamRequestHeaders")
	}
	if len(*req.Body.IamRequestHeaders) > awsSignedRequestHeadersMaxLength {
		return signed, errutil.Invalid("String must contain at most 16384 character(s)", "iamRequestHeaders")
	}
	signed.RequestBody, signed.RequestHeaders = *req.Body.IamRequestBody, *req.Body.IamRequestHeaders
	return signed, nil
}

func (h *Handler) loginWithAws(ctx context.Context, req *loginReq) (*loginRes, error) {
	if req.Body.KmipServerID == nil {
		return nil, errutil.Invalid("Required", "kmipServerId")
	}
	serverID, err := uuid.Parse(*req.Body.KmipServerID)
	if err != nil {
		return nil, errutil.Invalid("Invalid uuid", "kmipServerId")
	}
	signed, err := signedRequest(req)
	if err != nil {
		return nil, err
	}
	login, err := h.svc.LoginWithAws(ctx, serverID, signed)
	if err != nil {
		h.recordRefusedAwsLogin(ctx, err)
		return nil, err
	}
	id := login.Server.ID.String()
	h.recordLogin(ctx, login.Server.OrgID, id, auditlog.UserAgentTypeOther, auditlog.EventTypeResourceAuthMethodLogin,
		auditlog.ResourceAuthMethodLoginEventMetadata{
			ResourceType: resourceTypeKmip, ResourceID: id, ResourceName: &login.Server.Name,
			Method: string(ramodels.MethodAws), MethodConfigID: login.Aws.ConfigID,
			PrincipalArn: &login.Aws.PrincipalArn, AccountID: &login.Aws.AccountID,
		})
	return loggedIn(login), nil
}

// recordRefusedAwsLogin audits a login Resource Auth refused for a known server; a refusal that
// names no server (unknown id) has no organization to record it in.
func (h *Handler) recordRefusedAwsLogin(ctx context.Context, loginErr error) {
	var refusal *ramodels.LoginRefusalError
	if !errors.As(loginErr, &refusal) {
		return
	}
	detail := func(key string) *string {
		value, ok := refusal.Details[key].(string)
		if !ok || value == "" {
			return nil
		}
		return &value
	}
	serverID, rawOrgID := detail("resourceId"), detail("orgId")
	if serverID == nil || rawOrgID == nil {
		return
	}
	orgID, err := uuid.Parse(*rawOrgID)
	if err != nil {
		return
	}
	h.recordLogin(ctx, orgID, *serverID, auditlog.UserAgentTypeOther, auditlog.EventTypeResourceAuthMethodLoginFailed,
		auditlog.ResourceAuthMethodLoginFailedEventMetadata{
			ResourceType: resourceTypeKmip, ResourceID: *serverID, ResourceName: detail("resourceName"),
			Method: string(ramodels.MethodAws), ReasonCode: string(refusal.Reason), Message: refusal.Message,
			PrincipalArn: detail("principalArn"), AccountID: detail("accountId"),
		})
}

// recordLogin audits as the server itself: a login request carries no authenticated actor.
func (h *Handler) recordLogin(ctx context.Context, orgID uuid.UUID, serverID string, userAgentType auditlog.UserAgentType, eventType auditlog.EventType, metadata any) {
	client := reqctx.ClientFrom(ctx)
	h.audit.Record(ctx, &auth.Identity{OrgID: orgID, Actor: auth.ActorTypeKmipServer}, &auditlog.RecordInput{
		Event:     auditlog.Event{Type: eventType, Metadata: metadata},
		Actor:     &auditlog.Actor{Type: auditlog.ActorTypeKmipServer, Metadata: auditlog.KmipServerActorMetadata{KmipServerID: serverID}},
		IPAddress: client.IP, UserAgent: client.UserAgent, UserAgentType: string(userAgentType),
	})
}
