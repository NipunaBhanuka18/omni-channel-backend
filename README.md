# Omni Channel Backend Platform

Enterprise multi-tenant customer engagement backend for the SLT-Mobitel Omni Channel Platform — local-first Node.js/TypeScript runtime that provisions isolated company workspaces, runs AI agents with connected tools, and routes customer conversations across WhatsApp, Messenger, web chat, email, and SMS.

[![Node.js](https://img.shields.io/badge/Node.js-18+-339933?logo=node.js)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript)](https://www.typescriptlang.org/)
[![Tests](https://img.shields.io/badge/tests-100%25-green)](https://github.com/SLT-Mobitel/omni-runtime-ai)

## What it does

Omni Channel lets businesses launch their own AI-powered customer service operation in minutes:

- **Multi-tenant workspaces** — each company gets an isolated tenant with its own agents, knowledge bases, tools, and conversation transcripts.
- **AI agent studio** — create agents, pick a Bedrock model ID, define welcome messages, system instructions, suggested prompts, and guided-preview FAQ answers.
- **Connected tools & forms** — knowledge bases, website imports, customer forms, REST APIs, and MCP gateways that agents can invoke during chats.
- **Local agent preview** — guided (deterministic FAQ/tools) and on-device model previews that call no paid cloud AI service, plus a local MCP JSON-RPC 2.0 server (`initialize` / `tools/list` / `tools/call`) with tenant-scoped tools (`get_ticket_status`, `create_support_ticket`, `search_company_kb`).
- **Live agent console** — real-time inbox with presence (online/away), queue management, replies, and session resolution.
- **Hosted web chat widget** — embeddable per-company chat that escalates to a live agent on request.
- **Security-first** — header-only session transport (`x-session-token` / `Authorization: Bearer`), zero-trust tenant mismatch guards (`403 TENANT_MISMATCH`), Express rate-limiting, SSRF-guarded outbound URL validation, localhost-only MCP bypass.

## Tech stack

- **Runtime**: Node.js 18+ with TypeScript (`tsx` for dev, `tsc` for build), CommonJS modules, ES2020 target
- **API layer**: Express, file-based `db.json` tenant store, Express rate-limiter
- **AI**: AWS SDK v3 (DynamDB, Bedrock Runtime), `AwsBedrockRuntimeAdapter` + `DeterministicMockBedrockAdapter` implementing a shared `IBedrockRuntime` interface
- **MCP**: JSON-RPC 2.0 over HTTP, local-only bypass for `localhost`/`127.0.0.1`
- **Auth**: local JWT/HMAC session tokens, role-based access (`admin`, `live_agent`, `staff`), tenant claims (`custom:tenant_id`)
- **Target cloud**: AWS Lambda, API Gateway, DynamoDB (per-tenant partition), S3 (tenant-isolated knowledge bases), AWS Cognito identity provider

## Repository layout

```
omni-runtime-ai/
├── server.ts              # Express app factory (createApp), route registration
├── package.json           # scripts: start, start:mcp, build, test, test:*
├── services/
│   ├── ai-runtime/        # Bedrock adapters, tool executor (tenant-scoped MCP calls)
│   └── mcp-server/        # Local MCP JSON-RPC 2.0 server (port 3002)
├── scripts/               # tsx test suites (agent preview, tenant isolation, security, onboarding, router…)
├── docs/                  # Architecture decision records, known issues
└── db.json                # Local dev data store (gitignored)
```

## Getting started

### Prerequisites

- Node.js 18+
- npm

### Install

```bash
npm ci
```

### Type-check & build

```bash
npx tsc --noEmit
npm run build
```

### Run the backend

```bash
# Main API server (port 3000 by default)
npm start

# Local MCP JSON-RPC 2.0 server (port 3002)
npm run start:mcp
```

`createApp()` initializes the tool library; `app.listen` is guarded by `require.main === module` so the app can be imported in tests without binding ports. Point your frontend at `ENV.API_BASE_URL` (default `http://localhost:3000`).

## Testing

Run the full automated suite:

```bash
npm test
```

Key suites:

| Script | What it verifies |
|---|---|
| `test-agent-preview.ts` | Guided/local agent preview, FAQ persistence, offline replies |
| `test-agent-records-isolation.ts` | Tenant-scoped agent creation and 403 isolation |
| `test-mcp-integration.ts` | MCP initialize, tools/list, tenant isolation, tool-calling |
| `test-ai-runtime.ts` | Bedrock adapters, tool event emission |
| `test-auth-security.ts` | Session transport, tenant mismatch guards |
| `test-endpoint-hardening.ts` | Rate limiting, SSRF URL validation |
| `test-tenant-resolver.ts` | Zero-trust JWT verification |
| `test-ui-api-server.ts` | Express mock backend endpoints |

Individual suites are also available as `npm run test:<name>` (e.g. `npm run test:agents`, `npm run test:security`).

## Branch & contribution workflow

Active development happens on `integration/reconcile-2026-12-28`:

```text
feature/<feature-name>  -->  integration/reconcile-2026-12-28  -->  dev  -->  main
```

- Direct commits to `dev` and `main` are strictly forbidden; all changes go through a PR.
- PRs must pass `npm run build` and `npm test` before review.
- See [CONTRIBUTING.md](CONTRIBUTING.md) for full development and review rules.

## Architecture & records

- [Architecture Decision Records (docs/decisions.md)](docs/decisions.md)
- [Known Issues & Technical Debt (docs/known-issues.md)](docs/known-issues.md)

## Supervisor demo

Demo runbook for the 2026-12-28 SLT leadership review: [`DEMO-SUPERVISOR-2026-12-28.md`](./DEMO-SUPERVISOR-2026-12-28.md) (kept out of version control).

---

Omni Channel Platform · SLT-Mobitel · Enterprise AI Customer Engagement