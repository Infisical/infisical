// Package handler exposes KMIP server management, login and connect under /api/v1/kmip/servers.
// Spec: backend/src/ee/routes/v1/kmip-server-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	kmipmodels "github.com/infisical/api/internal/domain/kms/kmip/models"
	kmipservice "github.com/infisical/api/internal/domain/kms/kmip/service"
	"github.com/infisical/api/internal/domain/kms/kmipserver/models"
	"github.com/infisical/api/internal/domain/kms/kmipserver/service"
	kmscoremodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	rahandler "github.com/infisical/api/internal/domain/platform/resourceauth/handler"
	ramodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	raservice "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	// RecordOrFail fails the request when the event cannot be recorded, as the management routes do.
	RecordOrFail(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput) error
	// Record never fails the caller; login uses it.
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

// Certificates issues the TLS certificate a server fetches on connect.
type Certificates interface {
	RegisterServer(ctx context.Context, actor *auth.Identity, in kmipservice.RegisterServerInput) (*kmipservice.ServerRegistration, error)
}

type Handler struct {
	svc          *service.Service
	certificates Certificates
	audit        AuditLog
}

func New(svc *service.Service, certificates Certificates, audit AuditLog) *Handler {
	return &Handler{svc: svc, certificates: certificates, audit: audit}
}

const (
	resourceTypeKmip = "kmip"

	awsSignedRequestBodyMaxLength    = 1024
	awsSignedRequestHeadersMaxLength = 16384
)

type (
	serverRes struct {
		ID             string    `json:"id"`
		Name           string    `json:"name"`
		HostnamesOrIPs *string   `json:"hostnamesOrIps"`
		TTL            *string   `json:"ttl"`
		KeyAlgorithm   *string   `json:"keyAlgorithm"`
		CreatedAt      time.Time `json:"createdAt"`
		UpdatedAt      time.Time `json:"updatedAt"`
	}

	serverWithAuthMethodRes struct {
		serverRes
		CanRevoke  bool                     `json:"canRevoke"`
		AuthMethod rahandler.AuthMethodView `json:"authMethod"`
	}

	listRes []serverRes

	authMethodInput struct {
		Method               string  `json:"method" enum:"aws,token"`
		AllowedPrincipalArns *string `json:"allowedPrincipalArns"`
		AllowedAccountIDs    *string `json:"allowedAccountIds"`
	}

	serverIDReq struct {
		KmipServerID uuid.UUID `path:"kmipServerId"`
	}

	createReq struct {
		Body struct {
			Name           string           `json:"name"`
			HostnamesOrIPs string           `json:"hostnamesOrIps" validate:"required"`
			TTL            *string          `json:"ttl"`
			KeyAlgorithm   *string          `json:"keyAlgorithm"`
			AuthMethod     *authMethodInput `json:"authMethod" validate:"required"`
		}
	}

	updateReq struct {
		KmipServerID uuid.UUID `path:"kmipServerId"`
		Body         struct {
			HostnamesOrIPs *string `json:"hostnamesOrIps"`
			// TTL tells an absent key (leave alone) from null (clear the custom TTL).
			TTL          json.RawMessage  `json:"ttl" doc:"Validity period of the server certificate. Pass null to clear a custom TTL and use the default."`
			KeyAlgorithm *string          `json:"keyAlgorithm"`
			AuthMethod   *authMethodInput `json:"authMethod"`
		}
	}

	enrollmentTokenRes struct {
		Token     string    `json:"token"`
		ExpiresAt time.Time `json:"expiresAt"`
	}

	revokeRes struct {
		Method string `json:"method"`
	}

	loginReq struct {
		Body struct {
			Method               string  `json:"method" enum:"aws,token"`
			KmipServerID         *string `json:"kmipServerId"`
			IamHTTPRequestMethod *string `json:"iamHttpRequestMethod"`
			IamRequestBody       *string `json:"iamRequestBody"`
			IamRequestHeaders    *string `json:"iamRequestHeaders"`
			Token                *string `json:"token"`
		}
	}

	loginRes struct {
		AccessToken  string `json:"accessToken"`
		KmipServerID string `json:"kmipServerId"`
		TokenType    string `json:"tokenType" enum:"Bearer"`
	}

	connectRes struct {
		ClientCertificateChain string `json:"clientCertificateChain"`
		CertificateChain       string `json:"certificateChain"`
		Certificate            string `json:"certificate"`
		PrivateKey             string `json:"privateKey"`
	}
)

