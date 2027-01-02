// Package handler exposes a user's own account over HTTP.
// Spec: backend/src/domains/platform/user-accounts/ce/router/user-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/domain/platform/useraccount/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// The key material the TS backend has issued since SRP v2; older versions no longer exist.
const encryptionVersion = 2

type Handler struct {
	svc *service.Service
}

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

// userFields is the users row as the API shows it (UsersSchema without hashedPassword).
type userFields struct {
	ID                                string              `json:"id"`
	Email                             *string             `json:"email"`
	AuthMethods                       []models.AuthMethod `json:"authMethods"`
	SuperAdmin                        *bool               `json:"superAdmin"`
	FirstName                         *string             `json:"firstName"`
	LastName                          *string             `json:"lastName"`
	IsAccepted                        *bool               `json:"isAccepted"`
	IsMfaEnabled                      *bool               `json:"isMfaEnabled"`
	Devices                           json.RawMessage     `json:"devices"`
	CreatedAt                         time.Time           `json:"createdAt"`
	UpdatedAt                         time.Time           `json:"updatedAt"`
	IsGhost                           bool                `json:"isGhost"`
	Username                          string              `json:"username"`
	IsEmailVerified                   *bool               `json:"isEmailVerified"`
	ConsecutiveFailedMfaAttempts      *int                `json:"consecutiveFailedMfaAttempts"`
	IsLocked                          *bool               `json:"isLocked"`
	TemporaryLockDateEnd              *time.Time          `json:"temporaryLockDateEnd"`
	ConsecutiveFailedPasswordAttempts *int                `json:"consecutiveFailedPasswordAttempts"`
	SelectedMfaMethod                 *string             `json:"selectedMfaMethod"`
	IsGoogleVerified                  *bool               `json:"isGoogleVerified"`
	IsGitHubVerified                  *bool               `json:"isGitHubVerified"`
	IsGitLabVerified                  *bool               `json:"isGitLabVerified"`
}

func toUserFields(u *models.Record) userFields {
	devices := u.Devices
	if len(devices) == 0 {
		devices = json.RawMessage("null")
	}
	return userFields{
		ID: u.ID, Email: u.Email, AuthMethods: u.AuthMethods, SuperAdmin: u.SuperAdmin, FirstName: u.FirstName,
		LastName: u.LastName, IsAccepted: u.IsAccepted, IsMfaEnabled: u.IsMfaEnabled, Devices: devices,
		CreatedAt: u.CreatedAt, UpdatedAt: u.UpdatedAt, IsGhost: u.IsGhost, Username: u.Username,
		IsEmailVerified: u.IsEmailVerified, ConsecutiveFailedMfaAttempts: u.ConsecutiveFailedMfaAttempts,
		IsLocked: u.IsLocked, TemporaryLockDateEnd: u.TemporaryLockDateEnd,
		ConsecutiveFailedPasswordAttempts: u.ConsecutiveFailedPasswordAttempts, SelectedMfaMethod: u.SelectedMfaMethod,
		IsGoogleVerified: u.IsGoogleVerified, IsGitHubVerified: u.IsGitHubVerified, IsGitLabVerified: u.IsGitLabVerified,
	}
}

// SanitizedUser is the wire shape of SanitizedUserSchema.
type SanitizedUser struct {
	Username        string              `json:"username"`
	Email           *string             `json:"email"`
	IsEmailVerified *bool               `json:"isEmailVerified"`
	FirstName       *string             `json:"firstName"`
	LastName        *string             `json:"lastName"`
	AuthMethods     []models.AuthMethod `json:"authMethods"`
	ID              string              `json:"id"`
}

func ToSanitizedUser(user *models.User) SanitizedUser {
	u := user.Record()
	return SanitizedUser{
		Username: u.Username, Email: u.Email, IsEmailVerified: u.IsEmailVerified, FirstName: u.FirstName,
		LastName: u.LastName, AuthMethods: u.AuthMethods, ID: u.ID,
	}
}

