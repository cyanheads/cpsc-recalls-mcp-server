/**
 * @fileoverview Full detail for a single CPSC recall or stop-use product safety warning by number.
 * @module mcp-server/tools/definitions/cpsc-get-recall
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createCounter, markdownImage, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { escapeMarkdown as md } from '@/mcp-server/tools/markdown-escape.js';
import {
  noticeSchema,
  recallNotice,
  renderNotice,
  SOURCE_NOTE,
} from '@/mcp-server/tools/recall-notice.js';
import { productSchema, recallProduct, renderCategory } from '@/mcp-server/tools/recall-product.js';
import {
  applyNoRemedyOverride,
  formatAlternateRecallNumberNote,
  getCpscListingService,
  getJointAnnouncementRecalls,
  NO_REMEDY_LISTING_UNAVAILABLE_NOTE,
  type SafetyWarning,
} from '@/services/cpsc-recall/cpsc-listing-service.js';
import { getCpscRecallService } from '@/services/cpsc-recall/cpsc-recall-service.js';
import { REMEDY_OPTIONS_DESCRIPTION } from '@/services/cpsc-recall/remedy-options.js';
import type { RawRecall } from '@/services/cpsc-recall/types.js';

/** Static jurisdiction note included in every response. */
const JURISDICTION =
  'CPSC covers consumer products — toys, electronics, furniture, appliances, tools, clothing — including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks. Food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.';

/** Rendered in place of an upstream narrative field CPSC left null or empty. */
const ABSENT_TEXT = '_Not provided by CPSC._';
/** Absence placeholder for fields a consumer can still resolve on the CPSC page. */
const ABSENT_TEXT_SEE_PAGE = '_Not provided by CPSC. See the CPSC recall page._';
const ABSENT_TEXT_SEE_WARNING_PAGE = '_Not provided by CPSC. See the CPSC warning page._';

const RECALL_NUMBER_PATTERN = /^\d{5}([a-d])?$/;
const COPIED_RECALL_NUMBER_PATTERN = /^\s*\d{2}-?\d{3}[a-dA-D]?\s*$/;
const normalizedRecallNumbers = createCounter(
  'mcp.cpsc.recall_number.normalized',
  'Accepted CPSC recall numbers normalized before lookup.',
  '{calls}',
);

/**
 * Renders relayed CPSC text as a Markdown-escaped blockquote, so upstream narrative is
 * visually distinct from the server's own guidance and every character of it stays
 * visible. Prefixes every line — CPSC descriptions and remedy instructions are frequently
 * multi-line.
 *
 * Callers must leave a blank line after the returned block. Markdown lazy continuation
 * pulls an unseparated following line into the quote, which would render server-authored
 * guidance as CPSC source text — the exact opposite of the framing.
 */
