package server

import (
	"context"
	"encoding/json"
	"time"

	blocklistmodels "github.com/infisical/api/internal/domain/platform/blocklist/models"
	blocklistservice "github.com/infisical/api/internal/domain/platform/blocklist/service"
	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	"github.com/infisical/api/internal/platform/auth/apiauth"
	"github.com/infisical/api/internal/platform/cron"
)

const blocklistServiceName = "platform/blocklist"

func init() {
	var (
		svc  *blocklistservice.Service
		stop func()
	)
	RegisterDomain(Domain{
		Name: blocklistServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			svc = blocklistservice.New(ctx, w.Logger, &blocklistservice.Deps{
				Source:  licenseBlocklistSource{w: w},
				IsCloud: w.Infra.Config.IsCloud,
			})
			Provide(w, blocklistServiceName, svc)
			w.Services.Platform.ApiAuthenticator.SetBlocklist(authBlocklist{svc: svc})
			return nil
		},
		Start: func(ctx context.Context, w *Wiring) error {
			svc.Load(ctx)
			var err error
			stop, err = svc.StartBackgroundSync(func(name string, interval time.Duration, task func(context.Context) error) (func(), error) {
				return cron.StartLocalRefresh(w.Logger, cron.LocalRefresh{Name: name, Interval: interval, Task: task})
			})
			return err
		},
		Stop: func(context.Context) {
			if stop != nil {
				stop()
			}
		},
	})
}

// licenseBlocklistSource resolves the License Server client on first use: the license domain's
// Build may run after this one's.
type licenseBlocklistSource struct{ w *Wiring }

func (s licenseBlocklistSource) Blocklist(ctx context.Context) (json.RawMessage, error) {
	return Resolve[*licenseserver.Client](s.w, licenseServerName).Blocklist(ctx)
}

type authBlocklist struct{ svc *blocklistservice.Service }

func (b authBlocklist) FindBlock(orgIDs []string, userID, email string) *apiauth.BlockMatch {
	match := b.svc.FindBlock(blocklistmodels.Subject{OrgIDs: orgIDs, UserID: userID, Email: email})
	if match == nil {
		return nil
	}
	return &apiauth.BlockMatch{Scope: apiauth.BlockScope(match.Scope), Message: match.Message}
}
