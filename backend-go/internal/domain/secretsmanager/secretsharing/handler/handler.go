// Package handler declares the /api/v1/secret-sharing/shared routes.
package handler

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

type Audit interface {
	RecordOrFail(context.Context, *auth.Identity, *audit.RecordInput) error
}

// TelemetryEvent is one product-analytics event. Actor is nil for an anonymous visitor, who is
// counted under AnonymousID without creating a person.
type TelemetryEvent struct {
	Name        telemetrymodels.Event
	Actor       *auth.Identity
	AnonymousID string
	OrgID       *uuid.UUID
	Properties  map[string]any
}

type Telemetry interface {
	Record(ctx context.Context, event TelemetryEvent)
}

type Handler struct {
	svc          *service.Service
	audit        Audit
	telemetry    Telemetry
	optionalAuth func(http.Handler) http.Handler
}

// New takes optionalAuth to attach the caller, when there is one, on the public routes.
func New(svc *service.Service, audits Audit, telemetry Telemetry, optionalAuth func(http.Handler) http.Handler) *Handler {
	return &Handler{svc: svc, audit: audits, telemetry: telemetry, optionalAuth: optionalAuth}
}

const (
	maxImageSize = 1 << 20
	assetCSP     = "default-src 'none'; style-src 'unsafe-inline'"
)

var allowedImageTypes = []string{"image/png", "image/jpeg"}

type (
	// SharedSecret is SanitizedSecretSharingSchema without the recipient fields.
	SharedSecret struct {
		ID                string     `json:"id"`
		ExpiresAt         time.Time  `json:"expiresAt"`
		UserID            *uuid.UUID `json:"userId"`
		OrgID             *uuid.UUID `json:"orgId"`
		CreatedAt         time.Time  `json:"createdAt"`
		UpdatedAt         time.Time  `json:"updatedAt"`
		ExpiresAfterViews *int       `json:"expiresAfterViews"`
		AccessType        string     `json:"accessType"`
		Name              *string    `json:"name"`
		LastViewedAt      *time.Time `json:"lastViewedAt"`
		Type              string     `json:"type"`
		IdentityID        *uuid.UUID `json:"identityId"`
	}
	// SanitizedSharedSecret is SanitizedSecretSharingSchema.
	SanitizedSharedSecret struct {
		SharedSecret
		AuthorizedEmails    []string `json:"authorizedEmails"`
		AllowExternalEmails bool     `json:"allowExternalEmails"`
	}
)

func toSharedSecret(secret *models.SharedSecret) (SharedSecret, error) {
	id, err := secret.PublicID()
	if err != nil {
		return SharedSecret{}, err
	}
	rec := secret.Record()
	return SharedSecret{
		ID: id, ExpiresAt: rec.ExpiresAt, UserID: rec.UserID, OrgID: rec.OrgID, CreatedAt: rec.CreatedAt,
		UpdatedAt: rec.UpdatedAt, ExpiresAfterViews: rec.ExpiresAfterViews, AccessType: string(rec.AccessType),
		Name: rec.Name, LastViewedAt: rec.LastViewedAt, Type: string(rec.Type), IdentityID: rec.IdentityID,
	}, nil
}

func toSanitized(secret *models.SharedSecret) (SanitizedSharedSecret, error) {
	base, err := toSharedSecret(secret)
	if err != nil {
		return SanitizedSharedSecret{}, err
	}
	rec := secret.Record()
	return SanitizedSharedSecret{SharedSecret: base, AuthorizedEmails: rec.AuthorizedEmails, AllowExternalEmails: rec.AllowExternalEmails}, nil
}

// optionalActor is the caller on a public route, nil for an anonymous visitor.
func optionalActor(ctx context.Context) *auth.Identity {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil
	}
	return actor
}

func anonymousShareID(publicID string) string {
	sum := sha256.Sum256([]byte(publicID))
	return "anonymous-" + hex.EncodeToString(sum[:])
}

