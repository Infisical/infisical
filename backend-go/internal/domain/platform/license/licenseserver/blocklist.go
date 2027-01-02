package licenseserver

import (
	"context"
	"encoding/json"
	"net/http"
	"time"
)

const blocklistTimeout = 5 * time.Second

// Blocklist reads Infisical Cloud's blocklist as the License Server sends it. It returns nil when
// the instance has no cloud connection, and an error when the server cannot be read so the caller
// keeps the list it already has.
func (c *Client) Blocklist(ctx context.Context) (json.RawMessage, error) {
	if c.conn == nil || c.conn.isSelfHosted {
		return nil, nil
	}
	raw, _, err := c.roundTrip(ctx, request{method: http.MethodGet, path: "/v1/cloud/blocklist", timeout: blocklistTimeout}, nil)
	return raw, err
}
