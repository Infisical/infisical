// Package handler exposes PAM folders under /api/v1/pam/folders. Every route runs in the org's PAM project.
// Spec: backend/src/ee/routes/v1/pam-routers/pam-folder-router.ts.
package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/folder/models"
	"github.com/infisical/api/internal/domain/pam/folder/service"
	permmodels "github.com/infisical/api/internal/domain/pam/permission/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Projects resolves the org's PAM project, creating it on first use.
type Projects interface {
	Resolve(ctx context.Context, orgID uuid.UUID) (string, error)
}

type Handler struct {
	svc      *service.Service
	projects Projects
}

func New(svc *service.Service, projects Projects) *Handler {
	return &Handler{svc: svc, projects: projects}
}

var tags = []string{"PAM Folders"}

type folder struct {
	ID          uuid.UUID `json:"id"`
	Name        string    `json:"name"`
	Description *string   `json:"description"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

func toFolder(f *models.Folder) folder {
	return folder{ID: f.ID, Name: f.Name, Description: f.Description, CreatedAt: f.CreatedAt, UpdatedAt: f.UpdatedAt}
}

type listedFolder struct {
	folder
	AccountCount int                  `json:"accountCount"`
	CallerAccess *models.CallerAccess `json:"callerAccess,omitempty" enum:"admin,member,none" doc:"The caller's own access to the folder. Returned only when an organization admin sets includeNonMemberFolders."`
}

func toListed(f models.Listed) listedFolder {
	return listedFolder{folder: toFolder(&f.Folder), AccountCount: f.AccountCount, CallerAccess: f.CallerAccess}
}

type folderRes struct {
	Folder folder `json:"folder"`
}

type folderIDReq struct {
	FolderID uuid.UUID `path:"folderId" doc:"The ID of the folder"`
}

// actorAndProject reads the actor and its org's PAM project, as the TS injectPamProjectId hook does.
func (h *Handler) actorAndProject(ctx context.Context) (*auth.Identity, string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, "", err
	}
	projectID, err := h.projects.Resolve(ctx, actor.OrgID)
	if err != nil {
		return nil, "", err
	}
	return actor, projectID, nil
}

type listReq struct {
	Search                  *string `query:"search" doc:"Filter folders by name"`
	OnlyAccessible          *string `query:"onlyAccessible" validate:"omitempty,oneof=true false" enum:"true,false" doc:"Count only accounts that can launch a session toward each folder's accountCount"`
	FilterByAction          *string `query:"filterByAction" doc:"Filter folders to only those where the caller has this specific permission action"`
	IncludeNonMemberFolders *string `query:"includeNonMemberFolders" validate:"omitempty,oneof=true false" enum:"true,false" doc:"For users holding the organization Admin role, also return the folders they hold no membership on, so they can join one as admin. Ignored for everyone else and when filterByAction is set."`
}

type listRes struct {
	Folders []listedFolder `json:"folders"`
}

type memberResult struct {
	MembershipID uuid.UUID `json:"membershipId"`
	FolderID     uuid.UUID `json:"folderId"`
	UserID       uuid.UUID `json:"userId"`
	Role         string    `json:"role"`
	CreatedAt    time.Time `json:"createdAt"`
}

type permissionRole struct {
	Role           string  `json:"role"`
	CustomRoleSlug *string `json:"customRoleSlug"`
}

type permissionMembership struct {
	ID              uuid.UUID        `json:"id"`
	ActorUserID     *uuid.UUID       `json:"actorUserId"`
	ActorIdentityID *uuid.UUID       `json:"actorIdentityId"`
	ActorGroupID    *uuid.UUID       `json:"actorGroupId"`
	Roles           []permissionRole `json:"roles"`
}

type permissionsRes struct {
	Data struct {
		Permissions [][]string             `json:"permissions"`
		Memberships []permissionMembership `json:"memberships"`
	} `json:"data"`
}

type createReq struct {
	Body struct {
		Name        string  `json:"name" doc:"Name for the folder"`
		Description *string `json:"description" doc:"Optional description"`
	}
}

type updateReq struct {
	FolderID uuid.UUID `path:"folderId" doc:"The ID of the folder"`
	Body     struct {
		Name        *string         `json:"name" doc:"New name"`
		Description json.RawMessage `json:"description" doc:"New description"`
	}
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/",
		OperationID: "listPamFolders", Description: "List all PAM folders in the project", Tags: tags, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *listReq) error {
			if req.FilterByAction == nil {
				return nil
			}
			if _, ok := permmodels.ParseAction(*req.FilterByAction); !ok {
				return errutil.Issues(errutil.InvalidEnum(permmodels.ActionNames(), *req.FilterByAction, "filterByAction"))
			}
			return nil
		},
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			in := service.ListInput{
				OnlyAccessible:          req.OnlyAccessible != nil && *req.OnlyAccessible == "true",
				IncludeNonMemberFolders: req.IncludeNonMemberFolders != nil && *req.IncludeNonMemberFolders == "true",
			}
			if req.Search != nil {
				in.Search = *req.Search
			}
			if req.FilterByAction != nil {
				action, _ := permmodels.ParseAction(*req.FilterByAction)
				in.FilterByAction = &action
			}
			folders, err := h.svc.List(ctx, actor, projectID, in)
			if err != nil {
				return nil, err
			}
			res := &listRes{Folders: make([]listedFolder, 0, len(folders))}
			for _, f := range folders {
				res.Folders = append(res.Folders, toListed(f))
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[folderIDReq, memberResult]{
		Method: http.MethodPost, Path: "/{folderId}/grant-admin-access",
		OperationID: "grantPamFolderAdminAccess", Tags: tags, RateLimit: route.WriteLimit,
		Description: "Make the calling organization admin an admin of a PAM folder, replacing any role they already hold on it. Only users holding the organization Admin role can call this, and every call is recorded in the audit log.",
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *folderIDReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			access, err := h.svc.GrantAdminAccess(ctx, actor, projectID, req.FolderID)
			if err != nil {
				return nil, err
			}
			return &memberResult{
				MembershipID: access.Member.ID, FolderID: access.Folder.ID, UserID: actor.ActorID,
				Role: string(permmodels.ResourceRoleAdmin), CreatedAt: access.Member.CreatedAt,
			}, nil
		},
	})

	route.Register(r, route.Route[folderIDReq, permissionsRes]{
		Method: http.MethodGet, Path: "/{folderId}/permissions",
		OperationID: "getPamFolderPermissions", Description: "Get the caller's effective resource permissions on this folder.", Tags: tags, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *folderIDReq) (*permissionsRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			p, err := h.svc.Permissions(ctx, actor, projectID, req.FolderID)
			if err != nil {
				return nil, err
			}
			res := &permissionsRes{}
			res.Data.Permissions = p.Rules
			res.Data.Memberships = make([]permissionMembership, 0, len(p.Memberships))
			for _, m := range p.Memberships {
				out := permissionMembership{ID: m.ID, ActorUserID: m.ActorUserID, ActorIdentityID: m.ActorIdentityID, ActorGroupID: m.ActorGroupID, Roles: []permissionRole{}}
				for _, role := range m.Roles {
					pr := permissionRole{Role: role.Slug}
					if role.CustomRoleSlug != "" {
						pr.CustomRoleSlug = &role.CustomRoleSlug
					}
					out.Roles = append(out.Roles, pr)
				}
				res.Data.Memberships = append(res.Data.Memberships, out)
			}
			return res, nil
		},
	})

	type getRes struct {
		Folder listedFolder `json:"folder"`
	}
	route.Register(r, route.Route[folderIDReq, getRes]{
		Method: http.MethodGet, Path: "/{folderId}",
		OperationID: "getPamFolderById", Description: "Get a PAM folder by ID", Tags: tags, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *folderIDReq) (*getRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			f, err := h.svc.Get(ctx, actor, projectID, req.FolderID)
			if err != nil {
				return nil, err
			}
			return &getRes{Folder: toListed(*f)}, nil
		},
	})

	route.Register(r, route.Route[createReq, folderRes]{
		Method: http.MethodPost, Path: "/",
		OperationID: "createPamFolder", Description: "Create a new PAM folder", Tags: tags, RateLimit: route.WriteLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *createReq) error {
			name, err := models.ValidateName(req.Body.Name, "name")
			if err != nil {
				return err
			}
			req.Body.Name = name
			if req.Body.Description != nil {
				description, err := models.ValidateDescription(*req.Body.Description, "description")
				if err != nil {
					return err
				}
				req.Body.Description = &description
			}
			return nil
		},
		Handler: func(ctx context.Context, req *createReq) (*folderRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			f, err := h.svc.Create(ctx, actor, projectID, service.CreateInput{Name: req.Body.Name, Description: req.Body.Description})
			if err != nil {
				return nil, err
			}
			return &folderRes{Folder: toFolder(f)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, folderRes]{
		Method: http.MethodPatch, Path: "/{folderId}",
		OperationID: "updatePamFolder", Description: "Update a PAM folder", Tags: tags, RateLimit: route.WriteLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *updateReq) error {
			if req.Body.Name != nil {
				name, err := models.ValidateName(*req.Body.Name, "name")
				if err != nil {
					return err
				}
				req.Body.Name = &name
			}
			_, err := parseDescription(req.Body.Description)
			return err
		},
		Handler: func(ctx context.Context, req *updateReq) (*folderRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			in := service.UpdateInput{Name: req.Body.Name}
			if in.DescriptionSet = len(req.Body.Description) > 0; in.DescriptionSet {
				if in.Description, err = parseDescription(req.Body.Description); err != nil {
					return nil, err
				}
			}
			f, err := h.svc.Update(ctx, actor, projectID, req.FolderID, in)
			if err != nil {
				return nil, err
			}
			return &folderRes{Folder: toFolder(f)}, nil
		},
	})

	route.Register(r, route.Route[folderIDReq, folderRes]{
		Method: http.MethodDelete, Path: "/{folderId}",
		OperationID: "deletePamFolder", Description: "Delete a PAM folder", Tags: tags, RateLimit: route.WriteLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *folderIDReq) (*folderRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			f, err := h.svc.Delete(ctx, actor, projectID, req.FolderID)
			if err != nil {
				return nil, err
			}
			return &folderRes{Folder: toFolder(f)}, nil
		},
	})
}

// parseDescription reads an update's description: absent or null is nil, a string is trimmed and capped.
func parseDescription(raw json.RawMessage) (*string, error) {
	if len(raw) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil, nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return nil, errutil.Issues(errutil.InvalidType("string", "other", "description"))
	}
	description, err := models.ValidateDescription(s, "description")
	if err != nil {
		return nil, err
	}
	return &description, nil
}
