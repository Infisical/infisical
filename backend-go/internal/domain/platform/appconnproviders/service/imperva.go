package service

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	impervaSitesURL     = "https://api.imperva.com/sites-mgmt/v3/sites"
	impervaPageSize     = 100
	impervaMaxPages     = 50
	impervaAuthGuidance = "Check that the key is enabled under User Management > My Profile > API keys (Imperva creates keys disabled), that both the ID and the key were copied in full, that the key's role includes the Manage SSL Certificates permission, and that the account ID names an account the key can reach"
)

type ImpervaSite struct {
	ID     string
	Name   string
	Status *string
}

type impervaCredentials struct {
	APIID     string
	APIKey    string
	AccountID string
}

type impervaSitesPage struct {
	Data []struct {
		ID         *json.Number
		Name       *string
		SiteStatus *string
	}
	Meta struct{ TotalPages *int }
}

func (l *Lookups) ListImpervaSites(ctx context.Context, actor *auth.Identity, id uuid.UUID) ([]ImpervaSite, error) {
	var credentials impervaCredentials
	if _, err := l.connectDirect(ctx, actor, models.AppImperva, id, &credentials); err != nil {
		return nil, err
	}
	headers := map[string]string{"x-API-Id": credentials.APIID, "x-API-Key": credentials.APIKey}
	query := url.Values{"size": {strconv.Itoa(impervaPageSize)}}
	if credentials.AccountID != "" {
		query.Set("caid", credentials.AccountID)
	}
	sites := []ImpervaSite{}
	for page := range impervaMaxPages {
		query.Set("page", strconv.Itoa(page))
		var response impervaSitesPage
		if err := l.doJSON(ctx, httpCall{URL: withQuery(impervaSitesURL, query), Headers: headers, Timeout: 30 * time.Second}, &response); err != nil {
			return nil, impervaListError(err)
		}
		for _, site := range response.Data {
			if site.ID == nil {
				continue
			}
			name := site.ID.String()
			if site.Name != nil {
				name = *site.Name
			}
			sites = append(sites, ImpervaSite{ID: site.ID.String(), Name: name, Status: site.SiteStatus})
		}
		hasMore := len(response.Data) == impervaPageSize
		if response.Meta.TotalPages != nil {
			hasMore = page+1 < *response.Meta.TotalPages
		}
		if !hasMore {
			return sites, nil
		}
	}
	l.logger.WarnContext(ctx, "Imperva site listing stopped at 50 pages, some websites are not listed")
	return sites, nil
}

func impervaListError(err error) error {
	if errors.Is(err, egress.ErrBlocked) {
		return errutil.BadRequest("Local IPs not allowed as URL")
	}
	var status *statusError
	if errors.As(err, &status) {
		return errutil.BadRequest("Unable to list Imperva websites: %s", impervaErrorMessage(status))
	}
	var requestErr *url.Error
	if errors.As(err, &requestErr) {
		return errutil.BadRequest("Unable to list Imperva websites: %s", requestErr.Err.Error())
	}
	if errors.Is(err, egress.ErrResponseTooLarge) {
		return errutil.BadRequest("Unable to list Imperva websites: Response exceeded the 10 MB size limit")
	}
	return upstreamFailure("Imperva", err)
}

func impervaErrorMessage(err *statusError) string {
	var body struct {
		Errors              []struct{ Title, Detail string }
		ProvisioningMessage string `json:"res_message"`
		Message             string
		ErrMsg              string
	}
	var reported string
	if json.Unmarshal(err.Body, &body) == nil {
		if len(body.Errors) > 0 {
			reported = body.Errors[0].Title
			if detail := body.Errors[0].Detail; detail != "" {
				if reported != "" {
					reported += ": "
				}
				reported += detail
			}
		} else {
			reported = body.ProvisioningMessage
			if reported == "" {
				reported = body.Message
			}
			if reported == "" {
				reported = body.ErrMsg
			}
		}
	}
	if err.Status == http.StatusUnauthorized || err.Status == http.StatusForbidden {
		if reported == "" {
			reported = "Imperva rejected the API ID or API key"
		}
		return reported + ". " + impervaAuthGuidance
	}
	if reported != "" {
		return reported
	}
	switch err.Status {
	case http.StatusNotFound:
		return "Imperva could not find the website. Check the website ID, and set the account ID on the connection if the website belongs to a sub-account"
	case http.StatusTooManyRequests:
		return "Imperva rate limited the request, try again shortly"
	default:
		return err.Error()
	}
}
