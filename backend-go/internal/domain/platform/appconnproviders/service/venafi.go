package service

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

var venafiRegionBaseURLs = map[string]string{
	"us": "https://api.venafi.cloud",
	"eu": "https://api.eu.venafi.cloud",
	"au": "https://api.au.venafi.cloud",
	"uk": "https://api.uk.venafi.cloud",
	"sg": "https://api.sg.venafi.cloud",
	"ca": "https://api.ca.venafi.cloud",
}

type venafiCredentials struct {
	APIKey string `json:"apiKey"`
	Region string `json:"region"`
}

func (c venafiCredentials) call(path string) httpCall {
	return httpCall{
		URL:     venafiRegionBaseURLs[c.Region] + path,
		Headers: map[string]string{"tppl-api-key": c.APIKey, "Accept": "application/json"},
	}
}

type VenafiResource struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func (l *Lookups) ListVenafiApplications(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]VenafiResource, error) {
	var credentials venafiCredentials
	if _, err := l.connect(ctx, actor, models.AppVenafi, connectionID, &credentials); err != nil {
		return nil, err
	}
	var body struct {
		Applications []VenafiResource `json:"applications"`
	}
	if err := l.doJSON(ctx, credentials.call("/outagedetection/v1/applications"), &body); err != nil {
		return nil, errutil.BadRequest("Failed to list Venafi applications: %s", venafiErrorMessage(err))
	}
	if body.Applications == nil {
		return []VenafiResource{}, nil
	}
	return body.Applications, nil
}

// ListVenafiIssuingTemplates lists the issuing templates linked to one application.
func (l *Lookups) ListVenafiIssuingTemplates(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, applicationID string) ([]VenafiResource, error) {
	var credentials venafiCredentials
	if _, err := l.connect(ctx, actor, models.AppVenafi, connectionID, &credentials); err != nil {
		return nil, err
	}
	var application struct {
		TemplateIDsByAlias map[string]string `json:"certificateIssuingTemplateAliasIdMap"`
	}
	err := l.doJSON(ctx, credentials.call("/outagedetection/v1/applications/"+url.PathEscape(applicationID)), &application)
	if err != nil {
		return nil, errutil.BadRequest("Failed to list Venafi issuing templates: %s", venafiErrorMessage(err))
	}
	if len(application.TemplateIDsByAlias) == 0 {
		return []VenafiResource{}, nil
	}
	linked := make(map[string]bool, len(application.TemplateIDsByAlias))
	for _, id := range application.TemplateIDsByAlias {
		linked[id] = true
	}

	var body struct {
		Templates []VenafiResource `json:"certificateIssuingTemplates"`
	}
	if err := l.doJSON(ctx, credentials.call("/v1/certificateissuingtemplates"), &body); err != nil {
		return nil, errutil.BadRequest("Failed to list Venafi issuing templates: %s", venafiErrorMessage(err))
	}
	templates := []VenafiResource{}
	for _, template := range body.Templates {
		if linked[template.ID] {
			templates = append(templates, template)
		}
	}
	return templates, nil
}

func venafiErrorMessage(err error) string {
	var failed *statusError
	if errors.As(err, &failed) {
		var body struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(failed.Body, &body) == nil && body.Error != "" {
			return body.Error
		}
	}
	return requestMessage(err)
}
