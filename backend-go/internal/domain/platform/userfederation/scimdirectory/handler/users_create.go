package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type createUserReq struct {
	Body struct {
		Schemas  []string `json:"schemas"`
		UserName *string  `json:"userName" validate:"required"`
		Name     *struct {
			FamilyName *string `json:"familyName"`
			GivenName  *string `json:"givenName"`
		} `json:"name"`
		Emails []userEmailIn `json:"emails" validate:"dive"`
		Active *bool         `json:"active"`
	}
}

func (h *Handler) registerUserCreate(r *route.Router, scimToken route.AuthSpec) {
	route.Register(r, route.Route[createUserReq, scimResponse]{
		Method: http.MethodPost, Path: "/Users", OperationID: "createScimUser", Auth: scimToken, RateLimit: route.WriteLimit,
		Handler: func(ctx context.Context, req *createUserReq) (*scimResponse, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in := service.NewUser{ExternalID: strings.TrimSpace(*req.Body.UserName), Active: req.Body.Active == nil || *req.Body.Active}
			if req.Body.Name != nil {
				in.FirstName, in.LastName = trimmed(req.Body.Name.GivenName), trimmed(req.Body.Name.FamilyName)
			}
			for _, email := range req.Body.Emails {
				if *email.Primary {
					in.Email = email.Value
					break
				}
			}
			member, err := h.svc.CreateUser(ctx, actor.OrgID, in)
			if err != nil {
				return answer(nil, err)
			}
			return answer(toUser(member, jsText(member.FirstName)+" "+jsText(member.LastName)), nil)
		},
	})
}
