// Package handler exposes KMIP over HTTP: client management under /api/v1/kmip and the operations a
// KMIP server relays for its clients under /api/v1/kmip/spec.
// Spec: backend/src/ee/routes/v1/kmip-router.ts and kmip-spec-router.ts.
package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmip/models"
	"github.com/infisical/api/internal/domain/kms/kmip/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AuditLog records what was done. A failure fails the request, as in the TS routes.
type AuditLog interface {
	RecordOrFail(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput) error
}

// Telemetry records product analytics events; it never fails or delays the request.
type Telemetry interface {
	Record(ctx context.Context, event string, properties map[string]any)
}

const (
	TelemetryClientCreated = "KMIP Client Created"
	TelemetryClientUpdated = "KMIP Client Updated"
	TelemetryClientDeleted = "KMIP Client Deleted"
)

type Handler struct {
	svc       *service.Service
	audit     AuditLog
	telemetry Telemetry
}

func New(svc *service.Service, audit AuditLog, telemetry Telemetry) *Handler {
	return &Handler{svc: svc, audit: audit, telemetry: telemetry}
}

const csrMaxLength = 128 * 1024

type (
	clientRes struct {
		ProjectID   string   `json:"projectId"`
		Name        string   `json:"name"`
		ID          string   `json:"id"`
		Description *string  `json:"description"`
		Permissions []string `json:"permissions"`
	}

	clientIDReq struct {
		ID string `path:"id"`
	}

	createClientReq struct {
		Body struct {
			ProjectID   string    `json:"projectId" validate:"required"`
			Name        string    `json:"name"`
			Description *string   `json:"description"`
			Permissions *[]string `json:"permissions" validate:"required"`
		}
	}

	updateClientReq struct {
		ID   string `path:"id"`
		Body struct {
			Name        string    `json:"name"`
			Description *string   `json:"description"`
			Permissions *[]string `json:"permissions" validate:"required"`
		}
	}

	listClientsReq struct {
		ProjectID      string  `query:"projectId" validate:"required"`
		Offset         int     `query:"offset" default:"0" validate:"min=0"`
		Limit          int     `query:"limit" default:"100" validate:"min=1,max=100"`
		OrderBy        string  `query:"orderBy" default:"name" enum:"name" validate:"oneof=name"`
		OrderDirection string  `query:"orderDirection" default:"asc" enum:"asc,desc" validate:"oneof=asc desc"`
		Search         *string `query:"search"`
	}

	listClientsRes struct {
		KmipClients []clientRes `json:"kmipClients"`
		TotalCount  int         `json:"totalCount"`
	}

	createCertificateReq struct {
		ID   string `path:"id"`
		Body struct {
			KeyAlgorithm *string `json:"keyAlgorithm"`
			TTL          string  `json:"ttl" validate:"required"`
			CSR          *string `json:"csr"`
		}
	}

	certificateRes struct {
		SerialNumber     string `json:"serialNumber"`
		CertificateChain string `json:"certificateChain"`
		Certificate      string `json:"certificate"`
		PrivateKey       string `json:"privateKey,omitempty"`
	}

	registerServerReq struct {
		Body struct {
			HostnamesOrIPs string  `json:"hostnamesOrIps"`
			CommonName     *string `json:"commonName"`
			KeyAlgorithm   *string `json:"keyAlgorithm"`
			TTL            string  `json:"ttl" validate:"required"`
		}
	}

	registerServerRes struct {
		ClientCertificateChain string `json:"clientCertificateChain"`
		CertificateChain       string `json:"certificateChain"`
		Certificate            string `json:"certificate"`
		PrivateKey             string `json:"privateKey"`
	}
)

func toClientRes(c *models.Client) clientRes {
	permissions := make([]string, len(c.Permissions))
	for i, p := range c.Permissions {
		permissions[i] = string(p)
	}
	return clientRes{ProjectID: c.ProjectID, Name: c.Name, ID: c.ID.String(), Description: c.Description, Permissions: permissions}
}

