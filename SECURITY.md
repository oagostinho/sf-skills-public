# Security policy

## Reporting a vulnerability

On the project's GitHub repository, open the **Security** tab and select **Report a vulnerability** to send details privately.

If the **Report a vulnerability** button is missing or the link does not open a form, open a GitHub issue that only asks the maintainer for a private contact channel, without any details of the problem.

Include the command you ran, the source type (`demo`, `sfdx`, `snapshot` or `live`), what happened and what you expected. Never include an access token, a snapshot of a real org or record data in a report.

Fixes are made on `main` and ship in the next release. Only the latest release is supported.

## What counts

The tool is meant to be read-only against Salesforce and to keep credentials out of its output. Reports of the following are especially useful:

- a request that can create, update or delete data or metadata in an org;
- an access token sent to a host that is not an https Salesforce host, or written to a snapshot, a file or the output;
- `rest-get`, `soql-run` or `sosl-run` reaching a path or statement outside their documented limits;
- a crafted SFDX project, zip or snapshot that makes the CLI write outside the paths given to `--output` or `--save`, or injects script into an exported HTML or SVG file.

## What the tool does not protect

- Snapshots can identify an org or a person through the instance URL, an absolute project path containing a username, permission-set names, field descriptions, and annotation text. Use the demo or an invented fixture for public reports.
- On systems with POSIX permissions, new snapshots and single-file reports grant access only to the owner. Existing files keep their permissions.
- `soql-run`, `sosl-run` and `rest-get` return real record data to the calling agent, with the access of the logged-in user.
