import React, { useEffect, useRef, useState } from "react";

// The planner asks what the reader is connecting, then which agent or which infrastructure, and
// answers with the pages to follow. Every answer leads to exactly one guide, so the planner never
// asks a question that guide doesn't need.

export const AgentVaultSetupPage = ({ eyebrow, title, description, children }) => {
  const rootRef = useRef(null);

  useEffect(() => {
    const navbar = document.querySelector('[data-layout-item="header"]');
    if (rootRef.current && navbar) {
      rootRef.current.style.setProperty(
        "--avsp-top",
        `${Math.round(navbar.getBoundingClientRect().height)}px`,
      );
    }
  }, []);

  return (
    <div className="ifx-avsp" ref={rootRef}>
      {/* style.css hides Mintlify's page header on this page, so this rebuilds it to match the header on other pages. */}
      <header className="ifx-avsp__hero">
        {eyebrow ? <div className="ifx-avsp__eyebrow">{eyebrow}</div> : null}
        <h1 className="ifx-avsp__title">{title}</h1>
        {description ? <div className="ifx-avsp__description">{description}</div> : null}
      </header>
      {/* Frame mode drops Mintlify's typography, so the MDX content opts back into its prose classes. */}
      <div className="ifx-avsp__body prose dark:prose-invert">{children}</div>
    </div>
  );
};

