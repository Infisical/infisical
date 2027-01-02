package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc} }

type FolderFields struct {
	Environment string `json:"environmentSlug" validate:"required,max=64"`
	Path        string `json:"secretPath" validate:"required,max=1024"`
}
type temporary struct {
	IsTemporary *bool  `json:"isTemporary" validate:"required"`
	Mode        string `json:"temporaryMode,omitempty" enum:"relative"`
	Range       string `json:"temporaryRange,omitempty"`
	Start       string `json:"temporaryAccessStartTime,omitempty"`
}

func (t *temporary) window() (*models.Window, error) {
	if t == nil || t.IsTemporary == nil || !*t.IsTemporary {
		return nil, nil
	}
	if t.Mode != "relative" {
		return nil, errutil.Invalid("Invalid enum value. Expected 'relative'", "type", "temporaryMode")
	}
	span := strings.TrimSpace(t.Range)
	duration, ok := access.ParseRange(span)
	if !ok || len(span) > 32 || duration <= 0 {
		return nil, errutil.Invalid("Temporary range must be a positive duration such as 30m, 4h or 1d", "type", "temporaryRange")
	}
	start, err := time.Parse(time.RFC3339Nano, t.Start)
	if err != nil || !strings.HasSuffix(t.Start, "Z") {
		return nil, errutil.Invalid("Invalid datetime", "type", "temporaryAccessStartTime")
	}
	return &models.Window{Range: span, Start: start, End: start.Add(duration)}, nil
}

type createBody struct {
	FolderFields
	Permission models.Role `json:"permission" validate:"required,oneof=list read edit manage full-access" enum:"list,read,edit,manage,full-access"`
	Type       *temporary  `json:"type,omitempty"`
	Recursive  bool        `json:"isPermissionRecursive,omitempty"`
}
type updateBody struct {
	FolderFields
	Permission *models.Role `json:"permission,omitempty" validate:"omitempty,oneof=list read edit manage full-access" enum:"list,read,edit,manage,full-access"`
	Type       *temporary   `json:"type,omitempty"`
	Recursive  *bool        `json:"isPermissionRecursive,omitempty"`
}

