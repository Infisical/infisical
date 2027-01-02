package service

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/go-ldap/ldap/v3"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
)

const (
	ldapTimeout                  = 15 * time.Second
	ldapSearchTimeLimitSeconds   = 15
	ldapProviderActiveDirectory  = "active-directory"
	directoryGroupListLimit      = 50
	DirectoryMachineDefaultLimit = 50
	DirectoryMachineMaxLimit     = 200
	directoryMachinesCacheTTL    = 60 * time.Second
	ldapSecurityGroupFilter      = "(objectCategory=group)(groupType:1.2.840.113556.1.4.803:=2147483648)"
)

var (
	ldapURLPattern           = regexp.MustCompile(`^ldaps?://`)
	distinguishedNamePattern = regexp.MustCompile(`^(?:(?:[a-zA-Z0-9]+=[^,+="<>#;\\]+)(?:(?:\+[a-zA-Z0-9]+=[^,+="<>#;\\]+)*)(?:,(?:[a-zA-Z0-9]+=[^,+="<>#;\\]+)(?:(?:\+[a-zA-Z0-9]+=[^,+="<>#;\\]+)*))*)?$`)
	userPrincipalNamePattern = regexp.MustCompile(`^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9._-]+\.[a-zA-Z]{2,}$`)
)

// Cache is the keystore the lookups cache directory reads in.
type Cache interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
}

type ldapCredentials struct {
	Provider              string  `json:"provider"`
	URL                   string  `json:"url"`
	DN                    string  `json:"dn"`
	Password              string  `json:"password"`
	SSLRejectUnauthorized *bool   `json:"sslRejectUnauthorized,omitempty"`
	SSLCertificate        *string `json:"sslCertificate,omitempty"`
}

func parseLDAPCredentials(fields map[string]json.RawMessage) (*ldapCredentials, error) {
	c := &ldapCredentials{}
	if err := json.Unmarshal(fields["provider"], &c.Provider); err != nil || fields["provider"] == nil {
		return nil, errutil.Invalid("Required", "credentials", "provider")
	}
	if c.Provider != ldapProviderActiveDirectory {
		return nil, errutil.Invalid(fmt.Sprintf("Invalid enum value. Expected '%s', received '%s'", ldapProviderActiveDirectory, c.Provider), "credentials", "provider")
	}
	var err error
	if c.URL, err = requiredCredential(fields, "url", "URL"); err != nil {
		return nil, err
	}
	if !ldapURLPattern.MatchString(c.URL) {
		return nil, errutil.Invalid("Invalid LDAP URL", "credentials", "url")
	}
	if c.DN, err = requiredCredential(fields, "dn", "DN/UPN"); err != nil {
		return nil, err
	}
	if !distinguishedNamePattern.MatchString(c.DN) && !userPrincipalNamePattern.MatchString(c.DN) {
		return nil, errutil.Invalid("Invalid DN/UPN format", "credentials", "dn")
	}
	if c.Password, err = requiredCredential(fields, "password", "Password"); err != nil {
		return nil, err
	}
	if raw := fields["sslRejectUnauthorized"]; raw != nil {
		if err := json.Unmarshal(raw, &c.SSLRejectUnauthorized); err != nil || c.SSLRejectUnauthorized == nil {
			return nil, errutil.Invalid("Expected boolean", "credentials", "sslRejectUnauthorized")
		}
	}
	if raw := fields["sslCertificate"]; raw != nil {
		var certificate *string
		if err := json.Unmarshal(raw, &certificate); err != nil || certificate == nil {
			return nil, errutil.Invalid("Expected string", "credentials", "sslCertificate")
		}
		if trimmed := strings.TrimSpace(*certificate); trimmed != "" {
			c.SSLCertificate = &trimmed
		}
	}
	return c, nil
}

func (l *Lookups) validateLDAPCredentials(ctx context.Context, method string, fields map[string]json.RawMessage) ([]byte, error) {
	if method != "simple-bind" {
		return nil, invalidMethod("simple-bind")
	}
	credentials, err := parseLDAPCredentials(fields)
	if err != nil {
		return nil, err
	}
	if l.deps.Dial == nil {
		return nil, errutil.NotImplemented("The app connection egress dialer is not available").WithShownMessage()
	}
	conn, err := l.bindLDAP(ctx, credentials)
	if err != nil {
		message := err.Error()
		if blocked := egressMessage(err); blocked != "" {
			message = blocked
		}
		message = strings.ReplaceAll(message, credentials.Password, "********************")
		return nil, errutil.BadRequest("Unable to validate connection: %s", message)
	}
	closeQuietly(conn)
	return json.Marshal(credentials)
}

// ldapStageError prefixes a failure with the step that failed, in the words the TS LDAP client uses.
type ldapStageError struct {
	stage string
	err   error
}

func (e ldapStageError) Error() string { return e.stage + e.err.Error() }

func (e ldapStageError) Unwrap() error { return e.err }

