package tunnel

import (
	"errors"
	"io"
	"net"
	"os"
	"syscall"
)

// nodeMessage spells common socket failures the way Node does, because the TS backend puts Node's
// text in the messages clients see ("TLS connection error: connect ECONNREFUSED 10.0.0.1:8443").
func nodeMessage(err error) string {
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) && dnsErr.IsNotFound {
		return "getaddrinfo ENOTFOUND " + dnsErr.Name
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) {
		address := ""
		if opErr.Addr != nil {
			address = " " + opErr.Addr.String()
		}
		switch {
		case errors.Is(err, syscall.ECONNREFUSED):
			return "connect ECONNREFUSED" + address
		case errors.Is(err, syscall.EHOSTUNREACH):
			return "connect EHOSTUNREACH" + address
		case errors.Is(err, syscall.ENETUNREACH):
			return "connect ENETUNREACH" + address
		case errors.Is(err, syscall.ECONNRESET):
			return "read ECONNRESET"
		case errors.Is(err, os.ErrDeadlineExceeded) && opErr.Op == "dial":
			return "connect ETIMEDOUT" + address
		}
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return "Client network socket disconnected before secure TLS connection was established"
	}
	return err.Error()
}