export const AgentVaultSetupQuestions = () => {
  const [docsBase, setDocsBase] = useState("");
  const GUIDES = "/documentation/platform/agent-vault/guides";
  const QUICKSTART = "/documentation/platform/agent-vault/quickstart";

  const AGENT_IMG_BASE = "/images/agent-vault-agents";
  const AGENT_IMAGES = {
    "claude-code": { dark: "claude-code.svg" },
    claude: { dark: "claude-code.svg" },
    codex: { light: "OpenAI.png", dark: "OpenAIWhite.png" },
    chatgpt: { light: "OpenAI.png", dark: "OpenAIWhite.png" },
    hermes: { light: "hermes.png", dark: "hermes.on-dark.png" },
    opencode: { light: "opencode.svg", dark: "opencode.on-dark.svg" },
    openclaw: { dark: "openclaw.svg" },
    "vs-code": { dark: "vs-code.svg" },
  };

  const CONNECTS = [
    {
      id: "agent",
      label: "An agent",
      desc: "A coding agent, AI app, or assistant you use yourself.",
    },
    {
      id: "infra",
      label: "Agent infrastructure",
      desc: "The containers, clusters, or sandboxes where your code runs agents.",
    },
  ];

  // path: "gateway" connects through an MCP gateway only, "both" adds the guide's Proxy tab for
  // services that aren't MCP servers, and "proxy" connects through a proxy only.
  // Ordered so the two tiles that share Anthropic's logo, and the two that share OpenAI's, never
  // sit next to each other in the three-column grid.
  const APPS = [
    { id: "claude-code", label: "Claude Code", name: "Claude Code", guide: "claude-code", title: "Connect Claude Code to Agent Vault", path: "both" },
    { id: "codex", label: "Codex", name: "Codex", guide: "codex", title: "Connect Codex to Agent Vault", path: "both" },
    { id: "opencode", label: "OpenCode", name: "OpenCode", guide: "opencode", title: "Connect OpenCode to Agent Vault", path: "both" },
    { id: "vs-code", label: "An agent in VS Code", name: "the agents in VS Code", subject: "The agents in VS Code", plural: true, guide: "vs-code", title: "Connect VS Code to Agent Vault", path: "gateway" },
    { id: "hermes", label: "Hermes Agent", name: "Hermes Agent", guide: "hermes", title: "Agent Vault with Hermes Agent", path: "proxy", gatewayGuide: "hermes-gateway", gatewayTitle: "Agent Vault with the Hermes gateway" },
    { id: "openclaw", label: "OpenClaw", name: "OpenClaw", guide: "openclaw", title: "Agent Vault with OpenClaw", path: "proxy", gatewayGuide: "openclaw-gateway", gatewayTitle: "Agent Vault with the OpenClaw gateway" },
    { id: "claude", label: "Claude app", name: "the Claude app", subject: "The Claude app", guide: "claude", title: "Connect the Claude app to Agent Vault", path: "gateway" },
    { id: "chatgpt", label: "ChatGPT", name: "ChatGPT", guide: "chatgpt", title: "Connect ChatGPT to Agent Vault", path: "gateway" },
  ];

  // One tile per infrastructure guide. steps are the guide pages to follow after the quickstart.
  // host labels the agent in the diagram, and perAgentProxy marks the guides that start a proxy
  // beside each agent instead of sharing one.
  const RUNS = [
    {
      id: "kubernetes",
      host: "Kubernetes pod",
      label: "Kubernetes",
      subject: "Agents in your Kubernetes cluster",
      steps: [
        { guide: "kubernetes", title: "Run agents on Kubernetes with Agent Vault", desc: "Choose an isolation level for agent pods." },
        { guide: "kubernetes-setup", title: "Set up Agent Vault on Kubernetes", desc: "Deploy the proxy in its own namespace, limit agent pods to it, and start each agent with its own session." },
      ],
    },
    {
      id: "container",
      host: "Container",
      perAgentProxy: true,
      label: "Docker",
      subject: "Agents in Docker containers",
      steps: [{ guide: "docker", title: "Run agents in Docker containers with Agent Vault", desc: "Create a session for each task, then start the agent in its own container with a proxy beside it." }],
    },
    {
      id: "modal",
      host: "Modal sandbox",
      perAgentProxy: true,
      label: "Modal",
      subject: "Agents in Modal sandboxes",
      steps: [{ guide: "modal", title: "Run agents in Modal sandboxes with Agent Vault", desc: "Create a session for each task, then start the agent in its own sandbox with a proxy beside it." }],
    },
    {
      id: "daytona",
      host: "Daytona sandbox",
      perAgentProxy: true,
      label: "Daytona",
      subject: "Agents in Daytona sandboxes",
      steps: [{ guide: "daytona", title: "Run agents in Daytona sandboxes with Agent Vault", desc: "Create a session for each task, then start the agent in its own sandbox with a proxy beside it." }],
    },
    {
      id: "e2b",
      host: "E2B sandbox",
      label: "E2B",
      subject: "Agents in E2B sandboxes",
      steps: [{ guide: "e2b", title: "Run agents in E2B sandboxes with Agent Vault", desc: "Run one proxy on a public machine, then create a session for each task and give its token to E2B as the proxy's password." }],
    },
    {
      id: "vercel",
      host: "Vercel sandbox",
      perAgentProxy: true,
      label: "Vercel",
      subject: "Agents in Vercel sandboxes",
      steps: [{ guide: "vercel", title: "Run agents in Vercel sandboxes with Agent Vault", desc: "Create a session for each task, then start the proxy as root and the agent as a non-root user in the agent's own sandbox." }],
    },
    {
      id: "nitro",
      host: "Nitro Sandbox",
      label: "AWS Nitro Sandboxes",
      subject: "Agents in AWS Nitro Sandboxes",
      steps: [{ guide: "aws-nitro-sandboxes", title: "Run agents in AWS Nitro Sandboxes on Amazon EKS with Agent Vault", desc: "Deploy the proxy in its own namespace, and start each agent in its own Nitro Sandbox with its own session." }],
    },
    {
      id: "cursor",
      host: "Cursor worker pod",
      label: "Cursor Cloud Agents",
      subject: "Cursor Cloud Agents that run their commands on your Kubernetes cluster",
      steps: [{ guide: "cursor", title: "Run Cursor Cloud Agents on Kubernetes with Agent Vault", desc: "Deploy the proxy, and have your spawn hook start each worker pod with its own session." }],
    },
  ];

  // Daytona's logo is black on a transparent background, so it's inverted in dark mode.
  const RUN_LOGOS = {
    modal: [{ light: "agent-vault-agents/modal.svg" }],
    daytona: [{ light: "agent-vault-agents/daytona.svg", invertDark: true }],
    e2b: [{ light: "agent-vault-agents/e2b.svg" }],
    vercel: [{ light: "agent-vault-agents/vercel.svg", dark: "agent-vault-agents/vercel.on-dark.svg" }],
    kubernetes: [{ light: "stack/kubernetes.png" }],
    nitro: [{ light: "agent-vault-agents/aws.png" }],
    container: [{ light: "agent-vault-agents/docker.svg" }],
    cursor: [{ light: "agent-vault-agents/cursor.svg" }],
  };

  const readSelection = () => {
    const params = new URLSearchParams(window.location.search);
    const connect = CONNECTS.some((option) => option.id === params.get("connect")) ? params.get("connect") : null;
    const app = connect === "agent" ? APPS.find((option) => option.id === params.get("agent")) : null;
    const run = connect === "infra" ? RUNS.find((option) => option.id === params.get("runs")) : null;
    return { connect, agent: app ? app.id : null, runs: run ? run.id : null };
  };

  const EMPTY = { connect: null, agent: null, runs: null };
  const [selection, setSelection] = useState(EMPTY);
  // The answered question the reader reopened, if any.
  const [editing, setEditing] = useState(null);
  // Set by a click, so only the reader's own answers scroll the page, not the first render.
  const interacted = useRef(false);

  useEffect(() => {
    const pathname = window.location.pathname;
    setDocsBase(pathname === "/docs" || pathname.startsWith("/docs/") ? "/docs" : "");
    const sync = () => setSelection(readSelection());
    sync();
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  const writeSelection = (next) => {
    const params = new URLSearchParams(window.location.search);
    // building is a parameter from an earlier version of this page.
    ["connect", "agent", "runs", "building"].forEach((key) => {
      if (next[key]) params.set(key, next[key]);
      else params.delete(key);
    });
    const query = params.toString();
    window.history.replaceState({}, "", `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`);
    setSelection(next);
  };

  const choose = (dimension, value) => {
    const next = dimension === "connect" && value !== selection.connect ? { ...EMPTY, connect: value } : { ...selection, [dimension]: value };
    interacted.current = true;
    setEditing(null);
    writeSelection(next);
  };

  // Reopening a question clears the answers after it, since they depend on it.
  const reopen = (id) => {
    interacted.current = true;
    setEditing(id);
    if (id === "connect") writeSelection({ ...EMPTY, connect: selection.connect });
  };

  const startOver = () => {
    interacted.current = true;
    setEditing(null);
    writeSelection(EMPTY);
  };

  const labelOf = (list, id) => (list.find((option) => option.id === id) || {}).label;

  const path = [{ id: "connect", answer: labelOf(CONNECTS, selection.connect) }];
  if (selection.connect === "agent") path.push({ id: "app", answer: labelOf(APPS, selection.agent) });
  if (selection.connect === "infra") path.push({ id: "runs", answer: labelOf(RUNS, selection.runs) });
  const firstOpen = path.find((stage) => !stage.answer);
  const currentId = editing && path.some((stage) => stage.id === editing) ? editing : firstOpen && firstOpen.id;
  const currentIndex = path.findIndex((stage) => stage.id === currentId);
  const done = currentIndex === -1;

  // Follow the reader: bring the question that just opened into view, or the result once the last
  // one is answered. Earlier questions stay on the page above it. A result with a diagram is taller
  // than the screen, so it scrolls to its top; a shorter result scrolls only until its bottom shows.
  const hasDiagram = selection.connect === "infra";
  useEffect(() => {
    if (!interacted.current) return;
    interacted.current = false;
    const target = currentId
      ? document.querySelector(`[data-avsp-question="${currentId}"]`)
      : document.getElementById("avsp-result");
    if (!target) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.requestAnimationFrame(() =>
      target.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: currentId || !hasDiagram ? "nearest" : "start" }),
    );
  }, [currentId, selection]);

  const renderAgentIcon = (id) => {
    const image = AGENT_IMAGES[id];
    const src = (file) => `${docsBase}${AGENT_IMG_BASE}/${encodeURIComponent(file)}`;
    const lightFile = image.light ?? image.dark;
    const darkFile = image.dark ?? image.light;
    if (lightFile === darkFile) {
      return <img src={src(lightFile)} alt="" className="ifx-avqs__img" />;
    }
    return (
      <>
        <img src={src(lightFile)} alt="" className="ifx-avqs__img ifx-avqs__img--light-only" />
        <img src={src(darkFile)} alt="" className="ifx-avqs__img ifx-avqs__img--dark-only" />
      </>
    );
  };

  const renderRunLogo = (id) => {
    const logos = RUN_LOGOS[id];
    const src = (file) => `${docsBase}/images/${file}`;
    return logos.map((logo) => {
      const invert = logo.invertDark ? " ifx-avsp__card-logo--invert-dark" : "";
      if (!logo.dark) {
        return <img key={logo.light} src={src(logo.light)} alt="" className={`ifx-avsp__card-logo${invert}`} />;
      }
      return (
        <span key={logo.light} className="ifx-avsp__card-logo-pair">
          <img src={src(logo.light)} alt="" className="ifx-avsp__card-logo ifx-avqs__img--light-only" />
          <img src={src(logo.dark)} alt="" className="ifx-avsp__card-logo ifx-avqs__img--dark-only" />
        </span>
      );
    });
  };

  // Example logos on each first-question card, so the choice reads at a glance.
  const CONNECT_EXAMPLES = {
    agent: ["claude-code", "codex", "vs-code", "hermes"].map((id) => ({ id, render: () => renderAgentIcon(id) })),
    infra: ["kubernetes", "container", "modal", "e2b"].map((id) => ({ id, render: () => renderRunLogo(id) })),
  };

  const tile = (dimension, option, children, extraClass = "") => (
    <button
      key={option.id}
      type="button"
      className={`ifx-avsp__tile${extraClass}`}
      onClick={() => choose(dimension, option.id)}
    >
      {children}
    </button>
  );

  const logoTile = (dimension, option, logo) =>
    tile(dimension, option, (
      <>
        <span className="ifx-avsp__tile-icon">{logo}</span>
        <span className="ifx-avsp__tile-label">{option.label}</span>
      </>
    ), " ifx-avsp__tile--logo");

  const STAGES = {
    connect: {
      title: "What are you connecting?",
      grid: "two",
      body: () =>
        CONNECTS.map((option) =>
          tile("connect", option, (
            <>
              <span className="ifx-avsp__tile-examples" aria-hidden="true">
                {CONNECT_EXAMPLES[option.id].map((example) => (
                  <span key={example.id} className="ifx-avsp__tile-example">{example.render()}</span>
                ))}
              </span>
              <span className="ifx-avsp__tile-label">{option.label}</span>
              <span className="ifx-avsp__tile-desc">{option.desc}</span>
            </>
          )),
        ),
    },
    app: {
      title: "Which agent?",
      grid: "three",
      body: () => APPS.map((option) => logoTile("agent", option, renderAgentIcon(option.id))),
    },
    runs: {
      title: "Where do your agents run?",
      grid: "three",
      body: () => RUNS.map((option) => logoTile("runs", option, renderRunLogo(option.id))),
    },
  };

  // The diagram for an infrastructure result. Every infrastructure guide has your code (or Cursor's
  // spawn hook) create a session for each task and start an agent with its token.
  const renderDiagram = (run) => {
    const isCursor = run.id === "cursor";
    const perAgent = Boolean(run.perAgentProxy);
    const lanes = [
      { id: "infisical", label: "Infisical", sub: "Cloud or self-hosted" },
      { id: "creator", label: "Orchestrator", sub: isCursor ? "Your spawn hook" : "Your service" },
      { id: "agent", label: perAgent ? "Agent" : "Agents", sub: run.host },
      {
        id: "proxy",
        label: "Proxy",
        sub: run.id === "vercel" ? "Root, in the agent's sandbox" : perAgent ? "Separate container per agent" : "Shared by every agent",
      },
      { id: "api", label: "API", sub: "Such as GitHub" },
    ];
    const messages = [
      { id: "create", from: "creator", to: "infisical", label: "Create a session for the task" },
      { id: "token", from: "infisical", to: "creator", label: "Session token", reply: true },
      { id: "start", from: "creator", to: "agent", label: isCursor ? "Start a worker with the token" : "Start an agent with the token" },
      { id: "request", from: "agent", to: "proxy", label: "API request", note: "(e.g. api.github.com)", aimedAt: "api" },
      { id: "fetch", from: "proxy", to: "infisical", label: "Get the session's credentials" },
      { id: "forward", from: "proxy", to: "api", label: "Request with the real credential" },
    ];
    // Cursor doesn't tell the spawn hook when a worker exits, so the session lasts until its TTL runs out.
    if (!isCursor) {
      messages.push({ id: "revoke", from: "creator", to: "infisical", label: "Revoke the session when the task ends" });
    }
    const laneIndex = (id) => lanes.findIndex((lane) => lane.id === id);
    const center = (index) => `${((index + 0.5) / lanes.length) * 100}%`;
    return (
      <div className="ifx-avsp__diagram-panel">
        <div className="ifx-avsp__diagram-scroll">
          <div className="ifx-avsp__diagram" role="img" aria-label={`Setup diagram: ${messages.map((message, index) => `${index + 1}. ${message.label}`).join(". ")}.`}>
            <div className="ifx-avsp__lanes" aria-hidden="true">
              {perAgent && (
                <div className="ifx-avsp__boundary ifx-avsp__boundary--per-agent">
                  <span className="ifx-avsp__boundary-label">Created for each task</span>
                </div>
              )}
              {lanes.map((lane, index) => (
                <div
                  key={lane.id}
                  style={{ "--i": index }}
                  className={!perAgent && lane.id === "agent" ? "ifx-avsp__lane ifx-avsp__lane--stacked" : "ifx-avsp__lane"}
                >
                  <span className="ifx-avsp__lane-label">{lane.label}</span>
                  <span className="ifx-avsp__lane-sub">{lane.sub}</span>
                </div>
              ))}
            </div>
            <div className="ifx-avsp__messages" aria-hidden="true">
              {lanes.map((lane, index) => (
                <span key={lane.id} className="ifx-avsp__lifeline" style={{ left: center(index) }} />
              ))}
              {messages.map((message, index) => {
                const from = laneIndex(message.from);
                const to = laneIndex(message.to);
                const start = Math.min(from, to);
                const span = Math.abs(to - from);
                const classes = ["ifx-avsp__arrow", to > from ? "ifx-avsp__arrow--right" : "ifx-avsp__arrow--left"];
                if (message.reply) classes.push("ifx-avsp__arrow--reply");
                if (message.aimedAt) classes.push("ifx-avsp__arrow--caught");
                if (start === 0) classes.push("ifx-avsp__arrow--first-lane");
                else if (start + span === lanes.length - 1) classes.push("ifx-avsp__arrow--last-lane");
                return (
                  <div key={message.id} className={`ifx-avsp__message${message.note ? " ifx-avsp__message--noted" : ""}`}>
                    <div
                      className={classes.join(" ")}
                      style={{ left: center(start), width: `${(span / lanes.length) * 100}%`, "--i": index }}
                    >
                      <span className="ifx-avsp__arrow-label">
                        <span className="ifx-avsp__arrow-num">{index + 1}</span>
                        <span>{message.label}</span>
                      </span>
                      {message.note && <span className="ifx-avsp__arrow-note">{message.note}</span>}
                      {message.aimedAt && (
                        <>
                          <span className="ifx-avsp__arrow-catch" />
                          <span
                            className="ifx-avsp__arrow-aim"
                            style={{ width: `calc(${((laneIndex(message.aimedAt) - to) / span) * 100}% - 4px)` }}
                          />
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    );
  };

  const href = (to) => `${docsBase}${to}`;
  const proxyLink = <a href={href("/documentation/platform/agent-vault/proxies")}>proxy</a>;

  const buildResult = () => {
    if (selection.connect === "agent") {
      const app = APPS.find((option) => option.id === selection.agent);
      if (!app) return null;
      const guide = href(`${GUIDES}/${app.guide}`);
      const subject = app.subject || app.name;
      const connects = app.plural ? "connect" : "connects";
      const isProxy = app.path === "proxy";
      return {
        key: app.id,
        lead: isProxy ? (
          <>
            {subject} {connects} to Agent Vault through a {proxyLink}.
          </>
        ) : (
          <>
            {subject} {connects} to Agent Vault through an{" "}
            <a href={href("/documentation/platform/agent-vault/mcp-gateways")}>MCP gateway</a>.
          </>
        ),
        steps: [
          { href: href(QUICKSTART), title: "Quickstart", desc: `Add a service for each tool ${app.name} uses.` },
          {
            href: guide,
            title: app.title,
            desc: isProxy
              ? `Create a proxy, create a session, and start ${app.name} with the session token.`
              : `Copy the MCP URL, add it to ${app.name}, and sign in to Infisical.`,
          },
        ],
        note:
          app.path === "both" ? (
            <>
              If {app.name} also needs an HTTP API, a database, or an SSH server, follow the guide's{" "}
              <a href={`${guide}#proxy`}>Proxy</a> tab instead.
            </>
          ) : isProxy ? (
            <>
              To keep {app.name} running and answering messages from a messaging platform, follow{" "}
              <a href={href(`${GUIDES}/${app.gatewayGuide}`)}>{app.gatewayTitle}</a> instead.
            </>
          ) : null,
      };
    }
    const run = RUNS.find((option) => option.id === selection.runs);
    if (!run) return null;
    return {
      key: run.id,
      lead: (
        <>
          {run.subject} send their requests through an Agent Vault {proxyLink}, which adds each service's
          credential, so the agents never hold one.
        </>
      ),
      steps: [
        { href: href(QUICKSTART), title: "Quickstart", desc: "Add a service for each API or tool your agents use." },
        ...run.steps.map((step) => ({ href: href(`${GUIDES}/${step.guide}`), title: step.title, desc: step.desc })),
      ],
      diagram: renderDiagram(run),
      note: null,
    };
  };
  const result = done ? buildResult() : null;

  // Every question reached so far stays listed: answered ones as a summary row, the open one with
  // its choices. While the first question is open, a muted row previews the second, with a title
  // that fits either path. The result follows the questions once they're all answered.
  const shown = done ? path : path.slice(0, currentIndex + 1).concat(path.slice(currentIndex + 1).filter((item) => item.answer));
  const checkIcon = (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );

  return (
    <div className="ifx-avsp__flow not-prose">
      <ol className="ifx-avsp__qsteps" aria-label="Questions">
        {shown.map((item, index) => {
          const stage = STAGES[item.id];
          const isCurrent = item.id === currentId;
          return (
            <li key={item.id} className="ifx-avsp__qstep" data-state={isCurrent ? "current" : "done"} data-avsp-question={item.id}>
              {isCurrent ? (
                <div className="ifx-avsp__qstep-head">
                  <span className="ifx-avsp__qstep-marker" aria-hidden="true">{index + 1}</span>
                  <span className="ifx-avsp__qstep-text">
                    <h2 className="ifx-avsp__qstep-title">{stage.title}</h2>
                  </span>
                </div>
              ) : (
                <button
                  type="button"
                  className="ifx-avsp__qstep-head ifx-avsp__qstep-head--button"
                  onClick={() => reopen(item.id)}
                  aria-label={`${stage.title} ${item.answer}. Change this answer.`}
                >
                  <span className="ifx-avsp__qstep-marker" aria-hidden="true">{checkIcon}</span>
                  <span className="ifx-avsp__qstep-text">
                    <span className="ifx-avsp__qstep-title">{stage.title}</span>
                    <span className="ifx-avsp__qstep-summary">{item.answer}</span>
                  </span>
                  <span className="ifx-avsp__qstep-change" aria-hidden="true">Change</span>
                </button>
              )}
              {isCurrent && (
                <div key={`${item.id}-body`} className="ifx-avsp__qstep-body">
                  <div className={`ifx-avsp__tiles ifx-avsp__tiles--${stage.grid}`}>{stage.body()}</div>
                </div>
              )}
            </li>
          );
        })}
        {currentId === "connect" && (
          <li className="ifx-avsp__qstep" data-state="upcoming">
            <div className="ifx-avsp__qstep-head">
              <span className="ifx-avsp__qstep-marker" aria-hidden="true">2</span>
              <span className="ifx-avsp__qstep-text">
                <span className="ifx-avsp__qstep-title">Which agent or platform?</span>
              </span>
            </div>
          </li>
        )}
      </ol>
      {result && (
        <section key={result.key} id="avsp-result" className="ifx-avsp__result">
          <div className="ifx-avsp__result-head">
            <h2 className="ifx-avsp__result-title">Your setup</h2>
            <button type="button" className="ifx-avsp__link-button" onClick={startOver}>
              Start over
            </button>
          </div>
          <p className="ifx-avsp__result-lead">{result.lead}</p>
          {result.diagram || null}
          <ol className="ifx-avsp__qsteps ifx-avsp__rsteps">
            {result.steps.map((step, index) => (
              <li key={step.href} className="ifx-avsp__qstep" data-state="result">
                <div className="ifx-avsp__qstep-head">
                  <span className="ifx-avsp__qstep-marker" aria-hidden="true">{index + 1}</span>
                  <span className="ifx-avsp__qstep-text">
                    <a href={step.href} className="ifx-avsp__rstep-link">{step.title}</a>
                    <span className="ifx-avsp__qstep-desc">{step.desc}</span>
                  </span>
                </div>
              </li>
            ))}
          </ol>
          {result.note ? (
            <div className="ifx-avsp__result-note">
              <Note>{result.note}</Note>
            </div>
          ) : null}
        </section>
      )}
    </div>
  );
};
