package handler

import (
	"context"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

var panOSObjectName = regexp.MustCompile(`^[A-Za-z0-9 ._-]+$`)

type paloAltoTemplatesRes struct {
	IsPanorama bool     `json:"isPanorama"`
	Templates  []string `json:"templates"`
}

type paloAltoTemplateReq struct {
	ConnectionID string  `path:"connectionId" validate:"uuid"`
	Template     *string `query:"template"`
}

// template returns the trimmed template name, empty when the request names none.
func (r *paloAltoTemplateReq) template() (string, error) {
	if r.Template == nil {
		return "", nil
	}
	name := strings.TrimSpace(*r.Template)
	switch {
	case name == "":
		return "", errutil.Invalid("Template is required", "template")
	case len(name) > 63:
		return "", errutil.Invalid("Template cannot exceed 63 characters", "template")
	case !panOSObjectName.MatchString(name):
		return "", errutil.Invalid("Template can only contain letters, numbers, spaces, periods, hyphens, and underscores", "template")
	}
	return name, nil
}

type paloAltoScopedName struct {
	Name string  `json:"name"`
	Vsys *string `json:"vsys"`
}

type paloAltoProfilesRes struct {
	SSLTLSServiceProfiles []paloAltoScopedName `json:"sslTlsServiceProfiles"`
}

type paloAltoCertificatesRes struct {
	Certificates []paloAltoScopedName `json:"certificates"`
}

func paloAltoScopedNames(names []service.PanOSScopedName) []paloAltoScopedName {
	res := make([]paloAltoScopedName, 0, len(names))
	for _, name := range names {
		res = append(res, paloAltoScopedName(name))
	}
	return res
}

func (h *Handler) registerPaloAltoNetworks(r *route.Router) {
	lookup(r, "/{connectionId}/templates", "listPaloAltoNetworksTemplates", machineAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*paloAltoTemplatesRes, error) {
			listed, err := h.lookups.ListPaloAltoTemplates(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			return &paloAltoTemplatesRes{IsPanorama: listed.IsPanorama, Templates: listed.Templates}, nil
		})

	lookup(r, "/{connectionId}/ssl-tls-service-profiles", "listPaloAltoNetworksSslTlsServiceProfiles", machineAuth(),
		func(ctx context.Context, actor *auth.Identity, req *paloAltoTemplateReq) (*paloAltoProfilesRes, error) {
			template, err := req.template()
			if err != nil {
				return nil, err
			}
			profiles, err := h.lookups.ListPaloAltoSSLTLSServiceProfiles(ctx, actor, connectionID(req.ConnectionID), template)
			if err != nil {
				return nil, err
			}
			return &paloAltoProfilesRes{SSLTLSServiceProfiles: paloAltoScopedNames(profiles)}, nil
		})

	lookup(r, "/{connectionId}/certificates", "listPaloAltoNetworksCertificates", machineAuth(),
		func(ctx context.Context, actor *auth.Identity, req *paloAltoTemplateReq) (*paloAltoCertificatesRes, error) {
			template, err := req.template()
			if err != nil {
				return nil, err
			}
			certificates, err := h.lookups.ListPaloAltoCertificates(ctx, actor, connectionID(req.ConnectionID), template)
			if err != nil {
				return nil, err
			}
			return &paloAltoCertificatesRes{Certificates: paloAltoScopedNames(certificates)}, nil
		})
}
