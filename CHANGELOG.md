# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2027-01-01

Add CPSC Notices of Violation search (cpsc_search_violations), multi-field recall query search, and submitted report UPCs, plus fixes for withdrawn remedies, alternate recall numbers, warning lag, hyphen/slash queries, updated_end, and image captions.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-12-27 · ⚠️ Breaking

Add stop-use product safety warnings, supplemental recalls, enforcement penalties, and SaferProducts.gov incident reports, plus country filtering, counts, 4-field hazard search, and normalized text matching.

## [0.3.3](changelog/0.3.x/0.3.3.md) — 2026-12-21

Search and recall details now show CPSC classifications even when a product has no name. Barcode searches distinguish adjacent codes, and recent feeds count exact UTC calendar days.

## [0.3.2](changelog/0.3.x/0.3.2.md) — 2026-11-21

Search recalls by UPC, injury narrative, or classified remedy and look up recall numbers copied from CPSC notices.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-10-29

Oversized list-tool limits are served at the page ceiling, search rows carry last_updated and distributors, cpsc_get_recall returns only the exact recall number, and upstream calls share a 50 s deadline.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-10-28

Publishes the cpsc-recalls-guide Agent Skill as an MCP resource; mcp-ts-core moves to 0.13.18, which renders the search query echo as a code span and stops the HTTP transport from retaining memory on every request.

## [0.2.3](changelog/0.2.x/0.2.3.md) — 2026-10-25

Recall links and product images use framework Markdown helpers, with escaped enrichment included in page budgets; mcp-ts-core moves to 0.13.16.

## [0.2.2](changelog/0.2.x/0.2.2.md) — 2026-10-08

Moves to mcp-ts-core ^0.13.14: integers sent for string fields, numeric strings, and null optional arguments are repaired before validation, tool errors carry their request ID, and the Docker image installs dependencies without emulating the target architecture.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-09-24

CPSC text reaches both surfaces as plain text, content[] escapes Markdown and encodes addresses so every character and link survives, and a transient CPSC provider failure gets one retry before surfacing as retryable upstream_error.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-09-24 · ⚠️ Breaking

cpsc_search_recalls now requires a criterion, matches every word of a text filter, and returns zero matches as an empty success; both list tools cap each page at 64,000 bytes, and truncated now equals has_more.

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-09-19 · ⚠️ Breaking

Adopts mcp-ts-core 0.13.6 — the server declares a stateless session posture, cpsc_search_recalls accepts 'hazard' as an alias for hazard_search, and the Bun engine floor rises to 1.4.0, which breaks on older Bun runtimes.

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-08-24

Adopts mcp-ts-core 0.12.3 and MCP SDK v2 — the HTTP endpoint serves protocol revision 2026-07-28 alongside the 2025 era, tool inputs are strict so an undeclared argument key is rejected instead of ignored, and HTTP session mode is now stateless explicitly.

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-07-27

Add title/distributor/remedy/publish-date filters and client-side hazard search to cpsc_search_recalls, offset paging with has_more on search and recent, and a non-retryable upstream_rejected error distinct from transient failures

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-07-27

Reject impossible dates and sentinel error rows, fix null-Description and manufacturer/importer rendering, frame CPSC narrative as source text; mcp-ts-core ^0.11.0, TypeScript ^7.0.2

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-06-20

Maintenance: @cyanheads/mcp-ts-core ^0.10.6 → ^0.10.9; plugin-manifest packaging checks enabled; biome 2.5, @types/node 26, vitest 4.1.9 refresh

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-11

Maintenance: @cyanheads/mcp-ts-core ^0.9.19 → ^0.10.6; explicit name/title identity pair; bundle-content guards + agent-doc strip; Dockerfile healthcheck

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-02

Public hosted endpoint at cpsc-recalls.caseyjhand.com/mcp

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-01 · 🛡️ Security

Initial public release — cpsc_search_recalls, cpsc_get_recall, cpsc_get_recent over the CPSC saferproducts.gov API

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-05-31

Initial release — CPSC recall search, details, and product lookup via MCP
