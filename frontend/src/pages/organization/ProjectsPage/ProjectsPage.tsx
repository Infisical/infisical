import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Outlet, useMatches } from "@tanstack/react-router";

import { AnnouncementModal } from "@app/components/announcements/AnnouncementModal";
import { useAnnouncementSeen } from "@app/components/announcements/useAnnouncementSeen";
import { PageTitle } from "@app/components/PageTitle";
import { PageHeader } from "@app/components/v3/platform";
import { useOrganization } from "@app/context";
import { TAnnouncement, useGetRecentAnnouncements } from "@app/hooks/api/announcement";

import { ProjectCategoryOverview } from "./components/ProjectCategoryOverview";

export const ProjectsPage = () => {
  const { t } = useTranslation();
  const matches = useMatches();
  const { isSubOrganization } = useOrganization();

  const projectsRouteId =
    "/_authenticate/_inject-org-details/_org-layout/organizations/$orgId/projects";
  const lastMatch = matches[matches.length - 1];
  const hasChildRoute = lastMatch && lastMatch.routeId !== projectsRouteId;

  const { data: announcementData } = useGetRecentAnnouncements();
  const latestAnnouncement = announcementData?.announcements[0];
  const { unseen, markSeen } = useAnnouncementSeen();
  const [autoOpenedAnnouncements, setAutoOpenedAnnouncements] = useState<TAnnouncement[]>([]);
  const [isAnnouncementOpen, setIsAnnouncementOpen] = useState(false);

  const lastAutoOpenedId = autoOpenedAnnouncements[0]?.id;

  useEffect(() => {
    if (unseen.length === 0 || unseen[0].id === lastAutoOpenedId) return;
    setAutoOpenedAnnouncements(unseen);
    setIsAnnouncementOpen(true);
  }, [unseen, lastAutoOpenedId]);

  const handleAnnouncementOpenChange = (open: boolean) => {
    setIsAnnouncementOpen(open);
    if (!open && latestAnnouncement) markSeen(latestAnnouncement.id);
  };

  if (hasChildRoute) {
    return <Outlet />;
  }

  return (
    <div className="mx-auto flex max-w-8xl flex-col justify-start px-0 md:px-6">
      <PageTitle title={t("page-titles.projects")} />
      <link rel="icon" href="/infisical.ico" />
      <PageHeader
        className="mb-6 md:mb-10"
        scope={isSubOrganization ? "namespace" : "org"}
        title={`${isSubOrganization ? "Sub-Organization" : "Organization"} Overview`}
        description="View and manage your projects across Infisical products."
      />
      <ProjectCategoryOverview />
      {autoOpenedAnnouncements.length > 0 && (
        <AnnouncementModal
          announcements={autoOpenedAnnouncements}
          isOpen={isAnnouncementOpen}
          onOpenChange={handleAnnouncementOpenChange}
        />
      )}
    </div>
  );
};
