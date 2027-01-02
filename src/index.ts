#!/usr/bin/env node
/**
 * @fileoverview cpsc-recalls-mcp-server MCP server entry point.
 * @module index
 */

import { type AnyToolDef, createApp, z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';
import { createCpscGetRecall } from './mcp-server/tools/definitions/cpsc-get-recall.tool.js';
import { createCpscGetRecent } from './mcp-server/tools/definitions/cpsc-get-recent.tool.js';
import { createCpscSearchPenalties } from './mcp-server/tools/definitions/cpsc-search-penalties.tool.js';
import { createCpscSearchRecalls } from './mcp-server/tools/definitions/cpsc-search-recalls.tool.js';
import { createCpscSearchReports } from './mcp-server/tools/definitions/cpsc-search-reports.tool.js';
import { createCpscSearchViolations } from './mcp-server/tools/definitions/cpsc-search-violations.tool.js';
import { initCpscPenaltyService } from './services/cpsc-penalty/cpsc-penalty-service.js';
import {
  initCpscListingService,
  shutdownCpscListingService,
} from './services/cpsc-recall/cpsc-listing-service.js';
import { initCpscRecallService } from './services/cpsc-recall/cpsc-recall-service.js';
import { initCpscReportsService } from './services/cpsc-reports/cpsc-reports-service.js';
import {
  initCpscViolationsService,
  shutdownCpscViolationsService,
} from './services/cpsc-violations/cpsc-violations-service.js';

// setup selects the advertised schemas after the framework loads the server environment.
const tools: AnyToolDef[] = [];

await createApp({
  name: 'cpsc-recalls-mcp-server',
  title: 'cpsc-recalls-mcp-server',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  /**
   * Every tool is a single-shot read against CPSC endpoints — nothing gates on
   * `ctx.requestInput`, so no caller needs a session to answer a mid-handler prompt.
   * `MCP_SESSION_MODE` still overrides this at deploy time.
   */
  sessionMode: 'stateless',
  tools,
  resources: [],
  prompts: [],
  skills: 'skills',
  instructions:
    'CPSC consumer product recalls, stop-use warnings, Notices of Violation, enforcement penalties, and public incident reports from saferproducts.gov and cpsc.gov. Search recalls or stop-use warnings with cpsc_search_recalls (needs at least one filter or date bound), browse recent notices with cpsc_get_recent, inspect one notice with cpsc_get_recall, search Notices of Violation with cpsc_search_violations, check civil and criminal penalties with cpsc_search_penalties, and search unverified public incident reports with cpsc_search_reports. CPSC jurisdiction: consumer products, including child-resistant packaging for drugs and supplements, ATVs and snowmobiles, bicycle tires, and gun safes and locks; food and drugs (FDA), on-road vehicles and their tires (NHTSA), boats (USCG), pesticides (EPA), and firearms (ATF) belong to other agencies.',
  setup() {
    const { clampLimits, normalizeRecallNumbers } = parseEnvConfig(
      z.object({
        clampLimits: z.stringbool().default(true),
        normalizeRecallNumbers: z.stringbool().default(true),
      }),
      {
        clampLimits: 'CPSC_CLAMP_LIMITS',
        normalizeRecallNumbers: 'CPSC_NORMALIZE_RECALL_NUMBERS',
      },
    );
    tools.push(
      createCpscSearchRecalls(clampLimits),
      createCpscGetRecall(normalizeRecallNumbers),
      createCpscGetRecent(clampLimits),
      createCpscSearchPenalties(clampLimits),
      createCpscSearchReports(clampLimits),
      createCpscSearchViolations(clampLimits),
    );
    initCpscRecallService();
    initCpscListingService();
    initCpscPenaltyService();
    initCpscReportsService();
    initCpscViolationsService();
  },
  async teardown() {
    const results = await Promise.allSettled([
      shutdownCpscListingService(),
      shutdownCpscViolationsService(),
    ]);
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (rejected) throw rejected.reason;
  },
});
