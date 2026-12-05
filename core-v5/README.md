# Botling v5 core

Phase 1 runs on macOS or Linux with Node 24.2+ and a single daemon per state directory.

```sh
npm ci
npm test
npm run check:loc
npm start
```

The daemon defaults to `~/.botling-core-v5`, `botling.sock` in that directory, and HTTP on
`127.0.0.1:4177`. Set `BOTLING_STATE_DIR` and `BOTLING_PORT` to override those defaults. The
state directory must be private to the daemon user. The Mock engine writes a report for each
completed work item. On restart the daemon resumes the queue and marks interrupted running
items failed, since an external engine may already have acted on them.

For local clients the Unix socket accepts `Host: localhost`:

```sh
curl --unix-socket ~/.botling-core-v5/botling.sock http://localhost/api/bots \
  -H 'Content-Type: application/json' -d '{"id":"demo","name":"Demo"}'
```

Set `BOTLING_ACCESS_JSON` to require Cloudflare Access JWTs on every HTTP request. Keep the
Unix socket for local administration. Only configure a Tunnel to this port with Access mode
enabled. Example configuration with placeholder issuer, audience, and JWT subjects:

```json
{
  "issuer": "https://team.cloudflareaccess.com",
  "audience": "application-audience",
  "grants": [
    {"subject": "access-subject-id", "projectIds": ["demo"], "permissions": ["reply"]},
    {"subject": "operator-subject-id", "projectIds": ["demo"], "permissions": ["approve"]}
  ]
}
```

| Method and path | JSON body or response |
| --- | --- |
| POST `/api/bots` | `{id, name}` (local only) |
| GET `/api/bots/:id/snapshot` | Project, 100 recent messages, active workers, pending approvals |
| POST `/api/bots/:id/messages` | `{requestId, text}` (requires reply grant) |
| POST `/api/bots/:id/workers` | `{requestId, task}` (local only) |
| POST `/api/bots/:id/approvals` | `{kind, prompt}` (local only) |
| POST `/api/approvals/:id` | `{kind:"reply", version, text}` or `{kind:"approve", version, decision:"allow"\|"deny"}` |
| GET `/api/events` | SSE. On `ready` or `refresh`, fetch snapshots. On `changed`, fetch snapshots for the listed project IDs. |

A repeated message or dispatch with the same request ID and payload returns the original
record. Reusing that request ID with a different payload returns 409. Approval rights follow
the stored card kind. Repeating the same version and decision as the original actor returns
the recorded result.

Trusted in-process code calls `daemon.plugins.load(manifest, handlers)` to register and activate
a revision, `dispatch(commandId, input)` to run a command and `activate(pluginId, revision)` to
select a previous revision. Phase 1 indexes all six slots in memory and executes command
handlers. UI, MCP tool and hook bindings and the three production engine adapters are later
integration points.
