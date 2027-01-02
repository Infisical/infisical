package models

import (
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
)

// ociAuthType is the only type: the caller signs a GetUser request with its user API key.
const ociAuthType = "iam"

// OCISettings names the tenancy whose users may log in. AllowedUsernames is a comma separated
// list matched exactly; nil admits every user of the tenancy.
type OCISettings struct {
	TenancyOCID      string
	AllowedUsernames *string
}

// OCIAuthRecord is an identity_oci_auths row.
type OCIAuthRecord struct {
	mi.AuthMethodRecord
	Type string
	OCISettings
}

// OCICaller is the user OCI Identity says the signed request belongs to.
type OCICaller struct {
	CompartmentID string
	Name          string
}

// OCIAuth is an identity's OCI Auth config: which users of which tenancy may log in as it.
type OCIAuth struct {
	rec OCIAuthRecord
}

func NewOCIAuth(identityID uuid.UUID, policy mi.AccessTokenPolicy, settings OCISettings, now time.Time) *OCIAuth {
	return &OCIAuth{rec: OCIAuthRecord{AuthMethodRecord: newBase(identityID, policy, now), Type: ociAuthType, OCISettings: settings}}
}

func RestoreOCIAuth(rec *OCIAuthRecord) *OCIAuth { return &OCIAuth{rec: *rec} }

func (a *OCIAuth) Record() OCIAuthRecord        { return a.rec }
func (a *OCIAuth) ID() uuid.UUID                { return a.rec.ID }
func (a *OCIAuth) IdentityID() uuid.UUID        { return a.rec.IdentityID }
func (a *OCIAuth) Policy() mi.AccessTokenPolicy { return mi.RestoreAccessTokenPolicy(a.rec.Policy) }

// Update replaces the settings: every update names the tenancy, and leaving the usernames out
// clears them.
func (a *OCIAuth) Update(settings OCISettings, policy mi.AccessTokenPolicy) {
	a.rec.OCISettings = settings
	a.rec.Policy = policy.Record()
}

// CallerRefusal is nil when the caller may log in.
func (a *OCIAuth) CallerRefusal(caller OCICaller) *Refusal {
	if caller.CompartmentID != a.rec.TenancyOCID {
		return &Refusal{"tenancy_not_allowed", "Access denied: OCI account isn't part of tenancy."}
	}
	if allowed := a.rec.AllowedUsernames; allowed != nil && *allowed != "" && !listIncludes(*allowed, caller.Name) {
		return &Refusal{"username_not_allowed", "Access denied: OCI account username not allowed."}
	}
	return nil
}

var (
	ociIdentityHost   = regexp.MustCompile(`^identity\.([a-z]{2}-[a-z]+-[1-9])\.oraclecloud\.com$`)
	ociSignatureParam = regexp.MustCompile(`^([A-Za-z]+)\s*=\s*"([^"]*)"$`)
)

const ociSignatureScheme = "signature "

// IsOCIIdentityHost reports whether host is an OCI Identity endpoint. The signed request is
// replayed to this host, so anything else would let a caller point us elsewhere.
func IsOCIIdentityHost(host string) bool { return ociIdentityHost.MatchString(host) }

// OCISignerUserOCID is the user OCID from the keyId of a user API key signature
// (<tenancy-ocid>/<user-ocid>/<fingerprint>). It is empty for any other or malformed signature,
// including the security tokens instance and resource principals sign with.
func OCISignerUserOCID(authorization string) string {
	header := strings.TrimSpace(authorization)
	if len(header) < len(ociSignatureScheme) || !strings.EqualFold(header[:len(ociSignatureScheme)], ociSignatureScheme) {
		return ""
	}
	params := map[string]string{}
	for _, raw := range strings.Split(header[len(ociSignatureScheme):], ",") {
		match := ociSignatureParam.FindStringSubmatch(strings.TrimSpace(raw))
		if match == nil {
			return ""
		}
		name := strings.ToLower(match[1])
		if _, duplicate := params[name]; duplicate {
			return ""
		}
		params[name] = match[2]
	}
	segments := strings.Split(params["keyid"], "/")
	if len(segments) != 3 || segments[0] == "" || segments[1] == "" || segments[2] == "" {
		return ""
	}
	return segments[1]
}