func expiryIssues(expiresIn string) []errutil.Issue {
	d, ok := approvalmodels.ParseDuration(expiresIn)
	if !ok {
		return []errutil.Issue{errutil.Custom("Invalid duration format", "expiresIn")}
	}
	var issues []errutil.Issue
	if d > models.MaxLifetime {
		issues = append(issues, errutil.Custom("Expiration time cannot exceed 30 days", "expiresIn"))
	}
	if d < models.MinLifetime {
		issues = append(issues, errutil.Custom("Expiration time cannot be less than 5 minutes", "expiresIn"))
	}
	return issues
}

func invalid(issues []errutil.Issue) error {
	if len(issues) == 0 {
		return nil
	}
	return &errutil.ValidationError{Issues: issues}
}

type (
	idParam struct {
		ID string `path:"id"`
	}
	listReq struct {
		Offset int `query:"offset" default:"0" validate:"min=0,max=100"`
		Limit  int `query:"limit" default:"25" validate:"min=1,max=100"`
	}
	listRes struct {
		Secrets    []SanitizedSharedSecret `json:"secrets"`
		TotalCount int                     `json:"totalCount"`
	}
	getRes struct {
		SharedSecret
		IsPasswordProtected bool `json:"isPasswordProtected"`
		IsAuthorizedUser    bool `json:"isAuthorizedUser"`
	}
	accessReq struct {
		ID   string `path:"id"`
		Body struct {
			Password *string `json:"password"`
		}
	}
	accessRes struct {
		SanitizedSharedSecret
		OrgName     *string `json:"orgName,omitempty"`
		SecretValue *string `json:"secretValue,omitempty"`
	}
	publicCreateReq struct {
		Body struct {
			SecretValue string  `json:"secretValue" validate:"max=12000"`
			Password    *string `json:"password"`
			ExpiresIn   string  `json:"expiresIn" validate:"required"`
			MaxViews    *int    `json:"maxViews" validate:"omitempty,min=1"`
		}
	}
	publicCreateRes struct {
		ID string `json:"id"`
	}
	createReq struct {
		Body struct {
			Name                *string  `json:"name" validate:"omitempty,max=50"`
			Password            *string  `json:"password"`
			SecretValue         string   `json:"secretValue" validate:"max=12000"`
			ExpiresIn           *string  `json:"expiresIn"`
			MaxViews            *int     `json:"maxViews" validate:"omitempty,min=1"`
			AccessType          *string  `json:"accessType" enum:"anyone,organization" validate:"omitempty,oneof=anyone organization"`
			AuthorizedEmails    []string `json:"authorizedEmails" validate:"omitempty,max=100,dive,email"`
			AllowExternalEmails *bool    `json:"allowExternalEmails"`
		}
	}
	createRes struct {
		SanitizedSharedSecret
		SharedSecretLink string `json:"sharedSecretLink"`
	}
	assetParam struct {
		AssetType string `path:"assetType" enum:"brand-logo,brand-favicon" validate:"oneof=brand-logo brand-favicon"`
	}
	publicAssetReq struct {
		ID        string `path:"id"`
		AssetType string `path:"assetType" enum:"brand-logo,brand-favicon" validate:"oneof=brand-logo brand-favicon"`
	}
	brandingReq struct {
		SharedSecretID *string `query:"sharedSecretId"`
	}
	brandingRes struct {
		HasLogo        bool    `json:"hasLogo"`
		HasFavicon     bool    `json:"hasFavicon"`
		PrimaryColor   *string `json:"primaryColor,omitempty"`
		SecondaryColor *string `json:"secondaryColor,omitempty"`
	}
	messageRes struct {
		Message string `json:"message"`
	}
)

func (r *createReq) accessType() models.AccessType {
	if r.Body.AccessType == nil {
		return models.AccessOrganization
	}
	return models.AccessType(*r.Body.AccessType)
}

func (r *createReq) expiresIn() string {
	if r.Body.ExpiresIn == nil {
		return "30d"
	}
	return *r.Body.ExpiresIn
}

