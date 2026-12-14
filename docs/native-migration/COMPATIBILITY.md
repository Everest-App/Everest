# Data and npm compatibility

This is a source-based compatibility design. The only executed restoration used synthetic data in memory; no production backup, restore, or migration was performed.

## Existing profile and persistence

Source: [database.ts](../../apps/desktop/src/main/storage/database.ts), [main.ts](../../apps/desktop/src/main/main.ts), [plugin-service.ts](../../apps/desktop/src/main/services/plugin-service.ts), renderer stores/layout.

The authoritative database path is `path.join(app.getPath('userData'), 'data', 'everest.db')`. Resolve the selected Electron profile, not an assumed product-name directory. Typical locations are `~/Library/Application Support/<app-name>/data/everest.db` on macOS and `%APPDATA%\<app-name>\data\everest.db` on Windows; these are examples, not detected user paths. Development/legacy names can differ.

Electron uses sql.js: SQLite is held in memory, then `db.export()` overwrites the whole disk file synchronously. Dirty data autosaves every **5 seconds**, with a final save on quit. Collection mutations sometimes force saves; environment mutations generally mark dirty. The existing architecture note claiming 30 seconds is stale. Copying a disk file while Electron has unsaved in-memory changes does not capture those changes.

`main.ts` also runs an old-name profile-copy routine at module load: it searches `everest-desktop`, `Everest`, `everest`, copies `data` and `Local Storage` with `force: true`, and writes `.migrated`. Do not import or launch this entry point for an audit, reuse that algorithm in Native, or treat its marker as a Native migration version.

| Persistence | Stored data | Compatibility implications |
| --- | --- | --- |
| `_migrations` | id, unique filename, applied timestamp | Existing version is a set of applied migration filenames, not `PRAGMA user_version`. |
| `history` | id/timestamp/method/URL, complete request/response JSON, status/duration | Preserve all rows; UI listing limits are not a migration retention policy. |
| `collections` | id/name/description, variables JSON, timestamps, two script columns | Preserve non-script fields, IDs and flags. Script columns stay only in original immutable backup. |
| `collection_items` | collection/parent IDs, name/type/sort order, request JSON, two script columns | Request JSON is the payload boundary; preserve unknown non-script keys rather than reconstructing only current known fields. |
| `environments` | id/name, variables JSON, timestamps | Preserve `enabled`, `secret`, values, unknown variable attributes. `secret` is a flag, not encryption. |
| `global_variables` | single row id=1, variables JSON | Preserve disabled entries and unknown JSON fields. Runtime loading gap must not cause data loss. |
| `runner_sessions` | config/state/progress/variable snapshot JSON, timestamps | Schema exists; no operational persistence path found. Preserve source data opaquely; do not promise resume support. |
| Chromium Local Storage | `everest-theme`, `response-panel-height`, `sidebar-panel-width` | Theme and dimensions are outside SQLite. Use an isolated Electron helper in a later phase to read a copied profile, or explicit settings export; do not naïvely parse LevelDB as JSON. |
| `<userData>/plugins/*.json` | manifest/enabled/settings/code | Preserve original files and metadata; no plugin code execution/import into an active Native script engine. |
| In-memory stores | tabs, selected environment, runner results, protocol state, mock routes | No persistence found; do not claim these settings can be recovered from a nonexistent DB table. |

The four migrations are [001-init.sql](../../apps/desktop/src/main/storage/migrations/001-init.sql) (history), [002-collections-environments.sql](../../apps/desktop/src/main/storage/migrations/002-collections-environments.sql) (collections/items/environments/globals), [003-collection-scripts.sql](../../apps/desktop/src/main/storage/migrations/003-collection-scripts.sql) (script columns), and [004-runtime-state.sql](../../apps/desktop/src/main/storage/migrations/004-runtime-state.sql) (runner_sessions).

Only `collection_items.collection_id` declares a foreign key. `parent_id` has no declared foreign key and `PRAGMA foreign_keys=ON` is not set by the database initializer. `runMigrations` runs SQL then records the filename without a wrapping transaction. New migration design must detect orphan/cyclic structures, unknown migration names, malformed JSON and partially applied schemas, rather than assume constraints guaranteed clean data.

## Copy-based migration and recovery protocol

Implement this in the later storage phase; it is not executable migration tooling in this audit.

