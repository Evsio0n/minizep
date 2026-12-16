# Contributing to minizep

Use Node.js 24 and npm. Run the fast checks from the repository root.

```sh
npm ci
npm run typecheck
npm run build
npm test
npm run demo
```

The PostgreSQL suites use **only** `MINIZEP_TEST_DATABASE_URL`. They create and drop schemas and will skip when no database is available. Use a disposable database and check the skipped count when changing persistence, search, authorization or migration behavior.

```sh
docker run --rm -d --name minizep-test -p 127.0.0.1:55432:5432 \
  -e POSTGRES_PASSWORD=ci-local pgvector/pgvector:pg17
until docker exec minizep-test pg_isready -h 127.0.0.1 -U postgres; do sleep 1; done
docker exec minizep-test psql -U postgres -c 'CREATE EXTENSION IF NOT EXISTS vector'
MINIZEP_TEST_DATABASE_URL=postgres://postgres:ci-local@127.0.0.1:55432/postgres npm test
docker stop minizep-test
```

For UI changes run `npm run ui:dev`. Reload after editing `ui/index.html`. Check both languages and a narrow screen. Use generated demo data for screenshots.

Keep pull requests focused. Explain the behavior, include a regression test for a fix, and note any migration or configuration changes. Use synthetic fixtures. Exclude tokens, real prompts, memory snapshots, database dumps and private hostnames. Follow [SECURITY.md](SECURITY.md) for sensitive reports.