func newServerRes(s *models.Server) serverRes {
	return serverRes{
		ID: s.ID.String(), Name: s.Name, HostnamesOrIPs: s.HostnamesOrIPs, TTL: s.TTL, KeyAlgorithm: s.KeyAlgorithm,
		CreatedAt: s.CreatedAt, UpdatedAt: s.UpdatedAt,
	}
}

func serverName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	switch {
	case name == "":
		return "", errutil.Invalid("name field must be at least 1 lowercase character", "name")
	case len(name) > 32:
		return "", errutil.Invalid("name field must be at most 32 lowercase characters", "name")
	case kmscoremodels.SlugifiedKeyName(name) != name:
		return "", errutil.Invalid("name field can only contain lowercase letters, numbers, and hyphens", "name")
	}
	return name, nil
}

func hostnamesOrIPs(raw string) (string, error) {
	normalized, err := kmipmodels.NormalizeHostnamesOrIPs(raw)
	if err != nil {
		return "", errutil.Invalid(err.Error(), "hostnamesOrIps")
	}
	return normalized, nil
}

// The 1h floor catches "1m", which reads as one minute rather than one month.
func certificateTTL(raw string) error {
	if ttl, err := kmipmodels.ParseTTL(raw); err != nil || ttl < kmipmodels.MinServerCertTTL {
		return errutil.Invalid("TTL must be a valid duration of at least 1 hour (e.g. 12h, 30d, 1y)", "ttl")
	}
	return nil
}

func keyAlgorithm(raw string) error {
	algorithm := kmipmodels.KeyAlgorithm(raw)
	switch {
	case algorithm.IsComposite():
		return errutil.Invalid(kmipmodels.CompositeKeyAlgorithmMessage, "keyAlgorithm")
	case !algorithm.Valid():
		return errutil.Invalid("Invalid enum value. Received '"+raw+"'", "keyAlgorithm")
	}
	return nil
}

func settableAuthMethod(in *authMethodInput) (raservice.SetMethodInput, error) {
	switch ramodels.MethodType(in.Method) {
	case ramodels.MethodToken:
		return raservice.SetMethodInput{Method: ramodels.MethodToken}, nil
	case ramodels.MethodAws:
		if in.AllowedPrincipalArns == nil {
			return raservice.SetMethodInput{}, errutil.Invalid("Required", "authMethod", "allowedPrincipalArns")
		}
		if in.AllowedAccountIDs == nil {
			return raservice.SetMethodInput{}, errutil.Invalid("Required", "authMethod", "allowedAccountIds")
		}
		arns, err := rahandler.NormalizePrincipalArns(*in.AllowedPrincipalArns, "allowedPrincipalArns")
		if err != nil {
			return raservice.SetMethodInput{}, err
		}
		accountIDs, err := rahandler.NormalizeAccountIDs(*in.AllowedAccountIDs, "allowedAccountIds")
		if err != nil {
			return raservice.SetMethodInput{}, err
		}
		if len(accountIDs) > 2048 {
			return raservice.SetMethodInput{}, errutil.Invalid("Allowed account IDs must be at most 2048 characters", "authMethod", "allowedAccountIds")
		}
		if arns == "" && accountIDs == "" {
			return raservice.SetMethodInput{}, errutil.Invalid("At least one of allowedPrincipalArns or allowedAccountIds must be set", "authMethod", "allowedPrincipalArns")
		}
		return raservice.SetMethodInput{
			Method: ramodels.MethodAws,
			Aws:    &raservice.AwsInput{AllowedPrincipalArns: arns, AllowedAccountIDs: accountIDs},
		}, nil
	default:
		return raservice.SetMethodInput{}, errutil.Invalid("Invalid discriminator value. Expected 'aws' | 'token'", "authMethod", "method")
	}
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, eventType auditlog.EventType, metadata any) error {
	return h.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{Type: eventType, Metadata: metadata}})
}