1. Require a clean Electron shutdown so its in-memory DB is flushed. Select source profile explicitly. Reject source/destination equality after canonicalization; Native's default development profile must be distinct (for example, an `Everest Native Dev` application directory).
2. Create a unique timestamped backup directory containing `data/everest.db`, copied Local Storage and plugins when present. Record relative names, sizes and SHA-256 hashes, source revision/application version when known, and missing components in a manifest. Never overwrite an older backup. Treat original content as private; no network upload or raw values in diagnostics.
3. Work only on a staging copy. Read schema, `_migrations`, table/column presence, `PRAGMA integrity_check`, relationship graph and JSON validity before conversion. Accept supported known prefixes of migrations 001–004, upgrading only the copy. Unknown/newer schema or inconsistent migration state stops conversion with a recoverable report; never run guessed DDL on source.
4. Preserve IDs, names, timestamps, hierarchy/sibling order, request/body/auth data, variables and history. Keep unknown **non-script** JSON fields in the Native persisted payload or an explicit non-executable compatibility envelope. Keep unsupported metadata only with a visible diagnostic and original backup.
5. Drop Postman pre-request/test instructions from Native's working domain/schema and UI. Count ignored event entries at collection/folder/request levels for JSON imports. For database imports, report nonempty script fields separately, since concatenated script strings cannot reconstruct the original event-entry count. Original scripts remain solely in the immutable Electron backup, never executed or exposed as Native editors.
6. Write the target DB transactionally. Use Native-owned schema versioning and a migration journal separate from Electron's `_migrations`. Commit only after row counts, ID graph, JSON data checks and integrity checks pass. Close DB handles, then atomically activate the staging profile on the same filesystem. Keep the prior Native profile intact until activation succeeds.
7. On failure/interruption, leave Electron/source backup untouched; discard or quarantine only the incomplete staging profile with diagnostics. Retry from the same verified source backup. Test failures before/after transaction commit and before activation; avoid duplicate imports.
8. Rollback means quit Native and reopen unchanged Electron using its original profile. To restore a damaged Electron disk file, quit both apps, preserve the damaged profile, verify backup hashes/integrity, restore the matched snapshot, then relaunch. Do not reverse-migrate Native changes into Electron or merge profiles silently.

Unknown/malformed data must be reported by table/row ID and field path without disclosing secret values. A report distinguishes imported, preserved opaque, ignored scripts, unsupported, and rejected records. Native should not silently fix/drop unrelated fields.

The audit suite verifies that all four SQL migrations apply to a new synthetic DB, all seven tables including tracking survive `db.export()`/reopen, and unknown request JSON survives current collection reads. It does **not** verify filesystem atomicity, crash recovery, older profiles, real LevelDB extraction, or compatibility with a Rust SQLite driver.

## npm API: retain the existing package independently

Source: [package.json](../../packages/core/package.json), [index.ts](../../packages/core/src/index.ts), [types.ts](../../packages/core/src/types.ts), [constants.ts](../../packages/core/src/constants.ts).

`@everest/core@0.1.0` exports types/constants/utilities, not the desktop HTTP engine or Runner. Public families are:

- Request/response, collection/environment/history/tab, protocol, plugin/mock, Electron bridge, script/runtime/runner/report types.
- `IPC_CHANNELS`, request defaults, `HTTP_METHODS`, `BODY_TYPES`, `AUTH_TYPES`, `CODEGEN_TARGETS`, status colors.
- `interpolateVariables`, `interpolateRequestConfig`, `interpolateWithWarnings`, `interpolateString`, `interpolateStringWithOverrides`, `interpolateRequestConfigWithOverrides`, `InterpolationWarning`.
- `VariableResolver`, CSV `parseCsv`/result/error types.
- `extractScriptsFromEvents`, `mergeScripts`, `scriptToExecArray`, `buildPostmanEvents`, `ExtractedScripts`. These are data helpers, not a script runtime.

Package metadata selects `dist/cjs/index.js` for `require`, `dist/esm/index.js` for `import`, and `dist/esm/index.d.ts` for types. Both TS configurations use `module: Node16`; the package does not declare `type: module`. The observed `dist/esm` JavaScript is CommonJS (`require`/exports), so the directory name is not evidence of native ESM emission. Node dynamic import works through interop in this environment; browser/bundler compatibility needs separate verification. Same-named generated `.js` files also exist under `src`; changing resolution/build cleanup is outside this audit.

Decision: preserve the package, exports, declarations and release process during the first Native phases. Rust duplicates behavior against shared fixtures; it does not replace npm entry points with a desktop binary. No `napi-rs` binding is needed to start. Reconsider bindings only with concrete reuse benefit, verified per-target packaging, API/type contract tests and explicit versioned breaking changes where necessary. Retaining existing TS script-related types/helpers does not make Native execute scripts.

Executed: Node CommonJS and dynamic import smoke tests; `npm pack --dry-run --ignore-scripts --json -w packages/core` reports 29 entries, 20,508 packed bytes, 118,490 unpacked bytes for **existing local build outputs**. No tarball was written or published, and this is not a desktop bundle-size measurement. Fresh isolated installation, source/declaration rebuild consistency and macOS Intel/Windows execution remain unverified.
