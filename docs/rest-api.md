# REST API v1

A DM2-style HTTP API for scripted clients. It is a thin layer over the same job
service the MCP tools use (`lib/mcp/job-service.js`, `lib/mcp/spawn-helpers.js`),
so a submission is validated and turned into a job exactly as `spawn_analysis`
would, and results come from the same redis job registry.

The API is off by default. Set `"rest_api_enabled": true` in `config.json` and
restart. The routes are served from the MCP HTTP server, on `mcp_port`
(default 7016), under `/api/v1`.

## Configuration

All keys are optional except `rest_api_enabled`.

| Key | Default | Meaning |
| --- | --- | --- |
| `rest_api_enabled` | `false` | Mount the API. |
| `rest_api_max_body_bytes` | 6291456 | Largest request body. Larger requests get 413. |
| `rest_api_max_alignment_chars` | 5242880 | Largest `alignment` string. |
| `rest_api_max_tree_chars` | 1048576 | Largest `tree` string. |
| `rest_api_key_job_limit` | 100 | Jobs a new key may submit over its lifetime (DM2 `api_request_limit`). |
| `rest_api_key_ttl_sec` | 1728000 | Key lifetime in seconds (DM2 `api_expires_in_sec`). |
| `rest_api_key_per_min` | 30 | Requests per minute per key on authenticated routes. |
| `rest_api_ip_per_min` | 120 | Requests per minute per client IP on every route. |
| `rest_api_issue_per_hour_per_ip` | 5 | Keys that one IP may request per hour. |
| `rest_api_issue_token` | unset | If set, `issueKey` requires `Authorization: Bearer <token>`. |
| `rest_api_recaptcha_secret` | unset | If set (and no issue token), `issueKey` verifies the reCAPTCHA token in `cap`. |
| `rest_api_open_issuance` | `false` | Allow `issueKey` with neither of the above (per-IP limit only). |

`issueKey` answers 503 until one of the last three is configured. Per-IP limits
use `req.ip`. Behind a reverse proxy, list the proxy's address in
`trusted_proxies` (default: loopback only); otherwise every client shares the
proxy's address.

Limits are counted in redis, so they are shared by all workers and survive
restarts. API keys are stored as SHA-256 hashes.

### Scheduling API jobs separately

Jobs submitted through this API carry the submission source `api` (the web
application submits as `web`, MCP as `mcp`). The source is always recorded as
the scheduler job comment, `source=api`. Under SLURM it can also select a QOS,
so API jobs can be capped, prioritised and reported apart from interactive
ones:

```json
"slurm_qos_by_source": { "api": "dm-api" }
```

With this set, API jobs are submitted with `--qos=dm-api`; every other source
keeps the association's default QOS. The QOS has to exist and be allowed for
the account the server submits as, or `sbatch` rejects the job:

```sh
sacctmgr add qos dm-api GrpTRES=cpu=512
sacctmgr modify user <service user> set qos+=dm-api
```

Then `squeue --qos=dm-api` and `sacct --qos=dm-api` list API jobs only, and
`sacctmgr modify qos dm-api set ...` changes their limits without a server
restart. A value that is not a plain QOS name is ignored.

## Authentication

Send the key as `X-API-Key: <key>`, `Authorization: Bearer <key>`, or
`"api_key"` in the JSON body (the DM2 form). `status`, `results`, `methods` do
not need a key; a job id (96 random bits) is the capability for reading a job.

## Endpoints

### POST /api/v1/submit

Requires a key. JSON body:

| Field | Notes |
| --- | --- |
| `method` | Required. Case-insensitive: `FEL`, `CONTRAST-FEL`, `ABSREL`, `BUSTED`, `RELAX`, `MEME`, `SLAC`, `FUBAR`, `FADE`, `GARD`, `BGM`, `MULTIHIT`, plus the v3 methods (`prime`, `nrm`, `bstill`, `difFubar`, `hivtrace`, `axomeme`). See `GET /methods`. |
| `alignment` | Required. FASTA or NEXUS text. |
| `tree` or `nwk_tree` | Newick string, with branch labels where the method needs them. |
| `gencodeid` | Genetic code id, as in DM2. |
| `params` | Object of method parameters (names as in `GET /methods`). |
| other fields | Passed through as parameters, so DM2 field names such as `ds_variation` work. `params` wins on conflict. |