// bindLDAP connects through the egress dialer (TLS for ldaps://) and binds as the connection's DN.
func (l *Lookups) bindLDAP(ctx context.Context, c *ldapCredentials) (*ldap.Conn, error) {
	target, err := url.Parse(c.URL)
	if err != nil {
		return nil, ldapStageError{"Connection Error - ", err}
	}
	secure := target.Scheme == "ldaps"
	port := target.Port()
	if port == "" {
		port = "389"
		if secure {
			port = "636"
		}
	}
	dialCtx, cancel := context.WithTimeout(ctx, ldapTimeout)
	defer cancel()
	raw, err := l.deps.Dial(dialCtx, "tcp", net.JoinHostPort(target.Hostname(), port))
	if err != nil {
		return nil, ldapStageError{"Connection Error - ", err}
	}
	if secure {
		certificate := ""
		if c.SSLCertificate != nil {
			certificate = *c.SSLCertificate
		}
		tlsConfig, err := customTLS(certificate, c.SSLRejectUnauthorized)
		if err != nil {
			closeQuietly(raw)
			return nil, err
		}
		if tlsConfig == nil {
			tlsConfig = &tls.Config{MinVersion: tls.VersionTLS12}
		}
		tlsConfig.ServerName = target.Hostname()
		secured := tls.Client(raw, tlsConfig)
		if err := secured.HandshakeContext(dialCtx); err != nil {
			closeQuietly(raw)
			return nil, ldapStageError{"Connection Error - ", err}
		}
		raw = secured
	}
	conn := ldap.NewConn(raw, secure)
	conn.Start()
	conn.SetTimeout(ldapTimeout)
	if err := conn.Bind(c.DN, c.Password); err != nil {
		closeQuietly(conn)
		return nil, ldapStageError{"Bind Error: ", err}
	}
	return conn, nil
}

// DirectoryMachine is a computer read from Active Directory, offered as a sync's target host.
type DirectoryMachine struct {
	Hostname string `json:"hostname"`
}

// DirectoryGroup is an Active Directory security group.
type DirectoryGroup struct {
	SID  string
	Name string
}

func (l *Lookups) ListLDAPMachines(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, search string, limit int) ([]DirectoryMachine, error) {
	var credentials ldapCredentials
	if _, err := l.connectDirect(ctx, actor, models.AppLDAP, connectionID, &credentials); err != nil {
		return nil, err
	}
	key := keystore.PrefixLdapDirectoryMachines(connectionID.String(), strings.ToLower(search), int64(limit))
	if l.deps.Cache != nil {
		if cached, err := l.deps.Cache.GetItem(ctx, key); err == nil && cached != "" {
			var machines []DirectoryMachine
			if json.Unmarshal([]byte(cached), &machines) == nil {
				return machines, nil
			}
		}
	}
	filter := "(objectCategory=computer)"
	if search != "" {
		escaped := ldap.EscapeFilter(search)
		filter = fmt.Sprintf("(&(objectCategory=computer)(|(cn=%s*)(dNSHostName=%s*)))", escaped, escaped)
	}
	domain, err := bindDomain(credentials.DN)
	if err != nil {
		return nil, err
	}
	entries, err := l.searchDomain(ctx, &credentials, domain, filter, []string{"cn", "dNSHostName"}, min(limit, DirectoryMachineMaxLimit))
	if err != nil {
		return nil, err
	}
	machines := make([]DirectoryMachine, 0, len(entries))
	for _, entry := range entries {
		hostname := entry.GetEqualFoldAttributeValue("dNSHostName")
		if hostname == "" {
			hostname = entry.GetEqualFoldAttributeValue("cn")
		}
		if hostname != "" {
			machines = append(machines, DirectoryMachine{Hostname: hostname})
		}
	}
	if l.deps.Cache != nil {
		if encoded, err := json.Marshal(machines); err == nil {
			if err := l.deps.Cache.SetItemWithExpiry(ctx, key, directoryMachinesCacheTTL, string(encoded)); err != nil {
				l.logger.WarnContext(ctx, "LDAP machine cache write failed", "key", key, "error", err)
			}
		}
	}
	return machines, nil
}

func (l *Lookups) ListLDAPGroups(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, search string) ([]DirectoryGroup, bool, error) {
	var credentials ldapCredentials
	connection, err := l.connectDirect(ctx, actor, models.AppLDAP, connectionID, &credentials)
	if err != nil {
		return nil, false, err
	}
	if credentials.Provider != "" && credentials.Provider != ldapProviderActiveDirectory {
		return nil, false, errutil.BadRequest("The LDAP connection '%s' uses the '%s' provider. Group search reads Active Directory security groups, so it requires an Active Directory connection.", connection.Name, credentials.Provider)
	}
	filter := "(&" + ldapSecurityGroupFilter + ")"
	if search != "" {
		escaped := ldap.EscapeFilter(search)
		filter = fmt.Sprintf("(&%s(|(cn=*%s*)(sAMAccountName=*%s*)))", ldapSecurityGroupFilter, escaped, escaped)
	}
	domain, err := bindDomain(credentials.DN)
	if err != nil {
		return nil, false, err
	}
	entries, err := l.searchDomain(ctx, &credentials, domain, filter, []string{"cn", "objectSid"}, directoryGroupListLimit+1)
	if err != nil {
		return nil, false, activeDirectoryError(connection.Name, err)
	}
	groups := make([]DirectoryGroup, 0, min(len(entries), directoryGroupListLimit))
	for _, entry := range entries[:min(len(entries), directoryGroupListLimit)] {
		sid, ok := sidString(entry.GetEqualFoldRawAttributeValue("objectSid"))
		if ok {
			groups = append(groups, DirectoryGroup{SID: sid, Name: entry.GetEqualFoldAttributeValue("cn")})
		}
	}
	return groups, len(entries) > directoryGroupListLimit, nil
}

