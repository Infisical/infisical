import { ReactNode } from "react";
import { BookOpenTextIcon } from "lucide-react";

import { hostPatternOf } from "@app/components/agent-vault/service-sheet/serviceSchema";
import { ServiceIcon } from "@app/components/agent-vault/ServiceIconStack";
import { Skeleton } from "@app/components/v3";
import { useProject } from "@app/context";
import {
  useGetAgentVaultAccessBundle,
  useListAgentVaultAccessBundleSkills
} from "@app/hooks/api/agentVault";

import { ServiceListFrame, SessionAccessHoverCard } from "./SessionAccessHoverCard";

const SHOWN_SERVICES = 3;
const SHOWN_SKILLS = 2;

type TItem = { id: string; name: string; icon: ReactNode; detail?: string | null };

const ContentsRow = ({
  label,
  caption,
  items,
  shown
}: {
  label: string;
  caption: string;
  items: TItem[];
  shown: number;
}) => {
  const more = items.slice(shown);
  return (
    <div className="contents">
      <dt className="truncate text-xs leading-5 text-label">{label}</dt>
      <dd className="flex min-h-5 min-w-0 items-center gap-x-3 text-sm leading-5 text-foreground">
        {items.slice(0, shown).map((item) => (
          <span key={item.id} className="flex min-w-0 items-center gap-2" title={item.name}>
            {item.icon}
            <span className="truncate">{item.name}</span>
          </span>
        ))}
        {more.length > 0 && (
          <SessionAccessHoverCard
            content={
              <ServiceListFrame caption={caption} label={label}>
                {more.map((item) => (
                  <div key={item.id} className="flex min-w-0 items-center gap-2">
                    {item.icon}
                    <span className="truncate">{item.name}</span>
                    {item.detail && (
                      <span className="truncate text-xs text-muted">{item.detail}</span>
                    )}
                  </div>
                ))}
              </ServiceListFrame>
            }
          >
            <button
              type="button"
              className="shrink-0 rounded-sm text-muted outline-hidden hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <span className="underline decoration-dotted underline-offset-2">{`+${more.length} more`}</span>
            </button>
          </SessionAccessHoverCard>
        )}
      </dd>
    </div>
  );
};

// What a picked access bundle gives a session, so its services and skills can be checked without opening the bundle.
export const AccessBundleContents = ({
  accessBundle
}: {
  accessBundle: { id: string; name: string };
}) => {
  const { projectId } = useProject();
  const details = useGetAgentVaultAccessBundle(projectId, accessBundle.id);
  const bundleSkills = useListAgentVaultAccessBundleSkills(projectId, accessBundle.id);
  const services = details.data?.id === accessBundle.id ? details.data.services : undefined;
  const skills = bundleSkills.data;

  if (details.isError || bundleSkills.isError)
    return (
      <p className="text-sm text-muted">Couldn&apos;t load what this access bundle includes.</p>
    );
  if (!services || !skills) return <Skeleton className="h-5 w-2/3" />;
  if (!services.length && !skills.length)
    return <p className="text-sm text-muted">This access bundle has no services or skills yet.</p>;
  return (
    <dl
      aria-label={`What ${accessBundle.name} includes`}
      className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-4 gap-y-1.5"
    >
      {services.length > 0 && (
        <ContentsRow
          label="Services"
          caption={`The services in ${accessBundle.name}.`}
          shown={SHOWN_SERVICES}
          items={services.map((service) => ({
            id: service.id,
            name: service.name,
            detail: service.description,
            icon: (
              <ServiceIcon
                hostPattern={hostPatternOf(service)}
                serviceType={service.type}
                className="size-4"
              />
            )
          }))}
        />
      )}
      {skills.length > 0 && (
        <ContentsRow
          label="Skills"
          caption={`The skills in ${accessBundle.name}.`}
          shown={SHOWN_SKILLS}
          items={skills.map((skill) => ({
            id: skill.id,
            name: skill.name,
            detail: skill.description,
            icon: <BookOpenTextIcon className="size-4 shrink-0 text-muted" />
          }))}
        />
      )}
    </dl>
  );
};
