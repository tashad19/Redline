# Redline

Redline is a proposed autonomous AI-powered CI recovery team for the Night Shift hackathon. Its name refers both to failing red CI checks and to the trust boundary between autonomous actions and changes requiring human approval.

## Intended architecture

1. Observe failed GitHub Actions workflows and gather diagnostic evidence.
2. Investigate failures and propose safe fixes using an Omega-powered team.
3. Delegate code changes to Tirion, subject to the appropriate human approval boundary.
4. Verify proposed changes with tests and SonarQube.
5. Record run artifacts and produce a morning report for human review.

These are plans, not implemented capabilities. No agents, integrations, approval policy, or application logic are included yet. The official Future AGI Omega packages provide the intended runtime, SDK, and memory foundations; consult the [installation guide](https://docs.futureagi.com/docs/omega/get-started/installation/), [SDK and core reference](https://docs.futureagi.com/docs/omega/reference/sdk-api/), and [memory reference](https://docs.futureagi.com/docs/omega/reference/packages/memory/) before integrating them.

## Getting started

Requires Node.js 22.18 or later and npm.

```sh
npm install
npm run typecheck
npm run build
npm test
```

Run `npm run dev` to watch and rebuild TypeScript during development. The scaffold has no executable application yet. Tests can be added under `tests/` using Node's built-in test runner (for example, `*.test.js`); no tests are implemented yet.

Copy `.env.example` to `.env` when integrations are implemented. The variables are placeholders only: nothing currently loads or consumes them. Keep credentials and generated run artifacts local; do not commit secrets.

## Directories

- `src/` — future application source.
- `tests/` — future tests.
- `runs/` — local, ignored run artifacts; these may contain sensitive diagnostic data.
