package handler

import (
	"context"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type ldapMachinesReq struct {
	ConnectionID string `path:"connectionId" validate:"uuid" doc:"The ID of the LDAP Connection to list machines from."`
	Search       string `query:"search" doc:"Filter machines whose name or DNS host name begins with this value."`
	Limit        int    `query:"limit" default:"50" validate:"min=1,max=200" doc:"The maximum number of machines to return."`
}

type ldapMachinesRes struct {
	Machines []service.DirectoryMachine `json:"machines"`
}

type ldapGroupsReq struct {
	ConnectionID string `path:"connectionId" validate:"uuid" doc:"The ID of the LDAP Connection to search groups in."`
	Search       string `query:"search" doc:"Text the group name contains. Up to 50 groups are returned."`
}

type ldapGroup struct {
	SID  string `json:"sid"`
	Name string `json:"name"`
}

type ldapGroupsRes struct {
	Groups      []ldapGroup `json:"groups"`
	IsTruncated bool        `json:"isTruncated"`
}

func (h *Handler) registerLDAP(r *route.Router) {
	lookup(r, "/{connectionId}/machines", "listLdapDirectoryMachines", machineAuth(),
		func(ctx context.Context, actor *auth.Identity, req *ldapMachinesReq) (*ldapMachinesRes, error) {
			search, err := trimmedSearch(req.Search, 255)
			if err != nil {
				return nil, err
			}
			machines, err := h.lookups.ListLDAPMachines(ctx, actor, connectionID(req.ConnectionID), search, req.Limit)
			if err != nil {
				return nil, err
			}
			return &ldapMachinesRes{Machines: machines}, nil
		})
	groups := lookupRoute("/{connectionId}/groups", "listLdapDirectoryGroups", machineAuth(),
		func(ctx context.Context, actor *auth.Identity, req *ldapGroupsReq) (*ldapGroupsRes, error) {
			search, err := trimmedSearch(req.Search, 64)
			if err != nil {
				return nil, err
			}
			found, truncated, err := h.lookups.ListLDAPGroups(ctx, actor, connectionID(req.ConnectionID), search)
			if err != nil {
				return nil, err
			}
			res := ldapGroupsRes{Groups: make([]ldapGroup, 0, len(found)), IsTruncated: truncated}
			for _, group := range found {
				res.Groups = append(res.Groups, ldapGroup{SID: group.SID, Name: group.Name})
			}
			return &res, nil
		})
	groups.Tags = []string{"App Connections"}
	groups.Description = "Search the Active Directory security groups an LDAP connection can read, for example to find the SIDs that a Microsoft Autoenrollment profile's allowedGroupSids takes. Requires permission to connect the LDAP connection."
	route.Register(r, groups)
}

// trimmedSearch applies the TS schema's z.string().trim().max(n) to a search query.
func trimmedSearch(search string, maxLen int) (string, error) {
	search = strings.TrimSpace(search)
	if utf8.RuneCountInString(search) > maxLen {
		return "", errutil.Invalid("String must contain at most "+strconv.Itoa(maxLen)+" character(s)", "search")
	}
	return search, nil
}
