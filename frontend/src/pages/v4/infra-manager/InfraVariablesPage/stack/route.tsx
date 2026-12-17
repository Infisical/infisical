import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router'

import { InfraVariablesPage } from '../InfraVariablesPage'

export const Route = createFileRoute(
  '/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/variables',
)({
  component: InfraVariablesPage,
  errorComponent: lazyRouteComponent(
    () => import('../../../V4ErrorPage'),
    'V4ErrorPage',
  ),
})
