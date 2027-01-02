<div align="center">
  <h1>@cyanheads/cpsc-recalls-mcp-server</h1>
  <p><b>Search and retrieve US consumer product recalls, stop-use safety warnings, Notices of Violation, enforcement penalties, and SaferProducts.gov incident reports from the CPSC via MCP. STDIO or Streamable HTTP.</b>
  <div>6 Tools • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.5.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/cpsc-recalls-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/cpsc-recalls-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/cpsc-recalls-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/cpsc-recalls-mcp-server/releases/latest/download/cpsc-recalls-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22cpsc-recalls-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fcpsc-recalls-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://cpsc-recalls.caseyjhand.com/mcp](https://cpsc-recalls.caseyjhand.com/mcp)

</div>

---

## Overview

Consumer product safety data from the US Consumer Product Safety Commission ([saferproducts.gov](https://www.saferproducts.gov/) and [cpsc.gov](https://www.cpsc.gov/)) — toys, electronics, furniture, appliances, children's products, tools, and clothing. Search formal recalls (including notices absent from the primary feed and withdrawn-remedy updates via CPSC's supplemental recall listing) and stop-use product safety warnings, inspect a single recall or warning by number, pull a recent-notices feed, search CPSC staff Notices of Violation, check civil and criminal enforcement penalties, or search unverified public consumer incident reports on SaferProducts.gov.

### Tools

| Tool | Description |
|:---|:---|
| `cpsc_search_recalls` | Search recalls or stop-use warnings by general `query`, product, company, country, UPC, hazard, incident, remedy, or date, with optional descriptions, counts, and offset paging |
| `cpsc_get_recall` | Full detail for one recall or stop-use warning by number — hazards, remedy/consumer action, products, injuries, images, and the official CPSC page |
| `cpsc_get_recent` | Fetch the most recent recalls or stop-use warnings ordered newest-first, scoped to a configurable UTC date window |
| `cpsc_search_violations` | Search and browse CPSC Notices of Violation (2009–present) by firm, product, model, citation, requested action, and month range |
| `cpsc_search_penalties` | Search and browse CPSC civil and criminal enforcement penalties (FY 1977–present) by company, product, penalty type, and date range |
| `cpsc_search_reports` | Search unverified public consumer incident reports on SaferProducts.gov by keyword, publication date, and severity, with pre-paging summaries |

### Skills

| Skill | Description |
|:---|:---|
| `cpsc-recalls-guide` | Find and confirm US consumer product recalls, stop-use warnings, Notices of Violation, enforcement penalties, and public incident reports with the `cpsc_*` tools — search gates, identifier quirks, and caveats |

CPSC covers consumer products, including some that sit next to another agency's domain: child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks. Food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies; every response carries this jurisdiction note.

## Capability reference

### `cpsc_search_recalls` <sub>tool</sub>

- Set `notice_type` to `"recall"` (default) for formal recalls — merging the primary recall feed with CPSC's supplemental recall listing for missing notices and withdrawn-remedy (`No Remedy Available`) overrides (applied before `remedy_option` filtering and `counts` while preserving primary text, `consumer_contact`, and `last_updated`), and reporting `warnings_found` plus `warnings_listing_date` with lag notices whenever the query window extends past the warning listing's last update — or `"warning"` to search CPSC stop-use product safety warnings (carrying `warning_number`, `superseded_by_recall` when later converted into a formal recall, `listing_date`, and lag disclosures when the window extends past `listing_date`).
- Start with `query` when you have a brand or store and a product (matches across 6 fields: title, product names, and manufacturer, importer, retailer, and distributor names — excluding descriptions), or narrow with `title_search` or a specific role filter. Combine one or more criteria with AND: `query`, `title_search`, `product_name`, `manufacturer`, `importer`, `distributor`, `retailer`, `description_search`, `remedy`, `remedy_option` (recalls only), `hazard_search` (alias `hazard` — matches hazard descriptions, product names, remedy instructions, and recall titles), `injury_search`, `manufacturer_country` (whole-word per-entry match with US aliases folded to `"United States"`), `upc` (full barcode or 6+ trailing digits), `date_start`/`date_end`, and `updated_start`/`updated_end` (recalls only; `updated_end` is inclusive through end-of-day).
- Text filters match every word in any order as a case-insensitive substring with no stemming, normalizing accents, apostrophes, trademark/copyright marks, dashes, surrounding quotes, and standalone `&`↔`and` (inch marks like `10"` stay intact). Hyphenated words with at least one letter (such as `"bed-rail"`, `"air-conditioners"`, `"General-Electric"`) also match spaced and joined forms at word boundaries while purely numeric codes (`"10-20"`) stay literal; omitting a mid-word apostrophe such as `"ONeill"` can still miss. Pass `include: ["description"]` to return full descriptions on each row and/or `include: ["counts"]` for pre-paging totals by year, canonical remedy option, and country.
- Results include issue dates, `last_updated` (primary recall feed rows), hazards, injury narratives, remedies, products (with optional `type` and `category_id`, e.g. recall `95129`), recall-level UPCs, company roles, `manufacturer_countries`, images, `coordinated_recalls`, official notice URLs (`cpsc_url` and/or server-derived `cpsc_url_corrected`), and `data_quality_notes`. Zero matches return an empty result with `effectiveQuery` and relaxation guidance. For CPSC staff Notices of Violation (requested corrective actions that may not lead to a recall), check `cpsc_search_violations`. Errors: `unsupported_warning_filter`, `missing_criteria`, `invalid_date_range`, `upstream_rejected`, `upstream_error`.
- `limit` defaults to 20 and serves up to 500 records per page. While `has_more` is true, advance `offset` by the number returned; pages cut short at the cap include a notice with the next offset.

---

### `cpsc_get_recall` <sub>tool</sub>

- Pass a recall number (`25-036` or `25036`) with `notice_type: "recall"` (default), or a 5-digit stop-use warning number (`27-155` or `27155`) with `notice_type: "warning"`. Surrounding whitespace, hyphens, and uppercase letter suffixes are accepted by default. Lookups match the exact canonical number, falling back to CPSC's supplemental recall listing on primary recall misses: 1-to-1 alternate listing numbers (such as `25-016` → `25010`) resolve to the canonical primary recall with a provenance note in `data_quality_notes`, while 1-to-many joint announcements (such as `22-048` → `22045`, `22046`, `22047`) fail `not_found` naming each separate recall.
- Runs a bounded CSV-only check for withdrawn remedies marked `No Remedy Available` in CPSC's recall listing — updating `remedy_options` and noting provenance in `data_quality_notes` while preserving primary remedy text, `consumer_contact`, and `last_updated`.
- Returns the complete record — `notice_type`, `recall_number` or `warning_number`, `superseded_by_recall` and `listing_date` (on warnings), nullable `description` (where model numbers usually live), hazards, remedy options/instructions or consumer action, every product variant, UPCs, injury narrative, company names by role, `manufacturer_countries`, images, coordinated-agency recall URLs, and `data_quality_notes`.
- Failures: `not_found` (names separate lettered siblings for a bare base such as `01160`, names separate recalls for joint announcement listing numbers, includes a cross-type hint when the requested number exists under the other `notice_type`, and adds a warning-listing lag hint when `notice_type: "warning"` misses past `listing_date`), `upstream_rejected` (not retryable), `upstream_error` (retryable).

---

### `cpsc_get_recent` <sub>tool</sub>

- `days` counts UTC calendar dates including today (1–365, default 30). Defaults to `notice_type: "recall"` (merging supplemental missing recalls, applying listing `No Remedy Available` overrides, and reporting `warnings_found` plus `warnings_listing_date` with lag disclosures for the same window); pass `notice_type: "warning"` to list recent stop-use warnings (with `listing_date`, lag notices when the window extends past `listing_date`, and `superseded_by_recall`). `limit` defaults to 20 and serves up to 1,000 notices per page, with `offset` paging.
- Each row includes `notice_type`, `recall_number` or `warning_number`, date, title, hazards, `remedy_options` (recalls only), product names, notice URL fields, and `data_quality_notes`. Open the full record with `cpsc_get_recall`. Upstream failures use `upstream_rejected` or `upstream_error`.

---

### `cpsc_search_violations` <sub>tool</sub>

- Search and browse CPSC Notices of Violation (NOVs, 2009 to present) from cpsc.gov's public violations spreadsheet by `firm`, `product`, `model`, `citation` (folding `C.F.R.`/`U.S.C.` and ignoring `§`), `requested_action` (15 canonical actions, with `"recall"` acting as an umbrella matching `"recall"`, `"consumer_level_recall"`, and `"distribution_level_recall"`), and `month_start`/`month_end` (`YYYY-MM`, inclusive across both `YYYY-MM` and `YYYY-MM-DD` rows), or call with no filters to browse the newest rows.
- An NOV records a CPSC staff determination and requested corrective action — not a completed recall, seizure, or civil or criminal penalty. Cross-check `cpsc_search_recalls` for official recalls and stop-use warnings, or `cpsc_search_penalties` for enforcement penalties. Rows are ordered newest-first and not deduplicated because CPSC omits internal sample IDs; `FIRM ADDRESS` and `FIRM CITY` are excluded.
- Each row carries `nov_date`, `violation`, `citation`, `requested_action`, `data_quality_notes`, and optional `product`, `model`, `requested_action_normalized`, `firm`, and `country`. Responses also include `source_updated` (posted date on cpsc.gov's violations page, when present), `data_through` (newest violation month in the workbook), `source_url`, `total_found`, `offset`, `has_more`, `truncated`, `cpsc_jurisdiction`, and `source_note`.
- `limit` defaults to 20 and serves up to 500 violation rows per page with `offset` paging. Errors: `invalid_date_range`, `upstream_blocked` (HTTP 403, not retryable), `upstream_error`.

---

### `cpsc_search_penalties` <sub>tool</sub>

- Search CPSC civil and criminal enforcement penalties (FY 1977 to present) by `company`, `product` (matches product categories and release titles; text filters normalize punctuation and match hyphenated words in spaced or joined forms while numeric codes stay literal), `penalty_type` (`"civil"` or `"criminal"`), and `date_start`/`date_end`, or call with no filters to browse the latest actions.
- Records are deduplicated and ordered newest-first (dated penalties by `penalty_date` descending, then undated historical entries by `fiscal_year` descending). Setting `date_start` or `date_end` excludes undated historical entries carrying only a `fiscal_year`. Check `cpsc_search_violations` for staff Notices of Violation that may not result in a penalty.
- Each row carries `company`, `penalty_type`, `fiscal_year`, nullable `fine_usd`, `product_categories`, and optional `penalty_date`, `statute`, `release_title`, and `release_url`. `limit` defaults to 20 and serves up to 500 penalties per page with `offset` paging. Errors: `invalid_date_range`, `upstream_rejected`, `upstream_error`.

---

### `cpsc_search_reports` <sub>tool</sub>

- Search unverified public consumer product incident reports published on SaferProducts.gov by required `query` (every-word matching; internal dashes and slashes normalize to spaces while preserving 1-char/1-char pairs like `A/C`, `N/A`, `1/2`, leading/trailing or separator-only tokens, and `AT&T`), optional publication-date bounds (`date_start`, `date_end`), and optional primary victim `severity` (`"Injury"` matches every `"Injury - ..."` category, or choose one exact category such as `"Death"` or `"Incident, No Injury"`).
- Returns reports sorted newest-first by `publication_date`, along with optional unverified `upc` (preserved as submitted — pass a single 6–14 digit barcode to `cpsc_search_recalls.upc` to check official recalls), pre-paging `counts_by_severity` and `counts_by_year`, and the mandatory 16 CFR 1102.42 accuracy `disclaimer` (report counts are not an injury rate, recall, or proof of a product defect). Unverified submitter and company narratives render as blockquotes; location PII, serial numbers, and victim sex remain excluded.
- `limit` defaults to 20 and serves up to 200 reports per page with `offset` paging. Errors: `invalid_date_range`, `upstream_blocked` (HTTP 403, not retryable), `upstream_error` (retryable).

---

### `cpsc-recalls-guide` <sub>skill</sub>

- Guides an agent checking whether a specific product, model, serial, or UPC has a recall, stop-use warning, Notice of Violation, or public incident report, sweeping a brand's or retailer's safety and enforcement history, monitoring new or republished notices, and applying CPSC jurisdiction and verification gates
- Served over MCP as the resource `skill://cpsc-recalls-guide/SKILL.md` under the template `skill://{+path}`; also ships in `skills/` for plugin installs and the `.mcpb` bundle

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

CPSC-specific:

- Covers five CPSC data surfaces — formal recalls (primary `saferproducts.gov` feed plus CPSC's supplemental recall CSV listing for missing recalls, alternate listing recall numbers, and withdrawn-remedy `No Remedy Available` overrides), stop-use product safety warnings (with warning→recall `superseded_by_recall` cross-links and listing-lag disclosures), Notices of Violation (2009–present from cpsc.gov's public `.xlsx` workbook via a zero-dependency `node:zlib` OOXML reader with zip-bomb bounds), civil and criminal enforcement penalties, and SaferProducts.gov public incident reports
- Conditional HTTP 304 caching with clean shutdown teardown for CPSC CSV listings (`If-Modified-Since`, non-blocking cold starts) and the cpsc.gov violations workbook (two-stage `If-None-Match` / `If-Modified-Since`, 24 h freshness), plus bounded in-process caches for penalties (15 min) and per-query incident reports (10 min)
- Text filters run before paging with accent, apostrophe, dash, quote, `&`↔`and`, and hyphenated-word (spaced/joined at word boundaries) normalization, while `cpsc_search_reports` normalizes internal dashes and slashes to spaces for every-word matching. `query` searches 6 recall/warning fields at once; `hazard_search` (alias `hazard`) covers hazard descriptions, product names, remedy instructions, and recall titles; `manufacturer_country` matches whole words with US alias folding; `include` adds full descriptions and pre-paging counts.
- Handles 5-digit recall and warning numbers plus 1998–2001 lettered recall numbers, matching the requested number exactly, resolving 1-to-1 alternate listing numbers, and keeping recall and warning namespaces distinct
- Bounded per-call deadlines (45–50 s) cover upstream attempts and retries so stalled requests surface as classified errors before an MCP client's default 60-second timeout
- Jurisdiction boundary documented in every response — names the drug-packaging, vehicle, tire, and gun-safe products CPSC covers, and the agencies that own the rest

Agent-friendly output:

- Provenance on every response — `source_note`, `cpsc_url` / `cpsc_url_corrected`, `(CPSC source text)` / `(unverified submitter text)` blockquote labels, and the 16 CFR 1102.42 `disclaimer` on incident reports distinguish relayed source text from server guidance
- Plain text on both surfaces — HTML markup and character codes in CPSC records (`&amp;`, `<br>`, stray table tags) are converted to plain text before matching and output, and `content[]` escapes Markdown so model and serial numbers such as `1HFVE05**K4000003` keep every character; coordinated recalls render as links and product images render inline with their captions
- `total_found`, `offset`, `has_more`, and `truncated` describe every paged tool response. If an oversized limit reaches the per-tool cap with matches left, the notice gives the next offset.
- `data_quality_notes` flags gaps such as missing descriptions, hazard text, or product entries, malformed notice links, unnumbered warnings, withdrawn-remedy listing overrides, alternate listing recall numbers, and supplemental listing provenance. Primary recall rows keep the original `cpsc_url`; malformed links with a repairable scheme and listing-sourced recalls or warnings carry a server-derived `cpsc_url_corrected` labeled for verification.
- Jurisdiction note (`cpsc_jurisdiction`) on every response — lets agents route callers to the correct agency (FDA, NHTSA, USCG, EPA, ATF) when a product is out of scope

## Getting started

Connect to the hosted instance (Streamable HTTP, stateless), no install:

```sh
claude mcp add --transport http cpsc-recalls-mcp-server https://cpsc-recalls.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add cpsc-recalls-mcp-server -- npx -y @cyanheads/cpsc-recalls-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "cpsc-recalls-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/cpsc-recalls-mcp-server"]
    }
  }
}
```

No API key is required — CPSC's public recall, warning, violation, penalty, and SaferProducts.gov endpoints are freely accessible. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

All configuration is validated at startup via Zod schemas. Key environment variables:

| Variable | Description | Default |
|:---|:---|:---|
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http` | `stdio` |
| `CPSC_CLAMP_LIMITS` | Serve up to the per-tool cap when a larger limit is requested (500 for search recalls, violations, or penalties; 1,000 for recent recalls or warnings; 200 for incident reports). Set `false` to advertise and enforce each cap as a strict maximum. | `true` |
| `CPSC_NORMALIZE_RECALL_NUMBERS` | Accept printed recall and warning numbers (optional hyphen, whitespace, uppercase suffix). Set `false` to require five digits and an optional lowercase suffix. | `true` |
| `MCP_HTTP_PORT` | HTTP server port | `3010` |
| `MCP_HTTP_HOST` | HTTP server host | `127.0.0.1` |
| `MCP_HTTP_ENDPOINT_PATH` | HTTP endpoint path. Startup adds a missing leading `/` and rejects URLs, query strings, fragments, and route patterns. | `/mcp` |
| `MCP_PUBLIC_URL` | Public HTTP(S) base URL for reverse-proxy deployments, without user info, query, or fragment | — |
| `MCP_SESSION_MODE` | Session handling: `auto`, `stateful`, or `stateless`. The server declares `stateless` in `src/index.ts`; setting this overrides it. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth` | `none` |
| `MCP_JWT_EXPECTED_AUDIENCE` | Required JWT `aud` claim in JWT mode. Leaving it unset accepts any audience and logs a startup warning. | — |
| `MCP_JWT_EXPECTED_ISSUER` | Required JWT `iss` claim in JWT mode. Use it alongside the audience. | — |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`) | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). Relative paths resolve from the server package. | `<server-package>/logs` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1` | `in-memory` |
| `OTEL_ENABLED` | Enable OpenTelemetry | `false` |
| `MCP_USAGE_REPORTING` | Opt in with `true` to send daily tool-call counts, failure types and latency to the server author. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

No server-specific API keys are required. See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports are **off by default**. Set `MCP_USAGE_REPORTING=true` to opt in. If you set `DO_NOT_TRACK` to anything except `0`, `false`, `no`, or `off`, reports stay off.

Once a day and at shutdown, an opted-in server sends tool-call counts, failure types, latency, server and runtime versions, OS, and CPU architecture to `https://telemetry.cyanheads.com/v1/reports`. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver.

Reports identify the installation by a keyed hash of a random ID. They never include argument values, results, error messages, environment values, or hostnames. See the [full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+). No API key is needed.

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/cpsc-recalls-mcp-server.git
  cd cpsc-recalls-mcp-server && bun install
  cp .env.example .env   # optional — no required API keys
  ```

- **Build and run the production version:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

  For Streamable HTTP, set the transport and port; the server listens at `http://localhost:3010/mcp`:

  ```sh
  MCP_TRANSPORT_TYPE=http MCP_HTTP_PORT=3010 bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck  # Lint, format, typecheck, security
  bun run test      # Vitest test suite
  ```

### Docker

```sh
docker build -t cpsc-recalls-mcp-server .
docker run --rm -p 3010:3010 cpsc-recalls-mcp-server
```

To run the published image over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/cpsc-recalls-mcp-server:latest"]`.

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/cpsc-recalls-mcp-server`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point — registers all six tools, serves the published skill from `skills/`, initializes the five CPSC services, and wires `teardown()` |
| `skills/` | `cpsc-recalls-guide/SKILL.md`, the published agent skill |
| `src/mcp-server/tools` | Tool definitions, count-based paging, text/country normalization, product classifications, notice links, UPC matching, and Markdown escaping |
| `src/services/cpsc-recall` | Primary CPSC Recall API client, shared conditional CSV listing service (missing recalls, alternate numbers, withdrawn-remedy overrides, stop-use warnings, cross-links), RFC-4180 CSV parser, HTML text normalizer, and remedy options |
| `src/services/cpsc-penalty` | CPSC civil and criminal enforcement penalty client, deduplicator, and bounded cache |
| `src/services/cpsc-reports` | SaferProducts.gov 3-step session CSV export client, mixed-width parser, and bounded per-query cache |
| `src/services/cpsc-violations` | Lazy conditional cpsc.gov Notices of Violation `.xlsx` loader, zero-dependency `node:zlib` OOXML parser, requested-action/citation normalization, and bounded cache |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) / [`AGENTS.md`](./AGENTS.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools in the `createApp()` arrays in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
