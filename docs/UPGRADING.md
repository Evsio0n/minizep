# Upgrading an existing installation

Use this checklist when upgrading from the original account and group ACL release. New installations can follow the [quick start](../README.md).

## Before changing the service

1. Back up the graph, access tables, server configuration and previous build. Restore a copy into an isolated database and point the staging service at that copy.
2. Inventory accounts with `minizep-admin user list` and review each user's grants and active tokens. Previously an administrator could access every project. The new service checks data grants for administrators too.
3. Grant access only to the projects that each administrator actually owns. For example, if Alice owns the existing project `atlas`, use the following commands with the staging database configured.

```sh
node --env-file=.env dist/cli/admin.js grants --user alice
node --env-file=.env dist/cli/admin.js grant alice atlas owner
```

An exact grant does not include subprojects. Add `'atlas/*'` separately only if Alice should own that entire subtree. Keep an operator with CLI access available during rollout.

## Stage and verify

- Run one HTTP process. The database role must be able to create tables and alter the existing token and episode tables. Do not run the test suite against a service database.
- Keep the existing embedding model and vector dimensions during the upgrade. Test `balanced` on representative searches before overriding a project or token.
- Check `GET /v1/me` and `GET /v1/groups` for a project owner, a reader and an unrelated account. Confirm readers cannot write and unrelated accounts cannot open the project.
- Historical episodes without writer metadata stay unattributed. Only new delegated credentials have parent links. Review older credentials individually.
- If enabling ZITADEL, bind existing accounts before enabling signup. Follow the [OIDC guide](ACCESS.md#zitadel-ui-sign-in) and verify the anchor login before onboarding anyone.

## Cutover and rollback

Drain writes, take a fresh backup, apply the reviewed grants and start the new build. Check `/health`, authenticated project visibility and MCP initialization before reopening access.

Older builds may ignore source restrictions or restore administrator-wide data access. Keep clients disconnected while rolling back. Revoke credentials the old build cannot constrain, restore compatible configuration and data, and verify permissions before reconnecting clients. Account for new writes and deletions after the backup.
