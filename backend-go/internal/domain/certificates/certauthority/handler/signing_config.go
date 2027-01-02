package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

// destinationWire is the destinationConfig of VenafiDestinationConfigSchema, AzureAdCsDestinationConfigSchema
// and AdcsDestinationConfigSchema.
type destinationWire struct {
	ApplicationID     *string `json:"applicationId,omitempty"`
	IssuingTemplateID *string `json:"issuingTemplateId,omitempty"`
	Template          *string `json:"template,omitempty"`
	CaName            *string `json:"caName,omitempty"`
	ValidityPeriod    *int64  `json:"validityPeriod,omitempty"`
}

func (d *destinationWire) model() *models.Destination {
	if d == nil {
		return nil
	}
	return &models.Destination{
		ApplicationID: d.ApplicationID, IssuingTemplateID: d.IssuingTemplateID, Template: d.Template,
		CaName: d.CaName, ValidityPeriod: d.ValidityPeriod,
	}
}

func toDestinationWire(d *models.Destination) *destinationWire {
	if d == nil {
		return nil
	}
	return &destinationWire{
		ApplicationID: d.ApplicationID, IssuingTemplateID: d.IssuingTemplateID, Template: d.Template,
		CaName: d.CaName, ValidityPeriod: d.ValidityPeriod,
	}
}

// decodeDestination reads a destinationConfig; strict refuses keys no provider schema declares, as the
// union of .strict() schemas on the update route does.
func decodeDestination(raw json.RawMessage, strict bool) (*destinationWire, error) {
	if len(raw) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil, nil //nolint:nilnil // absent config
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	if strict {
		dec.DisallowUnknownFields()
	}
	var d destinationWire
	if err := dec.Decode(&d); err != nil {
		return nil, errutil.Invalid("Invalid input", "destinationConfig")
	}
	return &d, nil
}

// matchesStrictProviderSchema reports whether d fits one of the .strict() provider schemas exactly.
func matchesStrictProviderSchema(d *destinationWire) bool {
	m := d.model()
	venafi := d.Template == nil && d.CaName == nil && m.CheckFor(models.SigningVenafi) == nil
	azure := d.ApplicationID == nil && d.IssuingTemplateID == nil && d.CaName == nil && m.CheckFor(models.SigningAzureADCS) == nil
	adcs := d.ApplicationID == nil && d.IssuingTemplateID == nil && d.ValidityPeriod == nil && m.CheckFor(models.SigningADCS) == nil
	return venafi || azure || adcs
}

func parseOptionalUUID(value *string, field string) (*uuid.UUID, error) {
	if value == nil {
		return nil, nil //nolint:nilnil // absent field
	}
	if !validate.IsUUID(*value) {
		return nil, &errutil.ValidationError{Issues: []errutil.Issue{errutil.InvalidString("uuid", field)}}
	}
	id, err := uuid.Parse(*value)
	if err != nil {
		return nil, &errutil.ValidationError{Issues: []errutil.Issue{errutil.InvalidString("uuid", field)}}
	}
	return &id, nil
}

// signingConfigWire is CaSigningConfigsSchema.
type signingConfigWire struct {
	ID                        uuid.UUID        `json:"id"`
	CaID                      uuid.UUID        `json:"caId"`
	Type                      string           `json:"type"`
	ParentCaID                *uuid.UUID       `json:"parentCaId"`
	AppConnectionID           *uuid.UUID       `json:"appConnectionId"`
	DestinationConfig         *destinationWire `json:"destinationConfig"`
	LastExternalCertificateID *string          `json:"lastExternalCertificateId"`
	CreatedAt                 time.Time        `json:"createdAt"`
	UpdatedAt                 time.Time        `json:"updatedAt"`
}

