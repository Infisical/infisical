import { useState } from "react";
import { subject } from "@casl/ability";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { DetailLayout, Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList, type DataListItem } from "@infisical/cipher/ui/list";
import { Loader } from "@infisical/cipher/ui/loader";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Heading, SmallText } from "@infisical/cipher/ui/text";
import { useParams, useSearch } from "@tanstack/react-router";
import { format } from "date-fns";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { formatRequestReferenceValue, isRequestReference } from "@app/helpers/certificateConstants";
import {
  IssuerType,
  type TCertificateProfileDefaults,
  type TCertificateProfileWithDetails
} from "@app/hooks/api/certificateProfiles/types";
import { getAlgorithmDisplayName } from "@app/hooks/api/certificates/constants";

import { useProjectPermission } from "../../access/permissions";
import { saved } from "../../access/toast";
import { AccessRestricted, projectPermission, RESTRICTED } from "../../access/ui";
import { copyText } from "../../clipboard";
import { ProviderLabel } from "../../components/provider-label";
import { useV4Adapter } from "../../data/adapters";
import { orgHref, useGo, v4Path } from "../../links";
import { TruncatedValue } from "../../networking/truncated-value";
import { externalCaProvider } from "../components/ca-providers";
import { CertManagerNotSetUp, useCertManagerProjectId } from "../components/certificate";
import { DeleteProfileDialog } from "../components/delete-dialogs";
import { ExtensionName } from "../components/extension-name";
import { PROFILE_DOCS, SAN_LABELS, type SanType, usageLabel } from "../components/policy-model";
import { CertificateProfileSheet } from "../components/profile-sheet";
import { PkiResourceType } from "@app/hooks/api/pkiResourceAccess/types";
import {
  fullAccessRequiredReason,
  PkiResourceAccessCard,
  unownedAdminReason
} from "../components/resource-access-card";

const routeId = v4Path("/organizations/$orgId/cert-manager/certificate-profiles/$profileId");

const timestamp = (value: string) => format(new Date(value), "MMM d, yyyy 'at' h:mm a");

const Values = ({ values, mono }: { values: string[]; mono?: boolean }) => (
  <Inline gap={4}>
    {values.map((value) => (
      <Badge key={value} tone="outline" mono={mono}>
        {value}
      </Badge>
    ))}
  </Inline>
);

const SUBJECT_ROWS: [keyof TCertificateProfileDefaults, string][] = [
  ["commonName", "Common name (CN)"],
  ["organization", "Organization (O)"],
  ["organizationalUnit", "Organizational unit (OU)"],
  ["country", "Country (C)"],
  ["state", "State or province (ST)"],
  ["locality", "Locality (L)"]
];

const Defaults = ({ defaults }: { defaults?: TCertificateProfileDefaults | null }) => {
  const crypto: DataListItem[] = [
    ...(defaults?.ttlDays ? ([["Time to live", `${defaults.ttlDays} days`]] as const) : []),
    ...(defaults?.keyAlgorithm
      ? ([
          [
            "Key algorithm",
            <Values key="key" values={[getAlgorithmDisplayName(defaults.keyAlgorithm)]} />
          ]
        ] as const)
      : []),
    ...(defaults?.signatureAlgorithm
      ? ([
          [
            "Signature algorithm",
            <Values key="sig" values={[getAlgorithmDisplayName(defaults.signatureAlgorithm)]} />
          ]
        ] as const)
      : [])
  ];
  const usages: DataListItem[] = [
    ...(defaults?.keyUsages?.length
      ? ([["Key usages", <Values key="ku" values={defaults.keyUsages.map(usageLabel)} />]] as const)
      : []),
    ...(defaults?.extendedKeyUsages?.length
      ? ([
          [
            "Extended key usages",
            <Values key="eku" values={defaults.extendedKeyUsages.map(usageLabel)} />
          ]
        ] as const)
      : [])
  ];
  const constraints: DataListItem[] = defaults?.basicConstraints
    ? [
        ["CA certificate", defaults.basicConstraints.isCA ? "Yes" : "No"],
        ...(defaults.basicConstraints.pathLength !== undefined &&
        defaults.basicConstraints.pathLength !== null
          ? ([["Maximum path length", String(defaults.basicConstraints.pathLength)]] as const)
          : [])
      ]
    : [];
  const subjectItems: DataListItem[] = [
    ...SUBJECT_ROWS.flatMap(([field, label]) => {
      const value = defaults?.[field];
      return typeof value === "string" && value ? ([[label, value]] as const) : [];
    }),
    ...(defaults?.domainComponents?.length
      ? ([
          ["Domain components (DC)", <Values key="dc" values={defaults.domainComponents} mono />]
        ] as const)
      : [])
  ];
  const sans: DataListItem[] = (defaults?.subjectAltNames ?? []).map(
    (san) =>
      [
        SAN_LABELS[san.type as SanType] ?? san.type,
        isRequestReference(san.value) ? (
          formatRequestReferenceValue(san.value)
        ) : (
          <code key={`${san.type}-${san.value}`}>{san.value}</code>
        )
      ] as const
  );
  const extensions: DataListItem[] = (defaults?.customExtensions ?? []).map(
    (extension) =>
      [
        <ExtensionName
          key={`label-${extension.oid}`}
          oid={extension.oid}
          label={extension.label}
        />,
        <Inline key={`value-${extension.oid}`} gap={8} align="center">
          {extension.value ? (
            <code>{extension.value}</code>
          ) : (
            <SmallText muted>Supplied by the request</SmallText>
          )}
          {extension.critical && <Badge tone="soft">Critical</Badge>}
        </Inline>
      ] as const
  );
  const sections = [
    { title: "Cryptography", items: crypto },
    { title: "Key usages", items: usages },
    { title: "Basic constraints", items: constraints },
    { title: "Subject", items: subjectItems },
    { title: "Subject alternative names", items: sans },
    { title: "Custom extensions", items: extensions }
  ].filter((section) => section.items.length);

  if (!sections.length)
    return (
      <Card variant="framed" title="Defaults">
        <EmptyState
          size="sm"
          icon="file-key"
          title="No defaults"
          description="Requests from this profile get no pre-filled values."
        />
      </Card>
    );
  return (
    <Stack gap={16}>
      <Stack gap={4}>
        <Heading level={2} size="subsection">
          Defaults
        </Heading>
        <SmallText muted>Used when a certificate request leaves a field unset.</SmallText>
      </Stack>
      {sections.map((section) => (
        <Card key={section.title} variant="framed" title={section.title}>
          <DataList variant="props" items={section.items} />
        </Card>
      ))}
    </Stack>
  );
};

