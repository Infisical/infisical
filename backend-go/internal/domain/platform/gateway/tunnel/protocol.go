// Package tunnel opens connections to a gateway: TLS to a relay (or TCP to the gateway's direct
// address), then mTLS to the gateway inside it. It is the only code that opens a socket to a
// gateway or relay. Spec: ee/clients/gateway-tunnel/client.ts and ee/data-access/gateway-load-cache.ts.
package tunnel

// Protocol selects what the gateway does with a tunnel, announced by ALPN.
type Protocol string

const (
	ProtocolHTTP                   Protocol = "http"
	ProtocolTCP                    Protocol = "tcp"
	ProtocolPing                   Protocol = "ping"
	ProtocolHealth                 Protocol = "health"
	ProtocolPAM                    Protocol = "pam"
	ProtocolPAMRDPBrowser          Protocol = "pam-rdp-browser"
	ProtocolPAMSessionCancellation Protocol = "pam-session-cancellation"
	ProtocolPKCS11                 Protocol = "pkcs11"
	ProtocolADCS                   Protocol = "adcs"
	ProtocolDiscovery              Protocol = "discovery"
	ProtocolConnectionTest         Protocol = "connection-test"
	ProtocolWinRM                  Protocol = "winrm"
	ProtocolSQL                    Protocol = "sql"
)

func (p Protocol) alpn() []string {
	switch p {
	case ProtocolHTTP:
		return []string{"infisical-http-proxy"}
	case ProtocolTCP:
		return []string{"infisical-tcp-proxy"}
	case ProtocolPing:
		return []string{"infisical-ping"}
	case ProtocolHealth:
		// Gateways that predate the health protocol answer a ping instead.
		return []string{"infisical-health", "infisical-ping"}
	case ProtocolPAM:
		return []string{"infisical-pam-proxy"}
	case ProtocolPAMRDPBrowser:
		return []string{"infisical-pam-rdp-browser"}
	case ProtocolPAMSessionCancellation:
		return []string{"infisical-pam-session-cancellation"}
	case ProtocolPKCS11:
		return []string{"infisical-pkcs11"}
	case ProtocolADCS:
		return []string{"infisical-adcs"}
	case ProtocolDiscovery:
		return []string{"infisical-discovery"}
	case ProtocolConnectionTest:
		return []string{"infisical-connection-test"}
	case ProtocolWinRM:
		return []string{"infisical-winrm"}
	case ProtocolSQL:
		return []string{"infisical-sql"}
	}
	return nil
}
