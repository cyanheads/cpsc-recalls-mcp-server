# CPSC Recalls MCP Server — Design

This records the design as reasoned before the build, kept for its rationale. Where a decision has since been revisited, the entry carries a **Superseded** note rather than being rewritten. The tool schemas in `src/mcp-server/tools/definitions/` are the authority on as-built behavior.

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `cpsc_search_recalls` | Search formal CPSC recalls (merging supplemental listing recalls, applying listing `No Remedy Available` overrides, and reporting `warnings_found` + `warnings_listing_date`) or stop-use product safety warnings with 6-field `query`, normalized text/hyphen, 4-field hazard, country, date, remedy, and UPC filters, plus optional descriptions and pre-paging counts. | `notice_type`, `query`, `product_name`, `title_search`, `description_search`, `manufacturer`, `retailer`, `importer`, `distributor`, `hazard_search`, `remedy`, `remedy_option`, `injury_search`, `manufacturer_country`, `upc`, `include`, issue and last-published date bounds, `limit`, `offset` | `readOnlyHint`, `idempotentHint` |
| `cpsc_get_recall` | Full detail for one recall (primary feed, supplemental listing fallback, 1-to-1 alternate listing number resolution, and bounded listing `No Remedy Available` override check) or numbered stop-use warning by number — hazards, remedy/consumer action, all product variants, incident reports, images, and the CPSC notice URL. | `recall_number`, `notice_type` | `readOnlyHint`, `idempotentHint` |
| `cpsc_get_recent` | Most recent CPSC recalls (with listing `No Remedy Available` overrides, `warnings_found`, and `warnings_listing_date`) or stop-use warnings, ordered newest-first over a UTC date window (defaults to last 30 days). | `days`, `notice_type`, `limit`, `offset` | `readOnlyHint` |
| `cpsc_search_violations` | Search and browse CPSC Notices of Violation (2009–present) from cpsc.gov's public `.xlsx` workbook, ordered newest-first with staff-request non-completion caveats and `source_updated` / `data_through` metadata. | `firm`, `product`, `model`, `citation`, `requested_action`, `month_start`, `month_end`, `limit`, `offset` | `readOnlyHint`, `idempotentHint` |
| `cpsc_search_penalties` | Search and browse deduplicated CPSC civil and criminal enforcement penalties (FY 1977–present), ordered newest-first. | `company`, `product`, `penalty_type`, `date_start`, `date_end`, `limit`, `offset` | `readOnlyHint`, `idempotentHint` |
| `cpsc_search_reports` | Search unverified public consumer incident reports on SaferProducts.gov with dash/slash query normalization, publication-date and severity filtering, optional unverified `upc`, pre-paging counts, and mandatory 16 CFR 1102.42 disclaimer. | `query`, `date_start`, `date_end`, `severity`, `limit`, `offset` | `readOnlyHint` |

### Resources

None defined. All data is reachable via the tool surface. The search/get pattern doesn't benefit from injectable resource URIs — a tool-only agent can accomplish everything this server is for.

**Superseded in part:** the one resource is the published skill below, served as `skill://cpsc-recalls-guide/SKILL.md`.

### Skills

One published skill, `cpsc-recalls-guide` (`skills/cpsc-recalls-guide/SKILL.md`), served over MCP through `createApp({ skills: 'skills' })`. It exists because search-formulation gates and identifier quirks (one empty search is not "not recalled", substring matching, printed and lettered recall numbers, model evidence, UPC matching, issue date versus last-published date) are too long and too cross-tool for tool descriptions, and an agent that skips them draws wrong conclusions from empty or partial results.

### Prompts

None. The domain is narrow enough that tool descriptions and output formatting carry the context an agent needs.

---

## Overview

Keyless REST access to the CPSC (Consumer Product Safety Commission) recall database at `saferproducts.gov`. Covers consumer product recalls — toys, electronics, furniture, appliances, children's products, tools, clothing — everything under CPSC jurisdiction. Complements `openfda-mcp-server` (food/drugs/devices) and `nhtsa-vehicle-safety-mcp-server` (vehicles/tires); together the three servers answer "is this recalled?" across the full consumer landscape.

**Jurisdiction boundary:** food, drugs, and cosmetics belong to FDA, on-road vehicles and their tires to NHTSA, boats to USCG, pesticides to EPA, and firearms to ATF. CPSC still holds recalls right next to those lines: child-resistant packaging for drugs and supplements (`23154`, `23227`), ATVs and snowmobiles (`23790`, `24722`), bicycle tires (`23276`), and gun safes and locks (`26607`, `25458`). The server surfaces this boundary in output, naming those products as CPSC's, so agents route the rest elsewhere without routing these away.

**Audience:** Consumers ("is this crib brand safe?"), parents ("any recent baby product recalls?"), journalists, safety researchers, retail buyers, and agents composing a broader product-safety workflow.

---

## Requirements