const issuerItemsOf = ({
  orgId,
  profile,
  authorities,
  backQuery
}: {
  orgId: string;
  profile: TCertificateProfileWithDetails;
  authorities: { id: string; name: string }[];
  backQuery: string;
}): DataListItem[] => {
  const isSelfSigned = profile.issuerType === IssuerType.SELF_SIGNED;
  const ca = profile.certificateAuthority;
  const isInternalCa = !isSelfSigned && !ca?.isExternal;
  const caName = authorities.find((entry) => entry.id === profile.caId)?.name ?? ca?.name;
  return isSelfSigned
    ? [["Source", "Self-signed"]]
    : [
        ["Source", ca?.isExternal ? "External CA" : "Internal CA"],
        ...(ca?.isExternal && ca.externalType
          ? ([
              [
                "External type",
                <ProviderLabel key="type" provider={externalCaProvider(ca.externalType)} />
              ]
            ] as const)
          : []),
        [
          "Certificate authority",
          isInternalCa && profile.caId ? (
            <Button key="ca" variant="link" asChild>
              <a href={orgHref(orgId, `/cert-manager/ca/${profile.caId}?${backQuery}`)}>
                {caName ?? profile.caId}
              </a>
            </Button>
          ) : (
            (caName ?? "None")
          )
        ]
      ];
};

