package egress

import (
	"errors"
	"strings"
)

// URLRefusedMessage is what the TypeScript backend answers when a URL points at an internal address.
const URLRefusedMessage = "Local IPs not allowed as URL"

// HostRefusal describes a refused connection to a host that is not a URL (a database, an LDAP
// server), for the 400 a client sees.
type HostRefusal struct {
	// Host is what the user entered.
	Host string
	// IsCloud drops the hint about the environment variable, which only a self-hoster can set.
	IsCloud bool
	// IsDynamicSecret names DYNAMIC_SECRET_ALLOW_INTERNAL_IP in the hint instead of
	// ALLOW_INTERNAL_IP_CONNECTIONS.
	IsDynamicSecret bool
}

// Message returns the TypeScript backend's message for a dial refused by the policy, and false
// when err is some other failure.
func (r HostRefusal) Message(err error) (string, bool) {
	switch {
	case errors.Is(err, ErrReserved):
		return "The host " + r.Host + " belongs to a service that is in-use by Infisical, such as the Infisical database or Redis instance. You cannot use hosts that are in-use by Infisical.", true
	case errors.Is(err, ErrBlocked):
		host, _, _ := strings.Cut(strings.ToLower(r.Host), ":")
		if host == "localhost" || host == "host.docker.internal" {
			return "Local host IP addresses (" + host + ") are not allowed." + r.selfHostHint("local host"), true
		}
		return "Private IP addresses (" + host + ") are not allowed." + r.selfHostHint("private"), true
	}
	return "", false
}

func (r HostRefusal) selfHostHint(kind string) string {
	if r.IsCloud {
		return ""
	}
	variable := "ALLOW_INTERNAL_IP_CONNECTIONS"
	if r.IsDynamicSecret {
		variable = "DYNAMIC_SECRET_ALLOW_INTERNAL_IP"
	}
	// The doubled quotes are in the TypeScript message.
	return " If you are self-hosting, you can allow " + kind + " IP addresses by setting the ''" + variable + "'' environment variable to 'true' on your instance."
}