func (b updateBody) changes() (models.Changes, error) {
	if b.Permission == nil && b.Type == nil && b.Recursive == nil {
		return models.Changes{}, errutil.Invalid("Provide at least one of 'permission', 'type' or 'isPermissionRecursive' to update")
	}
	w, err := b.Type.window()
	return models.Changes{Role: b.Permission, Window: w, ChangeWindow: b.Type != nil, Recursive: b.Recursive}, err
}
func location(project, environment, path string) (service.Location, error) {
	project, environment, path = strings.TrimSpace(project), strings.TrimSpace(environment), strings.TrimSpace(path)
	for _, field := range []struct{ name, value string }{{"projectId", project}, {"environmentSlug", environment}, {"secretPath", path}} {
		if field.value == "" {
			return service.Location{}, errutil.Invalid("String must contain at least 1 character(s)", field.name)
		}
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	if len(path) > 1 {
		path = strings.TrimSuffix(path, "/")
	}
	return service.Location{ProjectID: project, Environment: environment, Path: path}, nil
}

type GrantView struct {
	ID          uuid.UUID   `json:"id"`
	ProjectID   string      `json:"projectId"`
	FolderID    uuid.UUID   `json:"folderId"`
	Permission  models.Role `json:"permission" enum:"list,read,edit,manage,full-access"`
	Environment string      `json:"environment"`
	SecretPath  string      `json:"secretPath"`
	IsTemporary bool        `json:"isTemporary"`
	Mode        *string     `json:"temporaryMode"`
	Range       *string     `json:"temporaryRange"`
	Start       *string     `json:"temporaryAccessStartTime"`
	End         *string     `json:"temporaryAccessEndTime"`
	Recursive   bool        `json:"isPermissionRecursive"`
	Created     string      `json:"createdAt"`
	Updated     string      `json:"updatedAt"`
}

func iso(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }
func grantView(g *models.Grant) *GrantView {
	if g == nil {
		return nil
	}
	r := g.Record()
	view := &GrantView{ID: r.ID, ProjectID: r.ProjectID, FolderID: r.Folder.ID, Permission: r.Role, Environment: r.Folder.Environment, SecretPath: r.Folder.Path, IsTemporary: r.Window != nil, Recursive: r.Recursive, Created: iso(r.CreatedAt), Updated: iso(r.UpdatedAt)}
	if r.Window != nil {
		mode, start, end := "relative", iso(r.Window.Start), iso(r.Window.End)
		view.Mode, view.Range, view.Start, view.End = &mode, &r.Window.Range, &start, &end
	}
	return view
}

type roleView struct {
	ID   *uuid.UUID `json:"id"`
	Slug string     `json:"slug"`
	Name string     `json:"name"`
}
type memberView struct {
	ID      *uuid.UUID `json:"id"`
	IsAdmin bool       `json:"isProjectAdmin"`
	Roles   []roleView `json:"roles"`
}
type RosterGrants struct {
	Membership memberView `json:"membership"`
	Direct     *GrantView `json:"folderRBACAccess"`
	Inherited  *GrantView `json:"inheritedFolderRBACAccess"`
}

func rosterGrants(e models.RosterEntry) RosterGrants {
	roles := make([]roleView, len(e.Roles))
	for i, r := range e.Roles {
		roles[i] = roleView(r)
	}
	return RosterGrants{Membership: memberView{ID: e.MembershipID, IsAdmin: e.IsAdmin, Roles: roles}, Direct: grantView(e.Direct), Inherited: grantView(e.Inherited)}
}

type rosterReq struct {
	ProjectID   string `path:"projectId" validate:"required,max=64"`
	Environment string `query:"environmentSlug" validate:"required,max=64"`
	SecretPath  string `query:"secretPath" validate:"required,max=1024"`
	Limit       int    `query:"limit" default:"50" validate:"min=1,max=100"`
	Offset      int    `query:"offset" default:"0" validate:"min=0"`
	Search      string `query:"search" validate:"max=64"`
}

var jwt = route.Auth(auth.AuthModeJWT)
var tags = []string{"Folder Access"}

type UserGrant struct {
	GrantView
	UserID uuid.UUID `json:"userId"`
}
type userGrantRes struct {
	Access UserGrant `json:"folderAccess"`
}
type userGrantsRes struct {
	Access []UserGrant `json:"folderAccess"`
}
type userRosterEntry struct {
	ID        uuid.UUID `json:"userId"`
	Username  string    `json:"username"`
	Email     *string   `json:"email"`
	FirstName *string   `json:"firstName"`
	LastName  *string   `json:"lastName"`
	RosterGrants
}
type userRosterRes struct {
	With    []userRosterEntry `json:"users"`
	Without []userRosterEntry `json:"usersWithoutAccess"`
	Total   int               `json:"totalCount"`
}
type userCreateReq struct {
	ProjectID string    `path:"projectId" validate:"required,max=64"`
	ID        uuid.UUID `path:"userId" validate:"required"`
	Body      createBody
}
type userUpdateReq struct {
	ProjectID string    `path:"projectId" validate:"required,max=64"`
	ID        uuid.UUID `path:"userId" validate:"required"`
	Body      updateBody
}
type userDeleteReq struct {
	ProjectID string    `path:"projectId" validate:"required,max=64"`
	ID        uuid.UUID `path:"userId" validate:"required"`
	Body      FolderFields
}
type userListReq struct {
	ProjectID string    `path:"projectId" validate:"required,max=64"`
	ID        uuid.UUID `path:"userId" validate:"required"`
}

func (h *Handler) registerUser(r *route.Router) {
	const path = "/{projectId}/users/{userId}/secret-folder-access"
	route.Register(r, route.Route[userCreateReq, userGrantRes]{
		Method: http.MethodPost, Path: path, OperationID: "createUserFolderAccess", RateLimit: route.WriteLimit, Auth: jwt, Hidden: true, Tags: tags,
		Handler: func(ctx context.Context, req *userCreateReq) (*userGrantRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			holder := access.Actor{Kind: access.ActorUser, ID: req.ID}
			loc, err := location(req.ProjectID, req.Body.Environment, req.Body.Path)
			if err != nil {
				return nil, err
			}
			window, err := req.Body.Type.window()
			if err != nil {
				return nil, err
			}
			g, err := h.svc.Create(ctx, actor, loc, holder, req.Body.Permission, window, req.Body.Recursive)
			if err != nil {
				return nil, err
			}
			return &userGrantRes{Access: UserGrant{GrantView: *grantView(g), UserID: holder.ID}}, nil
		},
	})
	route.Register(r, route.Route[userUpdateReq, userGrantRes]{
		Method: http.MethodPatch, Path: path, OperationID: "updateUserFolderAccess", RateLimit: route.WriteLimit, Auth: jwt, Hidden: true, Tags: tags,
		Handler: func(ctx context.Context, req *userUpdateReq) (*userGrantRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			holder := access.Actor{Kind: access.ActorUser, ID: req.ID}
			loc, err := location(req.ProjectID, req.Body.Environment, req.Body.Path)
			if err != nil {
				return nil, err
			}
			changes, err := req.Body.changes()
			if err != nil {
				return nil, err
			}
			g, err := h.svc.Update(ctx, actor, loc, holder, changes)
			if err != nil {
				return nil, err
			}
			return &userGrantRes{Access: UserGrant{GrantView: *grantView(g), UserID: holder.ID}}, nil
		},
	})
	route.Register(r, route.Route[userDeleteReq, userGrantRes]{
		Method: http.MethodDelete, Path: path, OperationID: "deleteUserFolderAccess", RateLimit: route.WriteLimit, Auth: jwt, Hidden: true, Tags: tags,
		Handler: func(ctx context.Context, req *userDeleteReq) (*userGrantRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			holder := access.Actor{Kind: access.ActorUser, ID: req.ID}
			loc, err := location(req.ProjectID, req.Body.Environment, req.Body.Path)
			if err != nil {
				return nil, err
			}
			g, err := h.svc.Delete(ctx, actor, loc, holder)
			if err != nil {
				return nil, err
			}
			return &userGrantRes{Access: UserGrant{GrantView: *grantView(g), UserID: holder.ID}}, nil
		},
	})
	route.Register(r, route.Route[userListReq, userGrantsRes]{
		Method: http.MethodGet, Path: path, OperationID: "listUserFolderAccess", RateLimit: route.ReadLimit, Auth: jwt, Hidden: true, Tags: tags,
		Handler: func(ctx context.Context, req *userListReq) (*userGrantsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			holder := access.Actor{Kind: access.ActorUser, ID: req.ID}
			grants, err := h.svc.List(ctx, actor, strings.TrimSpace(req.ProjectID), holder)
			if err != nil {
				return nil, err
			}
			out := make([]UserGrant, len(grants))
			for i, g := range grants {
				out[i] = UserGrant{GrantView: *grantView(g), UserID: holder.ID}
			}
			return &userGrantsRes{Access: out}, nil
		},
	})
	route.Register(r, route.Route[rosterReq, userRosterRes]{
		Method: http.MethodGet, Path: "/{projectId}/secret-folder-access/users", OperationID: "listFolderAccessUsers", RateLimit: route.ReadLimit, Auth: jwt, Hidden: true, Tags: tags,
		Handler: func(ctx context.Context, req *rosterReq) (*userRosterRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			loc, err := location(req.ProjectID, req.Environment, req.SecretPath)
			if err != nil {
				return nil, err
			}
			roster, err := h.svc.Roster(ctx, actor, loc, access.ActorUser, req.Limit, req.Offset, strings.TrimSpace(req.Search))
			if err != nil {
				return nil, err
			}
			convert := func(entries []models.RosterEntry) []userRosterEntry {
				out := make([]userRosterEntry, len(entries))
				for i, e := range entries {
					out[i] = userRosterEntry{ID: e.ID, Username: e.Name, Email: e.Email, FirstName: e.FirstName, LastName: e.LastName, RosterGrants: rosterGrants(e)}
				}
				return out
			}
			return &userRosterRes{With: convert(roster.WithAccess), Without: convert(roster.WithoutAccess), Total: roster.TotalCount}, nil
		},
	})
}

type IdentityGrant struct {
	GrantView
	IdentityID uuid.UUID `json:"identityId"`
}
type identityGrantRes struct {
	Access IdentityGrant `json:"folderAccess"`
}
type identityGrantsRes struct {
	Access []IdentityGrant `json:"folderAccess"`
}
type identityRosterEntry struct {
	ID   uuid.UUID `json:"identityId"`
	Name string    `json:"name"`
	RosterGrants
}
type identityRosterRes struct {
	With    []identityRosterEntry `json:"identities"`
	Without []identityRosterEntry `json:"identitiesWithoutAccess"`
	Total   int                   `json:"totalCount"`
}
type identityCreateReq struct {
	ProjectID string    `path:"projectId" validate:"required,max=64"`
	ID        uuid.UUID `path:"identityId" validate:"required"`
	Body      createBody
}
type identityUpdateReq struct {
	ProjectID string    `path:"projectId" validate:"required,max=64"`
	ID        uuid.UUID `path:"identityId" validate:"required"`
	Body      updateBody
}
type identityDeleteReq struct {
	ProjectID string    `path:"projectId" validate:"required,max=64"`
	ID        uuid.UUID `path:"identityId" validate:"required"`
	Body      FolderFields
}
type identityListReq struct {
	ProjectID string    `path:"projectId" validate:"required,max=64"`
	ID        uuid.UUID `path:"identityId" validate:"required"`
}

func (h *Handler) registerIdentity(r *route.Router) {
	const path = "/{projectId}/memberships/identities/{identityId}/secret-folder-access"
	route.Register(r, route.Route[identityCreateReq, identityGrantRes]{
		Method: http.MethodPost, Path: path, OperationID: "createIdentityFolderAccess", RateLimit: route.WriteLimit, Auth: jwt, Hidden: true, Tags: tags,
		Handler: func(ctx context.Context, req *identityCreateReq) (*identityGrantRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			holder := access.Actor{Kind: access.ActorIdentity, ID: req.ID}
			loc, err := location(req.ProjectID, req.Body.Environment, req.Body.Path)
			if err != nil {
				return nil, err
			}
			window, err := req.Body.Type.window()
			if err != nil {
				return nil, err
			}
			g, err := h.svc.Create(ctx, actor, loc, holder, req.Body.Permission, window, req.Body.Recursive)
			if err != nil {
				return nil, err
			}
			return &identityGrantRes{Access: IdentityGrant{GrantView: *grantView(g), IdentityID: holder.ID}}, nil
		},
	})
	route.Register(r, route.Route[identityUpdateReq, identityGrantRes]{
		Method: http.MethodPatch, Path: path, OperationID: "updateIdentityFolderAccess", RateLimit: route.WriteLimit, Auth: jwt, Hidden: true, Tags: tags,
		Handler: func(ctx context.Context, req *identityUpdateReq) (*identityGrantRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			holder := access.Actor{Kind: access.ActorIdentity, ID: req.ID}
			loc, err := location(req.ProjectID, req.Body.Environment, req.Body.Path)
			if err != nil {
				return nil, err
			}
			changes, err := req.Body.changes()
			if err != nil {
				return nil, err
			}
			g, err := h.svc.Update(ctx, actor, loc, holder, changes)
			if err != nil {
				return nil, err
			}
			return &identityGrantRes{Access: IdentityGrant{GrantView: *grantView(g), IdentityID: holder.ID}}, nil
		},
	})
	route.Register(r, route.Route[identityDeleteReq, identityGrantRes]{
		Method: http.MethodDelete, Path: path, OperationID: "deleteIdentityFolderAccess", RateLimit: route.WriteLimit, Auth: jwt, Hidden: true, Tags: tags,
		Handler: func(ctx context.Context, req *identityDeleteReq) (*identityGrantRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			holder := access.Actor{Kind: access.ActorIdentity, ID: req.ID}
			loc, err := location(req.ProjectID, req.Body.Environment, req.Body.Path)
			if err != nil {
				return nil, err
			}
			g, err := h.svc.Delete(ctx, actor, loc, holder)
			if err != nil {
				return nil, err
			}
			return &identityGrantRes{Access: IdentityGrant{GrantView: *grantView(g), IdentityID: holder.ID}}, nil
		},
	})
	route.Register(r, route.Route[identityListReq, identityGrantsRes]{
		Method: http.MethodGet, Path: path, OperationID: "listIdentityFolderAccess", RateLimit: route.ReadLimit, Auth: jwt, Hidden: true, Tags: tags,
		Handler: func(ctx context.Context, req *identityListReq) (*identityGrantsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			holder := access.Actor{Kind: access.ActorIdentity, ID: req.ID}
			grants, err := h.svc.List(ctx, actor, strings.TrimSpace(req.ProjectID), holder)
			if err != nil {
				return nil, err
			}
			out := make([]IdentityGrant, len(grants))
			for i, g := range grants {
				out[i] = IdentityGrant{GrantView: *grantView(g), IdentityID: holder.ID}
			}
			return &identityGrantsRes{Access: out}, nil
		},
	})
	route.Register(r, route.Route[rosterReq, identityRosterRes]{
		Method: http.MethodGet, Path: "/{projectId}/memberships/secret-folder-access/identities", OperationID: "listFolderAccessIdentities", RateLimit: route.ReadLimit, Auth: jwt, Hidden: true, Tags: tags,
		Handler: func(ctx context.Context, req *rosterReq) (*identityRosterRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			loc, err := location(req.ProjectID, req.Environment, req.SecretPath)
			if err != nil {
				return nil, err
			}
			roster, err := h.svc.Roster(ctx, actor, loc, access.ActorIdentity, req.Limit, req.Offset, strings.TrimSpace(req.Search))
			if err != nil {
				return nil, err
			}
			convert := func(entries []models.RosterEntry) []identityRosterEntry {
				out := make([]identityRosterEntry, len(entries))
				for i, e := range entries {
					out[i] = identityRosterEntry{ID: e.ID, Name: e.Name, RosterGrants: rosterGrants(e)}
				}
				return out
			}
			return &identityRosterRes{With: convert(roster.WithAccess), Without: convert(roster.WithoutAccess), Total: roster.TotalCount}, nil
		},
	})
}

func (h *Handler) Register(r *route.Router) {
	h.registerUser(r)
	h.registerIdentity(r)
	h.registerAudit(r)
}
