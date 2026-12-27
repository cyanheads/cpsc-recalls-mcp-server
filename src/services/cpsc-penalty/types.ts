/**
 * @fileoverview Raw API response and normalized domain types for CPSC enforcement penalties.
 * @module services/cpsc-penalty/types
 */

/** Raw product category entry returned inside `ProductTypes` on a CPSC penalty row. */
export interface RawPenaltyProductType {
  CategoryID?: string | null;
  Type?: string | null;
}

/**
 * Raw enforcement penalty record returned by `saferproducts.gov/RestWebServices/Penalty`.
 *
 * Fields are typed optional/nullable to reflect upstream sparsity and placeholder rows.
 * Identifying fields (`Firm`, `PenaltyType`, `FiscalYear`) are always populated on genuine
 * records; rows missing them are rejected as upstream error rows before normalization.
 */
export interface RawPenalty {
  Act?: string | null;
  /** Sparse internal CPSC identifier — omitted from normalized domain records. */
  CompanyID?: string | null;
  Fine?: string | null;
  Firm?: string | null;
  FiscalYear?: string | null;
  PenaltyDate?: string | null;
  PenaltyID?: number | null;
  PenaltyType?: string | null;
  ProductTypes?: RawPenaltyProductType[] | null;
  /** Unreliable link to recalls (`99999` on placeholders) — omitted from normalized output. */
  RecallNo?: string | null;
  ReleaseTitle?: string | null;
  ReleaseURL?: string | null;
}

/** Normalized product category entry on a CPSC penalty record. */
export interface PenaltyProductCategory {
  category_id: string;
  type: string;
}

/**
 * Normalized, deduplicated CPSC civil or criminal enforcement penalty record.
 *
 * Optional fields (`penalty_date`, `statute`, `release_title`, `release_url`) are omitted
 * when CPSC recorded a placeholder (`1973-01-01T00:00:00`, `"NULL"`, `"NA"`,
 * `"https://www.cpsc.govNA"`) or left the field absent.
 */
export interface PenaltyRecord {
  company: string;
  fine_usd: number | null;
  fiscal_year: string;
  penalty_date?: string;
  penalty_type: string;
  product_categories: PenaltyProductCategory[];
  release_title?: string;
  release_url?: string;
  statute?: string;
}
