---
section: Changed
---
- **Every served tool description is bilingual, "<English> / <French>" (Cloud MCP; mcp-standard C-19; task k17adhp6pnh5sg64thkqjrn76x8hwwqz).** The French half is one short sentence giving the tool's trigger ("À utiliser quand ..."), read from `mcp-server/src/descriptionsFr.ts` and composed in one place, `defineTool` (`mcp-server/src/registerTool.ts`). No tool is exempt and every description fits the 2048-byte metadata budget. The English half is unchanged except for `billing_summary_by_project`, whose EXAMPLE sentence moved word for word into the description of its `project` parameter. Tests: `mcp-server/test/c19-bilingual-descriptions.test.ts`.
