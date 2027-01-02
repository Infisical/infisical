package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/membership/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type productUserReq struct {
	UserID uuid.UUID `path:"userId" doc:"The ID of the user"`
}

type productUserRoleReq struct {
	UserID uuid.UUID `path:"userId" doc:"The ID of the user"`
	Body   productRoleBody
}

type productGroupReq struct {
	GroupID uuid.UUID `path:"groupId" doc:"The ID of the group"`
}

type productGroupRoleReq struct {
	GroupID uuid.UUID `path:"groupId" doc:"The ID of the group"`
	Body    productRoleBody
}

type productIdentityReq struct {
	IdentityID uuid.UUID `path:"identityId" doc:"The ID of the identity"`
}

type productIdentityRoleReq struct {
	IdentityID uuid.UUID `path:"identityId" doc:"The ID of the identity"`
	Body       productRoleBody
}

type capabilitiesRes struct {
	IsProductAdmin   bool `json:"isProductAdmin"`
	IsResourceAdmin  bool `json:"isResourceAdmin"`
	CanViewSessions  bool `json:"canViewSessions"`
	CanViewAuditLogs bool `json:"canViewAuditLogs"`
}

type addUsersReq struct {
	Body struct {
		UserIDs []uuid.UUID `json:"userIds" validate:"max=100" doc:"User IDs to add"`
		Emails  []string    `json:"emails" validate:"max=100,dive,email" doc:"User emails to resolve and add"`
		Role    string      `json:"role" validate:"required" enum:"admin,member" doc:"The role to assign"`
	}
}

type addUsersRes struct {
	Memberships []memberResult `json:"memberships"`
	Skipped     []string       `json:"skipped" doc:"Users that were already members of the product"`
}

type identityMember struct {
	member
	Name              string     `json:"name"`
	IdentityProjectID *string    `json:"identityProjectId"`
	IdentityOrgID     *uuid.UUID `json:"identityOrgId"`
}

type identityMembersRes struct {
	Members []identityMember `json:"members"`
}

func validateAddUsers(_ context.Context, req *addUsersReq) error {
	var issues []errutil.Issue
	for _, e := range req.Body.Emails {
		if e != strings.ToLower(e) {
			issues = append(issues, errutil.Custom("Email must be lowercase", "emails"))
			break
		}
	}
	if err := validateProductRole(req.Body.Role); err != nil {
		issues = append(issues, errutil.InvalidEnum(productRoleNames(), req.Body.Role, "role"))
	}
	// Zod runs the object-level refine only once every field parsed.
	if len(issues) == 0 && len(req.Body.UserIDs)+len(req.Body.Emails) == 0 {
		issues = append(issues, errutil.Custom("Provide at least one userId or email."))
	}
	if len(issues) > 0 {
		return errutil.Issues(issues...)
	}
	return nil
}

