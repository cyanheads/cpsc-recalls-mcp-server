/** @fileoverview Product rows shared by recall detail and search. */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdown as md } from '@/mcp-server/tools/markdown-escape.js';
import type { RawProduct } from '@/services/cpsc-recall/types.js';

/** CPSC may classify a product even when its name is blank. */
export const productSchema = z
  .object({
    name: z.string().describe('Product name. May be empty even when a category is available.'),
    units_recalled: z
      .string()
      .describe('Estimated number of units recalled, e.g. "About 2,500". Empty when unspecified.'),
    type: z.string().optional().describe('CPSC product category name, when available.'),
    category_id: z
      .string()
      .optional()
      .describe('CPSC product category identifier, when available.'),
  })
  .describe('A product covered by this recall.');

type Product = z.infer<typeof productSchema>;

/** Preserve category strings independently, including leading zeros. */
export function recallProduct(p: RawProduct): Product {
  return {
    name: p.Name,
    units_recalled: p.NumberOfUnits ?? '',
    ...(p.Type?.trim() && { type: p.Type }),
    ...(p.CategoryID?.trim() && { category_id: p.CategoryID }),
  };
}

/** Append the classification to the product it belongs to. */
export function renderCategory(p: Product): string {
  return `${p.type ? ` · Type: ${md(p.type)}` : ''}${p.category_id ? ` · Category ID: ${md(p.category_id)}` : ''}`;
}
