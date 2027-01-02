package safehttp

import (
	"context"
	"net/http"
	"net/url"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpclient"
)

const maxSafeRedirects = 10

// GetFollowingRedirects sends a GET and follows redirects itself, checking every hop the same way
// as the first URL. Without that, a public URL could redirect the request to an internal address.
// Any status that is not a redirect is returned for the caller to judge.
func (c *Client) GetFollowingRedirects(ctx context.Context, rawURL string, opts CheckOptions) (*httpclient.Response, error) {
	current := rawURL
	for redirects := 0; ; redirects++ {
		req := &Request{CheckOptions: opts}
		req.Method = http.MethodGet
		req.URL = current
		res, err := c.Do(ctx, req)
		if err != nil {
			return nil, err
		}
		if res.StatusCode < 300 || res.StatusCode >= 400 {
			return res, nil
		}

		location := res.Header.Get("Location")
		if location == "" {
			return nil, errutil.BadRequest("Redirect response (%d) missing Location header", res.StatusCode)
		}
		if redirects+1 > maxSafeRedirects {
			return nil, errutil.BadRequest("Too many redirects (max %d)", maxSafeRedirects)
		}
		base, err := url.Parse(current)
		if err != nil {
			return nil, errutil.BadRequest("Invalid URL")
		}
		next, err := base.Parse(location)
		if err != nil {
			return nil, errutil.BadRequest("Invalid URL")
		}
		current = next.String()
	}
}