func (h *Handler) withAuthMethod(ctx context.Context, server *models.Server, view *raservice.AuthMethodView) (*serverWithAuthMethodRes, error) {
	canRevoke, err := h.svc.CanRevoke(ctx, server)
	if err != nil {
		return nil, err
	}
	return &serverWithAuthMethodRes{serverRes: newServerRes(server), CanRevoke: canRevoke, AuthMethod: rahandler.NewAuthMethodView(view)}, nil
}

func resourceOf(id uuid.UUID) ramodels.ResourceRef {
	return ramodels.ResourceRef{Type: ramodels.ResourceKmip, ID: id.String()}
}

// Register mounts the routes; the caller mounts it at /api/v1/kmip/servers.
func (h *Handler) Register(r *route.Router) {
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"KMIP Servers"}

	route.Register(r, route.Route[createReq, serverWithAuthMethodRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createKmipServer", Tags: tags,
		Description: "Create a new KMIP server with an initial auth method.",
		RateLimit:   route.WriteLimit, Auth: manage, Handler: h.create,
	})
	route.Register(r, route.Route[serverIDReq, serverWithAuthMethodRes]{
		Method: http.MethodGet, Path: "/{kmipServerId}", OperationID: "getKmipServer", Tags: tags,
		RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *serverIDReq) (*serverWithAuthMethodRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			server, err := h.svc.GetInOrg(ctx, actor.OrgID, req.KmipServerID)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.AuthMethod(ctx, actor, req.KmipServerID)
			if err != nil {
				return nil, err
			}
			return h.withAuthMethod(ctx, server, view)
		},
	})
	route.Register(r, route.Route[route.Empty, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listKmipServers", Tags: tags,
		RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, _ *route.Empty) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			servers, err := h.svc.List(ctx, actor)
			if err != nil {
				return nil, err
			}
			res := make(listRes, len(servers))
			for i, server := range servers {
				res[i] = newServerRes(server)
			}
			return &res, nil
		},
	})
	route.Register(r, route.Route[updateReq, serverWithAuthMethodRes]{
		Method: http.MethodPatch, Path: "/{kmipServerId}", OperationID: "updateKmipServer", Tags: tags,
		RateLimit: route.WriteLimit, Auth: manage, Handler: h.update,
	})
	route.Register(r, route.Route[serverIDReq, enrollmentTokenRes]{
		Method: http.MethodPost, Path: "/{kmipServerId}/token-auth/generate-enrollment-token",
		OperationID: "generateKmipServerEnrollmentToken", Tags: tags,
		RateLimit: route.WriteLimit, Auth: manage,
		Handler: func(ctx context.Context, req *serverIDReq) (*enrollmentTokenRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			minted, err := h.svc.MintEnrollmentToken(ctx, actor, req.KmipServerID)
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, auditlog.EventTypeKmipServerEnrollmentTokenCreate, auditlog.KmipServerEnrollmentTokenCreateEventMetadata{
				TokenID: minted.ID, Name: minted.ServerName,
			}); err != nil {
				return nil, err
			}
			return &enrollmentTokenRes{Token: minted.Token, ExpiresAt: minted.ExpiresAt}, nil
		},
	})
	route.Register(r, route.Route[serverIDReq, revokeRes]{
		Method: http.MethodPost, Path: "/{kmipServerId}/revoke", OperationID: "revokeKmipServerAccess", Tags: tags,
		RateLimit: route.WriteLimit, Auth: manage,
		Handler: func(ctx context.Context, req *serverIDReq) (*revokeRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			revoked, err := h.svc.RevokeAccess(ctx, actor, req.KmipServerID)
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, auditlog.EventTypeResourceAuthMethodRevoke, auditlog.ResourceAuthMethodRevokeEventMetadata{
				ResourceType: resourceTypeKmip, ResourceID: req.KmipServerID.String(),
				Method: string(revoked.Method), ResourceName: revoked.ServerName,
			}); err != nil {
				return nil, err
			}
			return &revokeRes{Method: string(revoked.Method)}, nil
		},
	})
	route.Register(r, route.Route[serverIDReq, serverRes]{
		Method: http.MethodDelete, Path: "/{kmipServerId}", OperationID: "deleteKmipServer", Tags: tags,
		RateLimit: route.WriteLimit, Auth: manage,
		Handler: func(ctx context.Context, req *serverIDReq) (*serverRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			deleted, err := h.svc.Delete(ctx, actor, req.KmipServerID)
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, auditlog.EventTypeKmipServerDelete, auditlog.KmipServerDeleteEventMetadata{
				KmipServerID: deleted.ID.String(), Name: deleted.Name,
			}); err != nil {
				return nil, err
			}
			res := newServerRes(deleted)
			return &res, nil
		},
	})
	route.Register(r, route.Route[loginReq, loginRes]{
		Method: http.MethodPost, Path: "/login", OperationID: "loginKmipServer", Tags: tags,
		RateLimit: ratelimit.KmipServerLoginLimit, Handler: h.login,
	})
	// Enrollment-based servers fetch their TLS certificate here; the legacy machine-identity path
	// uses /kmip/server-registration. Nothing is passed in the body: the settings are the server's.
	route.Register(r, route.Route[route.Empty, connectRes]{
		Method: http.MethodPost, Path: "/connect", OperationID: "connectKmipServer",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeKmipServerAccessToken), Handler: h.connect,
	})
}

