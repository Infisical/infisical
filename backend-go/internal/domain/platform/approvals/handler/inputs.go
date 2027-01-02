package handler

import (
	"encoding/json"
	"net"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/platform/errutil"
)

var uuidPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
var hexDigest = regexp.MustCompile(`(?i)^[0-9a-f]{64}$`)

func durationRange(value string, minDuration, maxDuration time.Duration, message string, path ...string) error {
	d, ok := models.ParseDuration(value)
	if !ok || d < minDuration || d > maxDuration {
		return invalidInput(message, path...)
	}
	return nil
}

func invalidInput(message string, path ...string) error {
	parts := make([]any, len(path))
	for i, part := range path {
		parts[i] = part
	}
	return errutil.Invalid(message, parts...)
}

func textLength(text string) int { return len(utf16.Encode([]rune(text))) }

func parseRequestData(policyType string, raw json.RawMessage, justification *string) (json.RawMessage, *string, error) {
	data, err := inputObject(raw, "requestData")
	if err != nil {
		return nil, nil, err
	}
	switch policyType {
	case "pam-access":
		for _, key := range []string{"accountId", "folderId", "deviceVerificationId"} {
			if err := data.uuid(key, key != "deviceVerificationId"); err != nil {
				return nil, nil, err
			}
		}
		if err := data.enum("accessType", "session", "credential"); err != nil {
			return nil, nil, err
		}
		duration, err := data.string("duration", true)
		if err != nil {
			return nil, nil, err
		}
		if err := durationRange(*duration, 30*time.Second, 7*24*time.Hour, "Duration must be between 30 seconds and 7 days", "requestData", "duration"); err != nil {
			return nil, nil, err
		}
		reason, err := data.trimText("reason", 1024)
		if err != nil {
			return nil, nil, err
		}
		if err := auditText(reason, "requestData", "reason"); err != nil {
			return nil, nil, err
		}
	case "cert-code-signing":
		for _, key := range []string{"signerId", "approvalPolicyId"} {
			if err := data.uuid(key, true); err != nil {
				return nil, nil, err
			}
		}
		if _, err := data.string("signerName", true); err != nil {
			return nil, nil, err
		}
		nested, err := data.trimText("justification", 2048)
		if err != nil {
			return nil, nil, err
		}
		if err := auditText(nested, "requestData", "justification"); err != nil {
			return nil, nil, err
		}
		if justification != nil {
			trimmed := strings.TrimSpace(*justification)
			justification = &trimmed
			if textLength(trimmed) > 2048 {
				return nil, nil, errutil.Invalid("Must be at most 2048 characters", "justification")
			}
			if err := auditText(justification, "justification"); err != nil {
				return nil, nil, err
			}
		}
		if justification == nil || *justification == "" {
			justification = nested
		}
		delete(data.values, "justification")
		if justification != nil && *justification != "" {
			data.values["justification"] = *justification
		} else {
			justification = nil
		}
		window, err := data.string("requestedWindowDuration", false)
		if err != nil {
			return nil, nil, err
		}
		if window != nil {
			if err := durationRange(*window, time.Minute, 30*24*time.Hour, "Duration must be between 1 minute and 30 days", "requestData", "requestedWindowDuration"); err != nil {
				return nil, nil, err
			}
		}
		if value, ok := data.raw["requestedSignings"]; ok {
			var count *int64
			if json.Unmarshal(value, &count) != nil || count == nil || *count < 1 {
				return nil, nil, errutil.Invalid("Expected a positive integer", "requestData", "requestedSignings")
			}
			data.values["requestedSignings"] = *count
		}
		if value, ok := data.raw["scope"]; ok {
			scope, err := parseSigningScope(value)
			if err != nil {
				return nil, nil, err
			}
			data.values["scope"] = scope
		}
	default:
		for k, value := range data.raw {
			data.values[k] = value
		}
	}
	if policyType != "cert-code-signing" && justification != nil {
		if textLength(*justification) > 256 {
			return nil, nil, errutil.Invalid("Must be at most 256 characters", "justification")
		}
		if err := auditText(justification, "justification"); err != nil {
			return nil, nil, err
		}
	}
	out, err := json.Marshal(data.values)
	return out, justification, err
}

type inputFields struct {
	path   []string
	raw    map[string]json.RawMessage
	values map[string]any
}

func inputObject(raw json.RawMessage, path ...string) (*inputFields, error) {
	in := &inputFields{path: path, values: make(map[string]any)}
	if json.Unmarshal(raw, &in.raw) != nil || in.raw == nil {
		return nil, invalidInput("Expected object", path...)
	}
	return in, nil
}

func (in *inputFields) invalid(key, message string) error {
	path := make([]string, 0, len(in.path)+1)
	path = append(path, in.path...)
	return invalidInput(message, append(path, key)...)
}

func (in *inputFields) string(key string, required bool) (*string, error) {
	raw, exists := in.raw[key]
	if !exists && !required {
		return nil, nil
	}
	var out *string
	if json.Unmarshal(raw, &out) != nil || out == nil {
		return nil, in.invalid(key, "Expected string")
	}
	in.values[key] = *out
	return out, nil
}

func (in *inputFields) uuid(key string, required bool) error {
	value, err := in.string(key, required)
	if err != nil || value == nil {
		return err
	}
	if !uuidPattern.MatchString(*value) {
		return in.invalid(key, "Invalid uuid")
	}
	return nil
}

func (in *inputFields) enum(key string, options ...string) error {
	value, err := in.string(key, false)
	if err != nil || value == nil {
		return err
	}
	for _, option := range options {
		if option == *value {
			return nil
		}
	}
	return in.invalid(key, "Invalid enum value")
}

func (in *inputFields) trimText(key string, limit int) (*string, error) {
	value, err := in.string(key, false)
	if err != nil || value == nil {
		return value, err
	}
	*value = strings.TrimSpace(*value)
	if textLength(*value) > limit {
		return nil, in.invalid(key, "String is too long")
	}
	in.values[key] = *value
	return value, nil
}

func parseSigningScope(raw json.RawMessage) (map[string]any, error) {
	in, err := inputObject(raw, "requestData", "scope")
	if err != nil {
		return nil, err
	}
	for key := range in.raw {
		var limit int
		switch key {
		case "command":
			limit = 32767
		case "signingApplication", "hostname", "osUsername":
			limit = 256
		case "signingApplicationHash", "dataHash":
			limit = 64
		case "ipAddress":
			limit = 45
		default:
			return nil, in.invalid(key, "Unrecognized key")
		}
		value, err := in.trimText(key, limit)
		if err != nil {
			return nil, err
		}
		if *value == "" {
			delete(in.values, key)
		} else if limit == 64 && !hexDigest.MatchString(*value) {
			return nil, in.invalid(key, "Expected a 64-character SHA-256 hex string")
		} else if key == "ipAddress" && net.ParseIP(*value) == nil {
			return nil, in.invalid(key, "Must be a valid IP address")
		} else if key == "command" {
			in.values[key] = service.RedactSigningCommand(*value)
		}
	}
	return in.values, nil
}
