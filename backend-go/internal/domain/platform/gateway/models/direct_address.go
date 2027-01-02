package models

import (
	"net"
	"regexp"
	"strconv"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

var dnsLabel = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)

// DirectAddress is a gateway's host:port for direct connections. It lands in copy-and-run deploy
// commands, so a host carrying shell syntax must not pass.
type DirectAddress struct {
	host string
	port int
}

func (a DirectAddress) Host() string { return a.host }
func (a DirectAddress) Port() int    { return a.port }

// NewDirectAddress parses host:port. Errors never echo the address: it can arrive shaped like a connection string.
func NewDirectAddress(address string) (DirectAddress, error) {
	invalidFormat := errutil.BadRequest("Gateway direct address must use the host:port format, such as gateway.internal:8443")
	if strings.ContainsAny(address, "@/?# \t\r\n\\") {
		return DirectAddress{}, invalidFormat
	}
	host, portText, err := net.SplitHostPort(address)
	if err != nil || host == "" || portText == "" {
		return DirectAddress{}, invalidFormat
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		return DirectAddress{}, invalidFormat
	}
	if port < 1 || port > 65535 {
		return DirectAddress{}, errutil.BadRequest("Gateway direct address must include a port from 1 to 65535")
	}
	if !isValidHost(host) {
		return DirectAddress{}, errutil.BadRequest("Gateway direct address host must be an IP address or a DNS hostname")
	}
	return DirectAddress{host: host, port: port}, nil
}

func isValidHost(host string) bool {
	if net.ParseIP(host) != nil {
		return true
	}
	if len(host) > 253 {
		return false
	}
	for _, label := range strings.Split(strings.TrimSuffix(host, "."), ".") {
		if !dnsLabel.MatchString(label) {
			return false
		}
	}
	return true
}
