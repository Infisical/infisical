// Package handler exposes PKI applications over HTTP, under /api/v1/cert-manager/applications.
// Spec: backend/src/server/routes/v1/pki-application-router.ts and pki-application-profile-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/service"
	telemetry "github.com/infisical/api/internal/domain/platform/telemetry/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/projectid"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// Recorder writes the audit log and product analytics events of the routes.
type Recorder interface {
	Audit(ctx context.Context, actor *auth.Identity, projectID string, event auditlog.Event)
	Telemetry(ctx context.Context, actor *auth.Identity, event telemetry.Event, properties map[string]any)
}

// ActiveProjects reads the organization's active Certificate Manager project.
type ActiveProjects interface {
	// ActiveProjectID returns "" when the organization has none.
	ActiveProjectID(ctx context.Context, orgID uuid.UUID) (string, error)
}

type Handler struct {
	svc            *service.Service
	recorder       Recorder
	activeProjects ActiveProjects
	// injectProject picks the Certificate Manager project the request acts on.
	injectProject func(http.Handler) http.Handler
}

func New(svc *service.Service, recorder Recorder, activeProjects ActiveProjects, injectProject func(http.Handler) http.Handler) *Handler {
	return &Handler{svc: svc, recorder: recorder, activeProjects: activeProjects, injectProject: injectProject}
}