// clientName applies z.string().trim().min(1).
func clientName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", errutil.Invalid("String must contain at least 1 character(s)", "name")
	}
	return name, nil
}

func clientPermissions(raw []string) ([]models.Permission, error) {
	permissions := make([]models.Permission, len(raw))
	for i, value := range raw {
		permission := models.Permission(value)
		if !permission.Valid() {
			return nil, errutil.Invalid("Invalid enum value. Received '"+value+"'", "permissions", i)
		}
		permissions[i] = permission
	}
	return permissions, nil
}

// keyAlgorithm validates an optional certificate key algorithm; empty means the caller sent none.
func keyAlgorithm(raw *string) (models.KeyAlgorithm, error) {
	if raw == nil {
		return "", nil
	}
	algorithm := models.KeyAlgorithm(*raw)
	switch {
	case algorithm.IsComposite():
		return "", errutil.Invalid(models.CompositeKeyAlgorithmMessage, "keyAlgorithm")
	case !algorithm.Valid():
		return "", errutil.Invalid("Invalid enum value. Received '"+*raw+"'", "keyAlgorithm")
	}
	return algorithm, nil
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, projectID string, eventType auditlog.EventType, metadata any) error {
	return h.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{
		ProjectID: projectID,
		Event:     auditlog.Event{Type: eventType, Metadata: metadata},
	})
}

