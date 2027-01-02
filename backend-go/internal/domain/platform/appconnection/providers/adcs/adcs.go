package adcs

import (
	"context"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	provider   = models.ProviderADCS
	ntlm       = "username-password"
	kerberos   = "kerberos"
	kdcMessage = "KDC Address must be a host name or IP address, optionally followed by a port from 1 to 65535"
)

var (
	realmPattern = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	kdcPattern   = regexp.MustCompile(`^[A-Za-z0-9._:\[\]-]*$`)
	bracketedKDC = regexp.MustCompile(`^\[[^\]]+\](?::(.*))?$`)
	portPattern  = regexp.MustCompile(`^\d{1,5}$`)
	spnPattern   = regexp.MustCompile(`^([A-Za-z0-9-]+/[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*)?$`)
)

func init() {
	host := credschema.Required("host", "CA host required")
	username := credschema.Required("username", "Username required")
	password := credschema.Required("password", "Password required")
	host.Max, username.Max, password.Max = 255, 255, 255
	base := []credschema.Field{host, username, password}
	realm := credschema.Required("realm", "Realm required")
	realm.Max, realm.Pattern, realm.PatternMsg = 255, realmPattern, "Realm must be a DNS domain name, such as CORP.EXAMPLE.COM"
	kdc := credschema.Field{Name: "kdcAddress", Kind: credschema.String, Trim: true, Optional: true, Max: 255, Pattern: kdcPattern, PatternMsg: kdcMessage, Check: checkKDCPort}
	spn := credschema.Field{Name: "spn", Kind: credschema.String, Trim: true, Optional: true, Max: 500, Pattern: spnPattern, PatternMsg: "SPN must look like host/ca01.corp.example.com, without a realm"}
	krb := append(append([]credschema.Field{}, base...), realm, kdc, spn)
	realm.Optional = true
	registry.Register(registry.Definition{App: provider, OptionName: "ADCS", SupportsGateways: true, RequiresGateway: true,
		Methods: []registry.Method{
			{Method: ntlm, Name: "Username and Password", Credentials: credschema.Object{Fields: base}, Sanitized: []string{"host", "username"}, HandsCredentialsToGateway: true},
			{Method: kerberos, Name: "Kerberos", Credentials: credschema.Object{Fields: krb}, Sanitized: []string{"host", "username", "realm", "kdcAddress", "spn"}, HandsCredentialsToGateway: true},
		},
		UpdateCredentials: []credschema.Object{{Fields: append(append([]credschema.Field{}, base...), realm, kdc, spn)}},
		Validate:          validate, Routes: routes,
	})
}

func checkKDCPort(raw any) string {
	value, ok := raw.(string)
	if !ok {
		return kdcMessage
	}
	var port string
	switch {
	case strings.HasPrefix(value, "[") && strings.Contains(value, "]:"):
		m := bracketedKDC.FindStringSubmatch(value)
		if len(m) != 2 {
			return kdcMessage
		}
		port = m[1]
	case strings.Count(value, ":") == 1:
		_, port, _ = strings.Cut(value, ":")
	default:
		return ""
	}
	n, err := strconv.Atoi(port)
	if err != nil || !portPattern.MatchString(port) || n < 1 || n > 65535 {
		return kdcMessage
	}
	return ""
}

func validate(_ context.Context, _ *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
	if in.Method == kerberos {
		user, realm := in.Credentials.String("username"), strings.ToUpper(in.Credentials.String("realm"))
		if realm == "" {
			return nil, errutil.BadRequest("Invalid credential format for ADCS Connection with method '%s'", in.Method)
		}
		if strings.Contains(user, `\`) {
			return nil, errutil.BadRequest("Enter the pre-Windows 2000 logon name without a domain, such as svc-pki.")
		}
		if at := strings.LastIndexByte(user, '@'); at >= 0 && !strings.EqualFold(user[at+1:], realm) {
			return nil, errutil.BadRequest("Username '%s' doesn't match Realm '%s'. Use the pre-Windows 2000 logon name.", user, realm)
		}
	}
	return nil, gatewayUnavailable()
}

func gatewayUnavailable() error {
	return errutil.NotImplemented("ADCS connections require a gateway, and gateway routing is not available in this build yet").WithShownMessage()
}

type request struct {
	ConnectionID string  `path:"connectionId"`
	CAName       *string `query:"caName"`
}

type response struct {
	Templates []struct {
		Name string `json:"name"`
	} `json:"templates"`
}

func routes(r *route.Router, deps *registry.RouteDeps) {
	route.Register(r, route.Route[request, response]{
		Method: http.MethodGet, Path: "/{connectionId}/certificate-templates", OperationID: "listAdcsCertificateTemplates",
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth), RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *request) (*response, error) {
			if err := registry.ValidateLookupID(req.ConnectionID); err != nil {
				return nil, err
			}
			if req.CAName != nil && strings.TrimSpace(*req.CAName) == "" {
				return nil, &errutil.ValidationError{Issues: []errutil.Issue{{Code: "too_small", Message: "String must contain at least 1 character(s)", Path: []any{"caName"}}}}
			}
			lookup := registry.LookupRequest{ConnectionID: req.ConnectionID}
			if _, err := lookup.Connect(ctx, deps, provider); err != nil {
				return nil, err
			}
			return nil, gatewayUnavailable()
		},
	})
}
