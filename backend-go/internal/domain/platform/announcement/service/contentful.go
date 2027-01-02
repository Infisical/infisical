package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/announcement/models"
)

const ContentfulTimeout = 5 * time.Second

type HTTPClient interface {
	Do(*http.Request) (*http.Response, error)
}

type Contentful struct {
	client                    HTTPClient
	space, environment, token string
}

func NewContentful(client HTTPClient, space, environment, token string) *Contentful {
	return &Contentful{client: client, space: space, environment: environment, token: token}
}

type contentfulID struct {
	ID string `json:"id"`
}

type contentfulResponse struct {
	Items []struct {
		Sys    contentfulID
		Fields struct {
			Title, Body, Published string
			Link, LinkLabel        *string
			Image                  struct{ Sys contentfulID }
		}
	}
	Includes struct {
		Asset []struct {
			Sys    contentfulID
			Fields struct{ File struct{ URL string } }
		}
	}
}

func (c *Contentful) FetchRecent(ctx context.Context) ([]models.Announcement, error) {
	if c.space == "" || c.token == "" {
		return nil, nil
	}
	endpoint := "https://cdn.contentful.com/spaces/" + url.PathEscape(c.space) + "/environments/" + url.PathEscape(c.environment) + "/entries"
	query := url.Values{"content_type": {"featureUpdate"}, "order": {"-fields.published"}, "limit": {fmt.Sprint(recentLimit)}, "include": {"1"}}
	ctx, cancel := context.WithTimeout(ctx, ContentfulTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint+"?"+query.Encode(), nil)
	if err != nil {
		return nil, errors.New("invalid Contentful request")
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	for attempt := range 4 {
		rows, retry, err := c.fetch(req.Clone(ctx))
		if err == nil || !retry || attempt == 3 {
			return rows, err
		}
		timer := time.NewTimer(200 * time.Millisecond << attempt)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
	return nil, errors.New("Contentful retries exhausted")
}

func (c *Contentful) fetch(req *http.Request) (rows []models.Announcement, retry bool, fetchErr error) {
	resp, err := c.client.Do(req)
	if err != nil {
		return nil, true, errors.New("could not reach Contentful")
	}
	defer func() {
		if err := resp.Body.Close(); err != nil && fetchErr == nil {
			rows, fetchErr = nil, errors.New("could not close Contentful response")
		}
	}()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500, fmt.Errorf("Contentful returned HTTP %d", resp.StatusCode)
	}
	var data contentfulResponse
	raw, err := io.ReadAll(resp.Body)
	if err != nil || json.Unmarshal(raw, &data) != nil || data.Items == nil {
		return nil, false, errors.New("invalid Contentful response")
	}
	assets := make(map[string]string, len(data.Includes.Asset))
	for i := range data.Includes.Asset {
		asset := &data.Includes.Asset[i]
		addr := asset.Fields.File.URL
		if strings.HasPrefix(addr, "//") {
			addr = "https:" + addr
		}
		if addr != "" {
			assets[asset.Sys.ID] = addr
		}
	}
	rows = make([]models.Announcement, 0, len(data.Items))
	for i := range data.Items {
		item := &data.Items[i]
		f := &item.Fields
		if f.Title == "" || f.Body == "" || f.Published == "" {
			continue
		}
		var image *string
		if id := f.Image.Sys.ID; id != "" {
			if addr, ok := assets[id]; ok {
				image = &addr
			}
		}
		rows = append(rows, models.Announcement{ID: item.Sys.ID, Title: f.Title, Body: f.Body, Published: f.Published, Link: sanitizeLink(f.Link), LinkLabel: f.LinkLabel, ImageURL: image})
	}
	return rows, false, nil
}
