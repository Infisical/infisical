package handler

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/domain/pam/discovery/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/validate"
)

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// sourceNameIssue mirrors slugSchema({ field: "Name" }) on the trimmed name.
func sourceNameIssue(name string) *errutil.Issue {
	var issue errutil.Issue
	switch {
	case name == "":
		issue = errutil.TooSmall(errutil.SizeString, 1, "Name field must be at least 1 lowercase character", "name")
	case utf8.RuneCountInString(name) > 64:
		issue = errutil.TooBig(errutil.SizeString, 64, "Name field must be at most 64 lowercase characters", "name")
	case !slugPattern.MatchString(name):
		issue = errutil.Custom("Name field can only contain lowercase letters, numbers, and hyphens", "name")
	default:
		return nil
	}
	return &issue
}

// configurationIssues validates a configuration the request carries, reporting issues under "configuration" as
// the route schema does; an absent configuration is validated by the service.
func configurationIssues(t models.Type, raw json.RawMessage) []errutil.Issue {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	_, err := models.ParseConfiguration(t, raw)
	var invalid *errutil.ValidationError
	if !errors.As(err, &invalid) {
		return nil
	}
	issues := make([]errutil.Issue, 0, len(invalid.Issues))
	for _, issue := range invalid.Issues {
		issue.Path = append([]any{"configuration"}, issue.Path...)
		issues = append(issues, issue)
	}
	return issues
}

func validateCreate(t models.Type, req *createReq) (string, error) {
	name := strings.TrimSpace(req.Body.Name)
	var issues []errutil.Issue
	if issue := sourceNameIssue(name); issue != nil {
		issues = append(issues, *issue)
	}
	issues = append(issues, configurationIssues(t, req.Body.Configuration)...)
	if len(issues) > 0 {
		return "", errutil.Issues(issues...)
	}
	return name, nil
}

// gatewayChange reads a nullable, optional gateway reference: absent keeps the value, null clears it.
func gatewayChange(raw json.RawMessage, field string) (*models.GatewayChange, *errutil.Issue) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil
	}
	if string(trimmed) == "null" {
		return &models.GatewayChange{}, nil
	}
	var value string
	if err := json.Unmarshal(trimmed, &value); err != nil {
		issue := errutil.InvalidType("string", jsonKind(trimmed), field)
		return nil, &issue
	}
	if !validate.IsUUID(value) {
		issue := errutil.InvalidString("uuid", field)
		return nil, &issue
	}
	id := uuid.MustParse(value)
	return &models.GatewayChange{ID: &id}, nil
}

func validateUpdate(t models.Type, req *updateReq) (*service.UpdateInput, error) {
	in := &service.UpdateInput{CredentialAccountID: req.Body.CredentialAccountID, Configuration: req.Body.Configuration}
	var issues []errutil.Issue
	if req.Body.Name != nil {
		name := strings.TrimSpace(*req.Body.Name)
		if issue := sourceNameIssue(name); issue != nil {
			issues = append(issues, *issue)
		}
		in.Name = &name
	}
	var issue *errutil.Issue
	if in.Gateway, issue = gatewayChange(req.Body.GatewayID, "gatewayId"); issue != nil {
		issues = append(issues, *issue)
	}
	if in.GatewayPool, issue = gatewayChange(req.Body.GatewayPoolID, "gatewayPoolId"); issue != nil {
		issues = append(issues, *issue)
	}
	if req.Body.Schedule != nil {
		schedule := models.Schedule(*req.Body.Schedule)
		in.Schedule = &schedule
	}
	issues = append(issues, configurationIssues(t, req.Body.Configuration)...)
	if len(issues) > 0 {
		return nil, errutil.Issues(issues...)
	}
	if len(bytes.TrimSpace(req.Body.Configuration)) == 0 {
		in.Configuration = nil
	}
	return in, nil
}

func jsonKind(raw []byte) string {
	switch raw[0] {
	case '{':
		return "object"
	case '[':
		return "array"
	case 't', 'f':
		return "boolean"
	default:
		return "number"
	}
}