func (h *Handler) create(ctx context.Context, req *createReq) (*serverWithAuthMethodRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	in := service.CreateInput{TTL: models.DefaultTTL, KeyAlgorithm: string(kmipmodels.RSA2048)}
	if in.Name, err = serverName(req.Body.Name); err != nil {
		return nil, err
	}
	if in.HostnamesOrIPs, err = hostnamesOrIPs(req.Body.HostnamesOrIPs); err != nil {
		return nil, err
	}
	if req.Body.TTL != nil {
		if err := certificateTTL(*req.Body.TTL); err != nil {
			return nil, err
		}
		in.TTL = *req.Body.TTL
	}
	if req.Body.KeyAlgorithm != nil {
		if err := keyAlgorithm(*req.Body.KeyAlgorithm); err != nil {
			return nil, err
		}
		in.KeyAlgorithm = *req.Body.KeyAlgorithm
	}
	if in.AuthMethod, err = settableAuthMethod(req.Body.AuthMethod); err != nil {
		return nil, err
	}

	server, err := h.svc.Create(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	view, err := h.svc.AuthMethodAfterCreate(ctx, actor.OrgID, server.ID)
	if err != nil {
		return nil, err
	}
	if err := h.record(ctx, actor, auditlog.EventTypeKmipServerCreate, auditlog.KmipServerCreateEventMetadata{
		KmipServerID: server.ID.String(), Name: server.Name,
	}); err != nil {
		return nil, err
	}
	if err := h.record(ctx, actor, auditlog.EventTypeResourceAuthMethodCreate, rahandler.AuditMetadata(resourceOf(server.ID), server.Name, view)); err != nil {
		return nil, err
	}
	return h.withAuthMethod(ctx, server, view)
}

func (h *Handler) update(ctx context.Context, req *updateReq) (*serverWithAuthMethodRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	var changes models.Changes
	if req.Body.HostnamesOrIPs != nil {
		normalized, err := hostnamesOrIPs(*req.Body.HostnamesOrIPs)
		if err != nil {
			return nil, err
		}
		changes.HostnamesOrIPs = &normalized
	}
	if len(req.Body.TTL) > 0 {
		changes.SetTTL = true
		if string(req.Body.TTL) != "null" {
			var ttl string
			if err := json.Unmarshal(req.Body.TTL, &ttl); err != nil {
				return nil, errutil.Invalid("Expected string", "ttl")
			}
			if err := certificateTTL(ttl); err != nil {
				return nil, err
			}
			changes.TTL = &ttl
		}
	}
	if req.Body.KeyAlgorithm != nil {
		if err := keyAlgorithm(*req.Body.KeyAlgorithm); err != nil {
			return nil, err
		}
		changes.KeyAlgorithm = req.Body.KeyAlgorithm
	}
	var authMethod *raservice.SetMethodInput
	if req.Body.AuthMethod != nil {
		parsed, err := settableAuthMethod(req.Body.AuthMethod)
		if err != nil {
			return nil, err
		}
		authMethod = &parsed
	}

	var server *models.Server
	if changes.Empty() {
		server, err = h.svc.GetInOrg(ctx, actor.OrgID, req.KmipServerID)
	} else {
		server, err = h.svc.Update(ctx, actor, req.KmipServerID, changes)
	}
	if err != nil {
		return nil, err
	}
	if !changes.Empty() {
		if err := h.record(ctx, actor, auditlog.EventTypeKmipServerUpdate, auditlog.KmipServerUpdateEventMetadata{
			KmipServerID: req.KmipServerID.String(), Name: server.Name,
		}); err != nil {
			return nil, err
		}
	}

	if authMethod == nil {
		view, err := h.svc.AuthMethod(ctx, actor, req.KmipServerID)
		if err != nil {
			return nil, err
		}
		return h.withAuthMethod(ctx, server, view)
	}
	view, err := h.svc.SetAuthMethod(ctx, actor, req.KmipServerID, *authMethod)
	if err != nil {
		return nil, err
	}
	if err := h.record(ctx, actor, auditlog.EventTypeResourceAuthMethodUpdate, rahandler.AuditMetadata(resourceOf(req.KmipServerID), server.Name, view)); err != nil {
		return nil, err
	}
	return h.withAuthMethod(ctx, server, view)
}

func (h *Handler) connect(ctx context.Context, _ *route.Empty) (*connectRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	server, err := h.svc.GetInOrg(ctx, actor.OrgID, actor.ActorID)
	if err != nil {
		return nil, err
	}
	if !server.CanConnect() {
		return nil, errutil.BadRequest("KMIP server has no hostnames or IPs configured. Set them before connecting.")
	}
	// The certificate's subject CN is cosmetic (clients verify the SAN), so it is the server name.
	in := kmipservice.RegisterServerInput{HostnamesOrIPs: *server.HostnamesOrIPs, CommonName: server.Name, TTL: server.CertificateTTL()}
	auditedAlgorithm := string(kmipmodels.RSA2048)
	if server.KeyAlgorithm != nil {
		in.KeyAlgorithm = kmipmodels.KeyAlgorithm(*server.KeyAlgorithm)
		auditedAlgorithm = *server.KeyAlgorithm
	}
	registration, err := h.certificates.RegisterServer(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	if err := h.record(ctx, actor, auditlog.EventTypeKmipServerConnect, auditlog.KmipServerConnectEventMetadata{
		ServerCertificateSerialNumber: registration.ServerCertificateSerialNumber, HostnamesOrIPs: in.HostnamesOrIPs,
		CommonName: in.CommonName, KeyAlgorithm: auditedAlgorithm, TTL: in.TTL,
	}); err != nil {
		return nil, err
	}
	return &connectRes{
		ClientCertificateChain: registration.ClientCertificateChain, CertificateChain: registration.CertificateChain,
		Certificate: registration.Certificate, PrivateKey: registration.PrivateKey,
	}, nil
}
