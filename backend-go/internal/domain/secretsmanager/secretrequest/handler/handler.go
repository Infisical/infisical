// Package handler declares the secret request routes.
// Spec: backend/src/server/routes/v1/secret-requests-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Auditor records audit log events; it never fails the request.
type Auditor interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

// Analytics sends the PostHog events the TS router sends.
type Analytics interface {
	SecretRequestCreated(ctx context.Context, actor *auth.Identity, name *string)
	SecretRequestDeleted(ctx context.Context, actor *auth.Identity)
}

// OptionalActor authenticates the request when it carries a credential and returns nil otherwise,
// as the TS inject-identity hook does on public routes.
type OptionalActor func(ctx context.Context, r *http.Request) (*auth.Identity, error)

type Handler struct {
	svc       *service.Service
	audit     Auditor
	analytics Analytics
	actor     OptionalActor
}

func New(svc *service.Service, auditor Auditor, analytics Analytics, actor OptionalActor) *Handler {
	return &Handler{svc: svc, audit: auditor, analytics: analytics, actor: actor}
}

type (
	idReq struct {
		ID string `path:"id"`
	}
	assetReq struct {
		ID        string `path:"id"`
		AssetType string `path:"assetType" validate:"oneof=brand-logo brand-favicon"`
	}
	setValueReq struct {
		ID   string `path:"id"`
		Body struct {
			SecretValue string `json:"secretValue"`
		}
	}
	listReq struct {
		Offset int `query:"offset" default:"0" validate:"min=0,max=100"`
		Limit  int `query:"limit" default:"25" validate:"min=1,max=100"`
	}
	createReq struct {
		Body struct {
			Name       *string `json:"name" validate:"omitempty,max=50"`
			ExpiresIn  string  `json:"expiresIn"`
			AccessType *string `json:"accessType" validate:"omitempty,oneof=anyone organization"`
		}
	}
)

// timestamp is a Date as JSON.stringify writes it.
type timestamp time.Time

func (t timestamp) MarshalJSON() ([]byte, error) {
	return json.Marshal(time.Time(t).UTC().Format("2006-01-02T15:04:05.000Z"))
}

func optionalTime(t *time.Time) *timestamp {
	if t == nil {
		return nil
	}
	ts := timestamp(*t)
	return &ts
}

// nodeBuffer is a bytea column as Node's Buffer.toJSON writes it.
type nodeBuffer []byte

func (b nodeBuffer) MarshalJSON() ([]byte, error) {
	data := make([]int, len(b))
	for i, c := range b {
		data[i] = int(c)
	}
	return json.Marshal(struct {
		Type string `json:"type"`
		Data []int  `json:"data"`
	}{"Buffer", data})
}

// requestJSON is SecretSharingSchema without encryptedSecret, tag, iv and encryptedValue.
type requestJSON struct {
	ID                string     `json:"id"`
	HashedHex         *string    `json:"hashedHex"`
	ExpiresAt         timestamp  `json:"expiresAt"`
	UserID            *string    `json:"userId"`
	OrgID             *string    `json:"orgId"`
	CreatedAt         timestamp  `json:"createdAt"`
	UpdatedAt         timestamp  `json:"updatedAt"`
	ExpiresAfterViews *int       `json:"expiresAfterViews"`
	AccessType        string     `json:"accessType"`
	Name              *string    `json:"name"`
	LastViewedAt      *timestamp `json:"lastViewedAt"`
	Password          *string    `json:"password"`
	// Identifier is omitted for a shared secret, whose public ID replaces it, and kept on a request row.
	Identifier          json.RawMessage `json:"identifier,omitempty"`
	Type                string          `json:"type"`
	AuthorizedEmails    json.RawMessage `json:"authorizedEmails"`
	IdentityID          *string         `json:"identityId"`
	AllowExternalEmails *bool           `json:"allowExternalEmails"`
}

// fullRequestJSON is the whole SecretSharingSchema.
type fullRequestJSON struct {
	requestJSON
	EncryptedValue  *string     `json:"encryptedValue"`
	IV              *string     `json:"iv"`
	Tag             *string     `json:"tag"`
	EncryptedSecret *nodeBuffer `json:"encryptedSecret"`
}

type requesterJSON struct {
	OrganizationName string  `json:"organizationName"`
	FirstName        *string `json:"firstName"`
	LastName         *string `json:"lastName"`
	Username         string  `json:"username"`
}

type viewRequestJSON struct {
	requestJSON
	Requester requesterJSON `json:"requester"`
}

type revealedJSON struct {
	requestJSON
	SecretValue string `json:"secretValue"`
}