type (
	currentUserV1 struct {
		userFields
		LastSeenAnnouncementID *string `json:"lastSeenAnnouncementId"`
		EncryptionVersion      int     `json:"encryptionVersion"`
	}
	currentUserV1Res struct {
		User currentUserV1 `json:"user"`
	}

	currentUser struct {
		userFields
		// Deprecated: no longer used and always null. Use selectedMfaMethod instead.
		MfaMethods          []string `json:"mfaMethods"`
		EncryptedPrivateKey *string  `json:"encryptedPrivateKey"`
		IV                  *string  `json:"iv"`
		Tag                 *string  `json:"tag"`
		Salt                *string  `json:"salt"`
		ProtectedKey        *string  `json:"protectedKey"`
		ProtectedKeyIV      *string  `json:"protectedKeyIV"`
		ProtectedKeyTag     *string  `json:"protectedKeyTag"`
	}
	currentUserRes struct {
		User currentUser `json:"user"`
	}

	renameReq struct {
		Body struct {
			FirstName *string `json:"firstName" validate:"required"`
			LastName  *string `json:"lastName" validate:"required"`
		}
	}
	authMethodsReq struct {
		Body struct {
			AuthMethods []string `json:"authMethods" validate:"required,min=1,dive,oneof=email google github gitlab okta-saml azure-saml jumpcloud-saml google-saml keycloak-saml auth0-saml ldap oidc"`
		}
	}
	sanitizedUserRes struct {
		User SanitizedUser `json:"user"`
	}
)

// RegisterV1 mounts the account's v1 routes; the caller supplies the /api/v1/user prefix.
func (h *Handler) RegisterV1(r *route.Router) {
	h.registerV1Accounts(r)
	route.Register(r, route.Route[route.Empty, currentUserV1Res]{
		Method: http.MethodGet, Path: "/",
		OperationID: "getCurrentUserV1", Hidden: true, RateLimit: route.ReadLimit, Auth: route.AuthNoOrg(auth.AuthModeJWT),
		Handler: func(ctx context.Context, _ *route.Empty) (*currentUserV1Res, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			profile, err := h.svc.GetProfile(ctx, actor.ActorID.String())
			if err != nil {
				return nil, err
			}
			return &currentUserV1Res{User: currentUserV1{
				userFields:             toUserFields(&profile.User),
				LastSeenAnnouncementID: profile.User.LastSeenAnnouncementID,
				EncryptionVersion:      encryptionVersion,
			}}, nil
		},
	})
}

type (
	duplicateAccount struct {
		userFields
		IsMyAccount   bool          `json:"isMyAccount"`
		Organizations []orgNameSlug `json:"organizations"`
	}
	orgNameSlug struct {
		Name string `json:"name"`
		Slug string `json:"slug"`
	}
	duplicateAccountsRes struct {
		Users []duplicateAccount `json:"users"`
	}
	projectFavoritesReq struct {
		OrgID string `query:"orgId" validate:"required"`
	}
	projectFavoritesRes struct {
		ProjectFavorites []string `json:"projectFavorites"`
	}
	setProjectFavoritesReq struct {
		Body struct {
			OrgID            *string   `json:"orgId" validate:"required"`
			ProjectFavorites *[]string `json:"projectFavorites" validate:"required"`
		}
	}
	projectIDList []string
	userGroupsReq struct {
		Username string `path:"username"`
	}
	userGroup struct {
		ID    string `json:"id"`
		Name  string `json:"name"`
		Slug  string `json:"slug"`
		OrgID string `json:"orgId"`
	}
	userGroupList []userGroup
)

