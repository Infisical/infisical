import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router'

import { InfraRunsPage } from './InfraRunsPage'

export const Route = createFileRoute(
  '/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/runs/',
)({
  component: InfraRunsPage,
  errorComponent: lazyRouteComponent(
    () => import('../../V4ErrorPage'),
    'V4ErrorPage',
  ),
})