// emails ports the schema transform: sanitised and de-duplicated, first occurrence kept.
func (r *createReq) emails() []string {
	var out []string
	for _, email := range r.Body.AuthorizedEmails {
		if clean := validate.SanitizeEmail(email); !slices.Contains(out, clean) {
			out = append(out, clean)
		}
	}
	return out
}

// assetResponse writes a branding image with the headers the TS route sets.
type assetResponse struct {
	asset   *models.Asset
	headers map[string]string
}

func (a *assetResponse) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", a.asset.ContentType)
	for k, v := range a.headers {
		w.Header().Set(k, v)
	}
	w.WriteHeader(http.StatusOK)
	_, err := w.Write(a.asset.Data)
	return err
}

func (h *Handler) Register(r *route.Router) {
	tags := []string{"Secret Sharing"}
	authed := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	public := []func(http.Handler) http.Handler{h.optionalAuth}

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listSharedSecrets", Tags: tags,
		Description: "List all shared secrets created by the authenticated user or identity in their current organization.",
		RateLimit:   route.ReadLimit, Auth: authed,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			secrets, total, err := h.svc.List(ctx, actor, req.Offset, req.Limit)
			if err != nil {
				return nil, err
			}
			out := &listRes{Secrets: make([]SanitizedSharedSecret, 0, len(secrets)), TotalCount: total}
			for _, secret := range secrets {
				wire, err := toSanitized(secret)
				if err != nil {
					return nil, err
				}
				out.Secrets = append(out.Secrets, wire)
			}
			return out, nil
		},
	})

	route.Register(r, route.Route[idParam, getRes]{
		Method: http.MethodGet, Path: "/{id}", OperationID: "getSharedSecretById", Tags: tags,
		Description: "Get a shared secret by its ID. Returns metadata about the shared secret without revealing its value.",
		RateLimit:   route.PublicEndpointLimit, Middleware: public,
		Handler: func(ctx context.Context, req *idParam) (*getRes, error) {
			actor := optionalActor(ctx)
			view, err := h.svc.Get(ctx, actor, req.ID)
			if err != nil {
				return nil, err
			}
			base, err := toSharedSecret(view.Secret)
			if err != nil {
				return nil, err
			}
			rec := view.Secret.Record()
			h.telemetry.Record(ctx, TelemetryEvent{
				Name: telemetrymodels.EventSharedSecretLinkOpened, Actor: actor, AnonymousID: anonymousShareID(base.ID),
				OrgID: rec.OrgID, Properties: map[string]any{
					"accessType": string(rec.AccessType), "expiresAt": rec.ExpiresAt.UTC().Format("2006-01-02T15:04:05.000Z"),
					"hasPassword": view.Secret.IsPasswordProtected(),
				},
			})
			return &getRes{SharedSecret: base, IsPasswordProtected: view.Secret.IsPasswordProtected(), IsAuthorizedUser: view.IsAuthorizedUser}, nil
		},
	})

	route.Register(r, route.Route[accessReq, accessRes]{
		Method: http.MethodPost, Path: "/{id}/access", OperationID: "accessSharedSecret", Tags: tags,
		Description: "Access a shared secret by its ID. If the secret is password protected, you must provide the password in the request body. Returns the secret value if access is granted, or an error if access is denied. The endpoint requires authentication if the shared secret is scoped to an organization.",
		RateLimit:   route.PublicEndpointLimit, Middleware: public,
		Handler: func(ctx context.Context, req *accessReq) (*accessRes, error) {
			actor := optionalActor(ctx)
			revealed, err := h.svc.Access(ctx, actor, req.ID, req.Body.Password)
			if err != nil {
				return nil, err
			}
			wire, err := toSanitized(revealed.Secret)
			if err != nil {
				return nil, err
			}
			rec := revealed.Secret.Record()
			if rec.OrgID != nil {
				if err := h.recordRead(ctx, actor, *rec.OrgID, req.ID, rec); err != nil {
					return nil, err
				}
			}
			h.telemetry.Record(ctx, TelemetryEvent{
				Name: telemetrymodels.EventSharedSecretViewed, Actor: actor, AnonymousID: anonymousShareID(wire.ID),
				OrgID: rec.OrgID, Properties: map[string]any{"accessType": string(rec.AccessType)},
			})
			return &accessRes{SanitizedSharedSecret: wire, OrgName: revealed.OrgName, SecretValue: &revealed.Value}, nil
		},
	})

	route.Register(r, route.Route[publicCreateReq, publicCreateRes]{
		Method: http.MethodPost, Path: "/public", OperationID: "createPublicSharedSecret", Hidden: true,
		RateLimit: route.WriteLimit,
		Validate: func(_ context.Context, req *publicCreateReq) error {
			return invalid(expiryIssues(req.Body.ExpiresIn))
		},
		Handler: func(ctx context.Context, req *publicCreateReq) (*publicCreateRes, error) {
			d, _ := approvalmodels.ParseDuration(req.Body.ExpiresIn)
			secret, err := h.svc.CreatePublic(ctx, service.PublicInput{
				SecretValue: req.Body.SecretValue, Password: req.Body.Password, ExpiresIn: d, MaxViews: req.Body.MaxViews,
			})
			if err != nil {
				return nil, err
			}
			id, err := secret.PublicID()
			if err != nil {
				return nil, err
			}
			h.telemetry.Record(ctx, TelemetryEvent{
				Name: telemetrymodels.EventSecretShared, AnonymousID: anonymousShareID(id), Properties: map[string]any{
					"accessType": string(models.AccessAnyone), "expiresAt": secret.Record().ExpiresAt.UTC().Format("2006-01-02T15:04:05.000Z"),
					"hasPassword": req.Body.Password != nil && *req.Body.Password != "",
				},
			})
			return &publicCreateRes{ID: id}, nil
		},
	})

	route.Register(r, route.Route[createReq, createRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createSharedSecret", Tags: tags,
		Description: "Create a new shared secret that can be accessed by a link.",
		RateLimit:   ratelimit.PublicSecretShareCreationLimit, Auth: authed,
		Validate: func(_ context.Context, req *createReq) error {
			issues := expiryIssues(req.expiresIn())
			allowExternal := req.Body.AllowExternalEmails != nil && *req.Body.AllowExternalEmails
			if allowExternal && len(req.Body.AuthorizedEmails) == 0 {
				issues = append(issues, errutil.Custom("Emails are required when allowing external emails", "authorizedEmails"))
			}
			if allowExternal && req.accessType() == models.AccessOrganization {
				issues = append(issues, errutil.Custom("Cannot allow external emails when access is restricted to organization members", "allowExternalEmails"))
			}
			return invalid(issues)
		},
		Handler: h.create,
	})

	route.Register(r, route.Route[idParam, SanitizedSharedSecret]{
		Method: http.MethodDelete, Path: "/{id}", OperationID: "deleteSharedSecret", Tags: tags,
		Description: "Delete a shared secret by its ID.",
		RateLimit:   route.WriteLimit, Auth: authed,
		Handler: func(ctx context.Context, req *idParam) (*SanitizedSharedSecret, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			deleted, err := h.svc.Delete(ctx, actor, req.ID)
			if err != nil {
				return nil, err
			}
			wire, err := toSanitized(deleted)
			if err != nil {
				return nil, err
			}
			err = h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{Event: audit.Event{
				Type: audit.EventTypeDeleteSharedSecret, Metadata: audit.DeleteSharedSecretEventMetadata{ID: req.ID, Name: nonEmpty(deleted.Record().Name)},
			}})
			if err != nil {
				return nil, err
			}
			return &wire, nil
		},
	})

	h.registerBranding(r, public)
}