`mail`, `datatype`, `fileExtension`, `original_extension` and `analysis_type`
are DM2 fields with no v3 meaning. They are accepted and listed in the
response's `ignored`.

Response 200:

```json
{
  "time_stamp": "2026-12-07T12:00:00.000Z",
  "id": "5446bc0d355080301f18a8c6",
  "method": "fel",
  "status": "pending",
  "url": "/api/v1/results/5446bc0d355080301f18a8c6",
  "status_url": "/api/v1/status?id=5446bc0d355080301f18a8c6",
  "warnings": [],
  "ignored": []
}
```

Errors: 400 (`error`, and `details` for validation failures, identical to the
MCP tool's), 401 invalid key, 403 expired key, 413 over a size limit, 429 job
quota or rate limit (with `Retry-After` for rate limits). A rejected or failed
submission does not use up quota.

### GET /api/v1/status?id=ID  (also /status/ID)

```json
{ "id": "...", "status": "running", "url": "/api/v1/results/...", "current_status": "..." }
```

`status` is the value in the job registry (`queued`, `running`, `completed`,
`aborted`, ...). `error` is present for failed jobs. 404 for an unknown job.

### GET /api/v1/results/ID

The HyPhy result JSON, exactly as `get_job_results` returns it. 409 with the
current `status` while the job is not complete, 404 for an unknown job.

### GET /api/v1/methods

The methods, their parameters and defaults, and the accepted method-name aliases.

### POST /api/v1/issueKey

See Configuration for how this is gated. Response:

```json
{ "api_key": "dm_...", "created": "...", "expires": "...", "job_request_limit": 100 }
```

The key is shown once; only its hash is stored.

### POST /api/v1/keyInfo

Body `{"api_key": "..."}` (or a header). Returns `state` (`valid`, `expired`
or `exhausted`), `created`, `expires`, `job_request_limit`, `job_request_made`,
`job_remaining` and `associated_job_ids` (objects with `id`, `method`,
`time_stamp`).

## Example

```sh
KEY=$(curl -s -XPOST -H "Authorization: Bearer $ISSUE_TOKEN" https://host/api/v1/issueKey | jq -r .api_key)
curl -s -XPOST -H "X-API-Key: $KEY" -H 'content-type: application/json' \
  -d "$(jq -n --rawfile a aln.fasta --rawfile t tree.nwk '{method:"FEL",alignment:$a,tree:$t}')" \
  https://host/api/v1/submit
curl -s "https://host/api/v1/status?id=$ID"
curl -s "https://host/api/v1/results/$ID" > fel.json
```

## Differences from DM2

- `fastaLoc` (server fetches the alignment from a URL) is not supported: it is
  a server-side request forgery risk. Send the text in `alignment`.
- Responses use 400/401/403/413/429 instead of DM2's 500 for key errors, and
  429 for an exhausted quota.
- `status` takes the job id from the query string (DM2 read a GET body) and
  no longer needs `method`. Job ids are v3 ids; DM2 ids do not resolve.
- `status` values are the v3 registry values, and there is no `completion` time.
- `url` is a relative path to the JSON results, not a DM2 web page.
- `issueKey` returns a JSON object, not a quoted string, and is gated by a
  token, reCAPTCHA or explicit opt-in (DM2: reCAPTCHA only; `api_dev_mode`
  bypass is not provided). `keyInfo` returns hashed-key records only.
- New: `results`, `methods`, header authentication, per-key and per-IP rate
  limits, size limits (DM2 had a 625000-byte file cap checked via HEAD).
- DM2's per-method required-field checks are replaced by the MCP validation
  (alignment, codon frame, tree labels), and its other required fields now
  fall back to method defaults.
- `mail` is ignored: v3 has no completion e-mail.
- Method set follows v3 (adds PRIME, NRM, B-STILL, difFubar, HIV-TRACE,
  AxoMEME; DM2's separate `/contrast_fel` URL is not reproduced).
- No cancel endpoint (DM2 had none on the API either).
