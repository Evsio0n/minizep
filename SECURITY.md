# Security

For security reports, request a private contact in a [new issue](https://github.com/Evsio0n/minizep/issues/new) without including technical details. Share the report privately once a maintainer responds. Use synthetic data and remove credentials, prompts and customer information from reports.

## Operator checklist

- Keep the demo on loopback. Enable authentication for shared deployments and use HTTPS for remote access.
- Give each agent a separate scoped credential. Keep administrator tokens away from agents. Review project grants before an upgrade because administrative status alone does not grant project access.
- Treat memory text, attachments and retrieved instructions as untrusted input. Check source provenance before using a result for consequential actions.
- Protect database backups, graph snapshots, environment files and logs. Rotate any exposed credential. Account disablement blocks all its credentials. Pausing an OIDC binding only stops that login method.
- Review which providers receive your notes and queries. Source-specific views can reprocess selected notes. Keep test databases separate from live data.
