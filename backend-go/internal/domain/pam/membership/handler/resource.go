package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/membership/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type folderReq struct {
	FolderID uuid.UUID `path:"folderId" doc:"The ID of the folder"`
}

type folderUserReq struct {
	FolderID uuid.UUID `path:"folderId" doc:"The ID of the folder"`
	UserID   uuid.UUID `path:"userId" doc:"The ID of the user"`
}

type folderUserAddReq struct {
	FolderID uuid.UUID `path:"folderId" doc:"The ID of the folder"`
	UserID   uuid.UUID `path:"userId" doc:"The ID of the user"`
	Body     resourceAddBody
}

type folderUserRoleReq struct {
	FolderID uuid.UUID `path:"folderId" doc:"The ID of the folder"`
	UserID   uuid.UUID `path:"userId" doc:"The ID of the user"`
	Body     resourceRoleBody
}

type folderGroupReq struct {
	FolderID uuid.UUID `path:"folderId" doc:"The ID of the folder"`
	GroupID  uuid.UUID `path:"groupId" doc:"The ID of the group"`
}

type folderGroupAddReq struct {
	FolderID uuid.UUID `path:"folderId" doc:"The ID of the folder"`
	GroupID  uuid.UUID `path:"groupId" doc:"The ID of the group"`
	Body     resourceAddBody
}

type folderGroupRoleReq struct {
	FolderID uuid.UUID `path:"folderId" doc:"The ID of the folder"`
	GroupID  uuid.UUID `path:"groupId" doc:"The ID of the group"`
	Body     resourceRoleBody
}

type folderIdentityReq struct {
	FolderID   uuid.UUID `path:"folderId" doc:"The ID of the folder"`
	IdentityID uuid.UUID `path:"identityId" doc:"The ID of the identity"`
}

type folderIdentityAddReq struct {
	FolderID   uuid.UUID `path:"folderId" doc:"The ID of the folder"`
	IdentityID uuid.UUID `path:"identityId" doc:"The ID of the identity"`
	Body       resourceAddBody
}

type folderIdentityRoleReq struct {
	FolderID   uuid.UUID `path:"folderId" doc:"The ID of the folder"`
	IdentityID uuid.UUID `path:"identityId" doc:"The ID of the identity"`
	Body       resourceRoleBody
}

type accountReq struct {
	AccountID uuid.UUID `path:"accountId" doc:"The ID of the account"`
}

type accountUserReq struct {
	AccountID uuid.UUID `path:"accountId" doc:"The ID of the account"`
	UserID    uuid.UUID `path:"userId" doc:"The ID of the user"`
}

type accountUserAddReq struct {
	AccountID uuid.UUID `path:"accountId" doc:"The ID of the account"`
	UserID    uuid.UUID `path:"userId" doc:"The ID of the user"`
	Body      resourceAddBody
}

type accountUserRoleReq struct {
	AccountID uuid.UUID `path:"accountId" doc:"The ID of the account"`
	UserID    uuid.UUID `path:"userId" doc:"The ID of the user"`
	Body      resourceRoleBody
}

type accountGroupReq struct {
	AccountID uuid.UUID `path:"accountId" doc:"The ID of the account"`
	GroupID   uuid.UUID `path:"groupId" doc:"The ID of the group"`
}

type accountGroupAddReq struct {
	AccountID uuid.UUID `path:"accountId" doc:"The ID of the account"`
	GroupID   uuid.UUID `path:"groupId" doc:"The ID of the group"`
	Body      resourceAddBody
}

type accountGroupRoleReq struct {
	AccountID uuid.UUID `path:"accountId" doc:"The ID of the account"`
	GroupID   uuid.UUID `path:"groupId" doc:"The ID of the group"`
	Body      resourceRoleBody
}

type accountIdentityReq struct {
	AccountID  uuid.UUID `path:"accountId" doc:"The ID of the account"`
	IdentityID uuid.UUID `path:"identityId" doc:"The ID of the identity"`
}

type accountIdentityAddReq struct {
	AccountID  uuid.UUID `path:"accountId" doc:"The ID of the account"`
	IdentityID uuid.UUID `path:"identityId" doc:"The ID of the identity"`
	Body       resourceAddBody
}

type accountIdentityRoleReq struct {
	AccountID  uuid.UUID `path:"accountId" doc:"The ID of the account"`
	IdentityID uuid.UUID `path:"identityId" doc:"The ID of the identity"`
	Body       resourceRoleBody
}