func nonEmpty(s *string) *string {
	if s == nil || *s == "" {
		return nil
	}
	return s
}

// recordRead logs the read in the share's organization, whoever the viewer is.
func (h *Handler) recordRead(ctx context.Context, viewer *auth.Identity, orgID uuid.UUID, publicID string, rec models.Record) error {
	in := &audit.RecordInput{Event: audit.Event{
		Type: audit.EventTypeReadSharedSecret,
		Metadata: audit.ReadSharedSecretEventMetadata{
			ID: publicID, Name: nonEmpty(rec.Name), AccessType: string(rec.AccessType),
		},
	}}
	actor := &auth.Identity{}
	if viewer != nil {
		copied := *viewer
		actor = &copied
	} else {
		unknown := audit.UnknownUserActor()
		in.Actor = &unknown
		if info := auth.HTTPInfoFromContext(ctx); info != nil {
			in.IPAddress, in.UserAgent, in.UserAgentType = info.IPAddress, info.UserAgent, info.UserAgentType
		}
	}
	actor.OrgID = orgID
	return h.audit.RecordOrFail(ctx, actor, in)
}

func (h *Handler) create(ctx context.Context, req *createReq) (*createRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	d, _ := approvalmodels.ParseDuration(req.expiresIn())
	emails := req.emails()
	created, err := h.svc.Create(ctx, actor, service.CreateInput{
		SecretValue: req.Body.SecretValue, Name: req.Body.Name, Password: req.Body.Password,
		AccessType: req.accessType(), ExpiresIn: d, MaxViews: req.Body.MaxViews, Emails: emails,
		AllowExternalEmails: req.Body.AllowExternalEmails != nil && *req.Body.AllowExternalEmails,
	})
	if err != nil {
		return nil, err
	}
	wire, err := toSanitized(created.Secret)
	if err != nil {
		return nil, err
	}
	expiresAt := created.Secret.Record().ExpiresAt.UTC().Format("2006-01-02T15:04:05.000Z")
	err = h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{Event: audit.Event{
		Type: audit.EventTypeCreateSharedSecret,
		Metadata: audit.CreateSharedSecretEventMetadata{
			ID: wire.ID, AccessType: string(req.accessType()), Name: req.Body.Name, ExpiresAfterViews: req.Body.MaxViews,
			UsingPassword: req.Body.Password != nil && *req.Body.Password != "", ExpiresAt: expiresAt, Emails: emails,
		},
	}})
	if err != nil {
		return nil, err
	}
	h.telemetry.Record(ctx, TelemetryEvent{
		Name: telemetrymodels.EventSecretShared, Actor: actor, OrgID: &actor.OrgID, Properties: map[string]any{
			"accessType": string(req.accessType()), "expiresAt": expiresAt,
			"hasPassword": req.Body.Password != nil && *req.Body.Password != "",
		},
	})
	return &createRes{SanitizedSharedSecret: wire, SharedSecretLink: created.Link}, nil
}