// Register mounts the client-management routes; the caller mounts it at /api/v1/kmip.
func (h *Handler) Register(r *route.Router) {
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

	route.Register(r, route.Route[createClientReq, clientRes]{
		Method: http.MethodPost, Path: "/clients", OperationID: "createKmipClient",
		RateLimit: route.WriteLimit, Auth: manage,
		Handler: func(ctx context.Context, req *createClientReq) (*clientRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			name, err := clientName(req.Body.Name)
			if err != nil {
				return nil, err
			}
			permissions, err := clientPermissions(*req.Body.Permissions)
			if err != nil {
				return nil, err
			}
			client, err := h.svc.CreateClient(ctx, actor, service.CreateClientInput{
				ProjectID: req.Body.ProjectID, Name: name, Description: req.Body.Description, Permissions: permissions,
			})
			if err != nil {
				return nil, err
			}
			res := toClientRes(client)
			if err := h.record(ctx, actor, client.ProjectID, auditlog.EventTypeCreateKmipClient, auditlog.CreateKmipClientEventMetadata{
				ID: res.ID, Name: res.Name, Permissions: res.Permissions,
			}); err != nil {
				return nil, err
			}
			h.telemetry.Record(ctx, TelemetryClientCreated, map[string]any{"clientId": res.ID, "projectId": res.ProjectID})
			return &res, nil
		},
	})

	route.Register(r, route.Route[updateClientReq, clientRes]{
		Method: http.MethodPatch, Path: "/clients/{id}", OperationID: "updateKmipClient",
		RateLimit: route.WriteLimit, Auth: manage,
		Handler: func(ctx context.Context, req *updateClientReq) (*clientRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			name, err := clientName(req.Body.Name)
			if err != nil {
				return nil, err
			}
			permissions, err := clientPermissions(*req.Body.Permissions)
			if err != nil {
				return nil, err
			}
			id, err := clientID(req.ID)
			if err != nil {
				return nil, err
			}
			client, err := h.svc.UpdateClient(ctx, actor, service.UpdateClientInput{
				ID: id, Name: name, Description: req.Body.Description, Permissions: permissions,
			})
			if err != nil {
				return nil, err
			}
			res := toClientRes(client)
			if err := h.record(ctx, actor, client.ProjectID, auditlog.EventTypeUpdateKmipClient, auditlog.UpdateKmipClientEventMetadata{
				ID: res.ID, Name: res.Name, Permissions: res.Permissions,
			}); err != nil {
				return nil, err
			}
			h.telemetry.Record(ctx, TelemetryClientUpdated, map[string]any{"clientId": res.ID, "projectId": res.ProjectID})
			return &res, nil
		},
	})

	route.Register(r, route.Route[clientIDReq, clientRes]{
		Method: http.MethodDelete, Path: "/clients/{id}", OperationID: "deleteKmipClient",
		RateLimit: route.WriteLimit, Auth: manage,
		Handler: func(ctx context.Context, req *clientIDReq) (*clientRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			id, err := clientID(req.ID)
			if err != nil {
				return nil, err
			}
			client, err := h.svc.DeleteClient(ctx, actor, id)
			if err != nil {
				return nil, err
			}
			res := toClientRes(client)
			if err := h.record(ctx, actor, client.ProjectID, auditlog.EventTypeDeleteKmipClient, auditlog.DeleteKmipClientEventMetadata{ID: res.ID}); err != nil {
				return nil, err
			}
			h.telemetry.Record(ctx, TelemetryClientDeleted, map[string]any{"clientId": res.ID, "projectId": res.ProjectID})
			return &res, nil
		},
	})

	route.Register(r, route.Route[clientIDReq, clientRes]{
		Method: http.MethodGet, Path: "/clients/{id}", OperationID: "getKmipClient",
		RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *clientIDReq) (*clientRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			id, err := clientID(req.ID)
			if err != nil {
				return nil, err
			}
			client, err := h.svc.GetClient(ctx, actor, id)
			if err != nil {
				return nil, err
			}
			res := toClientRes(client)
			if err := h.record(ctx, actor, client.ProjectID, auditlog.EventTypeGetKmipClient, auditlog.GetKmipClientEventMetadata{ID: res.ID}); err != nil {
				return nil, err
			}
			return &res, nil
		},
	})

	route.Register(r, route.Route[listClientsReq, listClientsRes]{
		Method: http.MethodGet, Path: "/clients", OperationID: "listKmipClients",
		Description: "List KMIP clients", RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *listClientsReq) (*listClientsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			query := models.ClientListQuery{
				ProjectID: req.ProjectID, Offset: req.Offset, Limit: req.Limit, Descending: req.OrderDirection == "desc",
			}
			if req.Search != nil {
				query.Search = strings.TrimSpace(*req.Search)
			}
			clients, total, err := h.svc.ListClients(ctx, actor, query)
			if err != nil {
				return nil, err
			}
			res := &listClientsRes{KmipClients: make([]clientRes, len(clients)), TotalCount: total}
			ids := make([]string, len(clients))
			for i, client := range clients {
				res.KmipClients[i] = toClientRes(client)
				ids[i] = client.ID.String()
			}
			if err := h.record(ctx, actor, req.ProjectID, auditlog.EventTypeGetKmipClients, auditlog.GetKmipClientsEventMetadata{IDs: ids}); err != nil {
				return nil, err
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[createCertificateReq, certificateRes]{
		Method: http.MethodPost, Path: "/clients/{id}/certificates", OperationID: "createKmipClientCertificate",
		RateLimit: route.WriteLimit, Auth: manage,
		Handler: func(ctx context.Context, req *createCertificateReq) (*certificateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			algorithm, err := keyAlgorithm(req.Body.KeyAlgorithm)
			if err != nil {
				return nil, err
			}
			if !models.TTLAtLeastFloor(req.Body.TTL) {
				return nil, errutil.Invalid("TTL must be a valid duration of at least 1 hour (e.g. 12h, 30d, 1y)", "ttl")
			}
			csr := ""
			if req.Body.CSR != nil {
				csr = strings.TrimSpace(*req.Body.CSR)
				switch {
				case csr == "":
					return nil, errutil.Invalid("CSR cannot be empty", "csr")
				case len(csr) > csrMaxLength:
					return nil, errutil.Invalid("CSR cannot exceed 128 KB", "csr")
				}
			}
			if csr == "" && algorithm == "" {
				return nil, errutil.Invalid("Either csr or keyAlgorithm must be provided")
			}
			id, err := clientID(req.ID)
			if err != nil {
				return nil, err
			}
			certificate, err := h.svc.CreateClientCertificate(ctx, actor, service.CreateClientCertificateInput{
				ClientID: id, TTL: req.Body.TTL, KeyAlgorithm: algorithm, CSR: csr,
			})
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, certificate.ProjectID, auditlog.EventTypeCreateKmipClientCertificate, auditlog.CreateKmipClientCertificateEventMetadata{
				ClientID: req.ID, TTL: req.Body.TTL, KeyAlgorithm: req.Body.KeyAlgorithm,
				SerialNumber: certificate.SerialNumber, IsFromCsr: csr != "",
			}); err != nil {
				return nil, err
			}
			return &certificateRes{
				SerialNumber: certificate.SerialNumber, CertificateChain: certificate.CertificateChain,
				Certificate: certificate.Certificate, PrivateKey: certificate.PrivateKey,
			}, nil
		},
	})

	// Legacy machine-identity servers only. Enrollment-based servers use POST /kmip/servers/connect.
	route.Register(r, route.Route[registerServerReq, registerServerRes]{
		Method: http.MethodPost, Path: "/server-registration", OperationID: "registerKmipServer",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *registerServerReq) (*registerServerRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			hostnamesOrIPs, err := models.NormalizeHostnamesOrIPs(req.Body.HostnamesOrIPs)
			if err != nil {
				return nil, errutil.Invalid(err.Error(), "hostnamesOrIps")
			}
			commonName := ""
			if req.Body.CommonName != nil {
				if commonName = strings.TrimSpace(*req.Body.CommonName); commonName == "" {
					return nil, errutil.Invalid("String must contain at least 1 character(s)", "commonName")
				}
			}
			algorithm, err := keyAlgorithm(req.Body.KeyAlgorithm)
			if err != nil {
				return nil, err
			}
			if algorithm == "" {
				algorithm = models.RSA2048
			}
			if ttl, err := models.ParseTTL(req.Body.TTL); err != nil || ttl <= 0 {
				return nil, errutil.Invalid("TTL must be a positive number", "ttl")
			}
			registration, err := h.svc.RegisterServer(ctx, actor, service.RegisterServerInput{
				HostnamesOrIPs: hostnamesOrIPs, CommonName: commonName, KeyAlgorithm: algorithm, TTL: req.Body.TTL,
			})
			if err != nil {
				return nil, err
			}
			if commonName == "" {
				commonName = service.DefaultServerCommonName
			}
			if err := h.record(ctx, actor, "", auditlog.EventTypeRegisterKmipServer, auditlog.RegisterKmipServerEventMetadata{
				ServerCertificateSerialNumber: registration.ServerCertificateSerialNumber, HostnamesOrIPs: hostnamesOrIPs,
				CommonName: commonName, KeyAlgorithm: string(algorithm), TTL: req.Body.TTL,
			}); err != nil {
				return nil, err
			}
			return &registerServerRes{
				ClientCertificateChain: registration.ClientCertificateChain, CertificateChain: registration.CertificateChain,
				Certificate: registration.Certificate, PrivateKey: registration.PrivateKey,
			}, nil
		},
	})
}

// The TS client routes accept any string id and let Postgres reject a malformed
// UUID, which surfaces as a masked 500 named after the failed lookup.
func clientID(raw string) (uuid.UUID, error) {
	id, err := uuid.Parse(raw)
	if err != nil {
		return uuid.Nil, errutil.DatabaseErr("Failed to execute db ops").WithName("Find by id").WithErrf("kmip client id %q: %w", raw, err)
	}
	return id, nil
}
