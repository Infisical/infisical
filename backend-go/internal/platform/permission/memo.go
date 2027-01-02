package permission

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type memoized[T any] struct {
	value T
	err   error
}

func projectMemoKey(args *GetProjectPermissionArgs) string {
	return fmt.Sprintf("permission:project:%s:%s:%s:%s:%s:%s",
		args.ProjectID, args.Actor, args.ActorID, args.ActorAuthMethod, args.ActionProjectType, args.ActorOrgID)
}

// memoize resolves the key once per request (reqctx.Memoize). Unlike a plain reqctx entry a failure
// is remembered too, as a refusal does not change within a request.
func memoize[T any](ctx context.Context, key string, resolve func() (T, error)) (T, error) {
	result, err := reqctx.Memoize(ctx, key, func(context.Context) (memoized[T], error) {
		value, err := resolve()
		return memoized[T]{value: value, err: err}, nil
	})
	if err != nil {
		var zero T
		return zero, err
	}
	return result.value, result.err
}

// faithfulAbility builds the TS-equivalent ability from the merged rules of an actor's grants.
func faithfulAbility(rulesJSON []byte, identity casl.TemplateIdentity) (*casl.Ability, error) {
	var rules []casl.Rule
	if err := json.Unmarshal(rulesJSON, &rules); err != nil {
		return nil, err
	}
	interpolated, err := casl.Interpolate(casl.MergeRules(rules), identity)
	if err != nil {
		return nil, err
	}
	return casl.NewAbility(interpolated)
}
