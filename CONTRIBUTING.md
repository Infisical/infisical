# Contributing to Infisical

We welcome bug reports, feature requests, and feedback from the community. If something isn't working as expected or there's a way Infisical could better support your workflow, we'd love to hear about it.

Given the sensitive nature of what Infisical protects, we've made the decision to keep code contributions internal to the Infisical team. **We no longer accept external pull requests.**

## Why we made this decision

Infisical manages secrets, credentials, and privileged access to critical infrastructure. Even seemingly minor changes to our codebase can have significant security implications.

AI has brought the cost of generating and submitting code changes to virtually any open source repository close to zero. The time and expertise required to thoroughly review and validate those changes, however, remain largely unchanged.

A malicious change can be deliberately concealed within an otherwise legitimate pull request. Even with a rigorous review process, overlooking a single such change could have far-reaching consequences for the teams and organizations that rely on Infisical. Given what's at stake, we've chosen to eliminate that risk by no longer accepting external pull requests.

## How you can contribute

- **Bug reports:** [Open an issue](https://github.com/Infisical/infisical/issues/new?template=1.bug_report.yml) with steps to reproduce the problem, expected and actual behavior, and details about your environment and Infisical version.
- **Feature requests:** [Start a discussion](https://github.com/Infisical/infisical/discussions/new?category=feature-request) explaining your use case, the limitations you're running into, and how the proposed feature would help.
- **Documentation:** [Open an issue](https://github.com/Infisical/infisical/issues/new?template=2.doc_bug_report.yml) with a link to the relevant page and a description of what's incorrect, unclear, or missing.
- **Security vulnerabilities:** Please report these privately through our [vulnerability disclosure policy](https://infisical.com/vulnerability-disclosure). Do not open a public issue.

A well-documented issue is one of the most valuable contributions you can make. If you've already identified the root cause or have a solution in mind, sharing those details can help us address the problem much faster.
