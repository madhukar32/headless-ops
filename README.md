# headless-ops

A GTM engine for founders, with Claude Code as the backend.

Four building blocks:

1. **Claude Code is the backend.** A small server spawns headless `claude -p "/<skill> <payload>"` pnpm gtm list|add|tool|run|pull|webhook|jobss with a concurrency cap, a timeout, a log per job, and an endpoint the agent POSTs its result to. There is very little deterministic code.
2. **Webhooks are signals.** `POST /webhooks/:source`. Each source verifies its own secret and turns the payload into a `Signal`. The config maps a signal to a skill.
3. **Cron jobs are pulls.** Schedules in config fetch new items from an API (new stargazers, keyword mentions) and route them the same way.
4. **Skills are markdown.** `.claude/skills/*/SKILL.md` tells Claude what to do, step by step.

Plus **writes**: thin adapters for a CRM (Attio) and Slack. A human approves before anything reaches a prospect. Nothing here sends email.

## Quickstart (about 10 minutes)

You need Node 20.12+, pnpm, and the [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) logged in.

```sh
git clone https://github.com/madhukar32/headless-ops && cd headless-ops
pnpm install
cp .env.example .env         # set CALCOM_WEBHOOK_SECRET (any string) and ADMIN_TOKEN (openssl rand -hex 32)
pnpm gtm doctor              # node, claude, .env, config
pnpm dev                     # http://localhost:5005
```

In another terminal, expose the port:

```sh
cloudflared tunnel --url http://127.0.0.1:5005   # or: ngrok http 5005
```

The tunnel exposes the whole server. `ADMIN_TOKEN` guards every route except `/webhooks/*` and `/healthz`, and the server does not start without it.

In Cal.com: Settings, Developer, Webhooks, New. Subscriber URL `https://<your-tunnel>/webhooks/cal-com`, trigger "Booking created", secret = your `CALCOM_WEBHOOK_SECRET`. Book a test slot.

Or skip Cal.com and replay the recorded fixture:

```sh
pnpm gtm webhook cal-com
```

Open http://localhost:5005 and enter `ADMIN_TOKEN` as the password (user name empty), or run `pnpm gtm jobs`. The job appears, `claude` runs `/pre-demo-brief`, and the brief is the job summary. To get it in Slack instead: `pnpm gtm add slack`, set the two env vars it names, restart.

Or let Claude Code do the setup with you: open `claude` in the repo and type `/setup`.

## Config

Everything is in `gtm.config.yaml`. Nothing runs unless it is listed there. An enabled integration with a required env var unset is disabled until you set it; the boot log, the dashboard and `pnpm gtm list` say which key is missing.

```yaml
integrations: [cal-com, slack, attio, exa]
on:
  cal-com.booking.created: pre-demo-brief
  signup.created: research-company
schedules:
  - { name: github-stargazers, cron: "0 9 * * *", pull: github-stargazers }
  - { name: weekly-digest, cron: "0 8 * * 1", skill: daily-digest }
settings:
  github-stargazers: { repos: ["yourorg/yourrepo"] }
```

`pnpm gtm add <integration>` enables one, merges its defaults, and prints the env vars to set.

Schedules use the box's local time. Day-of-month and day-of-week must both match.

## Integrations

| kind | name | what |
|---|---|---|
| signal | `cal-com` | a booking becomes a pre-demo brief |
| signal | `signup` | your app POSTs `{email, name?, company?}` with a shared secret |
| signal | `rb2b` | an identified website visitor |
| pull | `github-stargazers` | new stargazers of your repos, daily |
| pull | `hn-reddit-keywords` | daily keyword scan of HN and Reddit, digest to Slack |
| tool | `exa` | web search inside skills |
| tool | `apollo` | company and person enrichment |
| write | `attio` | upsert company and person, add a note |
| write | `slack` | post a message or thread reply |

Each folder has a manifest, the code, a recorded fixture and a test. See `integrations/README.md` for the contract and `/new-integration` to scaffold one.

## Skills

| skill | trigger | result |
|---|---|---|
| `research-company` | signup, visitor, star | brief to Slack, company and person in the CRM |
| `pre-demo-brief` | booking | brief to Slack before the call |
| `draft-first-email` | manual or signal | one email draft, stored at `/drafts` for review |
| `daily-digest` | schedule or keyword pull | one Slack message |
| `setup` | you, in Claude Code | walks you through setup |
| `new-integration` | you, in Claude Code | scaffolds an integration |

A skill calls `get_job`, does its work, and calls `complete`:

```json
{ "summary": "one line",
  "writes": [{ "integration": "slack", "action": "post", "input": { "text": "..." } }],
  "drafts": [{ "kind": "email", "to": "...", "subject": "...", "body": "..." }] }
```

