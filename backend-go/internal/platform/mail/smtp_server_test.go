package mail_test

import (
	"bufio"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"math/big"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
)

// smtpServer is a minimal in-process SMTP server that records what a client sent.
type smtpServer struct {
	listener net.Listener
	// rejectRecipients are refused at RCPT TO.
	rejectRecipients []string
	// acceptTokens are the XOAUTH2 bearer tokens accepted; nil accepts any AUTH.
	acceptTokens []string
	// tls, when set, is offered through STARTTLS, or spoken from the first byte with implicitTLS.
	tls         *tls.Config
	implicitTLS bool

	mu           sync.Mutex
	authCommands []string
	recipients   []string
	messages     []string
	heloNames    []string
	// encrypted has one entry per message: whether it arrived over TLS.
	encrypted []bool
}

func startSMTPServer(t *testing.T) *smtpServer {
	t.Helper()
	return startSMTPServerWith(t, &smtpServer{})
}

// startTLSSMTPServer serves with a certificate for 127.0.0.1 and returns that certificate as PEM.
func startTLSSMTPServer(t *testing.T, implicitTLS bool) (server *smtpServer, certPEM string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "smtp test"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	config := &tls.Config{
		Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}},
		MinVersion:   tls.VersionTLS12,
	}
	server = startSMTPServerWith(t, &smtpServer{tls: config, implicitTLS: implicitTLS})
	return server, string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}

func startSMTPServerWith(t *testing.T, server *smtpServer) *smtpServer {
	t.Helper()
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server.listener = listener
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go server.serve(conn)
		}
	}()
	return server
}

func (s *smtpServer) port() int { return s.listener.Addr().(*net.TCPAddr).Port }

func (s *smtpServer) serve(conn net.Conn) {
	defer func() { _ = conn.Close() }()
	encrypted := false
	if s.implicitTLS {
		conn, encrypted = tls.Server(conn, s.tls), true
	}
	reader := bufio.NewReader(conn)
	reply := func(line string) { _, _ = conn.Write([]byte(line + "\r\n")) }
	reply("220 test ESMTP")
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.TrimRight(line, "\r\n")
		command := strings.ToUpper(line)
		switch {
		case strings.HasPrefix(command, "EHLO"):
			s.record(func() { s.heloNames = append(s.heloNames, strings.TrimSpace(line[4:])) })
			if s.tls != nil && !encrypted {
				reply("250-test\r\n250-STARTTLS\r\n250 AUTH PLAIN LOGIN XOAUTH2")
				continue
			}
			reply("250-test\r\n250 AUTH PLAIN LOGIN XOAUTH2")
		case command == "STARTTLS" && s.tls != nil && !encrypted:
			reply("220 ready")
			conn, encrypted = tls.Server(conn, s.tls), true
			reader = bufio.NewReader(conn)
		case strings.HasPrefix(command, "AUTH"):
			fields := strings.Fields(line)
			decoded := ""
			if len(fields) == 3 {
				raw, _ := base64.StdEncoding.DecodeString(fields[2])
				decoded = string(raw)
			}
			s.record(func() { s.authCommands = append(s.authCommands, fields[1]+" "+decoded) })
			if s.acceptTokens == nil || s.tokenAccepted(decoded) {
				reply("235 ok")
				continue
			}
			reply("334 " + base64.StdEncoding.EncodeToString([]byte(`{"status":"401"}`)))
			if _, err := reader.ReadString('\n'); err != nil {
				return
			}
			reply("535 5.7.8 Username and Password not accepted")
		case strings.HasPrefix(command, "MAIL FROM"):
			reply("250 ok")
		case strings.HasPrefix(command, "RCPT TO"):
			address := strings.Trim(line[strings.Index(line, ":")+1:], "<> ")
			if contains(s.rejectRecipients, address) {
				reply("550 no such user")
				continue
			}
			s.record(func() { s.recipients = append(s.recipients, address) })
			reply("250 ok")
		case command == "DATA":
			reply("354 go ahead")
			var message strings.Builder
			for {
				dataLine, err := reader.ReadString('\n')
				if err != nil {
					return
				}
				if dataLine == ".\r\n" {
					break
				}
				message.WriteString(dataLine)
			}
			s.record(func() {
				s.messages = append(s.messages, message.String())
				s.encrypted = append(s.encrypted, encrypted)
			})
			reply("250 queued")
		case command == "QUIT":
			reply("221 bye")
			return
		default:
			reply("250 ok")
		}
	}
}

func (s *smtpServer) tokenAccepted(authCommand string) bool {
	for _, token := range s.acceptTokens {
		if strings.Contains(authCommand, "auth=Bearer "+token+"\x01") {
			return true
		}
	}
	return false
}

func (s *smtpServer) record(change func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	change()
}

func (s *smtpServer) snapshot() (auth, recipients, messages, helo []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.authCommands...), append([]string(nil), s.recipients...),
		append([]string(nil), s.messages...), append([]string(nil), s.heloNames...)
}

func (s *smtpServer) encryptedMessages() []bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]bool(nil), s.encrypted...)
}

func contains(list []string, item string) bool {
	for _, candidate := range list {
		if candidate == item {
			return true
		}
	}
	return false
}