// RegisterProduct mounts the product membership routes under /api/v1/pam/memberships.
func (h *Handler) RegisterProduct(r *route.Router) {
	route.Register(r, route.Route[route.Empty, capabilitiesRes]{
		Method: http.MethodGet, Path: "/capabilities",
		OperationID: "getPamAccessCapabilities", Description: "Get the current user's PAM management capabilities",
		Tags: tags, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, _ *route.Empty) (*capabilitiesRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			c, err := h.svc.Capabilities(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			return &capabilitiesRes{IsProductAdmin: c.IsProductAdmin, IsResourceAdmin: c.IsResourceAdmin,
				CanViewSessions: c.CanViewSessions, CanViewAuditLogs: c.CanViewAuditLogs}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, membersRes]{
		Method: http.MethodGet, Path: "/users",
		OperationID: "listPamProductMembers", Description: "List user members of the PAM product",
		Tags: tags, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, _ *route.Empty) (*membersRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			all, err := h.svc.ListProductMembers(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			return membersOfKind(all, models.KindUser, "member"), nil
		},
	})

	route.Register(r, route.Route[route.Empty, membersRes]{
		Method: http.MethodGet, Path: "/groups",
		OperationID: "listPamProductGroupMembers", Description: "List group members of the PAM product",
		Tags: tags, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, _ *route.Empty) (*membersRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			all, err := h.svc.ListProductMembers(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			return membersOfKind(all, models.KindGroup, "member"), nil
		},
	})

	route.Register(r, route.Route[addUsersReq, addUsersRes]{
		Method: http.MethodPost, Path: "/users",
		OperationID: "addPamProductUserMembers", Description: "Add users to the PAM product by userId or email",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: validateAddUsers,
		Handler: func(ctx context.Context, req *addUsersReq) (*addUsersRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.AddProductUsers(ctx, actor, projectID, req.Body.UserIDs, req.Body.Emails, req.Body.Role)
			if err != nil {
				return nil, err
			}
			res := &addUsersRes{Memberships: []memberResult{}, Skipped: result.Skipped}
			for i := range result.Memberships {
				res.Memberships = append(res.Memberships, *added(&result.Memberships[i]))
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[route.Empty, identityMembersRes]{
		Method: http.MethodGet, Path: "/identities",
		OperationID: "listPamProductIdentityMembers", Description: "List identity members of the PAM product",
		Tags: tags, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, _ *route.Empty) (*identityMembersRes, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			all, err := h.svc.ListProductIdentities(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			res := &identityMembersRes{Members: []identityMember{}}
			for _, m := range all {
				orgID := m.Identity.OrgID
				res.Members = append(res.Members, identityMember{member: toMember(m.Member, "member"), Name: m.Identity.Name,
					IdentityProjectID: m.Identity.ProjectID, IdentityOrgID: &orgID})
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[productUserRoleReq, memberResult]{
		Method: http.MethodPatch, Path: "/users/{userId}",
		OperationID: "updatePamProductUserMemberRole", Description: "Update a PAM product user member's role",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *productUserRoleReq) error { return validateProductRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *productUserRoleReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.UpdateProductMemberRole(ctx, actor, projectID, models.User(req.UserID), req.Body.Role)
			if err != nil {
				return nil, err
			}
			return updated(result), nil
		},
	})

	route.Register(r, route.Route[productUserReq, memberResult]{
		Method: http.MethodDelete, Path: "/users/{userId}",
		OperationID: "removePamProductUserMember", Description: "Remove a user from the PAM product",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *productUserReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.RemoveProductMember(ctx, actor, projectID, models.User(req.UserID))
			if err != nil {
				return nil, err
			}
			return removed(result), nil
		},
	})

	route.Register(r, route.Route[productGroupRoleReq, memberResult]{
		Method: http.MethodPost, Path: "/groups/{groupId}",
		OperationID: "addPamProductGroupMember", Description: "Add a group to the PAM product",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *productGroupRoleReq) error { return validateProductRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *productGroupRoleReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.AddProductMember(ctx, actor, projectID, models.Group(req.GroupID), req.Body.Role)
			if err != nil {
				return nil, err
			}
			return added(result), nil
		},
	})

	route.Register(r, route.Route[productGroupRoleReq, memberResult]{
		Method: http.MethodPatch, Path: "/groups/{groupId}",
		OperationID: "updatePamProductGroupMemberRole", Description: "Update a PAM product group member's role",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *productGroupRoleReq) error { return validateProductRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *productGroupRoleReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.UpdateProductMemberRole(ctx, actor, projectID, models.Group(req.GroupID), req.Body.Role)
			if err != nil {
				return nil, err
			}
			return updated(result), nil
		},
	})

	route.Register(r, route.Route[productGroupReq, memberResult]{
		Method: http.MethodDelete, Path: "/groups/{groupId}",
		OperationID: "removePamProductGroupMember", Description: "Remove a group from the PAM product",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *productGroupReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.RemoveProductMember(ctx, actor, projectID, models.Group(req.GroupID))
			if err != nil {
				return nil, err
			}
			return removed(result), nil
		},
	})

	route.Register(r, route.Route[productIdentityRoleReq, memberResult]{
		Method: http.MethodPost, Path: "/identities/{identityId}",
		OperationID: "addPamProductIdentityMember", Description: "Add an identity to the PAM product",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *productIdentityRoleReq) error { return validateProductRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *productIdentityRoleReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.AddProductMember(ctx, actor, projectID, models.Identity(req.IdentityID), req.Body.Role)
			if err != nil {
				return nil, err
			}
			return added(result), nil
		},
	})

	route.Register(r, route.Route[productIdentityRoleReq, memberResult]{
		Method: http.MethodPatch, Path: "/identities/{identityId}",
		OperationID: "updatePamProductIdentityMemberRole", Description: "Update a PAM product identity member's role",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *productIdentityRoleReq) error { return validateProductRole(req.Body.Role) },
		Handler: func(ctx context.Context, req *productIdentityRoleReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.UpdateProductMemberRole(ctx, actor, projectID, models.Identity(req.IdentityID), req.Body.Role)
			if err != nil {
				return nil, err
			}
			return updated(result), nil
		},
	})

	route.Register(r, route.Route[productIdentityReq, memberResult]{
		Method: http.MethodDelete, Path: "/identities/{identityId}",
		OperationID: "removePamProductIdentityMember", Description: "Remove an identity from the PAM product",
		Tags: tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *productIdentityReq) (*memberResult, error) {
			actor, projectID, err := h.actorAndProject(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.RemoveProductMember(ctx, actor, projectID, models.Identity(req.IdentityID))
			if err != nil {
				return nil, err
			}
			return removed(result), nil
		},
	})

}
