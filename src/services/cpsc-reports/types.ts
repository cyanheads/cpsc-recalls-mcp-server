/**
 * @fileoverview Domain types and severity filter values for SaferProducts.gov public
 * consumer incident reports.
 * @module services/cpsc-reports/types
 */

/**
 * Valid `severity` filter values for `cpsc_search_reports`: the 10 granular CSV values
 * from SaferProducts.gov `(Primary) Victim Severity` plus the `'Injury'` umbrella that
 * matches every `'Injury - ...'` category.
 */
export const REPORT_SEVERITY_OPTIONS = [
  'Death',
  'Injury',
  'Injury - Hospital Admission',
  'Injury - Emergency Department Treatment Received',
  'Injury - Seen by Medical Professional',
  'Injury - First Aid Received by Non-Medical Professional',
  'Injury - No First Aid or Medical Attention Received',
  'Injury - Level of care not known',
  'Incident, No Injury',
  'No Incident, No Injury',
  'Unspecified',
] as const;

export type ReportSeverityFilter = (typeof REPORT_SEVERITY_OPTIONS)[number];

/**
 * Normalized public consumer incident report parsed from a 40-column SaferProducts.gov
 * CSV export. Location PII (`City`, `State`, `ZIP`, `Retailer State`), `Serial Number`,
 * and `(Primary) Victim's Sex` are intentionally excluded.
 */
export interface IncidentReport {
  associated_report_numbers?: string;
  brand?: string;
  company_comments?: string;
  incident_description: string;
  manufacturer?: string;
  model?: string;
  product_category: string;
  product_description: string;
  product_type: string;
  publication_date: string;
  report_date: string;
  report_number: string;
  sent_to_manufacturer_date?: string;
  severity: string;
  submitter_category: string;
  upc?: string;
  victim_age?: string;
}
