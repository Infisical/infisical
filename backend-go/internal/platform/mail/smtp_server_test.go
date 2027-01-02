package mail_test

import (
	"bufio"
	"encoding/base64"
	"net"
	"strings"
	"sync"
	"testing"
)

// smtpServer is a minimal in-process SMTP server that records what a client sent.
type smtpServer struct {
	listener net.Listener
	// rejectRecipients are refused at RCPT TO.
	rejectRecipients []string
	// acceptTokens are the XOAUTH2 bearer tokens accepted; nil accepts any AUTH.
	acceptTokens []string

	mu           sync.Mutex
	authCommands []string
	recipients   []string
	messages     []string
	heloNames    []string
}

func startSMTPServer(t *testing.T) *smtpServer {
	t.Helper()
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &smtpServer{listener: listener}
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
	defer conn.Close() //nolint:errcheck // test server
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
			reply("250-test\r\n250 AUTH PLAIN LOGIN XOAUTH2")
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
			s.record(func() { s.messages = append(s.messages, message.String()) })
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

func contains(list []string, item string) bool {
	for _, candidate := range list {
		if candidate == item {
			return true
		}
	}
	return false
}