- No API key required
- Single search endpoint: `GET https://www.saferproducts.gov/RestWebServices/Recall?format=json`
- All filters are optional substring matches against their respective fields; filters combine with implicit AND
- No pagination — the API returns all matching records in a single response (verified: 9,828 total records returned with no filters; filtered queries return the full matching set)
- No `limit` or `offset` params on the upstream API — limiting happens client-side after fetch
- Response is a JSON array; empty array `[]` means no matches (not an error)
- The API returns `405 Method Not Allowed` on HEAD requests; GET only
- Ordering of unfiltered response is newest-first by `RecallDate`
- **`RecallDescription` filter searches the `Description` field only** — it does NOT search `Title`, `Hazards[].Name`, or any other field. Verified: searching a term that appears only in Title returns 0 results; searching the same term in Description returns correct results.
- **`RecallNumber` format:** five digits (`"25043"`, `"99162"`, `"83028"`), with a letter suffix `a`–`d` on some 1998–2001 records (`"99003a"`, `"01160c"`). Of 10,058 records (2026-10-29), 111 follow `\d{5}[a-d]`, all from 1998–2001; the other 614 records from those years and all 1,423 from 1973–1997 are plain `\d{5}`, like every record since. The 111 form 50 families that share a five-digit base: each member is a separate recall, usually issued the same day (three families span two dates), and no base number is itself a record. The API's `RecallNumber` filter is a case-insensitive substring match returned in no stable order, so the bare base of a family returns every lettered member.
- `Products` array can have **multiple entries per recall** (817 of 9,828 records in full dataset have 2+ products). `ProductUPCs` is at the recall level (not per-product) — when a multi-product recall has UPCs, those UPCs are ambiguous as to which product they belong to.
- Field sparsity is high: `SoldAtLabel` (always null), `HazardType`/`HazardTypeID` (always empty), `CompanyID` on manufacturer/retailer objects (always empty), `Products[].Model` (almost always empty — rare exceptions exist but weren't found in probing 2020–2025 data), `Products[].Description` (always empty in full dataset), `ProductUPCs` (present on ~4% of records — 13/324 in 2023, 1/25 in Jan 2025 sample)

---

## API Response Shape (verified)

Top-level fields on every recall record:

```
RecallID          integer     internal DB id
RecallNumber      string      5 digits, e.g. "25043"; a letter a–d follows on some 1998–2001 records, e.g. "99003a"
RecallDate        string      ISO 8601, e.g. "2024-11-14T00:00:00"
LastPublishDate   string      ISO 8601
Title             string      recall title (always present)
Description       string|null full text description (may be null or blank)
URL               string      canonical CPSC recall page URL (always present)
ConsumerContact   string|null contact instructions (occasionally null)
SoldAtLabel       null        always null in practice — omit from output schema
Products          array       see below
Inconjunctions    array       [ { URL: string } ] — links to coordinated foreign-agency recalls; populated ~30% of records (verified: 95/305 in 2024, 185/616 in 2022–2023)
Images            array       [ { URL: string, Caption: string } ] — always present (may be empty [])
Injuries          array       [ { Name: string } ] — free-text incident narrative, including reports, denials, or missing text
Manufacturers     array       [ { Name: string, CompanyID: "" } ] — often empty (retailer/importer may be the primary org)
Retailers         array       [ { Name: string, CompanyID: "" } ] — narrative text incl. date + price
Importers         array       [ { Name: string, CompanyID: "" } ]
Distributors      array       [ { Name: string, CompanyID: "" } ]
ManufacturerCountries array   [ { Country: string } ]
ProductUPCs       array       [ { UPC: string } ] — sparse (~4% of records)
Hazards           array       [ { Name: string, HazardType: "", HazardTypeID: "" } ] — Name is the narrative; HazardType/ID always empty
Remedies          array       [ { Name: string } ] — free-text remedy instructions
RemedyOptions     array       [ { Option: string } ] — source values may include multiple options, prose, or no entries
```

`Products` array item:
```
Name              string      product name, sometimes blank
Description       string      always empty in full dataset — do not expose
Model             string      almost always empty (even for Samsung Note7 — model info is in Description text instead)
Type              string      product classification when supplied
CategoryID        string      category identifier, e.g. "2122", or empty
NumberOfUnits     string      narrative, e.g. "About 2,500"
```

**Classification.** Search and detail keep `type` and `category_id` on each product. Either string may be absent. Recall `95129` identifies footwear by category even though both name and quantity are empty. The recent feed returns names only.

**Notice links.** All tools retain the exact `cpsc_url` as evidence. A malformed URL gets a `data_quality_notes` entry. Only a scheme-prefix repair that yields an HTTPS URL on `www.cpsc.gov` or `cpsc.gov` earns a separate `cpsc_url_corrected` link. The server labels the correction because a syntactically valid address does not verify a notice.

**Multi-product recalls:** 817 of 9,828 records in the full dataset have 2+ entries in `Products`. The output schema must support `products` as an array (not a single object). When a multi-product recall also has `ProductUPCs`, those UPCs are at the recall level and cannot be attributed to individual products — callers should treat them as applying to the entire recall.

**Model evidence:** `Products[].Model` is usually empty. Descriptions often carry model numbers, and titles, product names, image captions, and the official CPSC notice can also identify the model.

---

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `CpscRecallService` | `saferproducts.gov` Recall REST API | `cpsc_search_recalls`, `cpsc_get_recall`, `cpsc_get_recent`, `CpscListingService` |
| `CpscListingService` | `cpsc.gov` conditional CSV listings (`recalls_recall_listing.csv`, `product_safety_warning_listing.csv`) | `cpsc_search_recalls`, `cpsc_get_recall`, `cpsc_get_recent` |
| `CpscPenaltyService` | `saferproducts.gov` Penalty REST API | `cpsc_search_penalties` |
| `CpscReportsService` | `saferproducts.gov` 3-step ASP.NET Core session CSV export | `cpsc_search_reports` |
| `CpscViolationsService` | `cpsc.gov` Notices of Violation `.xlsx` workbook via conditional two-stage HTTP 304 fetch and zero-dependency `node:zlib` OOXML parser | `cpsc_search_violations` |

Single service, single endpoint. Init fetches nothing — the API is stateless per-request. No auth config.

**Superseded:** five keyless services are initialized in `setup()`. `CpscRecallService` stays stateless per-request; `CpscListingService` manages bounded conditional CSV snapshots with service-owned single-flight refresh controllers torn down in `teardown()`; `CpscPenaltyService` caches the deduplicated penalty list for 15 minutes; `CpscReportsService` caches normalized SaferProducts.gov CSV exports per query for 10 minutes; and `CpscViolationsService` lazily loads and revalidates the cpsc.gov violations `.xlsx` workbook (24-hour freshness, 48 MiB `BoundedCache`) with its service-owned single-flight refresh controller also torn down in `teardown()`.

---

## Config

| Env Var | Required | Description |
|:--------|:---------|:------------|
| `CPSC_CLAMP_LIMITS` | No | Defaults to `true`. Set to `false` to advertise and enforce the per-tool maximum in the list input schemas. |
| `CPSC_NORMALIZE_RECALL_NUMBERS` | No | Defaults to `true`. Set to `false` to require the canonical recall number grammar at input. |

The API is keyless. `src/index.ts` parses both settings at startup and uses them to select the advertised schemas.

---

## Implementation Order

1. `CpscRecallService` — fetch + parse + normalize
2. `cpsc_search_recalls` — primary search tool
3. `cpsc_get_recall` — single recall by number
4. `cpsc_get_recent` — recent feed (thin wrapper over search)

Each is independently testable against the live API or a mock response fixture.

---

## Tool Specifications

### `cpsc_search_recalls`

**Purpose:** Search consumer product recalls by product, brand, retailer, hazard, or date range. The go-to tool for "has this product been recalled?" or "what recalls involve this brand?"

**Upstream endpoint:** `GET https://www.saferproducts.gov/RestWebServices/Recall?format=json&{filters}`

**Upstream params used:**
- `ProductName` → `product_name`
- `Manufacturer` → `manufacturer`
- `Retailer` → `retailer`
- `Importer` → `importer`
- `RecallDescription` → `description_search` (broader text search — searches the recall Description field)
- `RecallDateStart` / `RecallDateEnd` → `date_start` / `date_end`
- `Injury` → `injury_search` (one safe word narrows the fetch)
- `RemedyOption` → canonical `remedy_option`

**Note:** Upstream `Hazard` returned zero results in live probes for common terms. `hazard_search` checks hazard descriptions, product names, remedy instructions, and recall titles locally. UPC matching also runs locally.

**Original input sketch:**
```ts
z.object({
  product_name: z.string().optional()
    .describe('Product name to search for, e.g. "crib", "space heater", "bicycle". Substring match — partial names work.'),
  manufacturer: z.string().optional()
    .describe('Manufacturer name, e.g. "Samsung", "LEGO". Substring match against the Manufacturers array. Note: many recalls list the importer or retailer as the primary org rather than the manufacturer — try `importer` or `retailer` if this returns no results.'),
  retailer: z.string().optional()
    .describe('Retailer name, e.g. "Walmart", "Target", "Amazon". Substring match against the retailer narrative (which includes store name, dates sold, and price).'),
  importer: z.string().optional()
    .describe('Importer company name. Use when searching for recalls by the company that brought the product into the US.'),
  description_search: z.string().optional()
    .describe('Keyword search within the recall Description field only (does not search Title or Hazards text). Use for hazard types like "fire", "choking", "burn", or to find product details not captured in product_name. Note: hazard keywords often appear in the Description field — this is the correct filter for hazard-type searching since the Hazard filter param is non-functional.'),
  date_start: z.string().optional()
    .describe('Include only recalls on or after this date. ISO 8601 format: "YYYY-MM-DD".'),
  date_end: z.string().optional()
    .describe('Include only recalls on or before this date. ISO 8601 format: "YYYY-MM-DD".'),
  limit: z.number().int().min(1).max(200).default(20)
    .describe('Maximum number of results to return (applied client-side — the API returns all matches). Defaults to 20.'),
})
```

**As built:** `limit` defaults to 20, caps at 500, and pages by `offset` (see *Design Decisions*). `query` matches across 6 fields (title, product names, and manufacturer, importer, retailer, and distributor names — excluding descriptions) and is recommended first before narrowing with `title_search` or a specific role filter. Every text filter matches each of its words as a case-insensitive substring, with no stemming, and hyphenated words with at least one letter also match spaced and joined forms at word boundaries while numeric codes stay literal. `remedy_option`, `upc`, `injury_search`, `hazard_search`, `manufacturer_country`, and `updated_start`/`updated_end` (with `updated_end` sending `T23:59:59.997` for full-day inclusion) combine with the other criteria using AND before totals and pagination. Listing-derived `No Remedy Available` overrides apply before `remedy_option` filtering and pre-paging `counts`. Recall searches also return `warnings_listing_date` alongside `warnings_found` and disclose warning listing lag whenever the effective search range extends past the warning listing's `Last-Modified` date. Each active filter counts as a search criterion and is included in `effectiveQuery` when applied.

**Original output sketch:**
```ts
z.object({
  recalls: z.array(z.object({
    recall_number: z.string()
      .describe('Recall identifier (5-digit numeric for 2002+ records, e.g. "25043"; 6-char with letter suffix for 1998–2001 records, e.g. "99003a"). Pass to cpsc_get_recall for full detail.'),
    recall_date: z.string()
      .describe('Date the recall was issued, ISO 8601.'),
    title: z.string()
      .describe('Official recall title.'),
    hazards: z.array(z.string())
      .describe('Hazard descriptions — what is dangerous about this product.'),
    remedy_options: z.array(z.string())
      .describe('Remedy types: Refund, Repair, Replace, Dispose, Label, New Instructions. Multiple may apply.'),
    remedy_summary: z.string()
      .describe('Full remedy instructions — what the consumer should do and how to claim.'),
    products: z.array(z.object({
      name: z.string().describe('Product name.'),
      units_recalled: z.string().describe('Estimated number of units recalled, e.g. "About 2,500".'),
      upcs: z.array(z.string()).describe('UPC codes associated with this recall (sparse — ~4% of records). Note: UPCs are stored at the recall level in the API, not per-product; when a recall covers multiple products, all UPCs apply to the recall as a whole.'),
    })).describe('Products covered by this recall.'),
    manufacturers: z.array(z.string())
      .describe('Manufacturer names. Often empty — importer or retailer may be listed instead.'),
    importers: z.array(z.string())
      .describe('Importer company names.'),
    retailers: z.array(z.string())
      .describe('Retailer names and sale details (narrative text including stores, dates, price range).'),
    cpsc_url: z.string()
      .describe('Official CPSC recall page URL for human verification.'),
    images: z.array(z.object({
      url: z.string().describe('Image URL.'),
      caption: z.string().describe('Image caption.'),
    })).describe('Product images from the recall notice.'),
    jurisdiction_note: z.string().optional()
      .describe('Present only when CPSC jurisdiction is ambiguous: states what this recall does NOT cover.'),
  })).describe('Matching recalls, ordered newest-first.'),
  total_found: z.number().describe('Total matching records before limit was applied.'),
  truncated: z.boolean().describe('True when total_found exceeds the limit.'),
  cpsc_jurisdiction: z.string()
    .describe('CPSC covers consumer products — toys, electronics, furniture, appliances, tools, clothing. Does NOT cover: food/drugs (FDA), motor vehicles/tires (NHTSA), boats (USCG), pesticides (EPA), firearms (ATF). For those categories, use the appropriate server.'),
})
```

**As built:** Each search row also carries `last_updated`, `distributors`, and `injuries`, all from the same upstream response. `injuries` is joined source narrative, including any reports or denials. `recall_number` uses the canonical identifier. `cpsc_jurisdiction` describes the CPSC and other agencies' coverage.

**Error contract:**
```ts
errors: [
  {
    reason: 'no_results',
    code: JsonRpcErrorCode.NotFound,
    when: 'No recalls matched the search filters',
    recovery: 'Broaden the search — try a shorter product name, fewer filters, or remove the date range. Check CPSC jurisdiction: food, vehicle, and drug recalls are not in this database.',
  },
  {
    reason: 'upstream_error',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'The saferproducts.gov API returned an error or timed out',
    recovery: 'The CPSC API is occasionally unavailable. Retry in a few seconds.',
    retryable: true,
  },
]
```

**Superseded:** zero matches is no longer an error. `no_results` is gone; an empty result is a success with `total_found: 0`, an `effectiveQuery` echo, and a notice that says which criterion to relax, because a zero-match search is a valid empty collection and the error envelope hid `total_found` from `structuredContent` readers. The contract as built: `unsupported_warning_filter` (passing `updated_start`, `updated_end`, or `remedy_option` with `notice_type: "warning"`), `missing_criteria` (no text filter or date bound — browsing belongs to `cpsc_get_recent`), `invalid_date_range`, `upstream_error` (retryable), and `upstream_rejected` (CPSC rejects the same request every time).

**Annotations:** `readOnlyHint: true`, `idempotentHint: true`

**Rendering sketch:**
Lead with hazard + remedy for each recall. Structure:
```
## [RecallNumber] — Title (RecallDate)
**Hazard:** {hazards joined}
**Remedy:** {remedy_options} — {remedy_summary}
**Products:** {product names and units}
**UPCs:** {recall-level upcs if present (sparse — ~4% of records)}
**Sold by:** {retailers}
**Manufacturer/Importer:** {manufacturer or importer}
**Images:** {count} — [View recall]({cpsc_url})
---
```
End with: `Showing N of M recalls. | CPSC covers: {jurisdiction note}`

**Superseded:** the footer's last line reads `CPSC jurisdiction: {cpsc_jurisdiction}`, the same label the other two tools render, and all three tools carry one jurisdiction string (the search copy adds a sentence telling the caller to search here before routing a product near another agency's line away). Each record block also carries `**Last updated:** {last_updated}` after `CPSC source fields:`, and `**Distributor:** {distributors joined with '; '}` after the manufacturer/importer line when the recall has distributors.

