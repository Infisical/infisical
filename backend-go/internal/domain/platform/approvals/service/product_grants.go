package service

import (
	"encoding/json"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/platform/errutil"
)

type secretAccessData struct {
	Permissions json.RawMessage `json:"permissions"`
	Temporary   *bool           `json:"isTemporary"`
	Range       *string         `json:"temporaryRange"`
}

func PrepareSecretAccessGrant(raw json.RawMessage, now time.Time) (GrantSpec, error) {
	var data secretAccessData
	if json.Unmarshal(raw, &data) != nil || data.Temporary == nil {
		return GrantSpec{}, errutil.BadRequest("Invalid secret access request")
	}
	spec := GrantSpec{Attributes: raw}
	if data.Range == nil || *data.Range == "" {
		if *data.Temporary {
			return GrantSpec{}, errutil.BadRequest("Temporary range is required for temporary access")
		}
		return spec, nil
	}
	duration, ok := models.ParseDuration(*data.Range)
	if !ok || duration <= 0 {
		return GrantSpec{}, errutil.BadRequest("Invalid temporary access range")
	}
	expiry := now.Add(duration)
	spec.ExpiresAt = &expiry
	return spec, nil
}

func SecretAccessGrantMatches(attributes, inputs json.RawMessage) bool {
	var grant, request secretAccessData
	if json.Unmarshal(attributes, &grant) != nil || json.Unmarshal(inputs, &request) != nil ||
		grant.Temporary == nil || request.Temporary == nil || *grant.Temporary != *request.Temporary {
		return false
	}
	var stored, requested any
	return json.Unmarshal(grant.Permissions, &stored) == nil && json.Unmarshal(request.Permissions, &requested) == nil &&
		reflect.DeepEqual(stored, requested)
}

func ValidateSecretAccessRequest(policy *models.Policy, raw json.RawMessage) error {
	var data secretAccessData
	var constraints struct {
		Max string `json:"maxTimePeriod"`
	}
	if json.Unmarshal(raw, &data) != nil || json.Unmarshal(policy.Constraints(), &constraints) != nil {
		return errutil.BadRequest("Invalid secret access request")
	}
	if constraints.Max != "" {
		maximum, validMax := models.ParseDuration(constraints.Max)
		if data.Range != nil {
			if duration, ok := models.ParseDuration(*data.Range); ok && validMax && duration <= maximum {
				return nil
			}
		}
		return errutil.BadRequest("Requested access time range is limited to %s by policy", constraints.Max)
	}
	return nil
}

type signingRequest struct {
	SignerID   string          `json:"signerId"`
	SignerName string          `json:"signerName"`
	Count      int             `json:"requestedSignings"`
	Window     string          `json:"requestedWindowDuration"`
	Start      *time.Time      `json:"requestedWindowStart"`
	End        *time.Time      `json:"requestedWindowEnd"`
	Scope      json.RawMessage `json:"scope"`
}

const signingSecretNames = "storepass|keypass|passphrase|password|passwd|passin|passout|pass|pin|pw|p"
const signingSecretSuffix = "[A-Za-z0-9._:-]*(?:password|passphrase|passwd)"

var signingSecretPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)((?:^|\s)[-/]{0,2}` + signingSecretSuffix + `\s*=\s*)("[^"]*"|\S+)`),
	regexp.MustCompile(`(?i)((?:^|\s)[-/]{1,2}(?:` + signingSecretNames + `)\s*=\s*)("[^"]*"|\S+)`),
	regexp.MustCompile(`(?i)((?:^|\s)[-/]{1,2}(?:` + signingSecretNames + "|" + signingSecretSuffix + `)[ \t]+)("[^"]*"|[^-/\s]\S*)`),
}

var signingColonSecret = regexp.MustCompile(`(?i)((?:^|\s)[-/]{1,2}(?:` + signingSecretNames + `):)("[^"]*"|[^=\s]+)(\s|$)`)

func RedactSigningCommand(command string) string {
	for _, pattern := range signingSecretPatterns {
		command = pattern.ReplaceAllString(command, "${1}***")
	}
	return signingColonSecret.ReplaceAllString(command, "${1}***${3}")
}

func ValidateSigningRequest(policy *models.Policy, raw json.RawMessage) error {
	var input signingRequest
	var limits signingLimits
	if json.Unmarshal(raw, &input) != nil || json.Unmarshal(policy.Constraints(), &limits) != nil {
		return errutil.BadRequest("Invalid signing approval request")
	}
	var issues []string
	if limits.MaxWindow != nil {
		maximum, _ := models.ParseDuration(*limits.MaxWindow)
		requested, _ := models.ParseDuration(input.Window)
		if input.Window == "" {
			issues = append(issues, "This policy caps the signing window at "+*limits.MaxWindow+", so a request must ask for one")
		} else if requested > maximum {
			issues = append(issues, "Requested window duration exceeds maximum of "+*limits.MaxWindow)
		}
	}
	if limits.MaxSignings != nil {
		switch {
		case input.Count == 0:
			issues = append(issues, "This policy caps signatures per approval at "+strconv.Itoa(*limits.MaxSignings)+", so a request must ask for a count")
		case input.Count > *limits.MaxSignings:
			issues = append(issues, "Requested signings ("+strconv.Itoa(input.Count)+") exceeds maximum of "+strconv.Itoa(*limits.MaxSignings))
		}
	}
	if len(issues) != 0 {
		return errutil.BadRequest("%s", strings.Join(issues, ", "))
	}
	return nil
}

