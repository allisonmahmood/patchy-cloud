# ADR-0014 — One door for people's agents

Each instance offers one MCP server, at `/mcp`, with fixed tools. Four disclose patches progressively, `find_patches`, `open_patch`, `read_patch` and `change_patch`: an agent finds the company's patches, opens one to see the tools its builder added for agents, then reads or changes through them. The fifth, `tell_patchy`, sends Patchy's team a request or feedback about Patchy itself ([#1214](https://github.com/allisonmahmood/patchy-cloud/issues/1214)). A company whose Brain is on gets two more, `search_company_knowledge` and `save_company_knowledge` ([#1822](https://github.com/allisonmahmood/patchy-cloud/issues/1822)). There is no MCP server per patch, and no patch's own tools appear in `tools/list`, which is the same for everyone at a company.

This is hard to reverse, because clients store the URL and the tool names, and surprising, because people expect a patch to be its own server.

## Considered options

- **A server per patch.** Rejected: every new patch would need a new connection and a new consent, and a client's tool list would grow with the company.
- **One server whose tool list is every patch's tools.** Rejected: the list would differ per person and would outgrow some clients' tool limits as the company builds.
- **A server of its own for company knowledge.** Rejected: a second connection and a second consent for every person, and a memory only some of a company's agents have.
- **The knowledge tools listed everywhere, refusing where the Brain is off.** Rejected: agents would be told to keep knowledge where they can't, and people would hear of a feature their company doesn't have.

## Consequences

One connection reaches every patch a person can open, everyone at a company gets the same list, and every agent gets the newest door with each deploy, with nothing to install. The list is cached privately and for an hour, because it depends on the company, so agents learn that the Brain is on within the hour, or at once in a new conversation in most clients. In exchange, using a patch takes one more hop, `open_patch`, before its first call. Confirmation stays the client's: `read_patch` is marked read-only and `change_patch` destructive, so a client's "always allow" on `change_patch` approves every patch's changes at once.

Decided on the [Patchy MCP map](https://github.com/allisonmahmood/patchy-cloud/issues/730) ([#735](https://github.com/allisonmahmood/patchy-cloud/issues/735)), implemented by [#851](https://github.com/allisonmahmood/patchy-cloud/issues/851).