---

### `cpsc_get_recall`

**Purpose:** Full detail for a single recall by recall number. Use after `cpsc_search_recalls` to get complete information: full description, every product variant, all images, incident narrative, and the exact remedy claim process.

**Upstream endpoint:** `GET https://www.saferproducts.gov/RestWebServices/Recall?format=json&RecallNumber={recall_number}`

**Original input sketch:**
```ts
z.object({
  recall_number: z.string()
    .regex(/^\d{5}([a-d])?$/)
    .describe('CPSC recall number. Modern records (2002–present) are 5-digit numeric, e.g. "25043". Historical records from 1998–2001 may have a letter suffix, e.g. "99003a". Obtain from cpsc_search_recalls results.'),
})
```

**Original output sketch:**
```ts
z.object({
  recall_number: z.string().describe('Recall identifier.'),
  recall_date: z.string().describe('Date issued, ISO 8601.'),
  last_updated: z.string().describe('Date last published, ISO 8601.'),
  title: z.string().describe('Official recall title.'),
  description: z.string().describe('Full recall description including product identification details.'),
  cpsc_url: z.string().describe('Official CPSC recall page — authoritative source for consumers.'),
  consumer_contact: z.string().nullable().describe('Contact information for claiming the remedy.'),

  hazards: z.array(z.object({
    description: z.string().describe('What is dangerous about this product.'),
  })).describe('Hazards — read this first.'),

  remedy_options: z.array(z.string())
    .describe('Remedy types available: Refund, Repair, Replace, Dispose, Label, New Instructions.'),
  remedy_instructions: z.string()
    .describe('Full remedy instructions — exactly what a consumer should do and how to claim.'),

  products: z.array(z.object({
    name: z.string().describe('Product name.'),
    units_recalled: z.string().describe('Estimated number of units recalled, e.g. "About 2,500".'),
  })).describe('Products covered. A recall may include multiple products. Note: model numbers are often in the description text, not a structured field.'),

  upcs: z.array(z.string()).describe('UPC codes for this recall (sparse — ~4% of records have UPCs). UPCs are stored at the recall level in the API, not per-product; when the recall covers multiple products, UPC-to-product attribution is ambiguous.'),

  injuries: z.string().describe('Injury and incident report narrative, e.g. "None reported" or incident count.'),

  manufacturers: z.array(z.string()).describe('Manufacturer names (often empty — see importers).'),
  importers: z.array(z.string()).describe('Importer company names.'),
  retailers: z.array(z.string()).describe('Retailer names with sale date ranges and price.'),
  distributors: z.array(z.string()).describe('Distributor company names.'),
  manufacturer_countries: z.array(z.string()).describe('Countries of manufacture.'),

  images: z.array(z.object({
    url: z.string().describe('Image URL.'),
    caption: z.string().describe('Caption describing what the image shows.'),
  })).describe('Product and identification images from the recall notice.'),

  coordinated_recalls: z.array(z.string())
    .describe('URLs of coordinated recalls by other agencies (e.g., Canada Health).'),

  cpsc_jurisdiction: z.string()
    .describe('CPSC covers consumer products — toys, electronics, furniture, appliances, tools, clothing. Does NOT cover: food/drugs (FDA), motor vehicles/tires (NHTSA), boats (USCG), pesticides (EPA), firearms (ATF).'),
})
```

