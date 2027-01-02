package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// IBM API Connect is a deferred provider (backend-go/port/SCOPE.md): its lookup routes exist so clients
// see the same paths and validation, then answer 501.

type ibmAPIConnectBody struct {
	InstanceURL  string `json:"instanceUrl" validate:"required,url" doc:"The IBM API Connect instance URL"`
	APIKey       string `json:"apiKey" validate:"required" doc:"The IBM API Connect API key"`
	ClientID     string `json:"clientId" validate:"required" doc:"The IBM API Connect client ID"`
	ClientSecret string `json:"clientSecret" validate:"required" doc:"The IBM API Connect client secret"`
	ProjectSlug  string `json:"projectSlug" doc:"The slug of the project to configure the dynamic secret in"`
}

type ibmOrgsReq struct {
	Body ibmAPIConnectBody
}

type ibmCatalogsReq struct {
	OrgID string `path:"orgId"`
	Body  ibmAPIConnectBody
}

type ibmAppsReq struct {
	OrgID     string `path:"orgId"`
	CatalogID string `path:"catalogId"`
	Body      ibmAPIConnectBody
}

type ibmNamed struct {
	Name  string `json:"name"`
	Title string `json:"title"`
	ID    string `json:"id"`
}

func ibmAPIConnectUnsupported(body ibmAPIConnectBody) error {
	if err := validateSlug("Project slug", body.ProjectSlug, "projectSlug"); err != nil {
		return err
	}
	return errutil.NotImplemented("IBM API Connect dynamic secrets are not supported in this version")
}

func (h *Handler) registerIbmAPIConnect(r *route.Router) {
	tags := []string{"Dynamic Secrets"}
	jwtOrOAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	route.Register(r, route.Route[ibmOrgsReq, []ibmNamed]{
		Method: http.MethodPost, Path: "/ibm-api-connect/orgs", OperationID: "listDynamicSecretIbmApiConnectOrgs",
		Tags: tags, RateLimit: route.ReadLimit, Auth: jwtOrOAuth,
		Handler: func(_ context.Context, req *ibmOrgsReq) (*[]ibmNamed, error) {
			return nil, ibmAPIConnectUnsupported(req.Body)
		},
	})
	route.Register(r, route.Route[ibmCatalogsReq, []ibmNamed]{
		Method: http.MethodPost, Path: "/ibm-api-connect/orgs/{orgId}/catalogs", OperationID: "listDynamicSecretIbmApiConnectCatalogs",
		Tags: tags, RateLimit: route.ReadLimit, Auth: jwtOrOAuth,
		Handler: func(_ context.Context, req *ibmCatalogsReq) (*[]ibmNamed, error) {
			return nil, ibmAPIConnectUnsupported(req.Body)
		},
	})
	route.Register(r, route.Route[ibmAppsReq, []ibmNamed]{
		Method: http.MethodPost, Path: "/ibm-api-connect/orgs/{orgId}/catalogs/{catalogId}/apps", OperationID: "listDynamicSecretIbmApiConnectApps",
		Tags: tags, RateLimit: route.ReadLimit, Auth: jwtOrOAuth,
		Handler: func(_ context.Context, req *ibmAppsReq) (*[]ibmNamed, error) {
			return nil, ibmAPIConnectUnsupported(req.Body)
		},
	})
}