// Application is the wire shape (PkiApplicationsSchema).
type Application struct {
	ID          uuid.UUID `json:"id"`
	ProjectID   string    `json:"projectId"`
	Name        string    `json:"name"`
	Description *string   `json:"description"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

// ListedApplication is a row of the application list.
type ListedApplication struct {
	Application
	ProfileCount     int  `json:"profileCount"`
	MemberCount      int  `json:"memberCount"`
	CertificateCount int  `json:"certificateCount"`
	IsMember         bool `json:"isMember" doc:"Whether the caller is a member of the application."`
}

// Profile is the wire shape of an attached profile (ApplicationProfileSchema).
type Profile struct {
	ApplicationID                   uuid.UUID  `json:"applicationId"`
	ProfileID                       uuid.UUID  `json:"profileId"`
	ProfileSlug                     string     `json:"profileSlug"`
	ProfileDescription              *string    `json:"profileDescription"`
	EstConfigID                     *uuid.UUID `json:"estConfigId"`
	APIConfigID                     *uuid.UUID `json:"apiConfigId"`
	AcmeConfigID                    *uuid.UUID `json:"acmeConfigId"`
	ScepConfigID                    *uuid.UUID `json:"scepConfigId"`
	MicrosoftAutoenrollmentConfigID *uuid.UUID `json:"microsoftAutoenrollmentConfigId"`
	CreatedAt                       time.Time  `json:"createdAt"`
	UpdatedAt                       time.Time  `json:"updatedAt"`
}

type MembershipRole struct {
	Role           string  `json:"role"`
	CustomRoleSlug *string `json:"customRoleSlug"`
}

type Membership struct {
	ID              uuid.UUID        `json:"id"`
	ActorUserID     *uuid.UUID       `json:"actorUserId"`
	ActorIdentityID *uuid.UUID       `json:"actorIdentityId"`
	ActorGroupID    *uuid.UUID       `json:"actorGroupId"`
	Roles           []MembershipRole `json:"roles"`
}

func toApplication(app *models.Application) Application {
	r := app.Record()
	return Application{ID: r.ID, ProjectID: r.ProjectID, Name: r.Name, Description: r.Description, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
}

func toProfiles(profiles []models.Profile) []Profile {
	out := make([]Profile, len(profiles))
	for i, p := range profiles {
		out[i] = Profile{
			ApplicationID: p.ApplicationID, ProfileID: p.ProfileID, ProfileSlug: p.ProfileSlug, ProfileDescription: p.ProfileDescription,
			EstConfigID: p.EstConfigID, APIConfigID: p.APIConfigID, AcmeConfigID: p.AcmeConfigID, ScepConfigID: p.ScepConfigID,
			MicrosoftAutoenrollmentConfigID: p.MicrosoftAutoenrollmentConfigID, CreatedAt: p.CreatedAt, UpdatedAt: p.UpdatedAt,
		}
	}
	return out
}

type (
	applicationIDReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
	}
	applicationRes struct {
		Application Application `json:"application"`
	}

	createReq struct {
		Body struct {
			Name        string   `json:"name" validate:"required" doc:"The name of the application."`
			Description *string  `json:"description" validate:"omitempty,max=256" doc:"The description of the application."`
			ProfileIDs  []string `json:"profileIds" validate:"omitempty,max=100,dive,uuid" doc:"The certificate profiles to attach."`
		}
	}

	listReq struct {
		Search         *string `query:"search" validate:"omitempty,max=255" doc:"Filter applications by name or description."`
		Limit          int     `query:"limit" default:"20" validate:"min=1,max=100"`
		Offset         int     `query:"offset" default:"0" validate:"min=0"`
		OrderBy        string  `query:"orderBy" default:"createdAt" enum:"name,profileCount,memberCount,certificateCount,createdAt" validate:"oneof=name profileCount memberCount certificateCount createdAt" doc:"The field to order applications by."`
		OrderDirection string  `query:"orderDirection" default:"desc" enum:"asc,desc" validate:"oneof=asc desc" doc:"The direction to order applications in."`
		ApplicationIDs *string `query:"applicationIds" doc:"A comma-separated list of application IDs."`
		IsMember       *string `query:"isMember" doc:"Only list the applications the caller is a member of."`
	}
	listRes struct {
		Applications []ListedApplication `json:"applications"`
		Total        int                 `json:"total"`
	}

	byNameReq struct {
		Name string `path:"name"`
	}

	permissionsRes struct {
		Data struct {
			Permissions json.RawMessage `json:"permissions"`
			Memberships []Membership    `json:"memberships"`
		} `json:"data"`
	}

	updateReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		Body          struct {
			Name        *string         `json:"name" doc:"The new name of the application."`
			Description json.RawMessage `json:"description" doc:"The new description of the application; null clears it."`
		}
	}

	profilesRes struct {
		Profiles []Profile `json:"profiles"`
	}
	attachReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		Body          struct {
			ProfileIDs []string `json:"profileIds" validate:"required,min=1,max=100,dive,uuid" doc:"The certificate profiles to attach."`
		}
	}
	detachReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		ProfileID     uuid.UUID `path:"profileId"`
	}
	detachRes struct {
		ApplicationID uuid.UUID `json:"applicationId"`
		ProfileID     uuid.UUID `json:"profileId"`
	}
)

var tags = []string{"PKI Applications"}

func authAll() route.AuthSpec {
	return route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
}

func authNoOAuth() route.AuthSpec {
	return route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
}

// project returns the Certificate Manager project the request acts on. Applications live only in the
// organization's active project.
func (h *Handler) project(ctx context.Context) (*auth.Identity, string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, "", err
	}
	projectID := projectid.CertManager(ctx)
	active, err := h.activeProjects.ActiveProjectID(ctx, actor.OrgID)
	if err != nil {
		return nil, "", err
	}
	if active == "" {
		return nil, "", errutil.BadRequest("Set an organization active Certificate Manager project before using Applications.")
	}
	if projectID != active {
		return nil, "", errutil.BadRequest("Applications are only available on this organization's active Certificate Manager project.")
	}
	return actor, projectID, nil
}

func (h *Handler) telemetry(ctx context.Context, actor *auth.Identity, event telemetry.Event, projectID string, applicationID uuid.UUID) {
	h.recorder.Telemetry(ctx, actor, event, map[string]any{
		"orgId": actor.OrgID.String(), "projectId": projectID, "applicationId": applicationID.String(),
	})
}

func parseUUIDs(raw []string) []uuid.UUID {
	ids := make([]uuid.UUID, 0, len(raw))
	for _, id := range raw {
		ids = append(ids, uuid.MustParse(id))
	}
	return ids
}

// parseApplicationIDs splits the comma-separated list; nil means no filter.
func parseApplicationIDs(raw *string) ([]uuid.UUID, error) {
	if raw == nil {
		return nil, nil
	}
	var ids []uuid.UUID
	for _, part := range strings.Split(*raw, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		id, err := uuid.Parse(part)
		if err != nil || len(part) != 36 {
			return nil, errutil.Invalid("Invalid uuid", "applicationIds", len(ids))
		}
		ids = append(ids, id)
	}
	return ids, nil
}

// parseBoolean is booleanSchema: a string is true unless empty, zero or "false".
func parseBoolean(raw *string) bool {
	if raw == nil {
		return false
	}
	value := strings.TrimSpace(*raw)
	if value == "" || strings.EqualFold(value, "false") {
		return false
	}
	if n, err := strconv.ParseFloat(value, 64); err == nil && n == 0 {
		return false
	}
	return true
}

func validateName(name *string) error {
	if name == nil {
		return nil
	}
	*name = models.TrimName(*name)
	return models.ValidateName(*name, "name")
}

// Register mounts the routes; the caller supplies the /api/v1/cert-manager/applications prefix.
func (h *Handler) Register(r *route.Router) {
	mw := []func(http.Handler) http.Handler{h.injectProject}

	route.Register(r, route.Route[createReq, applicationRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createPkiApplication", Description: "Create an application.",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authAll(), Middleware: mw,
		Validate: func(_ context.Context, req *createReq) error { return validateName(&req.Body.Name) },
		Handler: func(ctx context.Context, req *createReq) (*applicationRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			app, err := h.svc.Create(ctx, actor, service.CreateInput{
				ProjectID: projectID, Name: req.Body.Name, Description: req.Body.Description, ProfileIDs: parseUUIDs(req.Body.ProfileIDs),
			})
			if err != nil {
				return nil, err
			}
			h.recorder.Audit(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeCreatePkiApplication, Metadata: auditlog.CreatePkiApplicationEventMetadata{
				ApplicationID: app.ID().String(), Name: app.Name(), ProfileIDs: req.Body.ProfileIDs,
			}})
			h.telemetry(ctx, actor, telemetry.EventPkiApplicationCreated, projectID, app.ID())
			return &applicationRes{Application: toApplication(app)}, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listPkiApplications", Description: "List applications.",
		Tags: tags, RateLimit: route.ReadLimit, Auth: authAll(), Middleware: mw,
		Validate: func(_ context.Context, req *listReq) error {
			if req.Search != nil {
				trimmed := strings.TrimSpace(*req.Search)
				req.Search = &trimmed
			}
			_, err := parseApplicationIDs(req.ApplicationIDs)
			return err
		},
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			ids, _ := parseApplicationIDs(req.ApplicationIDs)
			if len(ids) == 0 {
				ids = nil
			}
			search := ""
			if req.Search != nil {
				search = *req.Search
			}
			result, err := h.svc.List(ctx, actor, service.ListInput{
				ProjectID: projectID,
				Filter: models.ListFilter{
					Search: search, Limit: req.Limit, Offset: req.Offset, OrderBy: models.ListOrder(req.OrderBy),
					OrderDirection: models.OrderDirection(req.OrderDirection), ApplicationIDs: ids,
				},
				OnlyMember: parseBoolean(req.IsMember),
			})
			if err != nil {
				return nil, err
			}
			h.recorder.Audit(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeListPkiApplications, Metadata: auditlog.ListPkiApplicationsEventMetadata{ProjectID: projectID}})
			res := &listRes{Applications: make([]ListedApplication, len(result.Applications)), Total: result.Total}
			for i, item := range result.Applications {
				res.Applications[i] = ListedApplication{
					Application:  toApplication(models.RestoreApplication(item.Application)),
					ProfileCount: item.ProfileCount, MemberCount: item.MemberCount, CertificateCount: item.CertificateCount, IsMember: item.IsMember,
				}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[byNameReq, applicationRes]{
		Method: http.MethodGet, Path: "/by-name/{name}", OperationID: "getPkiApplicationByName", Description: "Get an application by name.",
		Tags: tags, RateLimit: route.ReadLimit, Auth: authAll(), Middleware: mw,
		Validate: func(_ context.Context, req *byNameReq) error { return validateName(&req.Name) },
		Handler: func(ctx context.Context, req *byNameReq) (*applicationRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			app, err := h.svc.GetByName(ctx, actor, projectID, req.Name)
			if err != nil {
				return nil, err
			}
			h.auditGet(ctx, actor, projectID, app)
			return &applicationRes{Application: toApplication(app)}, nil
		},
	})

	route.Register(r, route.Route[applicationIDReq, applicationRes]{
		Method: http.MethodGet, Path: "/{applicationId}", OperationID: "getPkiApplication", Description: "Get an application.",
		Tags: tags, RateLimit: route.ReadLimit, Auth: authAll(), Middleware: mw,
		Handler: func(ctx context.Context, req *applicationIDReq) (*applicationRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			app, err := h.svc.GetByID(ctx, actor, projectID, req.ApplicationID)
			if err != nil {
				return nil, err
			}
			h.auditGet(ctx, actor, projectID, app)
			return &applicationRes{Application: toApplication(app)}, nil
		},
	})

	route.Register(r, route.Route[applicationIDReq, permissionsRes]{
		Method: http.MethodGet, Path: "/{applicationId}/permissions", OperationID: "getPkiApplicationPermissions",
		Description: "Get the caller's effective permissions on an application.",
		Tags:        tags, RateLimit: route.ReadLimit, Auth: authAll(), Middleware: mw,
		Handler: func(ctx context.Context, req *applicationIDReq) (*permissionsRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			permission, err := h.svc.Permissions(ctx, actor, projectID, req.ApplicationID)
			if err != nil {
				return nil, err
			}
			packed, err := casl.PackRules(permission.Rules)
			if err != nil {
				return nil, err
			}
			res := &permissionsRes{}
			res.Data.Permissions = packed
			res.Data.Memberships = make([]Membership, len(permission.Memberships))
			for i, m := range permission.Memberships {
				roles := make([]MembershipRole, len(m.Roles))
				for j, role := range m.Roles {
					roles[j] = MembershipRole(role)
				}
				res.Data.Memberships[i] = Membership{ID: m.ID, ActorUserID: m.ActorUserID, ActorIdentityID: m.ActorIdentityID, ActorGroupID: m.ActorGroupID, Roles: roles}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[updateReq, applicationRes]{
		Method: http.MethodPatch, Path: "/{applicationId}", OperationID: "updatePkiApplication", Description: "Update an application.",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authAll(), Middleware: mw,
		Validate: func(_ context.Context, req *updateReq) error {
			if err := validateName(req.Body.Name); err != nil {
				return err
			}
			if _, _, err := description(req.Body.Description); err != nil {
				return err
			}
			if req.Body.Name == nil && req.Body.Description == nil {
				return errutil.Invalid("At least one of name or description must be provided.")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *updateReq) (*applicationRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			set, value, _ := description(req.Body.Description)
			app, err := h.svc.Update(ctx, actor, service.UpdateInput{
				ProjectID: projectID, ID: req.ApplicationID, Name: req.Body.Name, SetDescription: set, Description: value,
			})
			if err != nil {
				return nil, err
			}
			h.recorder.Audit(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeUpdatePkiApplication, Metadata: auditlog.UpdatePkiApplicationEventMetadata{
				ApplicationID: app.ID().String(), Name: app.Name(),
			}})
			h.telemetry(ctx, actor, telemetry.EventPkiApplicationUpdated, projectID, app.ID())
			return &applicationRes{Application: toApplication(app)}, nil
		},
	})

	route.Register(r, route.Route[applicationIDReq, applicationRes]{
		Method: http.MethodDelete, Path: "/{applicationId}", OperationID: "deletePkiApplication", Description: "Delete an application.",
		Tags: tags, RateLimit: route.WriteLimit, Auth: authAll(), Middleware: mw,
		Handler: func(ctx context.Context, req *applicationIDReq) (*applicationRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			app, err := h.svc.Delete(ctx, actor, projectID, req.ApplicationID)
			if err != nil {
				return nil, err
			}
			h.recorder.Audit(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeDeletePkiApplication, Metadata: auditlog.DeletePkiApplicationEventMetadata{
				ApplicationID: app.ID().String(), Name: app.Name(),
			}})
			h.telemetry(ctx, actor, telemetry.EventPkiApplicationDeleted, projectID, app.ID())
			return &applicationRes{Application: toApplication(app)}, nil
		},
	})

	h.registerProfiles(r, mw)
	h.registerMembers(r, mw)
	h.registerEnrollment(r, mw)
	h.registerSCEPEnrollment(r, mw)
	h.registerPending(r, mw)
}

// description reads the optional, nullable description: set is false when the key is absent.
func description(raw json.RawMessage) (set bool, value *string, err error) {
	if raw == nil {
		return false, nil, nil
	}
	if string(raw) == "null" {
		return true, nil, nil
	}
	var text string
	if err := json.Unmarshal(raw, &text); err != nil {
		return false, nil, errutil.Invalid("Expected string, received "+jsonKind(raw), "description")
	}
	return true, &text, models.ValidateDescription(&text, "description")
}

func jsonKind(raw json.RawMessage) string {
	switch {
	case len(raw) == 0:
		return "undefined"
	case raw[0] == '{':
		return "object"
	case raw[0] == '[':
		return "array"
	case raw[0] == 't' || raw[0] == 'f':
		return "boolean"
	}
	return "number"
}

func (h *Handler) auditGet(ctx context.Context, actor *auth.Identity, projectID string, app *models.Application) {
	h.recorder.Audit(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeGetPkiApplication, Metadata: auditlog.GetPkiApplicationEventMetadata{
		ApplicationID: app.ID().String(), Name: app.Name(),
	}})
}

func (h *Handler) registerProfiles(r *route.Router, mw []func(http.Handler) http.Handler) {
	route.Register(r, route.Route[applicationIDReq, profilesRes]{
		Method: http.MethodGet, Path: "/{applicationId}/profiles", OperationID: "listPkiApplicationProfiles",
		Description: "List profiles attached to an application.",
		Tags:        tags, RateLimit: route.ReadLimit, Auth: authAll(), Middleware: mw,
		Handler: func(ctx context.Context, req *applicationIDReq) (*profilesRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			profiles, err := h.svc.ListProfiles(ctx, actor, projectID, req.ApplicationID)
			if err != nil {
				return nil, err
			}
			return &profilesRes{Profiles: toProfiles(profiles)}, nil
		},
	})

	route.Register(r, route.Route[attachReq, profilesRes]{
		Method: http.MethodPost, Path: "/{applicationId}/profiles", OperationID: "attachPkiApplicationProfiles",
		Description: "Attach one or more profiles to an application.",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: authAll(), Middleware: mw,
		Handler: func(ctx context.Context, req *attachReq) (*profilesRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			profiles, app, err := h.svc.AttachProfiles(ctx, actor, projectID, req.ApplicationID, parseUUIDs(req.Body.ProfileIDs))
			if err != nil {
				return nil, err
			}
			name := app.Name()
			h.recorder.Audit(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeAttachPkiApplicationProfiles, Metadata: auditlog.AttachPkiApplicationProfilesEventMetadata{
				ApplicationID: req.ApplicationID.String(), ApplicationName: &name, ProfileIDs: req.Body.ProfileIDs,
			}})
			h.telemetry(ctx, actor, telemetry.EventPkiApplicationProfileAttached, projectID, req.ApplicationID)
			return &profilesRes{Profiles: toProfiles(profiles)}, nil
		},
	})

	route.Register(r, route.Route[detachReq, detachRes]{
		Method: http.MethodDelete, Path: "/{applicationId}/profiles/{profileId}", OperationID: "detachPkiApplicationProfile",
		Description: "Detach a profile from an application.",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: authAll(), Middleware: mw,
		Handler: func(ctx context.Context, req *detachReq) (*detachRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			app, err := h.svc.DetachProfile(ctx, actor, projectID, req.ApplicationID, req.ProfileID)
			if err != nil {
				return nil, err
			}
			name := app.Name()
			h.recorder.Audit(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeDetachPkiApplicationProfile, Metadata: auditlog.DetachPkiApplicationProfileEventMetadata{
				ApplicationID: req.ApplicationID.String(), ApplicationName: &name, ProfileID: req.ProfileID.String(),
			}})
			h.telemetry(ctx, actor, telemetry.EventPkiApplicationProfileDetached, projectID, req.ApplicationID)
			return &detachRes{ApplicationID: req.ApplicationID, ProfileID: req.ProfileID}, nil
		},
	})
}
