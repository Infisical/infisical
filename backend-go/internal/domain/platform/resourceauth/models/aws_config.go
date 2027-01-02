package models

import (
	"fmt"
	"regexp"
	"strings"
	"time"
)

// AwsConfigRecord is the stored form of an AWS auth config. ID and the
// timestamps are empty until the config has been stored.
type AwsConfigRecord struct {
	ID                   string
	AllowedPrincipalArns string
	AllowedAccountIDs    string
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

// AwsConfig is who may enroll a resource over AWS: the account ids and
// principal ARN patterns the caller's STS identity must match.
type AwsConfig struct {
	rec AwsConfigRecord
}

// NewAwsConfig accepts empty allowlists on purpose: AssertCallerAllowed
// refuses them at login with a reason the operator can act on.
func NewAwsConfig(allowedPrincipalArns, allowedAccountIDs string) *AwsConfig {
	return &AwsConfig{rec: AwsConfigRecord{AllowedPrincipalArns: allowedPrincipalArns, AllowedAccountIDs: allowedAccountIDs}}
}

func RestoreAwsConfig(rec *AwsConfigRecord) *AwsConfig { return &AwsConfig{rec: *rec} }

func (c *AwsConfig) Record() AwsConfigRecord      { return c.rec }
func (c *AwsConfig) ID() string                   { return c.rec.ID }
func (c *AwsConfig) AllowedPrincipalArns() string { return c.rec.AllowedPrincipalArns }
func (c *AwsConfig) AllowedAccountIDs() string    { return c.rec.AllowedAccountIDs }

// AssertCallerAllowed refuses a caller outside the allowlists. A config with
// no allowlist never authenticates: an unrestricted one would let any AWS
// caller in.
func (c *AwsConfig) AssertCallerAllowed(account, arn string, lc LoginContext) error {
	if strings.TrimSpace(c.rec.AllowedAccountIDs) == "" && strings.TrimSpace(c.rec.AllowedPrincipalArns) == "" {
		return RefuseLogin(ReasonNoAllowlistConfigured, "Access denied: AWS auth method has no allowlist configured.", lc, nil)
	}
	if c.rec.AllowedAccountIDs != "" {
		allowed := false
		for _, accountID := range splitCSV(c.rec.AllowedAccountIDs) {
			if accountID == account {
				allowed = true
				break
			}
		}
		if !allowed {
			return RefuseLogin(ReasonAwsAccountIDNotAllowed, "Access denied: AWS account ID not allowed.", lc,
				map[string]any{"accountId": account, "principalArn": arn})
		}
	}
	if c.rec.AllowedPrincipalArns != "" {
		formatted, err := FormatPrincipalArn(arn, false)
		if err != nil {
			return err
		}
		asIamRole, err := FormatPrincipalArn(arn, true)
		if err != nil {
			return err
		}
		allowed := false
		for _, pattern := range splitCSV(c.rec.AllowedPrincipalArns) {
			re, err := regexp.Compile("^" + strings.ReplaceAll(regexp.QuoteMeta(pattern), `\*`, ".*") + "$")
			if err != nil {
				continue
			}
			if re.MatchString(formatted) || re.MatchString(asIamRole) {
				allowed = true
				break
			}
		}
		if !allowed {
			return RefuseLogin(ReasonAwsPrincipalArnNotAllowed,
				fmt.Sprintf("Access denied: AWS principal ARN not allowed. [principal-arn=%s]", formatted), lc,
				map[string]any{"accountId": account, "principalArn": formatted})
		}
	}
	return nil
}

// FormatPrincipalArn reduces the ARN GetCallerIdentity returns to
// arn:<partition>:<service>::<account>:<type>/<name>, dropping the path and,
// for an assumed role, the session name. With asIamRole an assumed role is
// written as the IAM role it came from.
func FormatPrincipalArn(arn string, asIamRole bool) (string, error) {
	parts := strings.Split(arn, ":")
	if len(parts) != 6 {
		return "", fmt.Errorf("unrecognized ARN: %q contains %d colon-separated parts, expected 6", arn, len(parts))
	}
	prefix, partition, service, account, resource := parts[0], parts[1], parts[2], parts[4], parts[5]
	if prefix != "arn" {
		return "", fmt.Errorf("unrecognized ARN: %q does not begin with \"arn:\"", arn)
	}
	if service != "iam" && service != "sts" {
		return "", fmt.Errorf("unrecognized service: %q in ARN %q, expected \"iam\" or \"sts\"", service, arn)
	}
	segments := strings.Split(resource, "/")
	if len(segments) < 2 {
		return "", fmt.Errorf("unrecognized ARN: %q in ARN %q contains fewer than 2 slash-separated parts (expected type/name)", resource, arn)
	}
	principalType, name := segments[0], segments[len(segments)-1]
	switch principalType {
	case "assumed-role":
		if len(segments) < 3 {
			return "", fmt.Errorf("unrecognized ARN: %q for assumed-role in ARN %q contains fewer than 3 slash-separated parts (type/roleName/sessionId)", resource, arn)
		}
		name = segments[1]
		if asIamRole {
			principalType = "role"
		}
	case "user", "role", "instance-profile":
	default:
		return "", fmt.Errorf("unrecognized principal type: %q in ARN %q. Expected \"user\", \"role\", \"instance-profile\", or \"assumed-role\"", principalType, arn)
	}
	if asIamRole {
		service = "iam"
	}
	return fmt.Sprintf("arn:%s:%s::%s:%s/%s", partition, service, account, principalType, name), nil
}

func splitCSV(value string) []string {
	var entries []string
	for _, entry := range strings.Split(value, ",") {
		if entry = strings.TrimSpace(entry); entry != "" {
			entries = append(entries, entry)
		}
	}
	return entries
}
