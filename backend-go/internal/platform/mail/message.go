package mail

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net/mail"
	"net/textproto"
	"strings"
	"time"
)

// buildMIME writes the message as it goes on the wire: an HTML body, inside multipart/mixed when
// there are attachments.
func buildMIME(from *mail.Address, to, subject, page string, attachments []Attachment, now time.Time) ([]byte, error) {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return nil, fmt.Errorf("mail: message id: %w", err)
	}
	domain := "localhost"
	if at := strings.LastIndex(from.Address, "@"); at >= 0 {
		domain = from.Address[at+1:]
	}

	var out bytes.Buffer
	header := func(name, value string) { fmt.Fprintf(&out, "%s: %s\r\n", name, value) }
	header("From", from.String())
	header("To", headerText(to))
	header("Subject", mime.QEncoding.Encode("utf-8", headerText(subject)))
	header("Message-ID", "<"+hex.EncodeToString(id[:])+"@"+domain+">")
	header("Date", now.Format(time.RFC1123Z))
	header("MIME-Version", "1.0")

	if len(attachments) == 0 {
		header("Content-Type", "text/html; charset=utf-8")
		header("Content-Transfer-Encoding", "quoted-printable")
		out.WriteString("\r\n")
		if err := writeQuotedPrintable(&out, page); err != nil {
			return nil, err
		}
		return out.Bytes(), nil
	}

	parts := multipart.NewWriter(&out)
	header("Content-Type", `multipart/mixed; boundary="`+parts.Boundary()+`"`)
	out.WriteString("\r\n")

	body, err := parts.CreatePart(textproto.MIMEHeader{
		"Content-Type":              {"text/html; charset=utf-8"},
		"Content-Transfer-Encoding": {"quoted-printable"},
	})
	if err != nil {
		return nil, err
	}
	var encoded bytes.Buffer
	if err := writeQuotedPrintable(&encoded, page); err != nil {
		return nil, err
	}
	if _, err := body.Write(encoded.Bytes()); err != nil {
		return nil, err
	}

	for _, attachment := range attachments {
		contentType := attachment.ContentType
		if contentType == "" {
			contentType = "application/octet-stream"
		}
		part, err := parts.CreatePart(textproto.MIMEHeader{
			"Content-Type":              {mime.FormatMediaType(contentType, map[string]string{"name": attachment.Filename})},
			"Content-Transfer-Encoding": {"base64"},
			"Content-Disposition":       {mime.FormatMediaType("attachment", map[string]string{"filename": attachment.Filename})},
		})
		if err != nil {
			return nil, err
		}
		text := base64.StdEncoding.EncodeToString(attachment.Content)
		for len(text) > 76 {
			if _, err := part.Write([]byte(text[:76] + "\r\n")); err != nil {
				return nil, err
			}
			text = text[76:]
		}
		if _, err := part.Write([]byte(text + "\r\n")); err != nil {
			return nil, err
		}
	}
	if err := parts.Close(); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

func writeQuotedPrintable(out *bytes.Buffer, text string) error {
	writer := quotedprintable.NewWriter(out)
	if _, err := writer.Write([]byte(text)); err != nil {
		return err
	}
	return writer.Close()
}

// headerText keeps a value on one header line so it cannot add headers of its own.
func headerText(value string) string {
	return strings.NewReplacer("\r", " ", "\n", " ").Replace(value)
}