func idString[T interface{ String() string }](v *T) *string {
	if v == nil {
		return nil
	}
	s := (*v).String()
	return &s
}

// toJSON converts a row; publicID replaces the ID of a shared secret, whose identifier is then dropped.
func toJSON(req *models.Request, publicID string) requestJSON {
	rec := req.Record()
	authorizedEmails := rec.AuthorizedEmails
	if len(authorizedEmails) == 0 {
		authorizedEmails = json.RawMessage("null")
	}
	out := requestJSON{
		ID: rec.ID.String(), HashedHex: rec.HashedHex, ExpiresAt: timestamp(rec.ExpiresAt), UserID: idString(rec.UserID),
		OrgID: idString(rec.OrgID), CreatedAt: timestamp(rec.CreatedAt), UpdatedAt: timestamp(rec.UpdatedAt),
		ExpiresAfterViews: rec.ExpiresAfterViews, AccessType: string(rec.AccessType), Name: rec.Name,
		LastViewedAt: optionalTime(rec.LastViewedAt), Password: rec.Password, Type: rec.Type,
		AuthorizedEmails: authorizedEmails, IdentityID: idString(rec.IdentityID), AllowExternalEmails: rec.AllowExternalEmails,
	}
	if rec.Type != models.TypeRequest {
		out.ID = publicID
		return out
	}
	out.Identifier, _ = json.Marshal(rec.Identifier)
	return out
}

func fullJSON(req *models.Request) fullRequestJSON {
	rec := req.Record()
	out := fullRequestJSON{requestJSON: toJSON(req, ""), EncryptedValue: rec.EncryptedValue, IV: rec.IV, Tag: rec.Tag}
	if rec.EncryptedSecret != nil {
		buf := nodeBuffer(rec.EncryptedSecret)
		out.EncryptedSecret = &buf
	}
	return out
}

type brandingJSON struct {
	HasLogo        bool    `json:"hasLogo"`
	HasFavicon     bool    `json:"hasFavicon"`
	PrimaryColor   *string `json:"primaryColor,omitempty"`
	SecondaryColor *string `json:"secondaryColor,omitempty"`
}

type getRes struct {
	Request          *viewRequestJSON `json:"request,omitempty"`
	BrandingConfig   *brandingJSON    `json:"brandingConfig,omitempty"`
	Error            string           `json:"error,omitempty"`
	IsSecretValueSet bool             `json:"isSecretValueSet"`
}

type secretRequestRes struct {
	SecretRequest requestJSON `json:"secretRequest"`
}

type revealRes struct {
	SecretRequest revealedJSON `json:"secretRequest"`
}

type listRes struct {
	Secrets    []fullRequestJSON `json:"secrets"`
	TotalCount int               `json:"totalCount"`
}

type createRes struct {
	ID string `json:"id"`
}

// assetRes writes the image bytes with the cache headers the TS route sets.
type assetRes struct{ asset *models.Asset }

func (a *assetRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", a.asset.ContentType)
	w.Header().Set("Cache-Control", "public, max-age=3600")
	w.WriteHeader(http.StatusOK)
	_, err := w.Write(a.asset.Data)
	return err
}

// orgActor is req.actor when it has an organization selected, nil otherwise.
func (h *Handler) orgActor(ctx context.Context) (*auth.Identity, error) {
	actor, err := h.actor(ctx, route.Request(ctx))
	if err != nil || actor == nil || actor.OrgID == [16]byte{} {
		return nil, err
	}
	return actor, nil
}

func validateCreate(_ context.Context, req *createReq) error {
	ms, ok := config.ParseMs(req.Body.ExpiresIn)
	if !ok {
		return errutil.Invalid("Invalid duration format", "expiresIn")
	}
	if issues := models.ValidateLifetime(ms); len(issues) > 0 {
		verr := &errutil.ValidationError{}
		for _, msg := range issues {
			verr.Issues = append(verr.Issues, errutil.Custom(msg, "expiresIn"))
		}
		return verr
	}
	return nil
}

