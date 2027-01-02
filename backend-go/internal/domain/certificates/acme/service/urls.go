package service

import (
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/acme/models"
)

const acmePath = "/api/v1/cert-manager/acme"

// url is the absolute URL of an ACME resource, as the TS buildUrl makes it from SITE_URL.
func (s *Service) url(profileID uuid.UUID, path string) string {
	return s.deps.Config.SiteURL + acmePath + "/profiles/" + profileID.String() + path
}

func (s *Service) applicationURL(profileID uuid.UUID, applicationID *uuid.UUID, path string) string {
	if applicationID == nil {
		return s.url(profileID, path)
	}
	return s.deps.Config.SiteURL + acmePath + "/applications/" + applicationID.String() + "/profiles/" + profileID.String() + path
}

func (s *Service) directoryLink(profileID uuid.UUID) string {
	return "<" + s.url(profileID, "/directory") + `>;rel="index"`
}

// accountIDFromKID extracts the account id from a KID, which must be the profile's account URL.
func (s *Service) accountIDFromKID(kid string, profileID uuid.UUID) (uuid.UUID, error) {
	prefix := s.url(profileID, "/accounts/")
	if !strings.HasPrefix(kid, prefix) {
		return uuid.Nil, models.AccountDoesNotExist("KID must start with the profile account URL")
	}
	id, err := uuid.Parse(kid[len(prefix):])
	if err != nil || len(kid)-len(prefix) != 36 {
		return uuid.Nil, invalidPayload(zodIssue{Validation: "uuid", Code: "invalid_string", Message: "Invalid uuid", Path: []string{}})
	}
	return id, nil
}
