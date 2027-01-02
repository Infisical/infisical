package service

import (
	"context"
	"encoding/xml"
	"errors"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

const kempDefaultPort = 8443

type KempVirtualService struct {
	ID       string
	Name     string
	Address  string
	Port     int
	Protocol string
}

type kempCredentials struct {
	Hostname              string
	Port                  *int
	Username              string
	Password              string
	SSLCertificate        string
	SSLRejectUnauthorized *bool
}

func (l *Lookups) ListKempVirtualServices(ctx context.Context, actor *auth.Identity, id uuid.UUID) ([]KempVirtualService, error) {
	var credentials kempCredentials
	if _, err := l.connectDirect(ctx, actor, models.AppKempLoadMaster, id, &credentials); err != nil {
		return nil, err
	}
	tlsConfig, err := customTLS(credentials.SSLCertificate, credentials.SSLRejectUnauthorized)
	if err != nil {
		return nil, err
	}
	port := kempDefaultPort
	if credentials.Port != nil {
		port = *credentials.Port
	}
	host := net.JoinHostPort(strings.Trim(credentials.Hostname, "[]"), strconv.Itoa(port))
	var raw []byte
	if err := l.doJSON(ctx, httpCall{
		URL: "https://" + host + "/access/listvs", Headers: basic(credentials.Username, credentials.Password),
		TLS: tlsConfig, Timeout: 30 * time.Second,
	}, &raw); err != nil {
		if errors.Is(err, egress.ErrBlocked) {
			return nil, errutil.BadRequest("Local IPs not allowed as URL")
		}
		return nil, upstreamFailure("Kemp LoadMaster", err)
	}
	return parseKempVirtualServices(raw)
}

func parseKempVirtualServices(raw []byte) ([]KempVirtualService, error) {
	var response struct {
		XMLName  xml.Name `xml:"Response"`
		Status   string   `xml:"stat,attr"`
		Code     string   `xml:"code,attr"`
		Error    string   `xml:"Error"`
		Services []struct {
			Index     string
			NickName  string
			VSAddress string
			VSPort    string
			Protocol  string
		} `xml:"Success>Data>VS"`
	}
	if err := xml.Unmarshal(raw, &response); err != nil || response.Status != "200" || response.Code != "ok" {
		message := strings.TrimSpace(response.Error)
		if message == "" {
			message = "the LoadMaster rejected the request"
		}
		return nil, errutil.BadRequest("Unable to list Virtual Services: %s", message)
	}
	services := make([]KempVirtualService, 0, len(response.Services))
	for _, entry := range response.Services {
		id := strings.TrimSpace(entry.Index)
		if id == "" {
			continue
		}
		port, err := strconv.Atoi(strings.TrimSpace(entry.VSPort))
		if err != nil {
			port = 0
		}
		services = append(services, KempVirtualService{
			ID: id, Name: strings.TrimSpace(entry.NickName), Address: strings.TrimSpace(entry.VSAddress),
			Port: port, Protocol: strings.TrimSpace(entry.Protocol),
		})
	}
	return services, nil
}