**Error contract:**
```ts
errors: [
  {
    reason: 'not_found',
    code: JsonRpcErrorCode.NotFound,
    when: 'No recall exists with the given recall number',
    recovery: 'Verify the recall number (e.g. "25043" for modern records, "99003a" for 1998–2001 historical records). Use cpsc_search_recalls to find the correct number.',
  },
  {
    reason: 'upstream_error',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'The saferproducts.gov API returned an error or timed out',
    recovery: 'The CPSC API is occasionally unavailable. Retry in a few seconds.',
    retryable: true,
  },
]
```

**As built:** The default input accepts five digits with an optional hyphen after the first two, an optional case-insensitive `a`–`d` suffix, and surrounding whitespace. `25-036` becomes `25036` for one exact lookup, and output uses the upstream canonical recall number. `CPSC_NORMALIZE_RECALL_NUMBERS=false` restores the canonical input schema. A bare family base fails `not_found` with a hint naming the separate lettered recalls. On primary recall misses, `CpscListingService.lookupListingRecall()` checks the supplemental recall listing: truly missing recalls return from the listing, 1-to-1 alternate listing numbers (such as `25-016` → `25010`) resolve to the canonical primary recall with a provenance note in `data_quality_notes`, and 1-to-many joint announcements (such as `22-048` → `22045`, `22046`, `22047`) fail `not_found` naming each separate recall. Primary recalls also run a bounded CSV-only check (`coldDiffWaitMs`) for listing `No Remedy Available` overrides, updating `remedy_options` and `data_quality_notes` while preserving primary remedy text, `consumer_contact`, and `last_updated`. Warning lookups (`notice_type: "warning"`) return `listing_date` and append a listing-lag hint on `not_found` whenever today is past `listing_date`. Null and blank descriptions retain their source values and carry a data-quality note pointing to product names, image captions, and the official CPSC recall page for model evidence.

**Annotations:** `readOnlyHint: true`, `idempotentHint: true`

**Rendering sketch:**
```
# [RecallNumber] — Title

**⚠️ Hazard:** {hazard descriptions}
**✅ Remedy:** {remedy_options} — {remedy_instructions}
**Contact:** {consumer_contact}

## Products Affected
{for each product: name, units}
{if description has text: Model numbers often appear in the description below.}
{if upcs present: **UPCs (recall-level):** {upcs joined} — applies to this recall as a whole}

## Description
{full description}

## Incidents / Injuries
{injuries narrative}

## Sold By
{retailers}

## Manufactured By / Imported By
{manufacturers / importers}
Country of origin: {manufacturer_countries}

## Images ({count})
{for each: caption — URL}

[View official CPSC recall page]({cpsc_url})
CPSC jurisdiction: {cpsc_jurisdiction}
```

**As built (image captions):** Each image renders inline via `markdownImage(img.caption, img.url)` followed by a source-text blockquote for its caption, omitting the blockquote when the caption is blank or identical to the immediately preceding image's caption (every `images[]` entry stays intact in `structuredContent`).

---

### `cpsc_get_recent`

**Purpose:** Fetch the most recent CPSC recalls, ordered newest-first. Use for "what's been recalled lately?" or a product safety feed. Optionally scope to a date window.

**Upstream endpoint:** `GET https://www.saferproducts.gov/RestWebServices/Recall?format=json&RecallDateStart={start}&RecallDateEnd={end}`

CPSC includes both date bounds. Count today as one UTC calendar date and subtract `days - 1` in UTC to find the first date. This keeps the default window at 30 dates across daylight-saving transitions.

**Original input sketch:**
```ts
z.object({
  days: z.number().int().min(1).max(365).default(30)
    .describe('Count this many UTC calendar days including today. Defaults to 30. Use 7 for a weekly digest, 90 for a quarterly review.'),
  limit: z.number().int().min(1).max(100).default(20)
    .describe('Maximum number of recalls to return. Defaults to 20.'),
})
```

**As built:** `limit` defaults to 20, caps at 1,000, and pages by `offset` (see *Design Decisions*). Recall mode merges supplemental missing recalls, applies listing `No Remedy Available` overrides, and returns `warnings_found` alongside `warnings_listing_date`, emitting a lag notice whenever today is past the warning listing's `Last-Modified` date (and warning mode emits the same lag disclosures against `listing_date`). `cpsc_jurisdiction` names the products CPSC recalls next to other agencies' lines.

**Original output sketch:**
```ts
z.object({
  recalls: z.array(z.object({
    recall_number: z.string().describe('Recall identifier. Pass to cpsc_get_recall for full detail.'),
    recall_date: z.string().describe('Date issued, ISO 8601.'),
    title: z.string().describe('Recall title.'),
    hazards: z.array(z.string()).describe('What is dangerous.'),
    remedy_options: z.array(z.string()).describe('Remedy types.'),
    products: z.array(z.string()).describe('Product names recalled.'),
    cpsc_url: z.string().describe('Official CPSC recall page URL.'),
  })).describe('Recent recalls, newest-first.'),
  period: z.object({
    start: z.string().describe('Start date of the query window, ISO 8601.'),
    end: z.string().describe('End date (today), ISO 8601.'),
    days: z.number().describe('Window length in days.'),
  }).describe('Date range queried.'),
  total_found: z.number().describe('Total recalls in this period before limit was applied.'),
  truncated: z.boolean().describe('True when total_found exceeds the limit.'),
  cpsc_jurisdiction: z.string()
    .describe('CPSC covers consumer products — toys, electronics, furniture, appliances, tools, clothing. Does NOT cover: food/drugs (FDA), motor vehicles/tires (NHTSA), boats (USCG), pesticides (EPA), firearms (ATF).'),
})
```

**Error contract:**
```ts
errors: [
  {
    reason: 'upstream_error',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'The saferproducts.gov API returned an error or timed out',
    recovery: 'The CPSC API is occasionally unavailable. Retry in a few seconds.',
    retryable: true,
  },
]
```

**Annotations:** `readOnlyHint: true`

**Rendering sketch:**
```
# Recent CPSC Recalls — {start} to {end}

Found {total_found} recalls{truncation note}.

---
{for each recall:}
**{recall_date}** — [{recall_number}] {title}
Hazard: {hazards}  |  Remedy: {remedy_options}
Products: {product names}
[CPSC page]({cpsc_url})
---

CPSC jurisdiction: {cpsc_jurisdiction}
```

---

### `cpsc_search_violations`

**Purpose:** Search and browse CPSC staff Notices of Violation (NOVs, 2009–present) from `https://www.cpsc.gov/Recalls/violations` and its linked `.xlsx` workbook. An NOV records a CPSC staff violation determination and requested corrective action — not a completed recall, seizure, or civil or criminal penalty.

**Inputs:** Optional `firm`, `product`, `model`, `citation` (all max 500 chars; normalized every-word matching, with `citation` folding `C.F.R.`/`U.S.C.` and ignoring `§`), `requested_action` (15 canonical enum values; `"recall"` acts as an umbrella matching `"recall"`, `"consumer_level_recall"`, and `"distribution_level_recall"`), `month_start`/`month_end` (inclusive `YYYY-MM` bounds matching both `YYYY-MM` and `YYYY-MM-DD` rows), `limit` (default 20, cap 500 under `CPSC_CLAMP_LIMITS`), and `offset` (default 0). Calling with no filters browses the newest rows (`effectiveQuery: "all violations"`).

**Outputs:** `violations[]` (`nov_date`, `violation`, `citation`, `requested_action`, `data_quality_notes`, and optional `product`, `model`, `requested_action_normalized`, `firm`, `country` — never deduplicated because CPSC omits internal sample IDs; `FIRM ADDRESS` and `FIRM CITY` excluded), `total_found`, optional `source_updated` (posted date on the cpsc.gov page), `data_through` (newest violation month in the workbook), `source_url`, `truncated`, `offset`, `has_more`, `cpsc_jurisdiction`, and `source_note`.

**Error contract:** `invalid_date_range` (`month_start > month_end`), `upstream_blocked` (HTTP 403, not retryable), `upstream_error` (retryable for transient failures; non-retryable override for deterministic 4xx, disallowed link/redirect, or workbook layout/zip-bomb errors).

**Annotations:** `readOnlyHint: true`, `idempotentHint: true`

---

## Service Layer Plan

### `CpscRecallService`

