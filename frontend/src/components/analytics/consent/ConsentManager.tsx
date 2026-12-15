import { useEffect, useState } from "react";
import { ConsentManagerProvider, useConsentManager } from "@c15t/react";
import { googleTagManager } from "@c15t/scripts/google-tag-manager";

import { setPostHogPersistence } from "@app/components/analytics/posthog";
import { applyMarketingConsent } from "@app/helpers/firstTouch";

import { getConsentDecision } from "./consentDecision";

import "./consent-banner.css";

const GTM_ID = "GTM-WL5C7MWT";

type TCategoryName = "necessary" | "functionality" | "measurement" | "marketing";

// Same categories, wording and look as the infisical.com banner, so a visitor sees one consent experience.
const CATEGORIES: {
  name: TCategoryName;
  title: string;
  description: string;
  required?: boolean;
}[] = [
  {
    name: "necessary",
    title: "Strictly Necessary",
    description:
      "These cookies are essential for the website to function properly and cannot be disabled.",
    required: true
  },
  {
    name: "functionality",
    title: "Functionality",
    description: "These cookies enable enhanced functionality and personalization of the website."
  },
  {
    name: "measurement",
    title: "Analytics",
    description:
      "These cookies help us understand how visitors interact with the website and improve its performance."
  },
  {
    name: "marketing",
    title: "Marketing",
    description:
      "These cookies are used to deliver relevant advertisements and track their effectiveness."
  }
];

const Chevron = () => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <polyline points="6 9 12 15 18 9" />
  </svg>
);

const CategoryRow = ({
  category,
  checked,
  onToggle
}: {
  category: (typeof CATEGORIES)[number];
  checked: boolean;
  onToggle: (name: TCategoryName, value: boolean) => void;
}) => {
  const [isOpen, setIsOpen] = useState(false);

  return (
    <div className="c15t-ai" data-state={isOpen ? "open" : "closed"}>
      <div className="c15t-ar">
        <button type="button" className="c15t-at" onClick={() => setIsOpen((open) => !open)}>
          <span className="c15t-ati">
            <span className="c15t-aa">
              <Chevron />
            </span>
            {category.title}
          </span>
        </button>
        <button
          type="button"
          className="c15t-sw"
          role="switch"
          aria-label={category.title}
          aria-checked={checked}
          data-state={checked ? "checked" : "unchecked"}
          data-disabled={category.required || undefined}
          disabled={category.required}
          onClick={() => onToggle(category.name, !checked)}
        >
          <span className="c15t-th" />
        </button>
      </div>
      <div className="c15t-ac">{category.description}</div>
    </div>
  );
};

const ConsentBanner = () => {
  const {
    activeUI,
    setActiveUI,
    saveConsents,
    setSelectedConsent,
    selectedConsents,
    model,
    consentInfo
  } = useConsentManager();
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [selections, setSelections] = useState<Partial<Record<TCategoryName, boolean>>>({});

  const openDialog = () => {
    setSelections(
      Object.fromEntries(
        CATEGORIES.map(({ name, required }) => [
          name,
          required ? true : Boolean(selectedConsents?.[name])
        ])
      )
    );
    setIsDialogOpen(true);
    setActiveUI("none");
  };

  const closeDialog = () => {
    setIsDialogOpen(false);
    if (!consentInfo) setActiveUI("banner");
  };

  const save = (type: "all" | "necessary" | "custom") => {
    if (type === "custom") {
      Object.entries(selections).forEach(([name, value]) =>
        setSelectedConsent(name as TCategoryName, Boolean(value))
      );
    }
    saveConsents(type).catch((error: unknown) =>
      console.error("Saving cookie consent failed", error)
    );
    setIsDialogOpen(false);
  };

  // Withdrawing consent must be as easy as giving it, and this banner only appears on the login and signup pages.
  const canReopen = model === "opt-in" && Boolean(consentInfo);

  return (
    <>
      {activeUI === "banner" && !isDialogOpen && (
        <div className="c15t c15t-ban" role="dialog" aria-label="We value your privacy">
          <div className="c15t-card">
            <div className="c15t-hd">
              <div className="c15t-t">We value your privacy</div>
              <div className="c15t-d">
                This site uses cookies to improve your browsing experience, analyze site traffic,
                and show personalized content.
              </div>
            </div>
            <div className="c15t-ft">
              <div className="c15t-fg">
                <button type="button" className="c15t-b c15t-rej" onClick={() => save("necessary")}>
                  Reject All
                </button>
                <button type="button" className="c15t-b c15t-acc" onClick={() => save("all")}>
                  Accept All
                </button>
              </div>
              <button type="button" className="c15t-b c15t-cus" onClick={openDialog}>
                Customize
              </button>
            </div>
          </div>
        </div>
      )}

      {isDialogOpen && (
        <>
          <div className="c15t c15t-ov vis" onClick={closeDialog} aria-hidden="true" />
          <div className="c15t c15t-dlg vis" role="dialog" aria-label="Privacy Settings">
            <div className="c15t-dc">
              <div className="c15t-dcd">
                <div className="c15t-dh">
                  <div className="c15t-dt">Privacy Settings</div>
                  <div className="c15t-dd">
                    Customize your privacy settings here. You can choose which types of cookies and
                    tracking technologies you allow.
                  </div>
                </div>
                <div className="c15t-cnt">
                  {CATEGORIES.map((category) => (
                    <CategoryRow
                      key={category.name}
                      category={category}
                      checked={category.required ? true : Boolean(selections[category.name])}
                      onToggle={(name, value) =>
                        setSelections((prev) => ({ ...prev, [name]: value }))
                      }
                    />
                  ))}
                </div>
                <div className="c15t-df">
                  <div className="c15t-dfs">
                    <button
                      type="button"
                      className="c15t-b c15t-drej"
                      onClick={() => save("necessary")}
                    >
                      Reject All
                    </button>
                    <button type="button" className="c15t-b c15t-dacc" onClick={() => save("all")}>
                      Accept All
                    </button>
                  </div>
                  <button type="button" className="c15t-b c15t-sav" onClick={() => save("custom")}>
                    Save Settings
                  </button>
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      {canReopen && activeUI !== "banner" && !isDialogOpen && (
        <button type="button" className="c15t-set" onClick={openDialog}>
          Cookie settings
        </button>
      )}
    </>
  );
};

const ConsentSync = () => {
  const { has, model, consentInfo, hasFetchedBanner } = useConsentManager();
  const hasMarketingConsent = has("marketing");
  const hasMeasurementConsent = has("measurement");

  useEffect(() => {
    const decision = getConsentDecision({
      hasFetchedBanner,
      model,
      hasRecordedAnswer: Boolean(consentInfo),
      hasMarketingConsent,
      hasMeasurementConsent
    });
    if (!decision) return;

    applyMarketingConsent(decision.marketing);
    setPostHogPersistence(decision.storeAnalytics);
  }, [hasFetchedBanner, model, consentInfo, hasMarketingConsent, hasMeasurementConsent]);

  return null;
};

const ConsentManager = () => (
  <ConsentManagerProvider
    options={{
      mode: "hosted",
      // The marketing site's c15t proxy, so the app shares its consent.io project, geolocation and answers.
      backendURL: "https://infisical.com/api/c15t",
      storageConfig: { crossSubdomain: true },
      consentCategories: ["necessary", "functionality", "measurement", "marketing"],
      scripts: [googleTagManager({ id: GTM_ID })]
    }}
  >
    <ConsentSync />
    <ConsentBanner />
  </ConsentManagerProvider>
);

export default ConsentManager;
