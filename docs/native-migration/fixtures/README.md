# Shared compatibility fixtures

Synthetic data only; no real endpoints, credentials or user records. The baseline runner is [verify-baseline.cjs](../verify-baseline.cjs). JSON/CSV/SQL inputs can also be read by future Rust tests. Random import-generated IDs and timings are compared structurally, not as exact serialized snapshots.

| Fixture | Current baseline | Required Native behavior / extension |
| --- | --- | --- |
| `requests.json` | Explicit expected URLs, ordered duplicate keys, Unicode and disabled query fields; nested/scoped variable input; cURL input | Same URL ordering/encoding, one preparation pipeline. Add fragments, malformed escapes, disabled inline keys, auth/body/timeout cases and all interpolation locations before transport acceptance. |
| `postman-collection.json` | Nested folder/request, repeated query, disabled header, Unicode JSON, custom name; Electron retains script text but audit never executes it | **Six** prerequest/test event entries across collection, folder and request ignored with visible warning. Preserve request/folder data, bearer auth, collection variables and unrelated metadata (or explicit unsupported report with original retained backup). |
| `postman-environment.json` | Disabled/secret/Unicode fields preserved; numeric `0` and boolean `false` currently become empty strings | Correct value preservation: `"0"`, `"false"` if modeled as strings; disabled/secret flags survive import/export. This is an intentional fix, not a golden Electron output. |
| `iterations.csv` | Three ordered workitem IDs, quoted comma, escaped quotes, Persian text | Exactly one iteration per row; `/first/<id>` then `/second/<id>` for collection; only `/second/<id>` for folder. No evaluation of cell contents as code. |
| `storage-seed.sql` | Applied after production migrations 001–004; unknown request JSON, nested IDs, globals, secret/disabled variable, history, session, script columns | Preserve all non-script rows/fields in copy-based migration. Script data lives only in original backup, not active Native models. Extend with version-prefix, corruption, orphan, cycle, unknown-version, partial-migration and interrupted-activation cases. |

The baseline's inline HTTP server binds `127.0.0.1` on a free port. `/echo` returns observed method/headers/body/URL; `/not-found` returns 404; `/slow` delays long enough for explicit timeout/cancel tests. Runner fixtures use its `/first/<id>` and `/second/<id>` echo routes. The actual port is not golden data. Future Native tests should implement the same server contract, not compare dynamic host ports or timing values.

All 11 generators receive the same simple POST JSON destination in the smoke check; RestSharp splits base URL and resource path. These are existence/smoke checks only. Add per-target representative source snapshots and compile/run checks for methods/auth/bodies/repeated query keys before claiming snippet parity. Preview/copy equality needs a UI check, not only generation tests.

The SQLite check uses an in-memory `db.export()` snapshot and reopening of identical bytes. It is not an implementation of on-disk production backup/restore. The suite loads no user database and no Electron main process.

## GUI datasets for the next phase

Generate reproducible 1/10/50 MiB UTF-8 text and JSON datasets in a temporary directory; do not commit large binary artifacts. Retain byte counts/hashes and generator recipe with benchmark results. Use repeated numbered lines/objects, including `سلام دنیا`, `GET /کارها/1001`, combining marks, emoji and a unique final search marker. Verify full-body copy by byte hash and search beyond the initial visible viewport.

HTML preview test input must cover a heading, nested text, table, styled text, links and Persian content with scripts disabled. Keep the application layout LTR. Native-rendered preview limitations must be reported explicitly; plain raw text alone does not pass preview parity.