const ProfileDetail = ({
  orgId,
  projectId,
  profile
}: {
  orgId: string;
  projectId: string;
  profile: TCertificateProfileWithDetails;
}) => {
  const go = useGo();
  const search = useSearch({ from: routeId });
  const { permission } = useProjectPermission(projectId);
  const { data: authorities = [] } = useV4Adapter("certificates").useCertificateAuthorities();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const fromApplication = search.from === "application" ? search.applicationName : undefined;
  const backHref = fromApplication
    ? orgHref(orgId, `/cert-manager/applications/${encodeURIComponent(fromApplication)}`)
    : orgHref(orgId, "/cert-manager/certificate-profiles");
  const backQuery = new URLSearchParams({
    from: "profile",
    profileId: profile.id,
    ...(search.from ? { profileFrom: search.from } : {}),
    ...(search.applicationName ? { profileApplicationName: search.applicationName } : {})
  }).toString();
  const blocked = (action: ProjectPermissionCertificateProfileActions) =>
    permission.can(
      action,
      subject(ProjectPermissionSub.CertificateProfiles, { slug: profile.slug })
    )
      ? undefined
      : RESTRICTED;
  const editBlocked = blocked(ProjectPermissionCertificateProfileActions.Edit);
  const { data: resourceAccess } = useV4Adapter("pkiPolicies").useResourceAccess({
    resourceType: PkiResourceType.CertificateProfile,
    resourceId: profile.id
  });
  const caps = resourceAccess?.callerCapabilities;
  let effectiveEditBlocked = editBlocked;
  if (caps) {
    effectiveEditBlocked = caps.canEdit
      ? undefined
      : unownedAdminReason(PkiResourceType.CertificateProfile, caps.isImplicitAdmin);
  }
  let deleteBlocked = blocked(ProjectPermissionCertificateProfileActions.Delete);
  if (caps) {
    deleteBlocked = caps.canDelete
      ? undefined
      : fullAccessRequiredReason(PkiResourceType.CertificateProfile, caps.isImplicitAdmin);
  }
  const issuerItems = issuerItemsOf({ orgId, profile, authorities, backQuery });
  return (
    <Stack gap={24}>
      <PageHeader
        breadcrumb={[
          {
            label: fromApplication ?? "Certificate profiles",
            link: go.link(backHref)
          }
        ]}
        title={profile.slug}
        badges={<DocumentationLink href={PROFILE_DOCS} subject="Certificate profiles" />}
        actions={
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button layout="trigger" variant="outline" icon="more">
                  More
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onSelect={async () => {
                    if (await copyText(profile.id)) saved("Profile ID copied");
                  }}
                >
                  <Icon name="copy" />
                  Copy profile ID
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  disabledReason={deleteBlocked}
                  onSelect={() => setDeleting(true)}
                >
                  <Icon name="trash" />
                  Delete profile
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              variant="primary"
              icon="pencil"
              disabledReason={effectiveEditBlocked}
              onClick={() => setEditing(true)}
            >
              Edit profile
            </Button>
          </>
        }
      />
      <DetailLayout
        asideLabel="Certificate profile details"
        aside={
          <Stack gap={16}>
            <Card variant="framed" title="Details">
              <DataList
                variant="props"
                density="compact"
                items={[
                  [
                    "Profile ID",
                    <TruncatedValue
                      key="id"
                      value={profile.id}
                      copyLabel="Copy profile ID to clipboard"
                    />
                  ],
                  ...(profile.description ? ([["Description", profile.description]] as const) : []),
                  ...issuerItems,
                  [
                    "Certificate policy",
                    <Button key="policy" variant="link" asChild>
                      <a
                        href={orgHref(
                          orgId,
                          `/cert-manager/certificate-policies/${profile.certificatePolicyId}?${backQuery}`
                        )}
                      >
                        {profile.certificatePolicy?.name ?? profile.certificatePolicyId}
                      </a>
                    </Button>
                  ],
                  ...(profile.certificatePolicy?.description
                    ? ([["Policy description", profile.certificatePolicy.description]] as const)
                    : []),
                  ...(profile.createdAt
                    ? ([["Created", timestamp(profile.createdAt)]] as const)
                    : []),
                  ...(profile.updatedAt
                    ? ([["Last updated", timestamp(profile.updatedAt)]] as const)
                    : [])
                ]}
              />
            </Card>
            <PkiResourceAccessCard
              orgId={orgId}
              resourceType={PkiResourceType.CertificateProfile}
              resourceId={profile.id}
              resourceName={profile.slug}
            />
          </Stack>
        }
      >
        <Defaults defaults={profile.defaults} />
      </DetailLayout>
      {editing && (
        <CertificateProfileSheet
          projectId={projectId}
          profile={profile}
          mode="edit"
          onClose={() => setEditing(false)}
        />
      )}
      <DeleteProfileDialog
        profile={deleting ? profile : undefined}
        onClose={() => setDeleting(false)}
        onDeleted={() => go(backHref)}
      />
    </Stack>
  );
};

const Page = () => {
  const { orgId, profileId } = useParams({ from: routeId });
  const { projectId, isPending: isResolving } = useCertManagerProjectId(orgId);
  const { permission, isPending: isCheckingAccess } = useProjectPermission(projectId ?? "");
  const { data: profile, isPending } = useV4Adapter("pkiPolicies").useProfile({ profileId });
  if (isResolving || (projectId && (isCheckingAccess || isPending)))
    return <Loader size="page" label="Loading certificate profile" />;
  if (!projectId) return <CertManagerNotSetUp orgId={orgId} />;
  if (!profile)
    return (
      <EmptyState
        icon="file-key"
        title="Certificate profile not found"
        description="It may have been deleted, or you may not have access to it."
        actions={
          <Button variant="outline" asChild>
            <a href={orgHref(orgId, "/cert-manager/certificate-profiles")}>
              Back to certificate profiles
            </a>
          </Button>
        }
      />
    );
  if (
    !permission.can(
      ProjectPermissionCertificateProfileActions.Read,
      subject(ProjectPermissionSub.CertificateProfiles, { slug: profile.slug })
    )
  )
    return (
      <AccessRestricted
        missing={[
          projectPermission(
            ProjectPermissionCertificateProfileActions.Read,
            ProjectPermissionSub.CertificateProfiles
          )
        ]}
      />
    );
  return <ProfileDetail orgId={orgId} projectId={projectId} profile={profile} />;
};

export const CertificateProfileDetailsByIDPage = () => (
  <>
    <PageTitle title="Certificate profile" />
    <Page />
  </>
);