**File:** `src/services/cpsc-recall/cpsc-recall-service.ts`

**Pattern:** Init/accessor (no persistent state — the API is stateless). Init just stores the base URL.

```ts
const BASE_URL = 'https://www.saferproducts.gov/RestWebServices/Recall';

// Service methods:
search(params: CpscSearchParams): Promise<RawRecall[]>
getByNumber(recallNumber: string): Promise<RawRecall | null>
getRecent(dateStart: string, dateEnd: string): Promise<RawRecall[]>
```

Each method:
1. Builds query string from params
2. Calls `fetchWithTimeout(url, { signal })` from `@cyanheads/mcp-ts-core/utils`
3. Wraps in `withRetry` — base delay 500ms (API is well-behaved, not heavily rate-limited)
4. Parses JSON array
5. Returns raw array (normalization happens in tool handlers)

**Superseded:** the service now converts the HTML residue in CPSC text to plain text before returning. Every text field, nested entries included, except URL values, has its character references decoded and its tags removed (`normalize-text.ts`), so all three tools and the search word check see the same text. The field shaping below still happens in the tool handlers. A transient provider-failure error row also gets one retry in the service (see *Design Decisions*).

**Superseded:** every method takes the request `Context` as its last argument. `getByNumber(recallNumber, ctx)` returns `Promise<RecallLookup>`: `{ recall }` for the row whose `RecallNumber` equals the request case-insensitively, or `{ recall: null, otherNumbers }` with the numbers of the other rows CPSC returned, sorted. `withRetry` (up to 3 retries, backoff from 500 ms) runs under one 50 s deadline per call that also bounds each attempt's 30 s timeout and the reordered provider-failure query (see *Design Decisions*).

**Normalization** (in tool handlers, not the service):
- `RecallDate` → strip time component, keep as ISO date string
- `Hazards[].Name` → extract to `string[]`, drop empty `HazardType`/`HazardTypeID`
- `Remedies[].Name` → join if multiple (observed: always exactly 1 entry in practice — never 0, never >1 across all probed data)
- `RemedyOptions[].Option` → extract nonempty source values to `string[]`, including unclassified text
- `Products[]` → preserve order and map `Name` and `NumberOfUnits` to `name` and `units_recalled`. Include `Type` as `type` and `CategoryID` as `category_id` independently when populated.
- `Manufacturers[].Name`, `Retailers[].Name`, etc. → extract name strings, drop empty CompanyID
- `ManufacturerCountries[].Country` → extract to `string[]`
- `ProductUPCs[].UPC` → extract to `string[]` at the **recall level** (not per-product — the API stores UPCs as a top-level array, unattributed to individual products)
- `Injuries[].Name` → join the source entries in search rows and detail. Missing narrative stays an empty string.
- `Inconjunctions[].URL` → extract to `string[]`
- `SoldAtLabel`, `HazardType`, `HazardTypeID`, `CompanyID`, `RecallID`, `Products[].Description` → omit from output

---

## Domain Mapping

| Noun | API Filter | Notes |
|:-----|:-----------|:------|
| Recall | `RecallNumber` | Lookup by recall number — five digits, with a letter `a`–`d` on some 1998–2001 records (`\d{5}[a-d]?`). CPSC matches the filter as a case-insensitive substring, so the service keeps only the row whose number equals the request |
| Product | `ProductName` | Substring match in product name |
| Brand/Org | `Manufacturer`, `Retailer`, `Importer` | Substring matches against separate arrays; try all three if a brand appears in multiple roles |
| Hazard | `RecallDescription` | `Hazard` param is documented but verified to return 0 results — use description search with hazard keywords instead. **Superseded:** hazard matching is now the client-side `hazard_search` input over hazard names, product names, remedy text, and recall titles; `description_search` remains the narrow `RecallDescription` filter |
| Date | `RecallDateStart`, `RecallDateEnd` | ISO 8601 date strings |
| Remedy instructions | `Remedy` | `remedy` matches every word against free-text instructions. |
| Remedy category | `RemedyOption` | `remedy_option` trims and folds case to one of Refund, Repair, Replace, New Instructions, Dispose, Label, No Remedy Available, or Inspect. The upstream substring filter narrows candidates, then the server checks an exact category in `RemedyOptions[].Option`. Blank input is unset. For unclassified records, search the instructions with `remedy`. |
| Incident narrative | `Injury` | `injury_search` sends one safe word upstream and checks every word against `Injuries[].Name` locally. Read the narrative to distinguish a report from a denial. Missing narratives cannot match. |
| UPC | Client-side | `upc` accepts 6–14 ASCII digits with optional single ASCII spaces or hyphens between digits. It matches complete numeric candidates from structured UPCs and descriptions. Full-code comparisons ignore leading zero padding, while suffix comparisons preserve the caller's digits. A source candidate may exceed 14 digits. Scan adjacent barcodes as distinct candidates so a suffix cannot cross the boundary between two codes. Confirm description candidates in the full recall and fall back to brand and product search when coverage is sparse. |

---

## Known Limitations

1. **No pagination** — the API returns all matching records at once. For broad queries (e.g., `Retailer=Walmart` returns 476 records), the tool applies a client-side `limit`. Agents that need the full set should narrow by date range. **Superseded:** the upstream API still has no pagination, but `cpsc_search_recalls` and `cpsc_get_recent` take an `offset` and report `has_more`, so the full matching set is reachable by paging the client-side window instead of guessing a date boundary.

2. **`Products[].Model` is usually empty**. Use `description_search` or `title_search` to find model text and open the full recall for product names, image captions, and the official CPSC notice.

3. **`Hazard` filter doesn't work** — verified against the live API: `Hazard=fire` and `Hazard=Fire` both return 0 results despite being a documented parameter. Hazard-type filtering must use `RecallDescription` with hazard keywords. **Superseded:** the upstream param is still dead, but hazard filtering no longer routes through `RecallDescription` — `hazard_search` matches client-side against hazard names, product names, remedy text, and recall titles.

4. **Retailers/manufacturers as narrative strings** — retailer and manufacturer fields contain prose (e.g., "In-store at Target, Macy's, and Snappy and online at Target.com from February 2025 through February 2026 for about $130"). These are not structured, but they contain useful sale date and price context.

5. **~4% UPC coverage** — `ProductUPCs` is sparse. Most recalls won't have UPCs. Agents asking "is my specific product unit recalled?" should check UPCs when available, then fall through to brand+product name matching.

6. **CPSC jurisdiction boundary** — consumer product recalls, including products next to other agencies' lines: child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks. Every tool output includes the `cpsc_jurisdiction` field so agents route food, drug, on-road vehicle, boat, pesticide, and firearm questions elsewhere without routing those products away.

---

## Workflow Analysis

**`cpsc_search_recalls`** (1 upstream call):

| # | Call | Purpose |
|:--|:-----|:--------|
| 1 | `GET /Recall?format=json&{filters}` | Returns all matching records (array) |
| — | Client-side `slice(0, limit)` | Apply limit after fetch |

**`cpsc_get_recall`** (1 upstream call):

| # | Call | Purpose |
|:--|:-----|:--------|
| 1 | `GET /Recall?format=json&RecallNumber={n}` | Returns array; expect length 0 or 1 |

If array is empty → throw `not_found` error.

**Superseded:** the array is not always 0 or 1 long. The filter is a substring match, so the bare base of a lettered family (`01160`) returns every lettered member. The tool keeps only the row whose number equals the request; when none does, it throws `not_found`, with a hint naming the other numbers when there are any.

**`cpsc_get_recent`** (1 upstream call, same shape as search):

| # | Call | Purpose |
|:--|:-----|:--------|
| 1 | `GET /Recall?format=json&RecallDateStart={start}&RecallDateEnd={today}` | Date-windowed recall list |
| — | Client-side `slice(0, limit)` | Apply limit after fetch |

No tool makes more than one upstream call. The API design makes multi-call workflows unnecessary.

**Superseded:** a call that CPSC answers with its provider-failure error row makes one more upstream call, the same query with `format` moved last.

---

## Design Decisions