func toSigningConfigWire(c *models.SigningConfig) signingConfigWire {
	return signingConfigWire{
		ID: c.ID(), CaID: c.InternalCaID(), Type: string(c.Type()), ParentCaID: c.ParentCaID(),
		AppConnectionID: c.AppConnectionID(), DestinationConfig: toDestinationWire(c.Destination()),
		LastExternalCertificateID: c.LastExternalCertificateID(), CreatedAt: c.CreatedAt(), UpdatedAt: c.UpdatedAt(),
	}
}

// maybeSigningConfig is CaSigningConfigsSchema.nullable(): a root CA answers null.
type maybeSigningConfig struct {
	config *signingConfigWire
}

func (m maybeSigningConfig) MarshalJSON() ([]byte, error) { return json.Marshal(m.config) }

type (
	createSigningConfigReq struct {
		CaID uuid.UUID `path:"caId"`
		Body struct {
			Type              string          `json:"type" validate:"required"`
			ParentCaID        *string         `json:"parentCaId"`
			AppConnectionID   *string         `json:"appConnectionId"`
			DestinationConfig json.RawMessage `json:"destinationConfig"`
		}
	}
	updateSigningConfigReq struct {
		CaID uuid.UUID `path:"caId"`
		Body struct {
			ParentCaID        *string         `json:"parentCaId"`
			AppConnectionID   *string         `json:"appConnectionId"`
			DestinationConfig json.RawMessage `json:"destinationConfig"`
		}
	}
	autoRenewalWire struct {
		AutoRenewalEnabled          bool       `json:"autoRenewalEnabled"`
		AutoRenewalDaysBeforeExpiry *int       `json:"autoRenewalDaysBeforeExpiry"`
		LastRenewalStatus           *string    `json:"lastRenewalStatus"`
		LastRenewalMessage          *string    `json:"lastRenewalMessage"`
		LastRenewalAt               *time.Time `json:"lastRenewalAt"`
	}
	updateAutoRenewalReq struct {
		CaID uuid.UUID `path:"caId"`
		Body struct {
			AutoRenewalEnabled          *bool `json:"autoRenewalEnabled"`
			AutoRenewalDaysBeforeExpiry *int  `json:"autoRenewalDaysBeforeExpiry" validate:"omitempty,min=1,max=365"`
		}
	}
	installCertificateReq struct {
		CaID uuid.UUID `path:"caId"`
		Body struct {
			MaxPathLength *int `json:"maxPathLength" validate:"omitempty,min=-1"`
		}
	}
	installQueuedRes struct {
		Message string `json:"message"`
		CaID    string `json:"caId"`
	}
)

func toAutoRenewalWire(a *models.AutoRenewal) autoRenewalWire {
	return autoRenewalWire{
		AutoRenewalEnabled: a.Enabled(), AutoRenewalDaysBeforeExpiry: a.DaysBeforeExpiry(), LastRenewalStatus: a.LastStatus(),
		LastRenewalMessage: a.LastMessage(), LastRenewalAt: a.LastAt(),
	}
}

// createSigningConfigInput applies the discriminated union of the create body: each type keeps only its fields.
func createSigningConfigInput(req *createSigningConfigReq) (service.CreateSigningConfigInput, error) {
	t := models.SigningConfigType(req.Body.Type)
	if !t.Valid() {
		return service.CreateSigningConfigInput{}, errutil.Invalid("Invalid discriminator value. Expected 'internal' | 'manual' | 'venafi' | 'azure-ad-cs' | 'adcs'", "type")
	}
	in := service.CreateSigningConfigInput{Type: t}
	switch {
	case t == models.SigningInternal:
		parent, err := parseOptionalUUID(req.Body.ParentCaID, "parentCaId")
		if err != nil {
			return in, err
		}
		in.ParentCaID = parent
	case t.IsExternal():
		if req.Body.AppConnectionID == nil {
			return in, errutil.Invalid("Required", "appConnectionId")
		}
		connection, err := parseOptionalUUID(req.Body.AppConnectionID, "appConnectionId")
		if err != nil {
			return in, err
		}
		destination, err := decodeDestination(req.Body.DestinationConfig, false)
		if err != nil {
			return in, err
		}
		if err := destination.model().CheckFor(t); err != nil {
			return in, err
		}
		in.AppConnectionID, in.Destination = connection, destination.model().ForProvider(t)
	}
	return in, nil
}

