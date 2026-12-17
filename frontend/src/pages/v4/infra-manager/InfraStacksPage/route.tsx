import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router'

import { InfraStacksPage } from './InfraStacksPage'

export const Route = createFileRoute(
  '/organizations/$orgId/projects/infra-management/$projectId/stacks/',
)({
  component: InfraStacksPage,
  errorComponent: lazyRouteComponent(
    () => import('../../V4ErrorPage'),
    'V4ErrorPage',
  ),
})