func activeDirectoryError(connectionName string, err error) error {
	var refusal *errutil.Error
	if errors.As(err, &refusal) && refusal.Status == 504 {
		return errutil.GatewayTimeout("Could not search Active Directory with the LDAP connection '%s': %s Try again.", connectionName, refusal.Message)
	}
	details := ""
	if errors.As(err, &refusal) && refusal.Status == 400 {
		details = " Details: " + refusal.Message
	}
	return errutil.BadRequest("Could not search Active Directory with the LDAP connection '%s'. Check that the directory is reachable and the connection's credentials are valid.%s", connectionName, details)
}

// searchDomain searches the bound account's domain, rooted at the directory's default naming
// context, accepting a partial result when the server stops at the size limit.
func (l *Lookups) searchDomain(ctx context.Context, c *ldapCredentials, domain, filter string, attributes []string, sizeLimit int) ([]*ldap.Entry, error) {
	if l.deps.Dial == nil {
		return nil, errutil.NotImplemented("The app connection egress dialer is not available").WithShownMessage()
	}
	conn, err := l.bindLDAP(ctx, c)
	if err != nil {
		return nil, errutil.InternalServer("Failed to connect to the directory").WithErr(err)
	}
	defer closeQuietly(conn)
	baseDN := domainBaseDN(domain)
	root, err := conn.Search(ldap.NewSearchRequest("", ldap.ScopeBaseObject, ldap.NeverDerefAliases, 1, ldapSearchTimeLimitSeconds, false,
		"(objectClass=*)", []string{"defaultNamingContext"}, nil))
	if err == nil && len(root.Entries) > 0 {
		if naming := root.Entries[0].GetEqualFoldAttributeValue("defaultNamingContext"); naming != "" {
			baseDN = naming
		}
	} else if err != nil {
		l.logger.WarnContext(ctx, "Unable to read the directory's naming context", "domain", domain, "error", err)
	}
	result, err := conn.Search(ldap.NewSearchRequest(baseDN, ldap.ScopeWholeSubtree, ldap.NeverDerefAliases, sizeLimit, ldapSearchTimeLimitSeconds, false,
		filter, attributes, nil))
	switch {
	case err == nil:
		return result.Entries, nil
	case ldap.IsErrorWithCode(err, ldap.LDAPResultSizeLimitExceeded):
		return result.Entries, nil
	case ldap.IsErrorWithCode(err, ldap.LDAPResultTimeLimitExceeded), ldap.IsErrorWithCode(err, ldap.ErrorNetwork) && strings.Contains(err.Error(), "timeout"):
		return nil, errutil.GatewayTimeout("The directory did not answer within %d seconds.", ldapSearchTimeLimitSeconds)
	default:
		return nil, errutil.BadRequest("Unable to read from the directory: %s", err.Error())
	}
}

// bindDomain is the domain of the bind identity: a UPN's suffix, or a DN's DC components.
func bindDomain(dn string) (string, error) {
	trimmed := strings.TrimSpace(dn)
	if userPrincipalNamePattern.MatchString(trimmed) {
		return strings.ToLower(trimmed[strings.LastIndex(trimmed, "@")+1:]), nil
	}
	var labels []string
	for _, part := range strings.Split(trimmed, ",") {
		part = strings.TrimSpace(part)
		if strings.HasPrefix(strings.ToLower(part), "dc=") {
			labels = append(labels, strings.ToLower(part[3:]))
		}
	}
	if len(labels) == 0 {
		return "", errutil.BadRequest("Unable to determine the domain from the LDAP connection's DN. Use a distinguished name containing DC components, or a user principal name like user@domain.com")
	}
	return strings.Join(labels, "."), nil
}

func domainBaseDN(domain string) string {
	var parts []string
	for _, label := range strings.Split(domain, ".") {
		if label != "" {
			parts = append(parts, "DC="+label)
		}
	}
	return strings.Join(parts, ",")
}

// sidString renders a binary Windows security identifier as S-R-A-S1-S2-...
func sidString(raw []byte) (string, bool) {
	if len(raw) < 8 || len(raw) != 8+int(raw[1])*4 {
		return "", false
	}
	var authority uint64
	for _, b := range raw[2:8] {
		authority = authority<<8 | uint64(b)
	}
	parts := []string{"S", strconv.Itoa(int(raw[0])), strconv.FormatUint(authority, 10)}
	for i := 0; i < int(raw[1]); i++ {
		parts = append(parts, strconv.FormatUint(uint64(binary.LittleEndian.Uint32(raw[8+i*4:])), 10))
	}
	return strings.Join(parts, "-"), true
}