func (h *Handler) registerV1Accounts(r *route.Router) {
	route.Register(r, route.Route[route.Empty, duplicateAccountsRes]{
		Method: http.MethodGet, Path: "/duplicate-accounts",
		OperationID: "getDuplicateUserAccounts", RateLimit: route.ReadLimit, Auth: route.AuthNoOrg(auth.AuthModeJWT),
		Handler: func(ctx context.Context, _ *route.Empty) (*duplicateAccountsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			res := &duplicateAccountsRes{Users: []duplicateAccount{}}
			if actor.AuthMode != auth.AuthModeJWT || actor.Email == "" {
				return res, nil
			}
			accounts, err := h.svc.ListAccountsWithEmail(ctx, actor.ActorID.String(), actor.Email)
			if err != nil {
				return nil, err
			}
			for _, account := range accounts {
				rec := account.User.Record()
				orgs := make([]orgNameSlug, 0, len(account.Organizations))
				for _, org := range account.Organizations {
					orgs = append(orgs, orgNameSlug{Name: org.Name, Slug: org.Slug})
				}
				res.Users = append(res.Users, duplicateAccount{userFields: toUserFields(&rec), IsMyAccount: account.IsMyAccount, Organizations: orgs})
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[projectFavoritesReq, projectFavoritesRes]{
		Method: http.MethodGet, Path: "/me/project-favorites",
		OperationID: "getUserProjectFavorites", RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *projectFavoritesReq) (*projectFavoritesRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			favorites, err := h.svc.GetProjectFavorites(ctx, strings.TrimSpace(req.OrgID), actor.ActorID.String())
			if err != nil {
				return nil, err
			}
			return &projectFavoritesRes{ProjectFavorites: favorites}, nil
		},
	})

	route.Register(r, route.Route[setProjectFavoritesReq, projectIDList]{
		Method: http.MethodPut, Path: "/me/project-favorites",
		OperationID: "updateUserProjectFavorites", RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *setProjectFavoritesReq) (*projectIDList, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			favorites, err := h.svc.SetProjectFavorites(ctx, strings.TrimSpace(*req.Body.OrgID), actor.ActorID.String(), *req.Body.ProjectFavorites)
			if err != nil {
				return nil, err
			}
			list := projectIDList(favorites)
			return &list, nil
		},
	})

	route.Register(r, route.Route[userGroupsReq, userGroupList]{
		Method: http.MethodGet, Path: "/me/{username}/groups",
		OperationID: "listUserGroups", RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *userGroupsReq) (*userGroupList, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			groups, err := h.svc.ListUserGroups(ctx, actor, strings.TrimSpace(req.Username))
			if err != nil {
				return nil, err
			}
			list := make(userGroupList, 0, len(groups))
			for _, g := range groups {
				list = append(list, userGroup{ID: g.ID, Name: g.Name, Slug: g.Slug, OrgID: g.OrgID})
			}
			return &list, nil
		},
	})
}