function asSourceText(text: string): string {
  return md(text)
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

/** Builds the detail tool with the startup-selected recall number grammar. */
export function createCpscGetRecall(normalizeRecallNumbers: boolean) {
  return tool('cpsc_get_recall', {
    title: 'Get CPSC Recall Detail',
    description:
      'Fetch the full record for one CPSC recall or stop-use product safety warning by number: hazard description, remedy or consumer-action instructions, every product variant, UPCs, incident and injury reports, images, and the CPSC notice page URL. Defaults to formal recalls (notice_type "recall"); pass notice_type "warning" to fetch a CPSC stop-use product safety warning. Get a number from cpsc_search_recalls or cpsc_get_recent. CPSC jurisdiction: consumer products, including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks; food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.',
    annotations: { readOnlyHint: true, idempotentHint: true },

    input: z.object({
      recall_number: z
        .string()
        .regex(
          normalizeRecallNumbers ? COPIED_RECALL_NUMBER_PATTERN : RECALL_NUMBER_PATTERN,
          normalizeRecallNumbers
            ? 'A CPSC recall number is 5 digits, e.g. "25043" or "25-043", with a letter a–d on some 1998–2001 records, e.g. "99003a". Surrounding whitespace and uppercase suffixes are accepted. Get one from cpsc_search_recalls or cpsc_get_recent.'
            : 'A CPSC recall number is 5 digits, e.g. "25043", with a letter a–d on some 1998–2001 records, e.g. "99003a". Get one from cpsc_search_recalls or cpsc_get_recent.',
        )
        .describe(
          normalizeRecallNumbers
            ? 'CPSC recall number (or 5-digit stop-use warning number when notice_type is "warning"): 5 digits, e.g. "25043" or "25-043", with a letter a–d on some 1998–2001 records, e.g. "99003a". Surrounding whitespace and uppercase suffixes are accepted.'
            : 'CPSC recall number (or 5-digit stop-use warning number when notice_type is "warning"): 5 digits, e.g. "25043", with a letter a–d on some 1998–2001 records, e.g. "99003a". Get one from cpsc_search_recalls or cpsc_get_recent results.',
        ),
      notice_type: z
        .enum(['recall', 'warning'])
        .default('recall')
        .describe(
          'Notice corpus to query: "recall" (default) for formal CPSC recalls, or "warning" for CPSC stop-use product safety warnings.',
        ),
    }),

    output: z.object({
      notice_type: z
        .enum(['recall', 'warning'])
        .describe(
          'Whether this record is a formal recall ("recall") or a CPSC stop-use product safety warning ("warning").',
        ),
      recall_number: z
        .string()
        .optional()
        .describe(
          'Compact CPSC recall identifier (e.g. "25043"); present on formal recalls, omitted on stop-use warnings.',
        ),
      warning_number: z
        .string()
        .optional()
        .describe(
          'Compact 5-digit CPSC stop-use warning identifier (e.g. "27155") on numbered warnings; omitted on recalls and unnumbered warnings.',
        ),
      superseded_by_recall: z
        .string()
        .optional()
        .describe(
          'Compact CPSC recall number (e.g. "26792") when a stop-use warning was later converted into a formal recall; pass to cpsc_get_recall with notice_type "recall" for the recall record.',
        ),
      listing_date: z
        .string()
        .optional()
        .describe(
          'ISO 8601 UTC date (YYYY-MM-DD) the CPSC product safety warning listing was last updated, included when notice_type is "warning".',
        ),
      recall_date: z.string().describe('Date issued, ISO 8601.'),
      last_updated: z
        .string()
        .optional()
        .describe(
          'Date last published, ISO 8601; present on primary recall feed records, omitted on listing-sourced recalls and stop-use warnings.',
        ),
      title: z.string().describe('Official recall or warning title.'),
      description: z
        .string()
        .nullable()
        .describe(
          'Full recall or warning description including product identification details. Model numbers are typically embedded here, not in a structured field. Null when CPSC published the record without a description — rare, but a genuine record can still be complete otherwise.',
        ),
      ...noticeSchema.shape,
      consumer_contact: z
        .string()
        .nullable()
        .describe('Contact information for claiming the remedy. Null when not provided.'),

      hazards: z
        .array(
          z
            .object({ description: z.string().describe('What is dangerous about this product.') })
            .describe('A hazard associated with this notice.'),
        )
        .describe('Hazards — read this first.'),

      remedy_options: z
        .array(z.string().describe('Remedy type.'))
        .optional()
        .describe(
          `${REMEDY_OPTIONS_DESCRIPTION} Present on recalls and omitted on stop-use warnings; reflects withdrawn remedies marked No Remedy Available in CPSC's recall listing. Read remedy_instructions when the list is empty or omitted. If instructions are missing too, consult the CPSC notice using the guidance in source_note.`,
        ),
      remedy_instructions: z
        .string()
        .describe(
          'Full remedy or consumer-action instructions — exactly what a consumer should do and how to claim.',
        ),

      products: z
        .array(productSchema)
        .describe(
          'Products covered. A notice may include multiple products. Model numbers are often in the description text, not a structured field.',
        ),

      upcs: z
        .array(z.string().describe('UPC code.'))
        .describe(
          'UPC codes for this recall (sparse — ~4% of records have UPCs). CPSC lists UPCs for the recall as a whole, not per product, so on a recall covering several products a UPC cannot be tied to one of them.',
        ),

      injuries: z
        .string()
        .describe('Injury and incident report narrative, e.g. "None reported" or incident count.'),

      manufacturers: z
        .array(z.string().describe('Manufacturer name.'))
        .describe('Manufacturer names (often empty — see importers).'),
      importers: z.array(z.string().describe('Importer name.')).describe('Importer company names.'),
      retailers: z
        .array(z.string().describe('Retailer name with sale date range and price.'))
        .describe('Retailer names with sale date ranges and price.'),
      distributors: z
        .array(z.string().describe('Distributor name.'))
        .describe('Distributor company names.'),
      manufacturer_countries: z
        .array(z.string().describe('Country of manufacture.'))
        .describe('Countries of manufacture.'),

      images: z
        .array(
          z
            .object({
              url: z.string().describe('Image URL.'),
              caption: z.string().describe('Caption describing what the image shows.'),
            })
            .describe('An image from the recall notice.'),
        )
        .describe('Product and identification images from the recall notice.'),

      coordinated_recalls: z
        .array(z.string().describe('URL of coordinated recall by another agency.'))
        .describe('URLs of coordinated recalls by other agencies (e.g., Canada Health).'),

      data_quality_notes: z
        .array(z.string().describe('One issue or provenance note observed on the CPSC record.'))
        .describe(
          "The server flags a missing description, absent hazard text, missing product entries, a malformed cpsc_url, withdrawn remedies marked No Remedy Available in CPSC's recall listing, alternate listing recall numbers, or supplemental recall listing provenance. These checks do not assess the notice itself. Empty when no issues were detected.",
        ),

      cpsc_jurisdiction: z
        .string()
        .describe(
          'Which products CPSC covers, including those near the lines of other agencies, and which agencies own food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF).',
        ),
      source_note: z.string().describe(SOURCE_NOTE),
    }),

    enrichment: {
      notice: z
        .string()
        .optional()
        .describe('Present when supplemental cross-link information could not be checked.'),
    },

    errors: [
      {
        reason: 'not_found',
        code: JsonRpcErrorCode.NotFound,
        when: 'No recall or stop-use product safety warning exists with the given number',
        recovery:
          'Verify the recall or warning number: 5 digits, e.g. "25043", with a letter a–d on some 1998–2001 records, e.g. "99003a". Try switching notice_type between "recall" and "warning", or use cpsc_search_recalls or cpsc_get_recent to find the correct number.',
      },
      {
        reason: 'upstream_error',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'The CPSC recall or warning service was unavailable, timed out, reported a temporary failure reading its notice data, or sent an unreadable response',
        recovery: 'The CPSC notice service is occasionally unavailable. Retry in a few seconds.',
        retryable: true,
      },
      {
        reason: 'upstream_rejected',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'CPSC rejected the lookup instead of returning a notice, and it rejects the same request every time',
        recovery:
          'Do not retry this request unchanged — it fails deterministically. Read the message for what CPSC rejected, then confirm the number with cpsc_search_recalls or cpsc_get_recent.',
        retryable: false,
      },
    ],

    async handler(input, ctx) {
      const recallNumber = normalizeRecallNumbers
        ? input.recall_number.trim().replace('-', '').toLowerCase()
        : input.recall_number;
      if (recallNumber !== input.recall_number) {
        ctx.log.info('Normalized CPSC recall number', { recall_number: recallNumber });
        normalizedRecallNumbers.add(1);
      }
      const noticeType = input.notice_type;
      ctx.log.info('Fetching CPSC notice detail', {
        recall_number: recallNumber,
        notice_type: noticeType,
      });

      const fetchUpstream = async <T>(op: () => Promise<T>, prefix: string): Promise<T> => {
        try {
          return await op();
        } catch (err) {
          if (ctx.signal?.aborted) throw err;
          const detail = err instanceof Error ? err.message : String(err);
          if (err instanceof McpError && err.data?.retryable === false) {
            throw ctx.fail('upstream_rejected', detail, undefined, { cause: err });
          }
          throw ctx.fail('upstream_error', `${prefix}: ${detail}`, undefined, { cause: err });
        }
      };

      if (noticeType === 'warning') {
        const warningLookup = await fetchUpstream(
          () =>
            getCpscListingService().lookupWarningByNumber(recallNumber, ctx, {
              includeCrossLinks: true,
            }),
          'CPSC warning listing request failed',
        );

        const { warning, listingDate, crossLinksUnavailable } = warningLookup;
        if (warning !== null) {
          const hazards = warning.hazards.map((description) => ({ description }));
          const products = warning.products.map(recallProduct);
          const data_quality_notes: string[] = [];
          if (!warning.description?.trim()) {
            data_quality_notes.push(
              'CPSC published no description text for this stop-use warning. Check the product names and CPSC notice page for model numbers.',
            );
          }
          if (hazards.length === 0) {
            data_quality_notes.push('CPSC listed no hazard description for this stop-use warning.');
          }
          if (products.length === 0) {
            data_quality_notes.push('CPSC listed no product entries for this stop-use warning.');
          }
          if (crossLinksUnavailable) {
            ctx.enrich.notice(
              'Superseded-by-recall cross-links could not be checked because the CPSC recall listing was unavailable.',
            );
          }

          return {
            notice_type: 'warning' as const,
            ...(warning.warningNumber !== undefined
              ? { warning_number: warning.warningNumber }
              : {}),
            ...(warning.supersededByRecall !== undefined
              ? { superseded_by_recall: warning.supersededByRecall }
              : {}),
            ...(listingDate !== undefined ? { listing_date: listingDate } : {}),
            recall_date: warning.warningDate,
            title: warning.title,
            description: warning.description,
            ...(warning.cpscUrlCorrected !== undefined
              ? { cpsc_url_corrected: warning.cpscUrlCorrected }
              : {}),
            consumer_contact: null,
            hazards,
            remedy_instructions: warning.consumerAction,
            products,
            upcs: [],
            injuries: warning.injuries,
            manufacturers: [...warning.manufacturers],
            importers: [...warning.importers],
            retailers: [...warning.retailers],
            distributors: [...warning.distributors],
            manufacturer_countries: [...warning.manufacturerCountries],
            images: [],
            coordinated_recalls: [],
            data_quality_notes,
            cpsc_jurisdiction: JURISDICTION,
            source_note: SOURCE_NOTE,
          };
        }

        // Best-effort cross-type hint when the requested number belongs to a formal recall.
        let crossTypeHint: string | undefined;
        let recallCheckFailed = false;
        try {
          const recallCheck = await getCpscRecallService().getByNumber(recallNumber, ctx);
          if (recallCheck.recall !== null) {
            crossTypeHint = `"${recallNumber}" belongs to a CPSC recall (${recallCheck.recall.Title}) — call cpsc_get_recall with recall_number "${recallNumber}" and notice_type "recall".`;
          } else if (recallCheck.otherNumbers.length === 0) {
            const jointNumbers = getJointAnnouncementRecalls(recallNumber);
            if (jointNumbers && jointNumbers.length > 0) {
              const canonicals = jointNumbers.join(', ');
              crossTypeHint = `"${recallNumber}" is associated with separate CPSC recalls (${canonicals}) — call cpsc_get_recall with the specific recall number and notice_type "recall".`;
            } else {
              const listingOutcome = await getCpscListingService().lookupListingRecall(
                recallNumber,
                ctx,
              );
              if (listingOutcome.kind === 'missing') {
                crossTypeHint = `"${recallNumber}" belongs to a CPSC recall (${listingOutcome.recall.title}) — call cpsc_get_recall with recall_number "${recallNumber}" and notice_type "recall".`;
              } else if (listingOutcome.kind === 'alias_single') {
                const titleSuffix = listingOutcome.title ? ` (${listingOutcome.title})` : '';
                crossTypeHint = `"${recallNumber}" appears in CPSC's recall listing for CPSC recall "${listingOutcome.canonicalNumber}"${titleSuffix} — call cpsc_get_recall with recall_number "${listingOutcome.canonicalNumber}" and notice_type "recall".`;
              } else if (listingOutcome.kind === 'alias_multiple') {
                const canonicals = listingOutcome.canonicalNumbers.join(', ');
                crossTypeHint = `"${recallNumber}" is associated with separate CPSC recalls (${canonicals}) — call cpsc_get_recall with the specific recall number and notice_type "recall".`;
              }
            }
          }
        } catch (err) {
          if (ctx.signal?.aborted) throw err;
          recallCheckFailed = true;
        }
        if (crossTypeHint !== undefined) {
          throw ctx.fail(
            'not_found',
            `No CPSC stop-use product safety warning found with number "${recallNumber}".`,
            { recovery: { hint: crossTypeHint } },
          );
        }
        const today = new Date().toISOString().slice(0, 10);
        const warningLagSuffix =
          listingDate !== undefined && today > listingDate
            ? ` CPSC's warning listing was last updated on ${listingDate}, so stop-use warnings issued after ${listingDate} may not appear yet.`
            : '';
        throw ctx.fail(
          'not_found',
          `No CPSC stop-use product safety warning found with number "${recallNumber}".`,
          {
            recovery: {
              hint: `${
                recallCheckFailed
                  ? 'Verify the 5-digit stop-use warning number with cpsc_search_recalls or cpsc_get_recent using notice_type "warning". Formal recalls could not be checked for a matching number.'
                  : 'Verify the 5-digit stop-use warning number using cpsc_search_recalls or cpsc_get_recent with notice_type "warning", or pass notice_type "recall" if looking up a formal recall.'
              }${warningLagSuffix}`,
            },
          },
        );
      }

      const svc = getCpscRecallService();
      const lookup = await fetchUpstream(
        () => svc.getByNumber(recallNumber, ctx),
        'CPSC API request failed',
      );

      let raw: RawRecall;
      let alternateNumberNote: string | undefined;

      if (lookup.recall === null) {
        const others = lookup.otherNumbers.join(', ');
        if (others) {
          throw ctx.fail(
            'not_found',
            `No CPSC recall has the number "${recallNumber}"; CPSC matched other recalls whose numbers contain it.`,
            {
              recovery: {
                hint: `${others} are separate recalls, not parts of one recall — call cpsc_get_recall with the number you mean.`,
              },
            },
          );
        }

        const listingOutcome = await fetchUpstream(
          () => getCpscListingService().lookupListingRecall(recallNumber, ctx),
          `Recall "${recallNumber}" was not found in the primary CPSC recall feed and the supplemental CPSC recall listing could not be checked`,
        );

        if (listingOutcome.kind === 'missing') {
          const listingRecall = listingOutcome.recall;
          const hazards = listingRecall.hazards.map((description) => ({ description }));
          const products = listingRecall.products.map(recallProduct);
          const data_quality_notes: string[] = [];
          if (!listingRecall.description?.trim()) {
            data_quality_notes.push(
              'CPSC published no description text for this recall. Check the product names and CPSC recall page for model numbers.',
            );
          }
          if (hazards.length === 0) {
            data_quality_notes.push('CPSC listed no hazard description for this recall.');
          }
          if (products.length === 0) {
            data_quality_notes.push('CPSC listed no product entries for this recall.');
          }
          data_quality_notes.push(listingRecall.sourceNote);

          return {
            notice_type: 'recall' as const,
            recall_number: listingRecall.recallNumber,
            recall_date: listingRecall.recallDate,
            title: listingRecall.title,
            description: listingRecall.description,
            ...(listingRecall.cpscUrlCorrected !== undefined
              ? { cpsc_url_corrected: listingRecall.cpscUrlCorrected }
              : {}),
            consumer_contact: null,
            hazards,
            remedy_options: [...listingRecall.remedyOptions],
            remedy_instructions: listingRecall.remedySummary,
            products,
            upcs: [],
            injuries: listingRecall.injuries,
            manufacturers: [...listingRecall.manufacturers],
            importers: [...listingRecall.importers],
            retailers: [...listingRecall.retailers],
            distributors: [...listingRecall.distributors],
            manufacturer_countries: [...listingRecall.manufacturerCountries],
            images: [],
            coordinated_recalls: [],
            data_quality_notes,
            cpsc_jurisdiction: JURISDICTION,
            source_note: SOURCE_NOTE,
          };
        }

        if (listingOutcome.kind === 'alias_multiple') {
          const canonicals = listingOutcome.canonicalNumbers.join(', ');
          throw ctx.fail(
            'not_found',
            `No single CPSC recall has the number "${recallNumber}"; CPSC's recall listing associates it with multiple separate recalls (${canonicals}).`,
            {
              recovery: {
                hint: `${canonicals} are separate recalls — call cpsc_get_recall with the specific recall number you mean.`,
              },
            },
          );
        }

        if (listingOutcome.kind === 'alias_single') {
          if (listingOutcome.rawRecall !== undefined) {
            raw = listingOutcome.rawRecall;
          } else {
            const canonicalLookup = await fetchUpstream(
              () => svc.getByNumber(listingOutcome.canonicalNumber, ctx),
              'CPSC API request failed',
            );
            if (canonicalLookup.recall === null) {
              throw ctx.fail(
                'not_found',
                `No CPSC recall found with number "${recallNumber}"; CPSC's recall listing matched recall "${listingOutcome.canonicalNumber}", which could not be retrieved from the primary CPSC recall feed.`,
                {
                  recovery: {
                    hint: `Try cpsc_get_recall with recall_number "${listingOutcome.canonicalNumber}", or search with cpsc_search_recalls or cpsc_get_recent.`,
                  },
                },
              );
            }
            raw = canonicalLookup.recall;
          }
          alternateNumberNote = formatAlternateRecallNumberNote(recallNumber, raw.RecallNumber);
        } else {
          // Best-effort cross-type hint when the requested number belongs to a stop-use warning.
          let matchingWarning: SafetyWarning | null = null;
          let warningCheckFailed = false;
          try {
            const warningLookup = await getCpscListingService().lookupWarningByNumber(
              recallNumber,
              ctx,
              { includeCrossLinks: false },
            );
            matchingWarning = warningLookup.warning;
          } catch (err) {
            if (ctx.signal?.aborted) throw err;
            warningCheckFailed = true;
          }

          if (matchingWarning !== null) {
            throw ctx.fail('not_found', `No CPSC recall found with number "${recallNumber}".`, {
              recovery: {
                hint: `"${recallNumber}" is a CPSC stop-use product safety warning (${matchingWarning.title}) — call cpsc_get_recall with recall_number "${recallNumber}" and notice_type "warning".`,
              },
            });
          }
          if (warningCheckFailed) {
            throw ctx.fail('not_found', `No CPSC recall found with number "${recallNumber}".`, {
              recovery: {
                hint: 'Verify the recall number: 5 digits, e.g. "25043", with a letter a–d on some 1998–2001 records, e.g. "99003a". Use cpsc_search_recalls or cpsc_get_recent to find the correct number. CPSC stop-use warnings could not be checked for this number.',
              },
            });
          }

          throw ctx.fail('not_found', `No CPSC recall found with number "${recallNumber}".`);
        }
      } else {
        raw = lookup.recall;
      }

      if (ctx.signal?.aborted) {
        throw ctx.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }

      const noRemedyLookup = await getCpscListingService().getNoRemedyOverrideForRecall(raw, ctx);
      let effectiveRaw = raw;
      let noRemedyNote: string | undefined;
      if (noRemedyLookup.unavailable) {
        noRemedyNote = NO_REMEDY_LISTING_UNAVAILABLE_NOTE;
      } else {
        const applied = applyNoRemedyOverride(raw, noRemedyLookup.override);
        effectiveRaw = applied.recall;
        noRemedyNote = applied.note;
      }

      const hazards = effectiveRaw.Hazards.filter((h) => h.Name).map((h) => ({
        description: h.Name,
      }));
      const products = effectiveRaw.Products.map(recallProduct);

      const data_quality_notes: string[] = [];
      if (!effectiveRaw.Description?.trim()) {
        data_quality_notes.push(
          'CPSC published no description text for this recall. Check the product names, image captions, and official CPSC recall page for model numbers.',
        );
      }
      if (hazards.length === 0) {
        data_quality_notes.push('CPSC listed no hazard description for this recall.');
      }
      if (products.length === 0) {
        data_quality_notes.push('CPSC listed no product entries for this recall.');
      }
      const notice = recallNotice(effectiveRaw.URL, data_quality_notes);
      if (alternateNumberNote !== undefined) {
        data_quality_notes.push(alternateNumberNote);
      }
      if (noRemedyNote !== undefined) {
        data_quality_notes.push(noRemedyNote);
      }

      return {
        notice_type: 'recall' as const,
        recall_number: effectiveRaw.RecallNumber,
        recall_date: effectiveRaw.RecallDate.slice(0, 10),
        last_updated: effectiveRaw.LastPublishDate.slice(0, 10),
        title: effectiveRaw.Title,
        description: effectiveRaw.Description,
        ...notice,
        consumer_contact: effectiveRaw.ConsumerContact,
        hazards,
        remedy_options: effectiveRaw.RemedyOptions.map((o) => o.Option).filter(Boolean),
        remedy_instructions: effectiveRaw.Remedies.map((r) => r.Name)
          .filter(Boolean)
          .join(' '),
        products,
        upcs: effectiveRaw.ProductUPCs.map((u) => u.UPC).filter(Boolean),
        injuries: effectiveRaw.Injuries.map((i) => i.Name)
          .filter(Boolean)
          .join(' '),
        manufacturers: effectiveRaw.Manufacturers.map((m) => m.Name).filter(Boolean),
        importers: effectiveRaw.Importers.map((i) => i.Name).filter(Boolean),
        retailers: effectiveRaw.Retailers.map((r) => r.Name).filter(Boolean),
        distributors: effectiveRaw.Distributors.map((d) => d.Name).filter(Boolean),
        manufacturer_countries: effectiveRaw.ManufacturerCountries.map((c) => c.Country).filter(
          Boolean,
        ),
        images: effectiveRaw.Images.map((img) => ({ url: img.URL, caption: img.Caption })),
        coordinated_recalls: effectiveRaw.Inconjunctions.map((inj) => inj.URL).filter(Boolean),
        data_quality_notes,
        cpsc_jurisdiction: JURISDICTION,
        source_note: SOURCE_NOTE,
      };
    },

    /**
     * Relayed CPSC text is rendered as blockquotes under "(CPSC source text)" headings;
     * everything outside a blockquote is this server's own guidance. Optional fields render
     * via independent `if` blocks so no field masks another.
     */
    format(result) {
      const lines: string[] = [];
      const { description } = result;
      const hasDescription = description !== null && description.trim().length > 0;

      const headingId =
        result.recall_number !== undefined
          ? `[${result.recall_number}]`
          : result.warning_number !== undefined
            ? `[Warning ${result.warning_number}]`
            : '[Unnumbered warning]';
      lines.push(`# ${headingId} — ${md(result.title)}`);
      lines.push(`Notice type: ${result.notice_type}`);
      if (result.warning_number !== undefined) {
        lines.push(`Warning number: ${result.warning_number}`);
      }
      if (result.superseded_by_recall !== undefined) {
        lines.push(
          `**Superseded by recall:** ${result.superseded_by_recall} — call cpsc_get_recall with recall_number "${result.superseded_by_recall}" and notice_type "recall" for the formal recall record.`,
        );
      }

      const dateParts = [`Issued: ${result.recall_date}`];
      if (result.last_updated !== undefined) {
        dateParts.push(`Last updated: ${result.last_updated}`);
      }
      if (result.listing_date !== undefined) {
        dateParts.push(`Warning listing updated: ${result.listing_date}`);
      }
      lines.push(dateParts.join(' | '));
      lines.push(
        'Quoted blocks below are CPSC source text, converted to plain text; a backslash before a Markdown character is an escape, not part of the text.',
      );
      lines.push('');

      lines.push('**⚠️ Hazard (CPSC source text):**');
      lines.push(
        result.hazards.length > 0
          ? asSourceText(result.hazards.map((h) => h.description).join('; '))
          : ABSENT_TEXT,
      );
      lines.push('');

      if (result.remedy_options !== undefined) {
        const remedyTypes =
          result.remedy_options.length > 0 ? md(result.remedy_options.join(', ')) : 'Not specified';
        lines.push(`**✅ Remedy:** ${remedyTypes} — instructions from CPSC:`);
      } else {
        lines.push('**✅ Consumer Action / Remedy (CPSC source text):**');
      }
      const absentSeePage =
        result.notice_type === 'warning' ? ABSENT_TEXT_SEE_WARNING_PAGE : ABSENT_TEXT_SEE_PAGE;
      lines.push(
        result.remedy_instructions ? asSourceText(result.remedy_instructions) : absentSeePage,
      );
      lines.push('');

      lines.push('**Contact (CPSC source text):**');
      lines.push(result.consumer_contact ? asSourceText(result.consumer_contact) : absentSeePage);
      lines.push('');

      lines.push('## Products Affected (CPSC source text)');
      for (const p of result.products) {
        lines.push(
          `> - ${md(p.name)} — ${p.units_recalled ? md(p.units_recalled) : 'units not specified'}${renderCategory(p)}`,
        );
      }
      if (result.products.length === 0) {
        lines.push(ABSENT_TEXT);
      }
      if (result.upcs.length > 0) {
        // A bare '>' keeps the UPC line a sibling block inside the quote, not a list continuation.
        if (result.products.length > 0) {
          lines.push('>');
        }
        lines.push(`> UPCs (recall-level): ${md(result.upcs.join(', '))}`);
      }
      lines.push('');
      if (hasDescription) {
        lines.push('Model numbers often appear in the description below.');
      }
      lines.push(
        'UPCs are recorded per recall, not per product, and apply to the recall as a whole.',
      );
      lines.push('');

      lines.push('## Description (CPSC source text)');
      lines.push(hasDescription ? asSourceText(description) : ABSENT_TEXT);
      lines.push('');

      lines.push('## Incidents / Injuries (CPSC source text)');
      lines.push(result.injuries ? asSourceText(result.injuries) : ABSENT_TEXT);
      lines.push('');

      if (result.retailers.length > 0) {
        lines.push('## Sold By (CPSC source text)');
        for (const r of result.retailers) {
          lines.push(`> - ${md(r)}`);
        }
        lines.push('');
      }

      /** Manufacturer and importer are distinct roles — each gets its own heading. */
      if (result.manufacturers.length > 0) {
        lines.push('## Manufactured By');
        for (const org of result.manufacturers) {
          lines.push(`- ${md(org)}`);
        }
      }
      if (result.importers.length > 0) {
        lines.push('## Imported By');
        for (const org of result.importers) {
          lines.push(`- ${md(org)}`);
        }
      }
      if (result.manufacturer_countries.length > 0) {
        lines.push(`Country of origin: ${md(result.manufacturer_countries.join(', '))}`);
      }
      if (
        result.manufacturers.length > 0 ||
        result.importers.length > 0 ||
        result.manufacturer_countries.length > 0
      ) {
        lines.push('');
      }

      if (result.distributors.length > 0) {
        lines.push('## Distributors');
        for (const d of result.distributors) {
          lines.push(`- ${md(d)}`);
        }
        lines.push('');
      }

      if (result.images.length > 0) {
        lines.push(`## Images (${result.images.length}) — captions are CPSC source text`);
        let previousCaption: string | undefined;
        for (const img of result.images) {
          lines.push(`- ${markdownImage(img.caption, img.url)}`);
          const trimmed = img.caption.trim();
          if (trimmed.length > 0 && trimmed !== previousCaption) {
            lines.push(asSourceText(img.caption));
            lines.push('');
          }
          previousCaption = trimmed;
        }
        if (lines.at(-1) !== '') {
          lines.push('');
        }
      }

      if (result.coordinated_recalls.length > 0) {
        lines.push('## Coordinated Recalls');
        for (const url of result.coordinated_recalls) {
          lines.push(`- ${markdownLink(url, url)}`);
        }
        lines.push('');
      }

      if (result.data_quality_notes.length > 0) {
        lines.push('## Data quality (server-assessed)');
        for (const note of result.data_quality_notes) {
          lines.push(`- ${md(note)}`);
        }
        lines.push('');
      }

      const noticeLabel =
        result.notice_type === 'warning'
          ? 'View official CPSC warning page'
          : 'View official CPSC recall page';
      lines.push(renderNotice(noticeLabel, result));
      lines.push(`Source: ${result.source_note}`);
      lines.push(`CPSC jurisdiction: ${result.cpsc_jurisdiction}`);

      return [{ type: 'text', text: lines.join('\n') }];
    },
  });
}

/** Default-on tool definition for discovery and standalone callers. */
export const cpscGetRecall = createCpscGetRecall(true);