| Decision | Rationale |
|:---------|:----------|
| Three tools, not one | `search` + `get` + `recent` follow a clear two-hop workflow: discover → detail. `recent` is a distinct UX pattern (heartbeat feed, no search intent) that merits its own ergonomic entry point. Collapsing into one `search` tool with a `mode` enum would add complexity with no gain. **Superseded:** the surface now spans six tools: the three notice tools handle both formal recalls and stop-use warnings via `notice_type` (sharing identical filter/detail/recent ergonomics), while Notices of Violation (`cpsc_search_violations`), enforcement penalties (`cpsc_search_penalties`), and unverified public incident reports (`cpsc_search_reports`) are distinct data models with separate caveats, date granularities, and filters, so each is its own tool. |
| Hazard filter uses `description_search` not `Hazard` param | Live API probing confirmed the `Hazard` query param returns 0 results for all tested values ("fire", "Fire", "choking"). `RecallDescription` keyword search works and is documented as such. The dead param is not exposed. **Superseded:** the dead param stays unexposed, but `description_search` is no longer the hazard path — `hazard_search` filters client-side, which reaches hazard names and product names that `RecallDescription` cannot. |
| No `Hazard` param despite it being documented | Same as above — verified broken, misleading to expose, replaced with `description_search`. **Superseded:** replaced with `hazard_search`. |
| Output leads with hazard + remedy | Matches the idea.md design note. An agent parsing a recall summary needs the answer to "what's dangerous and what do I do?" first, not the catalog of model numbers. |
| Model number matching is explicit about its limitations | The idea.md notes to match by "model/UPC, not just product name" — but `Products[].Model` is almost always empty in practice. The tool descriptions and Known Limitations make this explicit so agents use `description_search` for model-level matching. |
| `cpsc_jurisdiction` in every output | Every response includes the jurisdiction boundary string. Agents answering product-safety questions need to know when to route to `openfda` or `nhtsa`. Embedding it in the response (not just the description) ensures it reaches both `structuredContent` and `content[]` surfaces. **Superseded (wording):** the note no longer says CPSC does not cover drugs, tires, vehicles, or firearms, since CPSC recalls child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks, and an agent reading the old note literally routed those away. It names those products as CPSC's and still names FDA, NHTSA, USCG, EPA, and ATF; the search copy's extra sentence tells the caller to search here before routing such a product to another agency. |
| UPCs at recall level, not per-product | The API's `ProductUPCs` array is at the recall level (not nested under `Products`). Verified with 9 multi-product recalls that also have UPCs — all UPCs appear without per-product attribution. UPCs are surfaced as a top-level recall field in output; agents are told attribution is ambiguous for multi-product recalls. |
| No `Importer` exposed as separate search input from `cpsc_search_recalls` | Added `importer` as an optional input alongside `manufacturer` and `retailer`. Importers are often the primary responsible party (especially for consumer goods from Asia) and are a separate filterable field on the API. Useful to expose since many recalls have empty `Manufacturers` but populated `Importers`. |
| No DataCanvas / MirrorService | 9,828 total records, ~300 per year — small enough that filtered queries fit comfortably in context. The API is fast enough (single GET) that a live query per request is fine. No need for a local mirror or analytical canvas. **Superseded (rationale only):** a 200-record page once measured 376 KB, and the heaviest record was over 7× the median. Live per-request queries still stand. List tools use count-based pagination. |
| Client-side count pagination | CPSC offers no `limit` or `offset`. The server filters and slices the returned set by `offset` and the effective `limit`. `total_found` counts every match. `truncated` equals `has_more`, which is true exactly when matching records remain past the page. |
| Every-word matching on text filters | CPSC matches each upstream parameter as one contiguous, case-insensitive substring, so `"Graco crib"` found nothing though two Graco crib recalls exist. Each text filter now requires every whitespace-separated word in its own field, in any order. The filter sends only its longest fragment free of apostrophes and brackets upstream, bounded by URL-encoded length (one word narrows the fetch; an apostrophe splits CPSC matches between `'` and `’`, and CPSC reads `[…]` as a character class that can exclude the record holding the brackets literally — `RecallDescription=[mm][dd][yy]` omits the one description containing that text), and every word — that one included — is checked locally, which makes CPSC's `%`, `_`, and `[…]` wildcards match literally. Straight and curly apostrophes fold together; no stemming or fuzzy matching. **Superseded (expanded):** `text-match.ts` now also folds NFD combining diacritics, non-NFD Latin letters (`ø`, `ł`, `đ`, `ı`), trademark/copyright marks (`®`, `™`, `©`), Unicode dashes/minus to `-`, balanced surrounding curly/straight quotes in a linear pass (even when closing after a digit, such as `"CR2032"` or `"2024"`, while preserving unpaired and nested digit inch marks like `10"` and `"10" saw"`), and standalone `&`↔`and` when accompanied by an alphanumeric token (preserving attached forms like `H&M` and rejecting standalone-`&`-only filters), expands ASCII letters in the upstream fragment to SQL Server `CI_AS` `[…]` character classes (e.g. `[iìíîïıİ]`, `[sšş]`) without splitting inside a class, and matches words carrying a qualifying internal dash (`[\p{L}\p{N}]-[\p{L}\p{N}]` with at least one letter, e.g. `bed-rail`, `air-conditioners`, `General-Electric`) literally or in spaced/joined form starting at a word boundary (linear-time KMP fallback, never crossing `\n` between fields) while keeping numeric codes (`10-20`) literal. `cpsc_search_recalls` also offers `query`, a 6-field local filter across title, product names, and all four company roles (excluding descriptions) recommended first when combining brand/store and product terms. |
| `RecallDateStart=1970-01-01` floor when nothing else is sent | A request with no filter parameter has been observed to receive a snapshot that lagged filtered requests by a day's recalls (10,023 vs 10,027 records on 2026-09-24; the gap did not reproduce later that day), so a local-only search, such as `hazard_search` or `upc` on its own, sends a date floor that precedes the oldest recall (1973-06-08) and takes the filtered path. The cost: the full 27.7 MB dataset still comes back, and the first request for the floor URL after the upstream cache expires is slow — 10.6 s cold, 0.26 s warm on 2026-09-24 — under the 30 s per-attempt timeout. |
| Response size budget | The earlier 64,000-byte limit bounded both response surfaces because record size varied by over 7×. **Superseded:** pages use caller-selected counts up to the tool's page cap. The same records reach both response surfaces. |
| Text filters capped at 500 characters | Without a cap, one oversized value became an oversized upstream URL and was echoed back in `effectiveQuery`, so a 70,000-character title search produced a 71 KB response with zero records. The longest CPSC recall title is 268 characters, so 500 refuses no realistic query; a longer value is rejected as invalid input (`-32602`) before any upstream request, and `tools/list` advertises `maxLength: 500`. The character cap alone does not bound the URL: CPSC answers a query string over 2,048 bytes with HTTP 404, and one 500-character value in a script that URL-encodes to nine bytes a character is 4,500 bytes. Eight upstream fragments are each capped at 200 URL-encoded bytes and the `Injury` fragment at 160 (`MAX_UPSTREAM_INJURY_WORD_BYTES`, lowered from 180 to leave room for `T23:59:59.997` appended to `LastPublishDateEnd` so `updated_end` includes publications after midnight without rounding to the next day on SQL Server's 3.33 ms datetime grid). This keeps all nine fragments, four dates (including `LastPublishDateEnd`'s timestamp suffix), the format parameter, and the longest `RemedyOption` within 2,043 bytes. The local every-word check still applies the full words. |
| CPSC text normalized to plain text in the service | Of 10,027 records (2026-09-24), 15 carry HTML residue: `&amp;` in three retailer entries, and `br`/`p`/`td`/`tr` tags in 11 descriptions and one image caption, two of them cut off at the end of the string. The service decodes character references and removes tags once, after the error-row check, so both surfaces and the search word check see the same text. This removes false word matches on markup (`valign`, `amp`) and misses none. The pass is normalization, not correction: an unknown reference (`C&T;`), a reference to a control character other than tab, line feed, or carriage return (invisible once decoded, and HTML reads 128–159 as Windows-1252 punctuation), a bare `&`, `<` before a digit (`<5mW`), and residue with no `<` all stay as they are, a removed tag leaves a space or line break rather than joining its neighbours, and caller input is never decoded. It is one linear scan per string, and a full-dataset fetch spends about 20 ms normalizing. |
| Markdown escaped where CPSC text enters `content[]` | Rendered as CommonMark, 43 records lost characters. Literal `*` in serial and model patterns became emphasis in 41 of them and dropped the asterisks. The tools backslash-escape CPSC text as they interpolate it. A bare web address GFM autolinks stays bare only when it holds nothing to escape and no escaped `<` follows it. Otherwise it renders as `markdownLink(span, href)` over GFM's own link span (href = the span, or `http://` before a `www.` span), and the characters GFM trims from an autolink's end by cmark-gfm's rule (`? ! . , : * _ ~ " '`, an unbalanced `)`, an `&name;` entity, `;`) are escaped after the link, as is a `!` right before it. CommonMark has no extended autolinks, so a bare address there lost `*` and `_` to emphasis and decoded `&amp;`, while a backslash inside a GFM autolink shows literally and ends the link; backslashes inside the address were rejected for that reason, and `<…>` autolinks because they need a scheme and cannot carry `www.`. An address GFM leaves as plain text (a `www.` address after punctuation such as `"`, or a host with `_` in its last two labels), or whose href is not `http(s)`, is escaped like the text around it. Across the corpus (2026-10-29), 9 address-bearing text fields change encoding, 929 bytes in all. A carriage return becomes a line feed first, since CommonMark ends a line at either and an unescaped marker after one would open a block outside the quote. After that, every text field of every record renders unaltered under CommonMark and GFM. `cpsc_url` goes through as a percent-encoded link destination, since seven CPSC recall URLs contain spaces, with any backslash or character reference in it backslash-escaped so the destination is not decoded into a different address. Image and coordinated-recall addresses render bare, encoded the same way: 1,282 image URLs across 420 records contain spaces, and nine end in `.` or `_`, which GFM leaves out of an autolink, so that final character is percent-encoded too. Each rendered link then resolves to its stored address. An image entry that is not a web address (26796 holds a sentence) is escaped as text instead. `structuredContent` stays unescaped. |
| One reordered retry on a CPSC provider failure | CPSC answers a transient data-source failure (`The underlying provider failed on Open.`) with an HTTP 200 error row, then serves that row from a server-side cache keyed on the exact query string. On 2026-09-24 the row held for 23085, 10208, and 09283 for over 24 minutes, while the same query with its parameters reordered, or a parameter name in a different case, returned the record at once. That error row gets one immediate retry with `format` moved last. A second failure surfaces as retryable `upstream_error` rather than a deterministic rejection that tells the caller to doubt a valid recall number. The fetch returns the failure as a value, so the retry loop never repeats a cached URL. Every other error row (`String was not recognized as a valid DateTime.`) stays non-retryable, with no retry. |
| `RecallNumber` regex `^\d{5}([a-d])?$` | Full-dataset analysis (10,058 records, 2026-10-29): every number matches. 111 records, all from 1998–2001, carry a letter suffix (`\d{5}[a-d]`); every other record is plain `\d{5}`, including 614 from 1998–2001 and all 1,423 from 1973–1997, so the suffix marks neither an era nor every record in one. The regex `^\d{5,7}$` in the original design was wrong — it allowed 6- and 7-digit purely numeric strings (which don't exist) but rejected valid historical alphanumeric strings like "99003a". **Superseded for default tool input:** the canonical form still identifies records, and the default input also accepts the printed hyphen, surrounding whitespace, and uppercase suffixes. When normalization changes the input, the tool logs and increments a counter before lookup. |
| `cpsc_get_recall` matches the recall number exactly | CPSC's `RecallNumber` filter is a case-insensitive substring match returned in no stable order, so the bare base of a lettered family (`01160`) returned whichever separate lettered recall came first. Every one of the 50 lettered families has two or more members and no base number is itself a record, so a base is never the caller's recall. The service keeps only the row whose number equals the request, compared case-insensitively; when none does, `not_found` carries a hint naming the other numbers CPSC returned (`01160a, 01160b, 01160c are separate recalls, not parts of one recall`) from the same response, with no extra request. The declared `not_found` contract is unchanged. |
| One 50 s deadline per tool call | Each attempt had its own 30 s timeout, and `withRetry` (up to 3 retries, 500/1,000/2,000 ms backoff ±25%) plus the reordered provider-failure query could hold a call for about 249 s, far past the MCP SDK's default 60 s client timeout, so the caller saw a transport timeout instead of this server's error. One 50 s budget, measured from the start of the fetch, now covers every attempt, every backoff, and the reordered query, which gets what remains; each attempt's timeout is the lesser of 30 s and that remainder, and its signal also bounds the body read. Expiry surfaces from all three tools as retryable `upstream_error`, 10 s inside the client default. Caller cancellation stays a cancellation, never an expiry or a result, and a query that returned a provider-failure row is still never requested again. |
| Oversized `limit` served at the page cap | The original 200/100 page ceilings and 10,000 input maximum were superseded. The current caps are 500 search and 1,000 recent. Default schemas advertise a positive integer, and a requested value above the cap is clamped, logged, and counted. The page includes a cap notice naming the next offset only if matches remain. `CPSC_CLAMP_LIMITS=false` advertises and enforces each cap at validation. **Superseded (extended):** the same clamping policy and switch now also cover `cpsc_search_violations` (cap 500), `cpsc_search_penalties` (cap 500), and `cpsc_search_reports` (cap 200). |
| `SoldAtLabel` / `HazardType` / `HazardTypeID` / `CompanyID` / `Products[].Description` omitted from output | Verified always null or empty across the full dataset. Including them adds noise without value. If the API populates them in the future, the normalization layer will need updating — noted in service comments. |
| UPCs are recall-level, not per-product — UPC-to-product attribution is ambiguous for multi-product recalls | `ProductUPCs` is a top-level array on the recall record, not nested under individual `Products[]` entries. Verified with 9 multi-product recalls that also have UPCs: all UPCs appear at the top level without per-product attribution. Output design reflects this — UPCs are shown at the recall level, not per-product. |
| Shared conditional CSV listing (`CpscListingService`) for missing recalls, alternate numbers, withdrawn remedies, stop-use warnings, and cross-links | Some CPSC recalls (e.g. `26-282`) are published on `cpsc.gov` and `recalls_recall_listing.csv` but absent from the primary `saferproducts.gov` Recall API, CPSC's recall listing sometimes assigns alternate numbers or updates withdrawn remedies to `"No Remedy Available"` while the primary API keeps older values, and CPSC publishes stop-use product safety warnings only in `product_safety_warning_listing.csv`. Retaining the full 18.6 MB recall CSV in memory is wasteful, so `CpscListingService` stores four lightweight `structuredClone`-detached snapshots in a 16 MiB `BoundedCache` (`missing-recalls` diffed against the Recall API alongside `alternateNumbers` and `overriddenNoRemedyRecalls`, CSV-only `no-remedy-overrides`, `warnings`, and `warning-links` mapping `warningNumber → recallNumber`) with 24-hour freshness, 7-day eviction retention for `If-Modified-Since` HTTP 304 revalidation, and service-owned single-flight refresh controllers aborted and awaited in `teardown()`. Cold search/recent calls wait at most 5 s before degrading cleanly to primary-feed results with a notice; a cold `cpsc_get_recall` miss downloads the recall CSV once and verifies any candidate against one targeted ±30-day Recall API query instead of scanning all history. Listing-vs-API alternate numbers resolve 1-to-1 ±30-day exact normalized-title matches directly to the canonical primary recall (reusing the fetched `RawRecall` on cold lookups, e.g. `25-016` → `25010`) with provenance in `data_quality_notes`, while 1-to-many matches and static `JOINT_ANNOUNCEMENT_RECALLS` (e.g. `22048` → `22045`, `22046`, `22047`) fail `not_found` naming each separate recall number. Withdrawn-remedy overrides (`No Remedy Available` matched on `(recallNumber, normalizedTitle)`) replace `remedy_options` across detail (via a bounded CSV-only check), search (before `remedy_option` filtering and `counts`), and recent while preserving primary remedy text, `consumer_contact`, and `last_updated`, with `data_quality_notes` provenance. `Custom Label` values matching seller/retailer or manufacturer fold `Custom Field` into the corresponding array; and because listing rows carry no URL column, `deriveCpscNoticeUrl` derives `https://www.cpsc.gov/<Recalls|Warnings>/<FY>/<slug>` (federal fiscal year starting October 1) as server-derived `cpsc_url_corrected`. Warning numbers live in a separate namespace from recall numbers (`97041` exists in both) under `notice_type`; recall-mode `cpsc_search_recalls` and `cpsc_get_recent` surface `warnings_listing_date` alongside `warnings_found`, and warning-mode searches, recent feeds, and `cpsc_get_recall` `not_found` hints disclose listing lag whenever the requested window or today extends past the warning listing's `Last-Modified` date. `cpsc_get_recall` also emits cross-type `not_found` hints checking the primary Recall API, static joint announcements, and the supplemental recall listing. |
| Four-field `hazard_search` (adding recall titles) | Recall titles routinely carry the hazard phrasing (e.g. `"Strangulation Hazard"`, `"Tip-Over"`), and previously callers had to merge `hazard_search` with `title_search` to catch them. `hazard_search` now checks hazard descriptions, product names, remedy instructions, and recall titles in one pass across primary recalls, listing recalls, and stop-use warnings. |
| Whole-word `manufacturer_country` filter and `include: ["description", "counts"]` | Substring country matching conflated `"US"` with `"Austria"` and `"Australia"`. `manufacturer_country` tokenizes per country entry on whole words and folds US spelling variants (`US`, `U.S`, `U.S.`, `U.S.A`, `U.S.A.`, `USA`, `United State`, `United Stateso`) to `"United States"`, while still matching parenthesized annotations (`"Vietnam (MMA008)"`) and multi-word names (`"South Korea"`). `include` is opt-in (excluded from `effectiveQuery`): `"description"` attaches each record's full description to search rows, and `"counts"` computes pre-paging aggregates (`by_year`, `by_remedy_option`, `by_country` with parenthesized notes, leading `"The "`, and trailing periods stripped and US aliases folded) so analytical queries need not page through every row. |
| `cpsc_search_penalties` deduplication, sentinel cleanup, and 15-minute cache | `saferproducts.gov/RestWebServices/Penalty?format=json` returns the full ~200 KB enforcement ledger (FY 1977–present) in one call, with duplicate rows per product category (e.g. 7 duplicate June 2026 Daikin rows), sentinel values (`1973-01-01T00:00:00` for undated historical entries, `https://www.cpsc.govNA` for missing URLs, `"NULL"` for absent statutes, `"NA"` for missing titles), and an unreliable `RecallNo` field (`99999` placeholders). `CpscPenaltyService` omits `RecallNo`, strips sentinels into optional/nullable fields, merges duplicates on `(Firm, PenaltyDate, FiscalYear, PenaltyType, Fine, ReleaseURL)` by unioning `ProductTypes` in order (keeping multi-company settlements and civil+criminal pairs separate), sorts newest-first (dated by `penalty_date` descending, then undated by `fiscal_year` descending), and caches the normalized list for 15 minutes in a 4 MiB `BoundedCache`. Date bounds exclude undated historical rows with a notice; `limit` defaults to 20 and caps at 500. |
| `cpsc_search_reports` 3-step session CSV flow, dash/slash normalization, optional unverified `upc`, PII exclusion, and 16 CFR 1102.42 caveat | SaferProducts.gov offers no public JSON API for incident reports; exports require a 3-step ASP.NET Core session-cookie flow (`GET /PublicSearch?Term=…&handler=TermClick` 302 → `GET /PublicSearch/Result` 200 for session state and zero-match detection → `GET /PublicSearch/Result?target=csv&handler=export` 200) under one 50 s retry budget and an explicit non-`node` crawler `User-Agent` (Akamai Edge WAF returns HTTP 403 to Node's default `User-Agent: node`; 403 maps to non-retryable `upstream_blocked`, while only HTTP 408/429/5xx are retried — deterministic non-403 4xx errors and CSV header schema drift fail fast with `retryable: false`). `CpscReportsService.toSearchTerm()` replaces internal dash/slash runs (`[\p{Pd}−/]+` bounded by alphanumerics where at least one adjacent segment has ≥ 2 characters) with spaces so SaferProducts.gov applies every-word AND instead of OR — preserving 1-char/1-char pairs (`A/C`, `N/A`, `1/2`), leading/trailing separators, and separator-only tokens — and rewrites standalone `&` tokens to `and` when accompanied by an alphanumeric token (preserving embedded forms like `AT&T`), sharing one cache entry across dash/slash, `&`/`and`, whitespace, and case variants. Exports are mixed-width CSVs: queries matching recalls emit a 5-column recall header followed by interleaved 5-column recall rows and headerless 40-column report rows. `parseReportsCsv` validates the 40-column header layout whenever present to catch upstream schema drift, extracts only 40-column report rows, preserves column 14 (`UPC`) as optional unverified `upc` (cross-checkable one 6–14 digit barcode at a time via `cpsc_search_recalls.upc`), maps victim age `"-1"` to `"Under 1 year"`, and keeps adjacent `Serial Number`, location PII (`City`, `State`, `ZIP`, `Retailer State`), and `(Primary) Victim's Sex` excluded. Results cache per normalized query for 10 minutes in a 32 MiB `BoundedCache` (16 MiB entry cap) so paging and local `publication_date`/`severity` (`"Injury"` umbrella or exact value) re-filtering avoid repeating the 3-step chain. Every response carries pre-paging `counts_by_severity` and `counts_by_year`, blockquotes unverified narratives, includes the mandatory 16 CFR 1102.42 `disclaimer`, and caps pages at 200 reports. |
| `cpsc_search_violations` zero-dependency OOXML reader, zip-bomb bounds, two-stage 304 caching, and non-completion framing | CPSC publishes Notices of Violation (2009–present) only as a linked `.xlsx` workbook on `https://www.cpsc.gov/Recalls/violations`. To avoid adding third-party spreadsheet dependencies, `xlsx-parser.ts` implements a zero-dependency `node:zlib` (`inflateRawSync`) ZIP reader and linear-time OOXML parser enforcing strict zip-bomb bounds (16 MiB archive, 200 ZIP entries, 32 MiB per-entry uncompressed, 64 MiB cumulative uncompressed; rejects multi-disk, ZIP64, encrypted, and duplicate entries). It reads only the visible `NOV Data` worksheet, locates the 8-column header row dynamically (skipping the row 1–5 banner; row 6 in current workbooks), excludes `FIRM ADDRESS` and `FIRM CITY`, preserves source date precision (`YYYY-MM-DD` for serial/day dates and `YYYY-MM` for month-only strings), keeps non-deduplicated rows (CPSC omits internal sample IDs), and sorts newest-first by `YYYY-MM` then full `nov_date` then original row order (fixing workbook date inversions). `types.ts` maps raw `ACTION REQUESTED` text (including legacy `SSC -`/`CFP -`/`RSSC -`/`DSSC -` prefixes) onto 15 canonical `requested_action` values with `'recall'` acting as an umbrella over `'recall'`, `'consumer_level_recall'`, and `'distribution_level_recall'`, and normalizes citations (`C.F.R.`/`U.S.C.` → `CFR`/`USC`, `§` → space); `month_start`/`month_end` filter inclusively on `YYYY-MM`. `CpscViolationsService` performs zero startup I/O, validates HTTPS `cpsc.gov`/`www.cpsc.gov` origins across the landing-page link and up to 5 manual redirect hops with an explicit non-default `User-Agent` (Akamai Edge WAF returns HTTP 403 to Node's default client), revalidates conditionally in two stages (`If-None-Match` / `If-Modified-Since` HTTP 304) with 24-hour freshness and 7-day eviction retention in a 48 MiB `BoundedCache` (`structuredClone`-detached), bounds retries to 50 s, and wires `shutdownCpscViolationsService()` into `teardown()`. Every response distinguishes `source_updated` (landing-page date) from `data_through` (newest row month) and frames an NOV as a CPSC staff request rather than a completed recall, seizure, or penalty. |