// RegisterV2 mounts the account's v2 routes; the caller supplies the /api/v2/users prefix.
func (h *Handler) RegisterV2(r *route.Router) {
	h.registerV2AccountDeletion(r)
	route.Register(r, route.Route[route.Empty, currentUserRes]{
		Method: http.MethodGet, Path: "/me",
		OperationID: "getCurrentUser", Description: "Retrieve the current user on the request",
		Hidden: true, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey),
		Handler: func(ctx context.Context, _ *route.Empty) (*currentUserRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			profile, err := h.svc.GetProfile(ctx, actor.ActorID.String())
			if err != nil {
				return nil, err
			}
			keys := profile.Keys
			return &currentUserRes{User: currentUser{
				userFields:          toUserFields(&profile.User),
				EncryptedPrivateKey: keys.EncryptedPrivateKey, IV: keys.IV, Tag: keys.Tag, Salt: keys.Salt,
				ProtectedKey: keys.ProtectedKey, ProtectedKeyIV: keys.ProtectedKeyIV, ProtectedKeyTag: keys.ProtectedKeyTag,
			}}, nil
		},
	})

	route.Register(r, route.Route[renameReq, sanitizedUserRes]{
		Method: http.MethodPatch, Path: "/me/name",
		OperationID: "updateUserName", Hidden: true, RateLimit: route.WriteLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey),
		Handler: func(ctx context.Context, req *renameReq) (*sanitizedUserRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			user, err := h.svc.Rename(ctx, actor.ActorID.String(),
				strings.TrimSpace(*req.Body.FirstName), strings.TrimSpace(*req.Body.LastName))
			if err != nil {
				return nil, err
			}
			return &sanitizedUserRes{User: ToSanitizedUser(user)}, nil
		},
	})

	route.Register(r, route.Route[authMethodsReq, sanitizedUserRes]{
		Method: http.MethodPut, Path: "/me/auth-methods",
		OperationID: "updateUserAuthMethods", Hidden: true, RateLimit: route.WriteLimit,
		Auth: route.AuthNoOrg(auth.AuthModeJWT, auth.AuthModeAPIKey),
		Handler: func(ctx context.Context, req *authMethodsReq) (*sanitizedUserRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			methods := make([]models.AuthMethod, len(req.Body.AuthMethods))
			for i, method := range req.Body.AuthMethods {
				methods[i] = models.AuthMethod(method)
			}
			user, err := h.svc.ChangeAuthMethods(ctx, actor.ActorID.String(), methods)
			if err != nil {
				return nil, err
			}
			return &sanitizedUserRes{User: ToSanitizedUser(user)}, nil
		},
	})
}

type wishReq struct {
	Body struct {
		Text string `json:"text" validate:"required,min=1"`
	}
}

// RegisterEngagement mounts /api/v1/user-engagement.
func (h *Handler) RegisterEngagement(r *route.Router) {
	route.Register(r, route.Route[wishReq, route.Empty]{
		Method: http.MethodPost, Path: "/me/wish",
		OperationID: "createUserWish", RateLimit: ratelimit.UserEngagementLimit,
		Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *wishReq) (*route.Empty, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.svc.FileWish(ctx, actor.ActorID.String(), actor.OrgID.String(), req.Body.Text); err != nil {
				return nil, err
			}
			return &route.Empty{}, nil
		},
	})
}

type deletionOrg struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type deletionEligibilityRes struct {
	DeletionEligibility struct {
		CanDelete               bool          `json:"canDelete"`
		IsOnlyServerAdmin       bool          `json:"isOnlyServerAdmin"`
		LastMemberOrganizations []deletionOrg `json:"lastMemberOrganizations"`
		LastAdminOrganizations  []deletionOrg `json:"lastAdminOrganizations"`
	} `json:"deletionEligibility"`
}

func toDeletionOrgs(orgs []models.DeletionOrg) []deletionOrg {
	out := make([]deletionOrg, 0, len(orgs))
	for _, org := range orgs {
		out = append(out, deletionOrg{ID: org.ID, Name: org.Name})
	}
	return out
}

func (h *Handler) registerV2AccountDeletion(r *route.Router) {
	route.Register(r, route.Route[route.Empty, deletionEligibilityRes]{
		Method: http.MethodGet, Path: "/me/deletion-eligibility",
		OperationID: "getMyDeletionEligibility", RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, _ *route.Empty) (*deletionEligibilityRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			eligibility, err := h.svc.GetDeletionEligibility(ctx, actor.ActorID.String())
			if err != nil {
				return nil, err
			}
			var res deletionEligibilityRes
			res.DeletionEligibility.CanDelete = eligibility.CanDelete()
			res.DeletionEligibility.IsOnlyServerAdmin = eligibility.IsOnlyServerAdmin()
			res.DeletionEligibility.LastMemberOrganizations = toDeletionOrgs(eligibility.LastMemberOrgs())
			res.DeletionEligibility.LastAdminOrganizations = toDeletionOrgs(eligibility.LastAdminOrgs())
			return &res, nil
		},
	})
}