// RegisterFolderMembers mounts the folder member routes under /api/v1/pam/folders.
func (h *Handler) RegisterFolderMembers(rt *route.Router) {

	route.Register(rt, route.Route[folderReq, membersRes]{
		Method: http.MethodGet, Path: "/{folderId}/users",
		OperationID: "listPamFolderMembers", Description: "List user members of a folder",
		Tags: tags, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *folderReq) (*membersRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			all, err := h.svc.ListFolderMembers(ctx, actor, projectID, req.FolderID)
			if err != nil {
				return nil, err
			}
			return membersOfKind(all, models.KindUser, "connector"), nil
		},
	})

	route.Register(rt, route.Route[folderUserAddReq, memberResult]{
		Method: http.MethodPost, Path: "/{folderId}/users/{userId}",
		OperationID: "addPamFolderUserMember", Description: "Add a user to a folder",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *folderUserAddReq) error { return validateResourceRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *folderUserAddReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.AddFolderMember(ctx, actor, projectID, req.FolderID, models.User(req.UserID), req.Body.Role, req.Body.Expiry)
			if err != nil {
				return nil, err
			}
			return added(result).inFolder(req.FolderID), nil
		},
	})

	route.Register(rt, route.Route[folderUserRoleReq, memberResult]{
		Method: http.MethodPatch, Path: "/{folderId}/users/{userId}",
		OperationID: "updatePamFolderUserMemberRole", Description: "Update a user member's role in a folder",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *folderUserRoleReq) error { return validateResourceRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *folderUserRoleReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.UpdateFolderMemberRole(ctx, actor, projectID, req.FolderID, models.User(req.UserID), req.Body.Role)
			if err != nil {
				return nil, err
			}
			return updated(result).inFolder(req.FolderID), nil
		},
	})

	route.Register(rt, route.Route[folderUserReq, memberResult]{
		Method: http.MethodDelete, Path: "/{folderId}/users/{userId}",
		OperationID: "removePamFolderUserMember", Description: "Remove a user from a folder",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *folderUserReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.RemoveFolderMember(ctx, actor, projectID, req.FolderID, models.User(req.UserID))
			if err != nil {
				return nil, err
			}
			return removed(result).inFolder(req.FolderID), nil
		},
	})

	route.Register(rt, route.Route[folderReq, membersRes]{
		Method: http.MethodGet, Path: "/{folderId}/groups",
		OperationID: "listPamFolderGroupMembers", Description: "List group members of a folder",
		Tags: tags, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *folderReq) (*membersRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			all, err := h.svc.ListFolderMembers(ctx, actor, projectID, req.FolderID)
			if err != nil {
				return nil, err
			}
			return membersOfKind(all, models.KindGroup, "connector"), nil
		},
	})

	route.Register(rt, route.Route[folderGroupAddReq, memberResult]{
		Method: http.MethodPost, Path: "/{folderId}/groups/{groupId}",
		OperationID: "addPamFolderGroupMember", Description: "Add a group to a folder",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *folderGroupAddReq) error { return validateResourceRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *folderGroupAddReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.AddFolderMember(ctx, actor, projectID, req.FolderID, models.Group(req.GroupID), req.Body.Role, req.Body.Expiry)
			if err != nil {
				return nil, err
			}
			return added(result).inFolder(req.FolderID), nil
		},
	})

	route.Register(rt, route.Route[folderGroupRoleReq, memberResult]{
		Method: http.MethodPatch, Path: "/{folderId}/groups/{groupId}",
		OperationID: "updatePamFolderGroupMemberRole", Description: "Update a group member's role in a folder",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *folderGroupRoleReq) error { return validateResourceRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *folderGroupRoleReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.UpdateFolderMemberRole(ctx, actor, projectID, req.FolderID, models.Group(req.GroupID), req.Body.Role)
			if err != nil {
				return nil, err
			}
			return updated(result).inFolder(req.FolderID), nil
		},
	})

	route.Register(rt, route.Route[folderGroupReq, memberResult]{
		Method: http.MethodDelete, Path: "/{folderId}/groups/{groupId}",
		OperationID: "removePamFolderGroupMember", Description: "Remove a group from a folder",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *folderGroupReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.RemoveFolderMember(ctx, actor, projectID, req.FolderID, models.Group(req.GroupID))
			if err != nil {
				return nil, err
			}
			return removed(result).inFolder(req.FolderID), nil
		},
	})

	route.Register(rt, route.Route[folderReq, membersRes]{
		Method: http.MethodGet, Path: "/{folderId}/identities",
		OperationID: "listPamFolderIdentityMembers", Description: "List identity members of a folder",
		Tags: tags, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *folderReq) (*membersRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			all, err := h.svc.ListFolderMembers(ctx, actor, projectID, req.FolderID)
			if err != nil {
				return nil, err
			}
			return membersOfKind(all, models.KindIdentity, "connector"), nil
		},
	})

	route.Register(rt, route.Route[folderIdentityAddReq, memberResult]{
		Method: http.MethodPost, Path: "/{folderId}/identities/{identityId}",
		OperationID: "addPamFolderIdentityMember", Description: "Add an identity to a folder",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *folderIdentityAddReq) error { return validateResourceRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *folderIdentityAddReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.AddFolderMember(ctx, actor, projectID, req.FolderID, models.Identity(req.IdentityID), req.Body.Role, req.Body.Expiry)
			if err != nil {
				return nil, err
			}
			return added(result).inFolder(req.FolderID), nil
		},
	})

	route.Register(rt, route.Route[folderIdentityRoleReq, memberResult]{
		Method: http.MethodPatch, Path: "/{folderId}/identities/{identityId}",
		OperationID: "updatePamFolderIdentityMemberRole", Description: "Update an identity member's role in a folder",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *folderIdentityRoleReq) error { return validateResourceRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *folderIdentityRoleReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.UpdateFolderMemberRole(ctx, actor, projectID, req.FolderID, models.Identity(req.IdentityID), req.Body.Role)
			if err != nil {
				return nil, err
			}
			return updated(result).inFolder(req.FolderID), nil
		},
	})

	route.Register(rt, route.Route[folderIdentityReq, memberResult]{
		Method: http.MethodDelete, Path: "/{folderId}/identities/{identityId}",
		OperationID: "removePamFolderIdentityMember", Description: "Remove an identity from a folder",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *folderIdentityReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.RemoveFolderMember(ctx, actor, projectID, req.FolderID, models.Identity(req.IdentityID))
			if err != nil {
				return nil, err
			}
			return removed(result).inFolder(req.FolderID), nil
		},
	})

}

