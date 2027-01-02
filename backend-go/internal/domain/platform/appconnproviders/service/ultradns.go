package service

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	ultraDNSAPIURL               = "https://api.ultradns.com"
	ultraDNSTestAPIURL           = "https://test-api.ultradns.com"
	ultraDNSEnvironmentTest      = "test"
	ultraDNSMethodUsernamePasswd = "username-password"
	ultraDNSZonePageSize         = 1000
	ultraDNSMaxZonePages         = 100
)

type ultraDNSCredentials struct {
	Environment string `json:"environment"`
	Username    string `json:"username"`
	Password    string `json:"password"`
}

func (c ultraDNSCredentials) url(path string) string {
	if c.Environment == ultraDNSEnvironmentTest {
		return ultraDNSTestAPIURL + path
	}
	return ultraDNSAPIURL + path
}

// UltraDNSZone is identified by its name.
type UltraDNSZone struct {
	ID   string
	Name string
}

// ListUltraDNSZones lists the primary zones, up to the page cap.
func (l *Lookups) ListUltraDNSZones(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]UltraDNSZone, error) {
	var credentials ultraDNSCredentials
	connection, err := l.connect(ctx, actor, models.AppUltraDNS, connectionID, &credentials)
	if err != nil {
		return nil, err
	}
	if connection.Method != ultraDNSMethodUsernamePasswd {
		return nil, errutil.BadRequest("Unsupported UltraDNS connection method")
	}
	zones, err := l.ultraDNSZones(ctx, credentials)
	if err != nil {
		l.logger.ErrorContext(ctx, "Error listing UltraDNS zones", "error", err)
		return nil, errutil.BadRequest("Failed to list UltraDNS zones: %s", ultraDNSErrorMessage(err))
	}
	return zones, nil
}

func (l *Lookups) ultraDNSZones(ctx context.Context, credentials ultraDNSCredentials) ([]UltraDNSZone, error) {
	var granted struct {
		AccessToken string `json:"accessToken"`
	}
	form := url.Values{"grant_type": {"password"}, "username": {credentials.Username}, "password": {credentials.Password}}
	if err := l.postForm(ctx, credentials.url("/v1/authorization/token"), form, &granted); err != nil {
		return nil, err
	}

	zones := []UltraDNSZone{}
	cursor := ""
	for page := 0; page < ultraDNSMaxZonePages; page++ {
		params := url.Values{"q": {"zone_type:PRIMARY"}, "limit": {strconv.Itoa(ultraDNSZonePageSize)}}
		if cursor != "" {
			params.Set("cursor", cursor)
		}
		var body struct {
			Zones []struct {
				Properties struct {
					Name string `json:"name"`
				} `json:"properties"`
			} `json:"zones"`
			CursorInfo struct {
				Next string `json:"next"`
			} `json:"cursorInfo"`
		}
		err := l.doJSON(ctx, httpCall{URL: withQuery(credentials.url("/v3/zones"), params), Headers: bearer(granted.AccessToken)}, &body)
		if err != nil {
			return nil, err
		}
		for _, zone := range body.Zones {
			zones = append(zones, UltraDNSZone{ID: zone.Properties.Name, Name: zone.Properties.Name})
		}
		cursor = body.CursorInfo.Next
		if cursor == "" {
			return zones, nil
		}
	}
	l.logger.WarnContext(ctx, "Stopped listing UltraDNS zones after reaching the page limit", "zoneCount", len(zones))
	return zones, nil
}

// ultraDNSErrorMessage prefers UltraDNS's own message, and explains the two-factor refusal.
func ultraDNSErrorMessage(err error) string {
	var failed *statusError
	if !errors.As(err, &failed) {
		return requestMessage(err)
	}
	type errorBody struct {
		ErrorMessage     string `json:"errorMessage"`
		ErrorDescription string `json:"error_description"`
	}
	var single errorBody
	var list []errorBody
	if json.Unmarshal(failed.Body, &list) == nil && len(list) > 0 {
		single = errorBody{ErrorMessage: list[0].ErrorMessage}
	} else {
		_ = json.Unmarshal(failed.Body, &single)
	}
	message := firstNonEmpty(single.ErrorMessage, single.ErrorDescription)
	if strings.Contains(strings.ToLower(message), "two factor mobile authentication") {
		return "This UltraDNS user has Two Factor Mobile Authentication enabled, and UltraDNS blocks API access for those users. Turn it off for this user in the UltraDNS Portal, or connect with a different user."
	}
	return firstNonEmpty(message, failed.Error())
}