The server applies the writes and keeps the drafts. Skills read through the `lookup` tool. By hand, use `pnpm gtm tool <integration> <action> '<json>'`.

## Outbound

The engine can also go out and find people. That part lives in `src/outbound/` and is strict by design:

- **Gatekeeper.** Before any send it asks the CRM whether the company is already somebody's: contacted in the last 90 days, a customer, an open deal, or a deal lost in the last year. It matches on contact email and company domain. Any doubt, or a CRM it cannot reach, is a no.
- **Sender.** The only code path a message leaves by. It checks the kill switches, the approval, the gatekeeper and the caps, in that order. No agent can call it.
- **Kill switches.** Global, per company, per contact: `pnpm gtm outbound stop company acme.com "partner"`.
- **Caps.** Per mailbox, per LinkedIn account, per sending domain across every sender, and people per company.
- **Dry run.** On unless `outbound/config.yaml` says `dry_run: false`. Every check runs; the message is written to `data/outbound/dry-run.jsonl` instead of sent.
- **Sender profiles.** One file per leader in `outbound/senders/`. Nothing about a sender is in code.

```sh
cp outbound/config.example.yaml outbound/config.yaml
cp outbound/senders/example.yaml outbound/senders/<you>.yaml
pnpm gtm add hubspot            # then set HUBSPOT_TOKEN
pnpm gtm outbound mirror        # copy what the gatekeeper needs; run nightly
pnpm gtm outbound check acme.com
pnpm gtm outbound status
```

Scouts, templates, the email and LinkedIn channels and the reply handler are not built yet.

## ICP cards

`icp/*.md` holds one card per segment: TOML frontmatter for the machine (fit, titles, sender) and prose for Claude (pitch, proof, signals, disqualifiers). Skills read every card to judge fit and to draft. Start from `icp/example.md`.

## Claude auth and cost

Headless runs use the Claude Code CLI. It runs on a Claude subscription (`claude setup-token`, then `CLAUDE_CODE_OAUTH_TOKEN`) or on an API key (`ANTHROPIC_API_KEY`). With both set, the subscription token wins. Check Anthropic's terms for your usage. A browser login expires; a long-lived token does not, and `POST /admin/claude-auth` rotates it without touching the box.

Headless runs have no MCP OAuth sessions. Writes go through the server's adapters with API keys.

## Security

Strangers write the text the agent reads: booking notes, bios, posts, web pages. Assume one of them will hijack a run.

- **The agent has no shell, no file access and no web fetch.** It gets web search and five server tools over MCP: `get_job`, `icp_cards`, `recent_signals`, `lookup`, `complete`. A per-job token opens them, only while the job runs.
- **The agent never holds your keys.** Its environment has its Claude login and nothing else from `.env`. The server makes the API calls.
- **Writes are narrow.** Slack posts go to `SLACK_CHANNEL` or a channel in `settings.slack.allowed_channels`. Attio upserts fill blanks and keep existing values, unless `settings.attio.overwrite` is true. A completion holds at most 10 writes.
- **The server listens on 127.0.0.1** and refuses to start without `ADMIN_TOKEN`. It refuses cross-site browser requests.
- **Webhooks** drop repeats for a week and stop at `webhooks.max_per_hour` per source.
- **`data/`** is readable by the owner only. Logs redact known keys.

What is left: a hijacked run can still put false text or links in a brief, a draft or a CRM note, add records, and leak what it looked up through a search query. Read briefs as you would read mail from a stranger. For a second wall, run the server under its own user account (see `docs/deploy-mac-mini.md`).

## HTTP API

```
POST /webhooks/:source          signal in (verified by the integration)
GET  /jobs, /jobs/:id, /jobs/:id/log                       admin
POST /jobs/run                  {skill, input}            admin
POST /jobs/:id/mcp              the agent's tools         job token
POST /jobs/:id/complete         the agent's result        job token
POST /pulls/:name/run           run a pull now            admin
POST /schedules/:name/run       run a schedule now        admin
GET  /drafts, /drafts/:id       what waits for a human    admin
GET  /integrations              admin
GET  /healthz
GET  /admin/claude-auth         probe; POST {token} rotates it   admin
GET  /                          dashboard                 admin
```

Every route marked admin needs `ADMIN_TOKEN`: `Authorization: Bearer $ADMIN_TOKEN`, or HTTP Basic with the token as the password (a browser asks for it). `pnpm gtm` reads it from `.env`. Webhooks verify their own secret; a completion needs its job token. In production also put the dashboard behind Cloudflare Access and expose only `/webhooks/*` publicly. See `docs/deploy-mac-mini.md`.

## Develop

```sh
pnpm gtm doctor  # node, claude, .env, config and env vars
pnpm test        # vitest; fetch is mocked, claude is a shell script
pnpm typecheck
```

MIT. Built by [Asteroid](https://asteroid.ai) from the engine that runs its own GTM.
