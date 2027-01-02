package models

import (
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const awsTrustBindingRequiredMessage = "Configure at least one allowed AWS account ID or principal ARN."

// AWSAuthRecord is an identity_aws_auths row. The two lists are comma separated; an empty list
// does not restrict.
type AWSAuthRecord struct {
	mi.AuthMethodRecord
	Type                 string
	STSEndpoint          string
	AllowedPrincipalARNs string
	AllowedAccountIDs    string
}

type AWSSettings struct {
	STSEndpoint          string
	AllowedPrincipalARNs string
	AllowedAccountIDs    string
}

// AWSChanges is a partial update: a nil field keeps its value.
type AWSChanges struct {
	STSEndpoint          *string
	AllowedPrincipalARNs *string
	AllowedAccountIDs    *string
}

// AWSCaller is the STS caller a login proved it is.
type AWSCaller struct {
	AccountID string
	ARN       string
	UserID    string
}

// AWSAuth is an identity's AWS Auth config: which STS callers may log in as it.
type AWSAuth struct {
	rec AWSAuthRecord
}

// NewAWSAuth refuses an empty pair of lists: login only checks the lists that are set, so the
// pair would admit any valid AWS principal.
func NewAWSAuth(identityID uuid.UUID, policy mi.AccessTokenPolicy, s AWSSettings, now time.Time) (*AWSAuth, error) {
	if err := assertAWSTrustBinding(s); err != nil {
		return nil, err
	}
	return &AWSAuth{rec: AWSAuthRecord{
		AuthMethodRecord: newBase(identityID, policy, now), Type: "iam",
		STSEndpoint: s.STSEndpoint, AllowedPrincipalARNs: s.AllowedPrincipalARNs, AllowedAccountIDs: s.AllowedAccountIDs,
	}}, nil
}

func RestoreAWSAuth(rec *AWSAuthRecord) *AWSAuth { return &AWSAuth{rec: *rec} }

func (a *AWSAuth) Record() AWSAuthRecord        { return a.rec }
func (a *AWSAuth) ID() uuid.UUID                { return a.rec.ID }
func (a *AWSAuth) IdentityID() uuid.UUID        { return a.rec.IdentityID }
func (a *AWSAuth) Policy() mi.AccessTokenPolicy { return mi.RestoreAccessTokenPolicy(a.rec.Policy) }

func assertAWSTrustBinding(s AWSSettings) error {
	if strings.TrimSpace(s.AllowedAccountIDs) == "" && strings.TrimSpace(s.AllowedPrincipalARNs) == "" {
		return errutil.BadRequest(awsTrustBindingRequiredMessage)
	}
	return nil
}

// Update keeps a list that is left out; the result must still bind the identity to an account or
// principal.
func (a *AWSAuth) Update(c AWSChanges, policy mi.AccessTokenPolicy) error {
	next := AWSSettings{
		STSEndpoint:          keep(a.rec.STSEndpoint, c.STSEndpoint),
		AllowedPrincipalARNs: keep(a.rec.AllowedPrincipalARNs, c.AllowedPrincipalARNs),
		AllowedAccountIDs:    keep(a.rec.AllowedAccountIDs, c.AllowedAccountIDs),
	}
	if err := assertAWSTrustBinding(next); err != nil {
		return err
	}
	a.rec.STSEndpoint, a.rec.AllowedPrincipalARNs, a.rec.AllowedAccountIDs = next.STSEndpoint, next.AllowedPrincipalARNs, next.AllowedAccountIDs
	a.rec.Policy = policy.Record()
	return nil
}

// "arn:aws:iam::123456789012:*" matches every principal of the account; the rest of the pattern
// is literal.
func principalARNMatches(pattern, arn string) bool {
	expr := "^" + strings.ReplaceAll(regexp.QuoteMeta(pattern), `\*`, ".*") + "$"
	re, err := regexp.Compile(expr)
	return err == nil && re.MatchString(arn)
}

// CallerRefusal is nil when the caller may log in. An ARN that is not an IAM or STS principal is
// an error, not a refusal.
func (a *AWSAuth) CallerRefusal(caller AWSCaller) (*Refusal, error) {
	if a.rec.AllowedAccountIDs != "" {
		allowed := false
		for _, id := range splitCommaList(a.rec.AllowedAccountIDs) {
			allowed = allowed || id == caller.AccountID
		}
		if !allowed {
			return &Refusal{ReasonCode: "account_id_not_allowed", Message: "Access denied: AWS account ID not allowed."}, nil
		}
	}
	if a.rec.AllowedPrincipalARNs == "" {
		return nil, nil //nolint:nilnil // no refusal and no error: the caller may log in
	}
	entity, err := ParseAWSPrincipalARN(caller.ARN)
	if err != nil {
		return nil, err
	}
	principal, asRole := entity.PrincipalARN(false), entity.PrincipalARN(true)
	for _, pattern := range splitCommaList(a.rec.AllowedPrincipalARNs) {
		if principalARNMatches(pattern, principal) || principalARNMatches(pattern, asRole) {
			return nil, nil //nolint:nilnil // no refusal and no error: the caller may log in
		}
	}
	return &Refusal{
		ReasonCode: "principal_arn_not_allowed",
		Message:    fmt.Sprintf("Access denied: AWS principal ARN not allowed. [principal-arn=%s]", principal),
	}, nil
}

// AWSPrincipal is the parts of a GetCallerIdentity ARN.
type AWSPrincipal struct {
	Partition     string
	Service       string
	AccountNumber string
	Type          string
	FriendlyName  string
}

// ParseAWSPrincipalARN reads an IAM user, role, instance profile or STS assumed-role ARN.
func ParseAWSPrincipalARN(arn string) (AWSPrincipal, error) {
	parts := strings.Split(arn, ":")
	if len(parts) != 6 {
		return AWSPrincipal{}, fmt.Errorf("unrecognized ARN: %q contains %d colon-separated parts, expected 6", arn, len(parts))
	}
	if parts[0] != "arn" {
		return AWSPrincipal{}, fmt.Errorf("unrecognized ARN: %q does not begin with \"arn:\"", arn)
	}
	service := parts[2]
	if service != "iam" && service != "sts" {
		return AWSPrincipal{}, fmt.Errorf("unrecognized service: %q in ARN %q, expected \"iam\" or \"sts\"", service, arn)
	}
	resource := strings.Split(parts[5], "/")
	if len(resource) < 2 {
		return AWSPrincipal{}, fmt.Errorf("unrecognized ARN: %q contains fewer than 2 slash-separated parts", arn)
	}
	principal := AWSPrincipal{Partition: parts[1], Service: service, AccountNumber: parts[4], Type: resource[0], FriendlyName: resource[len(resource)-1]}
	switch resource[0] {
	case "assumed-role":
		if len(resource) < 3 {
			return AWSPrincipal{}, fmt.Errorf("unrecognized ARN: %q for assumed-role contains fewer than 3 slash-separated parts", arn)
		}
		principal.FriendlyName = resource[1]
	case "user", "role", "instance-profile":
	default:
		return AWSPrincipal{}, fmt.Errorf("unrecognized principal type: %q in ARN %q", resource[0], arn)
	}
	return principal, nil
}

// PrincipalARN drops the path and session. asIAMRole spells an assumed role as the IAM role it
// assumed, so a role ARN in the allow list matches its sessions.
func (p *AWSPrincipal) PrincipalARN(asIAMRole bool) string {
	service, kind := p.Service, p.Type
	if asIAMRole {
		service = "iam"
		if kind == "assumed-role" {
			kind = "role"
		}
	}
	return fmt.Sprintf("arn:%s:%s::%s:%s/%s", p.Partition, service, p.AccountNumber, kind, p.FriendlyName)
}