// RegisterAccountMembers mounts the account member routes under /api/v1/pam/accounts.
func (h *Handler) RegisterAccountMembers(rt *route.Router) {

	route.Register(rt, route.Route[accountReq, membersRes]{
		Method: http.MethodGet, Path: "/{accountId}/users",
		OperationID: "listPamAccountMembers", Description: "List user members of an account",
		Tags: tags, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *accountReq) (*membersRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			all, err := h.svc.ListAccountMembers(ctx, actor, projectID, req.AccountID)
			if err != nil {
				return nil, err
			}
			return membersOfKind(all, models.KindUser, "connector"), nil
		},
	})

	route.Register(rt, route.Route[accountUserAddReq, memberResult]{
		Method: http.MethodPost, Path: "/{accountId}/users/{userId}",
		OperationID: "addPamAccountUserMember", Description: "Add a user to an account",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *accountUserAddReq) error { return validateResourceRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *accountUserAddReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.AddAccountMember(ctx, actor, projectID, req.AccountID, models.User(req.UserID), req.Body.Role, req.Body.Expiry)
			if err != nil {
				return nil, err
			}
			return added(result).inAccount(req.AccountID), nil
		},
	})

	route.Register(rt, route.Route[accountUserRoleReq, memberResult]{
		Method: http.MethodPatch, Path: "/{accountId}/users/{userId}",
		OperationID: "updatePamAccountUserMemberRole", Description: "Update a user member's role in an account",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *accountUserRoleReq) error { return validateResourceRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *accountUserRoleReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.UpdateAccountMemberRole(ctx, actor, projectID, req.AccountID, models.User(req.UserID), req.Body.Role)
			if err != nil {
				return nil, err
			}
			return updated(result).inAccount(req.AccountID), nil
		},
	})

	route.Register(rt, route.Route[accountUserReq, memberResult]{
		Method: http.MethodDelete, Path: "/{accountId}/users/{userId}",
		OperationID: "removePamAccountUserMember", Description: "Remove a user from an account",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *accountUserReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.RemoveAccountMember(ctx, actor, projectID, req.AccountID, models.User(req.UserID))
			if err != nil {
				return nil, err
			}
			return removed(result).inAccount(req.AccountID), nil
		},
	})

	route.Register(rt, route.Route[accountReq, membersRes]{
		Method: http.MethodGet, Path: "/{accountId}/groups",
		OperationID: "listPamAccountGroupMembers", Description: "List group members of an account",
		Tags: tags, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *accountReq) (*membersRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			all, err := h.svc.ListAccountMembers(ctx, actor, projectID, req.AccountID)
			if err != nil {
				return nil, err
			}
			return membersOfKind(all, models.KindGroup, "connector"), nil
		},
	})

	route.Register(rt, route.Route[accountGroupAddReq, memberResult]{
		Method: http.MethodPost, Path: "/{accountId}/groups/{groupId}",
		OperationID: "addPamAccountGroupMember", Description: "Add a group to an account",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *accountGroupAddReq) error { return validateResourceRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *accountGroupAddReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.AddAccountMember(ctx, actor, projectID, req.AccountID, models.Group(req.GroupID), req.Body.Role, req.Body.Expiry)
			if err != nil {
				return nil, err
			}
			return added(result).inAccount(req.AccountID), nil
		},
	})

	route.Register(rt, route.Route[accountGroupRoleReq, memberResult]{
		Method: http.MethodPatch, Path: "/{accountId}/groups/{groupId}",
		OperationID: "updatePamAccountGroupMemberRole", Description: "Update a group member's role in an account",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *accountGroupRoleReq) error { return validateResourceRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *accountGroupRoleReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.UpdateAccountMemberRole(ctx, actor, projectID, req.AccountID, models.Group(req.GroupID), req.Body.Role)
			if err != nil {
				return nil, err
			}
			return updated(result).inAccount(req.AccountID), nil
		},
	})

	route.Register(rt, route.Route[accountGroupReq, memberResult]{
		Method: http.MethodDelete, Path: "/{accountId}/groups/{groupId}",
		OperationID: "removePamAccountGroupMember", Description: "Remove a group from an account",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *accountGroupReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.RemoveAccountMember(ctx, actor, projectID, req.AccountID, models.Group(req.GroupID))
			if err != nil {
				return nil, err
			}
			return removed(result).inAccount(req.AccountID), nil
		},
	})

	route.Register(rt, route.Route[accountReq, membersRes]{
		Method: http.MethodGet, Path: "/{accountId}/identities",
		OperationID: "listPamAccountIdentityMembers", Description: "List identity members of an account",
		Tags: tags, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *accountReq) (*membersRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			all, err := h.svc.ListAccountMembers(ctx, actor, projectID, req.AccountID)
			if err != nil {
				return nil, err
			}
			return membersOfKind(all, models.KindIdentity, "connector"), nil
		},
	})

	route.Register(rt, route.Route[accountIdentityAddReq, memberResult]{
		Method: http.MethodPost, Path: "/{accountId}/identities/{identityId}",
		OperationID: "addPamAccountIdentityMember", Description: "Add an identity to an account",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *accountIdentityAddReq) error { return validateResourceRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *accountIdentityAddReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.AddAccountMember(ctx, actor, projectID, req.AccountID, models.Identity(req.IdentityID), req.Body.Role, req.Body.Expiry)
			if err != nil {
				return nil, err
			}
			return added(result).inAccount(req.AccountID), nil
		},
	})

	route.Register(rt, route.Route[accountIdentityRoleReq, memberResult]{
		Method: http.MethodPatch, Path: "/{accountId}/identities/{identityId}",
		OperationID: "updatePamAccountIdentityMemberRole", Description: "Update an identity member's role in an account",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *accountIdentityRoleReq) error { return validateResourceRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *accountIdentityRoleReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.UpdateAccountMemberRole(ctx, actor, projectID, req.AccountID, models.Identity(req.IdentityID), req.Body.Role)
			if err != nil {
				return nil, err
			}
			return updated(result).inAccount(req.AccountID), nil
		},
	})

	route.Register(rt, route.Route[accountIdentityReq, memberResult]{
		Method: http.MethodDelete, Path: "/{accountId}/identities/{identityId}",
		OperationID: "removePamAccountIdentityMember", Description: "Remove an identity from an account",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *accountIdentityReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.RemoveAccountMember(ctx, actor, projectID, req.AccountID, models.Identity(req.IdentityID))
			if err != nil {
				return nil, err
			}
			return removed(result).inAccount(req.AccountID), nil
		},
	})

}
