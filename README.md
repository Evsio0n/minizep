# minizep

[Noncommercial license](#license) · [简体中文](README.zh-CN.md) · [API](docs/API.md) · [Access control](docs/ACCESS.md) · [Deployment](docs/DEPLOY.md)

**Project memory for AI agents, with a history you can query.** Connect Claude Code, Codex or another MCP client to the same graph. Each fact links back to the notes that support it.

Suppose the team moved from Redis to PostgreSQL on Monday, but the migration note arrived on Thursday. Two timestamps let you ask different questions.

| Question | Query |
| --- | --- |
| What was running on Tuesday, given everything we know now? | Set `at` to Tuesday. |
| What would the assistant have reported on Tuesday? | Set both `at` and `as_of` to Tuesday. |
| Why did the answer change? | Follow the fact's episode references to the original notes. |

**Upgrading an existing server?** Review the [permission changes and rollback checklist](docs/UPGRADING.md) first.

## Try it locally

Use Node.js 24 and npm. The demo uses a scripted extractor and hash embeddings. It needs no API keys, database or GPU.

```sh
git clone https://github.com/Evsio0n/minizep.git
cd minizep
npm ci
npm run demo
npm run ui:dev
```

Open the [graph explorer](http://127.0.0.1:8788/ui). Select a node to inspect its facts, change the time controls, or pinch to zoom on a phone. Demo data resets on restart. For the login flow, restart with `MINIZEP_UI=1 npm run ui:dev` and use one of the temporary tokens printed in the terminal.

## Connect an agent

Choose one transport. Use **stdio** for a single local client or **HTTP** for shared access with project permissions. Configure your models first.

```sh
npm run build
cp .env.example .env
chmod 600 .env
```

Edit `.env` with the model names, credentials and endpoints for your providers. Extraction uses a Chat Completions endpoint. Embeddings use an OpenAI-compatible endpoint. The example shows where each base URL ends. Notes and queries may leave your machine when you configure remote providers.

### Local stdio

Use absolute paths in the client's MCP configuration. The local process has full access to its graph. Run only one writer per snapshot file.

```json
{
  "mcpServers": {
    "minizep": {
      "command": "node",
      "args": ["--env-file=/absolute/path/minizep/.env", "/absolute/path/minizep/dist/server/mcp.js"]
    }
  }
}
```

### Shared HTTP server

For persistent accounts, set `MINIZEP_DATABASE_URL` to a PostgreSQL database with the `vector` extension enabled. Set `MINIZEP_EMBED_DIMS` to the embedding model's output size **before the first database initialization**.

```sh
node --env-file=.env dist/cli/admin.js user add alice --admin
node --env-file=.env dist/server/http.js
```

1. Store Alice's first token securely. Sign in to [the local UI](http://127.0.0.1:8787/ui) with it.
2. In **Connections**, create a separate token for each agent. Start with a reader for `alice`. Give writer access only to clients that should record memories.
3. Configure Streamable HTTP at `http://127.0.0.1:8787/mcp?group=alice` using the agent token as a Bearer credential. Call `list_groups` to verify access, then `search_facts` to retrieve memories.

Keep the service on loopback unless you have a trusted network and TLS. The [access guide](docs/ACCESS.md) covers ZITADEL sign-in and optional organization-restricted signup. MCP OAuth has [separate configuration](docs/MCP-SOURCES.md). Platform administrators need explicit project grants. This is application-level access control in one deployment.

## How it works

- **Ingest** turns an episode into entities and relationships. Each relationship can have a validity interval and a separate record of when the system knew it. Extraction errors can occur. Inspect the underlying episode before acting on a fact.
- **Retrieve** combines lexical and vector results using reciprocal rank fusion. Start with `balanced`, or select `recall` for broader matches. A token preference takes precedence over its project.
- **Inspect** the graph, timeline, source labels and failed jobs in the web UI. Source labels describe credentials and are not proof of which model ran. UI filters do not grant access.
- **Store** a single-user graph as a JSON snapshot, or use PostgreSQL and pgvector for persistent accounts and database search. MCP sessions live in one server process.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for tests and [SECURITY.md](SECURITY.md) for private reporting. The [memory guide](docs/MEMORY-GUIDE.md) describes the agent tools. Linux deployment examples live in [deploy](deploy/) and [docs/DEPLOY.md](docs/DEPLOY.md).

minizep is an independent TypeScript project inspired by [Graphiti](https://github.com/getzep/graphiti) and the [Zep temporal knowledge graph paper](https://arxiv.org/abs/2501.13956).

## License

minizep is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE). You may use, modify and redistribute it for purposes permitted by the license. When distributing copies, include the license text or its URL and preserve any required notices.

**Commercial use outside the license's permitted purposes requires a separate license.** This includes running a paid hosted service, embedding minizep in a commercial product or using it for internal business operations. See [Noncommercial Organizations](LICENSE#noncommercial-organizations) for the organizations expressly covered by the license.

To discuss commercial licensing, [request a private contact from the maintainer](https://github.com/Evsio0n/minizep/issues/new?title=Commercial%20licensing%20inquiry). Keep confidential business details out of the public issue.