// Register mounts the routes under /api/v1/shared-secrets/requests.
func (h *Handler) Register(r *route.Router) {
	jwt := route.Auth(auth.AuthModeJWT)

	route.Register(r, route.Route[idReq, getRes]{
		Method: http.MethodGet, Path: "/{id}", OperationID: "getSecretRequest", RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *idReq) (*getRes, error) {
			actor, err := h.orgActor(ctx)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.Get(ctx, actor, req.ID)
			if err != nil {
				return nil, err
			}
			out := &getRes{IsSecretValueSet: view.IsValueSet}
			if view.Expired {
				out.Error = "Secret request has expired"
			} else {
				rec := view.Request.Record()
				requester := models.Requester{}
				if rec.Requester != nil {
					requester = *rec.Requester
				}
				out.Request = &viewRequestJSON{requestJSON: toJSON(view.Request, ""), Requester: requesterJSON{
					OrganizationName: requester.OrganizationName, FirstName: requester.FirstName,
					LastName: requester.LastName, Username: requester.Username,
				}}
			}
			if b := view.BrandingConfig; b != nil {
				out.BrandingConfig = &brandingJSON{HasLogo: b.HasLogo, HasFavicon: b.HasFavicon, PrimaryColor: b.PrimaryColor, SecondaryColor: b.SecondaryColor}
			}
			return out, nil
		},
	})

	route.Register(r, route.Route[assetReq, assetRes]{
		Method: http.MethodGet, Path: "/{id}/branding/{assetType}", OperationID: "getSecretRequestBrandingAsset",
		RateLimit: route.PublicEndpointLimit,
		Handler: func(ctx context.Context, req *assetReq) (*assetRes, error) {
			asset, err := h.svc.BrandAsset(ctx, req.ID, models.AssetType(req.AssetType))
			if err != nil {
				return nil, err
			}
			return &assetRes{asset: asset}, nil
		},
	})

	route.Register(r, route.Route[setValueReq, secretRequestRes]{
		Method: http.MethodPost, Path: "/{id}/set-value", OperationID: "setSecretRequestValue", RateLimit: route.WriteLimit,
		Handler: func(ctx context.Context, req *setValueReq) (*secretRequestRes, error) {
			actor, err := h.orgActor(ctx)
			if err != nil {
				return nil, err
			}
			updated, err := h.svc.SetValue(ctx, actor, req.ID, req.Body.SecretValue)
			if err != nil {
				return nil, err
			}
			return &secretRequestRes{SecretRequest: toJSON(updated, "")}, nil
		},
	})

	route.Register(r, route.Route[idReq, revealRes]{
		Method: http.MethodPost, Path: "/{id}/reveal-value", OperationID: "revealSecretRequestValue",
		RateLimit: route.WriteLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *idReq) (*revealRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			revealed, err := h.svc.Reveal(ctx, actor, req.ID)
			if err != nil {
				return nil, err
			}
			return &revealRes{SecretRequest: revealedJSON{requestJSON: toJSON(revealed.Request, ""), SecretValue: revealed.Value}}, nil
		},
	})

	route.Register(r, route.Route[idReq, secretRequestRes]{
		Method: http.MethodDelete, Path: "/{id}", OperationID: "deleteSecretRequest", RateLimit: route.WriteLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *idReq) (*secretRequestRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			deleted, err := h.svc.Delete(ctx, actor, req.ID)
			if err != nil {
				return nil, err
			}
			h.analytics.SecretRequestDeleted(ctx, actor)
			return &secretRequestRes{SecretRequest: toJSON(deleted.Request, deleted.PublicID)}, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listSecretRequests", RateLimit: route.ReadLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			requests, total, err := h.svc.List(ctx, actor, req.Offset, req.Limit)
			if err != nil {
				return nil, err
			}
			out := &listRes{Secrets: make([]fullRequestJSON, 0, len(requests)), TotalCount: total}
			for _, r := range requests {
				out.Secrets = append(out.Secrets, fullJSON(r))
			}
			return out, nil
		},
	})

	route.Register(r, route.Route[createReq, createRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createSecretRequest", RateLimit: route.WriteLimit, Auth: jwt,
		Validate: validateCreate,
		Handler: func(ctx context.Context, req *createReq) (*createRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			accessType := models.AccessOrganization
			if req.Body.AccessType != nil {
				accessType = models.AccessType(*req.Body.AccessType)
			}
			ms, _ := config.ParseMs(req.Body.ExpiresIn)
			created, err := h.svc.Create(ctx, actor, service.CreateInput{
				Name: req.Body.Name, AccessType: accessType, Lifetime: time.Duration(ms * float64(time.Millisecond)),
			})
			if err != nil {
				return nil, err
			}
			metadata := map[string]any{"accessType": string(accessType), "id": created.ID().String()}
			if req.Body.Name != nil {
				metadata["name"] = *req.Body.Name
			}
			h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{Type: audit.EventTypeCreateSecretRequest, Metadata: metadata}})
			h.analytics.SecretRequestCreated(ctx, actor, req.Body.Name)
			return &createRes{ID: created.ID().String()}, nil
		},
	})
}