func (h *Handler) registerBranding(r *route.Router, public []func(http.Handler) http.Handler) {
	route.Register(r, route.Route[publicAssetReq, assetResponse]{
		Method: http.MethodGet, Path: "/public/{id}/branding/{assetType}", OperationID: "getPublicSharedSecretBrandingAsset",
		Hidden: true, RateLimit: route.PublicEndpointLimit, Middleware: public,
		Handler: func(ctx context.Context, req *publicAssetReq) (*assetResponse, error) {
			orgID, err := h.svc.OrgOf(ctx, req.ID)
			if err != nil {
				return nil, err
			}
			if orgID == nil {
				return nil, errutil.NotFound("Shared secret not found or has no organization")
			}
			asset, err := h.svc.BrandAsset(ctx, nil, *orgID, models.AssetType(req.AssetType))
			if err != nil {
				return nil, err
			}
			if asset == nil {
				return nil, errutil.NotFound("No %s configured for this organization", req.AssetType)
			}
			return &assetResponse{asset: asset, headers: map[string]string{
				"X-Content-Type-Options": "nosniff", "Cache-Control": "public, max-age=3600", "Content-Security-Policy": assetCSP,
			}}, nil
		},
	})

	route.Register(r, route.Route[assetParam, messageRes]{
		Method: http.MethodPost, Path: "/branding/{assetType}", OperationID: "uploadSecretSharingBrandingAsset",
		Hidden: true, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *assetParam) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			asset, err := readImage(route.Request(ctx))
			if err != nil {
				return nil, err
			}
			if err := h.svc.UploadAsset(ctx, actor, models.AssetType(req.AssetType), *asset); err != nil {
				return nil, err
			}
			return &messageRes{Message: "Successfully uploaded " + req.AssetType}, nil
		},
	})

	route.Register(r, route.Route[assetParam, messageRes]{
		Method: http.MethodDelete, Path: "/branding/{assetType}", OperationID: "deleteSecretSharingBrandingAsset",
		Hidden: true, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *assetParam) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.svc.DeleteAsset(ctx, actor, models.AssetType(req.AssetType)); err != nil {
				return nil, err
			}
			return &messageRes{Message: "Successfully deleted " + req.AssetType}, nil
		},
	})

	route.Register(r, route.Route[brandingReq, brandingRes]{
		Method: http.MethodGet, Path: "/branding", OperationID: "getSecretSharingBranding",
		Hidden: true, RateLimit: route.PublicEndpointLimit, Middleware: public,
		Handler: func(ctx context.Context, req *brandingReq) (*brandingRes, error) {
			actor := optionalActor(ctx)
			var orgID uuid.UUID
			switch {
			case req.SharedSecretID != nil && *req.SharedSecretID != "":
				found, err := h.svc.OrgOf(ctx, *req.SharedSecretID)
				if err != nil {
					return nil, err
				}
				if found == nil {
					return nil, errutil.NotFound("Shared secret not found")
				}
				orgID, actor = *found, nil
			case actor != nil && actor.OrgID != uuid.Nil:
				orgID = actor.OrgID
			default:
				return nil, errutil.BadRequest("Either authentication or a sharedSecretId query parameter is required")
			}
			branding, err := h.svc.Branding(ctx, actor, orgID)
			if err != nil || branding == nil {
				return &brandingRes{}, err
			}
			return &brandingRes{HasLogo: branding.HasLogo, HasFavicon: branding.HasFavicon,
				PrimaryColor: branding.PrimaryColor, SecondaryColor: branding.SecondaryColor}, nil
		},
	})

	route.Register(r, route.Route[assetParam, assetResponse]{
		Method: http.MethodGet, Path: "/branding/{assetType}", OperationID: "getSecretSharingBrandingAsset",
		Hidden: true, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *assetParam) (*assetResponse, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			asset, err := h.svc.BrandAsset(ctx, actor, actor.OrgID, models.AssetType(req.AssetType))
			if err != nil {
				return nil, err
			}
			if asset == nil {
				return nil, errutil.NotFound("No %s configured for this organization", req.AssetType)
			}
			return &assetResponse{asset: asset, headers: map[string]string{
				"Cache-Control": "private, max-age=300", "Content-Security-Policy": assetCSP,
			}}, nil
		},
	})
}

// readImage reads the first file part of the upload and checks its size and detected type.
func readImage(r *http.Request) (*models.Asset, error) {
	noFile := errutil.BadRequest("No file uploaded")
	reader, err := r.MultipartReader()
	if err != nil {
		return nil, noFile
	}
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			return nil, noFile
		}
		if err != nil {
			return nil, errutil.BadRequest("Invalid multipart body").WithErr(err)
		}
		if part.FileName() == "" {
			continue
		}
		data, err := io.ReadAll(io.LimitReader(part, maxImageSize+1))
		if err != nil {
			return nil, errutil.BadRequest("Invalid multipart body").WithErr(err)
		}
		if len(data) > maxImageSize {
			return nil, errutil.BadRequest("File too large. Maximum size is 1MB")
		}
		detected := http.DetectContentType(data)
		if !slices.Contains(allowedImageTypes, detected) {
			return nil, errutil.BadRequest("Invalid file type. Allowed types: %s", strings.Join(allowedImageTypes, ", "))
		}
		if declared := part.Header.Get("Content-Type"); declared != detected {
			return nil, errutil.BadRequest("Detected file type (%s) does not match the expected type (%s)", detected, declared)
		}
		return &models.Asset{ContentType: detected, Data: data}, nil
	}
}
