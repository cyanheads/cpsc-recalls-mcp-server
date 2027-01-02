# cpsc-recalls-mcp-server - Directory Structure

Generated on: 2027-01-02 01:40:33

```text
cpsc-recalls-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── cpsc-recalls-guide/
│       └── SKILL.md
├── src/
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── cpsc-get-recall.tool.ts
│   │       │   ├── cpsc-get-recent.tool.ts
│   │       │   ├── cpsc-search-penalties.tool.ts
│   │       │   ├── cpsc-search-recalls.tool.ts
│   │       │   ├── cpsc-search-reports.tool.ts
│   │       │   └── cpsc-search-violations.tool.ts
│   │       ├── count-paging.ts
│   │       ├── markdown-escape.ts
│   │       ├── matches-upc.ts
│   │       ├── recall-notice.ts
│   │       ├── recall-product.ts
│   │       └── text-match.ts
│   ├── services/
│   │   ├── cpsc-penalty/
│   │   │   ├── cpsc-penalty-service.ts
│   │   │   └── types.ts
│   │   ├── cpsc-recall/
│   │   │   ├── cpsc-listing-service.ts
│   │   │   ├── cpsc-recall-service.ts
│   │   │   ├── csv-parser.ts
│   │   │   ├── normalize-text.ts
│   │   │   ├── remedy-options.ts
│   │   │   └── types.ts
│   │   ├── cpsc-reports/
│   │   │   ├── cpsc-reports-service.ts
│   │   │   └── types.ts
│   │   └── cpsc-violations/
│   │       ├── cpsc-violations-service.ts
│   │       ├── types.ts
│   │       └── xlsx-parser.ts
│   └── index.ts
├── tests/
│   ├── fixtures/
│   │   ├── penalties-sample.json
│   │   ├── recalls-listing-sample.csv
│   │   ├── reports-recall-first.csv
│   │   ├── reports-sample.csv
│   │   ├── violations-sample.xlsx
│   │   └── warnings-listing-sample.csv
│   ├── prompts/
│   ├── resources/
│   ├── scripts/
│   │   └── packaging-agent-docs.test.ts
│   ├── services/
│   │   ├── cpsc-penalty/
│   │   │   └── cpsc-penalty-service.test.ts
│   │   ├── cpsc-recall/
│   │   │   ├── cpsc-listing-service.test.ts
│   │   │   ├── cpsc-recall-service.test.ts
│   │   │   ├── csv-parser.test.ts
│   │   │   └── normalize-text.test.ts
│   │   ├── cpsc-reports/
│   │   │   └── cpsc-reports-service.test.ts
│   │   └── cpsc-violations/
│   │       ├── cpsc-violations-service.test.ts
│   │       └── xlsx-parser.test.ts
│   ├── tools/
│   │   ├── advertised-text.test.ts
│   │   ├── count-paging.test.ts
│   │   ├── cpsc-get-recall.tool.test.ts
│   │   ├── cpsc-get-recent.tool.test.ts
│   │   ├── cpsc-search-penalties.tool.test.ts
│   │   ├── cpsc-search-recalls-filters.test.ts
│   │   ├── cpsc-search-recalls.tool.test.ts
│   │   ├── cpsc-search-reports.tool.test.ts
│   │   ├── cpsc-search-violations.tool.test.ts
│   │   ├── markdown-escape.test.ts
│   │   ├── markdown-rendering.test.ts
│   │   ├── recall-notice.test.ts
│   │   └── text-match.test.ts
│   └── linear-time.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