func PrepareSigningGrant(raw json.RawMessage, now time.Time) (GrantSpec, error) {
	var input signingRequest
	if json.Unmarshal(raw, &input) != nil || input.SignerID == "" {
		return GrantSpec{}, errutil.BadRequest("Invalid signing approval request")
	}
	attributes := map[string]any{"signerId": input.SignerID, "signerName": input.SignerName}
	if input.Count > 0 {
		attributes["maxSignings"] = input.Count
	}
	start, end := input.Start, input.End
	if input.Window != "" {
		d, ok := models.ParseDuration(input.Window)
		if !ok || d <= 0 {
			return GrantSpec{}, errutil.BadRequest("Invalid signing window")
		}
		expiry := now.Add(d)
		start, end = &now, &expiry
	}
	if end != nil {
		if start == nil {
			start = &now
		}
		attributes["windowStart"] = start.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	var scope map[string]string
	if json.Unmarshal(input.Scope, &scope) == nil && len(scope) != 0 {
		for key, value := range scope {
			if value = strings.TrimSpace(value); value == "" {
				delete(scope, key)
			} else if key == "command" {
				scope[key] = RedactSigningCommand(value)
			} else {
				scope[key] = value
			}
		}
		if len(scope) != 0 {
			attributes["scope"] = scope
		}
	}
	payload, err := json.Marshal(attributes)
	return GrantSpec{Attributes: payload, ExpiresAt: end}, err
}

func SigningGrantMatches(attributes, inputs json.RawMessage) bool {
	var grant, request signingRequest
	return json.Unmarshal(attributes, &grant) == nil && json.Unmarshal(inputs, &request) == nil &&
		grant.SignerID != "" && grant.SignerID == request.SignerID
}

func SigningGrantHasStarted(attributes json.RawMessage, now time.Time) bool {
	var grant struct {
		Start *time.Time `json:"windowStart"`
	}
	return json.Unmarshal(attributes, &grant) == nil && (grant.Start == nil || !grant.Start.After(now))
}

type PAMSubject struct {
	AccountID  string `json:"accountId"`
	FolderID   string `json:"folderId,omitempty"`
	AccessType string `json:"accessType,omitempty"`
}

func ValidatePAMRequest(policy *models.Policy, raw json.RawMessage) error {
	var input struct {
		Duration string `json:"duration"`
	}
	var limits pamLimits
	if json.Unmarshal(raw, &input) != nil || json.Unmarshal(policy.Constraints(), &limits) != nil {
		return errutil.BadRequest("Invalid PAM approval request")
	}
	d, ok := models.ParseDuration(input.Duration)
	if !ok || d <= 0 {
		return errutil.BadRequest("Invalid access duration '%s'. Use a single unit like '30m', '2h', or '1d'", input.Duration)
	}
	minimum, _ := models.ParseDuration(limits.AccessDuration.Min)
	maximum, _ := models.ParseDuration(limits.AccessDuration.Max)
	if d < minimum {
		return errutil.BadRequest("Access duration must be at least %s", limits.AccessDuration.Min)
	}
	if d > maximum {
		return errutil.BadRequest("Access duration must be at most %s", limits.AccessDuration.Max)
	}
	return nil
}

func PreparePAMGrant(raw json.RawMessage, maxDuration time.Duration, now time.Time) (GrantSpec, error) {
	var input struct {
		PAMSubject
		Duration string `json:"duration"`
	}
	if json.Unmarshal(raw, &input) != nil || input.AccountID == "" || input.FolderID == "" {
		return GrantSpec{}, errutil.BadRequest("Invalid PAM approval request")
	}
	d, ok := models.ParseDuration(input.Duration)
	if !ok || d <= 0 {
		return GrantSpec{}, errutil.BadRequest("Invalid PAM access duration")
	}
	if maxDuration > 0 {
		d = min(d, maxDuration)
	}
	if input.AccessType == "" {
		input.AccessType = "session"
	}
	expiry := now.Add(d)
	payload, err := json.Marshal(input.PAMSubject)
	return GrantSpec{Attributes: payload, ExpiresAt: &expiry}, err
}

func PAMGrantMatches(attributes, inputs json.RawMessage) bool {
	var grant, request PAMSubject
	if json.Unmarshal(attributes, &grant) != nil || json.Unmarshal(inputs, &request) != nil ||
		grant.AccountID == "" || grant.AccountID != request.AccountID {
		return false
	}
	if request.AccessType == "" {
		return true
	}
	if grant.AccessType == "" {
		grant.AccessType = "session"
	}
	return grant.AccessType == request.AccessType && (request.FolderID == "" || grant.FolderID == request.FolderID)
}
