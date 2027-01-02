package handler

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type userEmailIn struct {
	Primary *bool  `json:"primary" validate:"required"`
	Value   string `json:"value" validate:"email"`
}

type replaceUserReq struct {
	OrgMembershipID string `path:"orgMembershipId"`
	Body            struct {
		Schemas  []string `json:"schemas"`
		UserName *string  `json:"userName" validate:"required"`
		Name     *struct {
			FamilyName *string `json:"familyName"`
			GivenName  *string `json:"givenName"`
		} `json:"name"`
		Emails []userEmailIn `json:"emails" validate:"dive"`
		Active *bool         `json:"active" validate:"required"`
	}
}

type patchUserReq struct {
	OrgMembershipID string `path:"orgMembershipId"`
	Body            struct {
		Schemas    []string           `json:"schemas"`
		Operations []patchOperationIn `json:"Operations" validate:"required,dive"`
	}
}

func trimmed(text *string) *string {
	if text == nil {
		return nil
	}
	value := strings.TrimSpace(*text)
	return &value
}

// jsValue renders a patched name part the way a JavaScript template string does.
func jsValue(part any) string {
	switch value := part.(type) {
	case nil:
		return "undefined"
	case string:
		return value
	}
	return fmt.Sprint(part)
}

func (h *Handler) registerUserWrites(r *route.Router, scimToken route.AuthSpec) {
	route.Register(r, route.Route[replaceUserReq, scimResponse]{
		Method: http.MethodPut, Path: "/Users/{orgMembershipId}", OperationID: "replaceScimUser", Auth: scimToken,
		Handler: func(ctx context.Context, req *replaceUserReq) (*scimResponse, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in := service.UserReplacement{UserName: strings.TrimSpace(*req.Body.UserName), Active: *req.Body.Active}
			if req.Body.Name != nil {
				in.FirstName, in.LastName = trimmed(req.Body.Name.GivenName), trimmed(req.Body.Name.FamilyName)
			}
			for _, email := range req.Body.Emails {
				if *email.Primary {
					in.Email = email.Value
					break
				}
			}
			member, err := h.svc.ReplaceUser(ctx, actor.OrgID, strings.TrimSpace(req.OrgMembershipID), in)
			if err != nil {
				return answer(nil, err)
			}
			return answer(toUser(member, jsText(member.FirstName)+" "+jsText(member.LastName)), nil)
		},
	})

	route.Register(r, route.Route[patchUserReq, scimResponse]{
		Method: http.MethodPatch, Path: "/Users/{orgMembershipId}", OperationID: "patchScimUser", Auth: scimToken,
		Handler: func(ctx context.Context, req *patchUserReq) (*scimResponse, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			operations, err := toPatchOperations(req.Body.Operations)
			if err != nil {
				return nil, err
			}
			patched, err := h.svc.PatchUser(ctx, actor.OrgID, strings.TrimSpace(req.OrgMembershipID), operations)
			if err != nil {
				return answer(nil, err)
			}
			return answer(toUser(&patched.Member, jsValue(patched.FirstName)+" "+jsValue(patched.LastName)), nil)
		},
	})
}