func signingChange(req *updateSigningConfigReq) (models.SigningChange, error) {
	parent, err := parseOptionalUUID(req.Body.ParentCaID, "parentCaId")
	if err != nil {
		return models.SigningChange{}, err
	}
	connection, err := parseOptionalUUID(req.Body.AppConnectionID, "appConnectionId")
	if err != nil {
		return models.SigningChange{}, err
	}
	destination, err := decodeDestination(req.Body.DestinationConfig, true)
	if err != nil {
		return models.SigningChange{}, err
	}
	if destination != nil && !matchesStrictProviderSchema(destination) {
		return models.SigningChange{}, errutil.Invalid("Invalid input", "destinationConfig")
	}
	return models.SigningChange{ParentCaID: parent, AppConnectionID: connection, Destination: destination.model()}, nil
}

func (h *Handler) registerSigningConfig(r *route.Router, authed route.AuthSpec, tags []string) {
	route.Register(r, route.Route[createSigningConfigReq, signingConfigWire]{
		Method: http.MethodPost, Path: "/{caId}/signing-config", OperationID: "createCaSigningConfig", Tags: tags,
		Description: "Create a signing configuration for a CA", RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *createSigningConfigReq) (*signingConfigWire, error) {
			in, err := createSigningConfigInput(req)
			if err != nil {
				return nil, err
			}
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.CreateSigningConfig(ctx, actor, req.CaID, in)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, v.CA, auditlog.EventTypeCreateCaSigningConfig, auditlog.CreateCaSigningConfigEventMetadata{
				CAID: v.CA.ID().String(), Dn: dnOf(v.CA), SigningConfigType: req.Body.Type,
			})
			out := toSigningConfigWire(v.Config)
			return &out, nil
		},
	})

	route.Register(r, route.Route[genericCaIDReq, maybeSigningConfig]{
		Method: http.MethodGet, Path: "/{caId}/signing-config", OperationID: "getCaSigningConfig", Tags: tags,
		Description: "Get the signing configuration for a CA", RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *genericCaIDReq) (*maybeSigningConfig, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.GetSigningConfig(ctx, actor, req.CaID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, v.CA, auditlog.EventTypeGetCaSigningConfig, auditlog.GetCaSigningConfigEventMetadata{
				CAID: v.CA.ID().String(), Dn: dnOf(v.CA),
			})
			if v.Config == nil {
				return &maybeSigningConfig{}, nil
			}
			out := toSigningConfigWire(v.Config)
			return &maybeSigningConfig{config: &out}, nil
		},
	})

	route.Register(r, route.Route[updateSigningConfigReq, signingConfigWire]{
		Method: http.MethodPatch, Path: "/{caId}/signing-config", OperationID: "updateCaSigningConfig", Tags: tags,
		Description: "Update the signing configuration for a CA", RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *updateSigningConfigReq) (*signingConfigWire, error) {
			ch, err := signingChange(req)
			if err != nil {
				return nil, err
			}
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.UpdateSigningConfig(ctx, actor, req.CaID, ch)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, v.CA, auditlog.EventTypeUpdateCaSigningConfig, auditlog.UpdateCaSigningConfigEventMetadata{
				CAID: v.CA.ID().String(), Dn: dnOf(v.CA), SigningConfigType: string(v.Config.Type()),
			})
			out := toSigningConfigWire(v.Config)
			return &out, nil
		},
	})

	route.Register(r, route.Route[genericCaIDReq, autoRenewalWire]{
		Method: http.MethodGet, Path: "/{caId}/auto-renewal", OperationID: "getCaAutoRenewalConfig", Tags: tags,
		Description: "Get auto-renewal configuration for a CA", RateLimit: route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *genericCaIDReq) (*autoRenewalWire, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.GetAutoRenewal(ctx, actor, req.CaID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, v.CA, auditlog.EventTypeGetCaAutoRenewalConfig, auditlog.GetCaAutoRenewalConfigEventMetadata{
				CAID: v.CA.ID().String(), Dn: dnOf(v.CA),
			})
			out := toAutoRenewalWire(v.AutoRenewal)
			return &out, nil
		},
	})

	route.Register(r, route.Route[updateAutoRenewalReq, autoRenewalWire]{
		Method: http.MethodPatch, Path: "/{caId}/auto-renewal", OperationID: "updateCaAutoRenewalConfig", Tags: tags,
		Description: "Update auto-renewal configuration for a CA", RateLimit: route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *updateAutoRenewalReq) (*autoRenewalWire, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.UpdateAutoRenewal(ctx, actor, req.CaID, models.AutoRenewalChange{
				Enabled: req.Body.AutoRenewalEnabled, DaysBeforeExpiry: req.Body.AutoRenewalDaysBeforeExpiry,
			})
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, v.CA, auditlog.EventTypeUpdateCaAutoRenewalConfig, auditlog.UpdateCaAutoRenewalConfigEventMetadata{
				CAID: v.CA.ID().String(), Dn: dnOf(v.CA), AutoRenewalEnabled: req.Body.AutoRenewalEnabled,
			})
			out := toAutoRenewalWire(v.AutoRenewal)
			return &out, nil
		},
	})

	for _, install := range []struct {
		path, op, description string
		provider              models.SigningConfigType
	}{
		{"/{caId}/install-certificate-venafi", "installCaCertificateVenafi", "Install a CA certificate via Venafi TLS Protect Cloud", models.SigningVenafi},
		{"/{caId}/install-certificate-adcs", "installCaCertificateAdcs", "Install a CA certificate via Azure AD CS (Web Enrollment)", models.SigningAzureADCS},
		{"/{caId}/install-certificate-microsoft-adcs", "installCaCertificateAdcsNative", "Install a CA certificate via ADCS", models.SigningADCS},
	} {
		route.Register(r, route.Route[installCertificateReq, installQueuedRes]{
			Method: http.MethodPost, Path: install.path, OperationID: install.op, Tags: tags, Description: install.description,
			Status: http.StatusAccepted, RateLimit: route.WriteLimit, Auth: authed,
			Handler: func(ctx context.Context, req *installCertificateReq) (*installQueuedRes, error) {
				actor, err := auth.IdentityFromContext(ctx)
				if err != nil {
					return nil, err
				}
				maxPathLength := -1
				if req.Body.MaxPathLength != nil {
					maxPathLength = *req.Body.MaxPathLength
				}
				ca, err := h.svc.InstallThroughProvider(ctx, actor, req.CaID, install.provider, maxPathLength)
				if err != nil {
					return nil, err
				}
				h.recordInstall(ctx, actor, ca, install.provider)
				return &installQueuedRes{Message: "Certificate installation queued", CaID: ca.ID().String()}, nil
			},
		})
	}
}

func (h *Handler) recordInstall(ctx context.Context, actor *auth.Identity, ca *models.CA, provider models.SigningConfigType) {
	if provider == models.SigningVenafi {
		h.record(ctx, actor, ca, auditlog.EventTypeInstallCaCertVenafi, auditlog.InstallCaCertVenafiEventMetadata{CAID: ca.ID().String(), Dn: dnOf(ca)})
		return
	}
	h.record(ctx, actor, ca, auditlog.EventTypeInstallCaCertAdcs, auditlog.InstallCaCertAdcsEventMetadata{CAID: ca.ID().String(), Dn: dnOf(ca)})
}
