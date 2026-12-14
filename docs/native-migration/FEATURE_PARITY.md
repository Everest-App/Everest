# Feature parity inventory

Audited revision/date and execution environment: [README](README.md), [validation](VALIDATION.md). This is an Electron inventory, not a claim that Native features are complete.

## Classification

| Code | Required classification | Meaning |
| --- | --- | --- |
| V | Implemented and verified | The specifically described behavior passed an executed characterization or existing test. Does not imply complete UI or platform verification. |
| I | Implemented but insufficiently tested | Executable source/wiring exists; interactive or comprehensive regression evidence is missing. |
| P | Partially implemented | A concrete missing path, placeholder, or inconsistent behavior was found. |
| N | Requested but not implemented | No implementation found in inspected source. Still required where the migration specification explicitly mandates it. |
| X | Intentionally excluded from Native Everest | Postman script runtime and associated UI/results. Electron is preserved. |

Evidence abbreviations in the tables link directly to source. `B` means the new [baseline suite](verify-baseline.cjs); `U` means the 17 URL tests; `C` means the 15 renderer cURL tests; `BDD` means seven scenarios using an in-memory DB. UI behavior was source-inspected, not interactively verified. Every Native criterion below is **pending**.

## Requests, variables, and authentication

| ID | Feature | State | Source evidence / verification | Native acceptance criterion |
| --- | --- | --- | --- | --- |
| H01 | GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD selection | I | [constants], [executor]; B exercises GET/POST only | All seven methods reach a loopback server correctly. |
| H02 | POST JSON, bearer auth, response body/status/time/size | V | [executor]; B echoes Unicode body and auth, checks byte size | Same payload/headers and correct response metrics; retain editable versus resolved models. |
| H03 | XML/raw body and URL-encoded fields | I | [body], [executor], [types] | Echo exact XML/raw bytes and repeated enabled form fields. |
| H04 | Multipart Form Data | P | [executor] uses `URLSearchParams`; [body] exposes text fields | Implement actual multipart with deterministic text fixtures; flag the intentional correction of the text shim. |
| H05 | Binary body/file upload | P | [body] shows “select file” text with no picker; executor has no binary branch | Required capability in specification; implement real file selection/byte transport, not a parity claim about Electron. |
| H06 | Basic auth and header API key | I | [executor] builds headers | Verify Basic Unicode credentials, enabled headers, header API-key behavior. |
| H07 | Query API key and OAuth2 | P | [auth-service] implements helpers, but [executor] only applies bearer/basic/header API key; no OAuth fetch IPC found | Preserve saved config; wire token use/fetch and query injection through one resolved request pipeline. |
| H08 | In-flight timeout and cancellation at executor layer | V | [executor]; B observes timeout rejection and external abort | Structured timeout/cancel errors; promptly release sockets; cancel per execution ID. |
| H09 | Consistent five-minute default and UI error classification | P | [request-ipc] omits timeout; [request-service] sets 30 s; [urlbar] matches error strings | Native default 300,000 ms per specification; distinguish HTTP failure/network/timeout/cancel. |
| H10 | Duplicate query prevention | V | [url-builder], [url-tests]; U and B | Central builder agrees with Send, Runner, cURL, snippets. |
| H11 | Repeated query keys, ordering, Unicode encoding | V | [url-builder]; B tests explicit repeated params and Persian value | Retain order/duplicates; cover inline versus modeled keys, empty values, fragments and encoding. |
| H12 | URL ↔ Params editing synchronization | I | [tabs] `updateUrl`/`updateParams`, [url-sync]; C covers normalization, not interactive synchronization | Bidirectional edits work without duplication or disabled-param resurrection. |
| H13 | Multiple environments: create/update; collection create/read/delete | V | [environment-service], [collection-service]; BDD service checks | Preserve IDs, ordering, variables and disabled/secret flags; extend beyond current happy paths. |
| H14 | Environment deletion, search, active selection | I | [environment-panel], [environment-store]; selection is memory-only | Reproduce editing/search/selection workflow; migrate persistent data without inventing a saved active selection. |
| H15 | Nested interpolation, missing token retention, priority algorithm | V | [resolver]; B tests `local > data > environment > collection > global`; BDD tests simple/nested interpolation | Central Native resolver: CSV data > environment > collection > global; bounded cycles; missing-variable warnings. No script-local scope required. |
| H16 | Global/collection variables integrated into Send/Runner/snippets | P | [runtime-resolver] defaults global scope to `{}`; [urlbar] does not pass collection item ID; [codegen] uses global interpolation and UI optional environment resolution | Use one explicit scope snapshot for Send/Runner/snippets; report behavior corrections with fixtures. |
| H17 | Interpolation in URL, params, headers, auth, raw/XML/JSON/form values | I | [runtime-engine] recursively resolves objects; [interpolation] supports these fields | Compare exact resolved requests across every supported body/auth format; do not mutate editable source. |
| H18 | Variable tooltips, warnings, navigation | I | [variable-textarea], [env-resolver], [environment-panel] | Hover/focus inspection and navigation work for supported scopes and missing values. |
| H19 | History listing/search/delete/clear | I | [history-service], HistoryPanel, history IPC; read limit 500/search limit 100 | Preserve stored requests/responses and search workflow; import old rows without truncation. |

## Collections and imports

| ID | Feature | State | Source evidence / verification | Native acceptance criterion |
| --- | --- | --- | --- | --- |
| C01 | Nested collection hierarchy read from storage | V | [collection-service] `buildItemTree`; B seeds folder + request; Postman hierarchy test | Preserve parent IDs, nested contents and stable sibling order. |
| C02 | Save, rename, duplicate, delete request/folder/collection | I | [collection-service], [collection-panel], SaveToFolderModal | Exercise CRUD, duplicate IDs, recursive delete and save to selected folder. |
| C03 | Drag/drop movement and reorder; cycle rejection | I | [collection-service] `moveCollectionItem`/`reorderCollectionItems`, [collection-panel] | Move/reorder survives restart; reject self/descendant moves. |
| C04 | Collection/request search and contextual actions | I | [collection-panel], renderer `utils/search-utils.ts` | Search finds nested requests and preserves navigation/context actions. |
| C05 | cURL parsing and URL normalization | V | [imports] main parser; renderer `utils/curl-parser.ts`; C + B test both parser paths | Extract params before save; preserve repeated keys, custom names, JSON/body/auth. Extend quoting/escaping coverage. |
| C06 | Custom naming on collection/cURL import | V | [imports]; B verifies both custom-name paths | Name chosen by user is persisted; cancel does not create partial imports. |
| C07 | Postman request/folder/header/raw body import | V | [imports]; B verifies nested folder, repeated query, disabled header, Unicode body | Retain supported request data and hierarchy with explicit conversion diagnostics. |
| C08 | Postman auth, variables, arbitrary metadata, file fields | P | [imports] drops auth and collection variables, has no general unknown-field preservation; B reproduces auth/variable loss | Preserve auth/variables per specification; preserve opaque data or report every unsupported field, retaining original import backup. |
| C09 | Postman environment import | P | [imports]; B verifies flags/Unicode and reproduces zero/false → empty string | Preserve values including `0`, `false`, secrets and disabled entries; distinguish known Electron defect. |
| C10 | Postman collection and Everest JSON export | P | [imports] Postman exporter omits auth/variables and expects a flat item list; B reproduces lost nested requests with service tree data. Everest JSON serializes the collection object. | Round trip nested hierarchy, auth, variables, headers and bodies in both formats; test against actual service-returned tree. |
| C11 | OpenAPI/Swagger JSON import | P | [imports] handles method/query skeletons; no schemas/security/body mapping; dialog advertises YAML but parser calls `JSON.parse` | Preserve implemented JSON subset; diagnose unsupported data/YAML rather than silently accepting incomplete conversion. |
| C12 | Native import warning/count for ignored Postman scripts | N | Electron imports and retains scripts via [imports]; no Native importer | Fixture has six script event entries; warn `6` ignored; never execute or expose them; preserve other supported data. |

## Runner and reporting

| ID | Feature | State | Source evidence / verification | Native acceptance criterion |
| --- | --- | --- | --- | --- |
| R01 | Collection/folder sequential execution and CSV substitution | V | [runner], [folder-runner], [iteration-data]; B verifies six collection and three folder requests in order | Same ordered execution for all rows, nested folders, disabled variables and selected environment. |
| R02 | CSV file browse/drop, preview, row count and direct header variables | I | [runner-panel], [runner-store], [csv]; B verifies parser quoting/Unicode | Browse/drop fixture, preview rows, one iteration per row; cell content remains data. |
| R03 | Arbitrary CSV header-to-variable remapping UI | N | Headers directly become keys in [csv]; no separate mapping editor in [runner-panel] | Header-name binding is existing behavior; custom remapping remains a separately scoped addition. |
| R04 | JSON iteration source | P | [iteration-data] supports JSON arrays/files; Runner UI accepts CSV only | Retain core JSON iteration capability; do not claim existing JSON picker UI. |
| R05 | Delay, stop-on-error, progress, cancellation | I | [runner], [runner-service], [runner-panel]; delay uses non-cancellable `setTimeout` | Verify progress order, cancellation during send/delay and empty collection; native delay must be cancellable. |
| R06 | Pause/resume/status and session persistence | P | [runner] methods and IPC exist; UI does not expose pause/resume; `runner_sessions` migration has no service writes found | Preserve implemented core controls; do not claim restart recovery exists. |
| R07 | Script-independent HTTP outcome semantics | P | [runtime-engine], [runner-service]; B reproduces `404` with `passed=true`, zero assertions | Separate 2xx/non-2xx/network/timeout/cancel; no fabricated business assertions; “No script tests configured”. |
| R08 | Detailed logs, response inspection and live result cap | I | [runner-panel], [runner-store] caps live list at 500; runtime keeps all results | Preserve full completed reports despite live UI cap; avoid unbounded UI work. |
| R09 | JSON/text report export with full response body | I | renderer `utils/runner-report.ts`, [runner-panel] real download actions | Export complete bodies, actual HTTP outcomes, iterations and evaluated data only; verify text newline encoding. |
| R10 | Markdown report export | P | runtime `report-generator.ts` has formatter; `RUNNER_EXPORT` IPC returns `null`; runtime formatter omits body and groups all results in iteration 1 | Wire structured reports to all requested formats with correct iteration grouping/full bodies. |

## Response, editor, and desktop experience

| ID | Feature | State | Source evidence / verification | Native acceptance criterion |
| --- | --- | --- | --- | --- |
| U01 | Pretty JSON/tree, raw text, response headers/metrics | I | [response-body], ResponsePanel, JsonTreeViewer, ResponseHeaders | Preserve pretty/raw/tree selection, headers, status, time and bytes. |
| U02 | Response search and full copy | I | [response-body], ResponseSearchBar, ResponsePanel | Find next/previous, count, persistent toolbar, keyboard focus; copied content equals entire body. |
| U03 | HTML preview | I | [response-body] uses sandboxed iframe | Prototype native-rendered passive preview; full existing useful behavior must pass tests or require explicit scope decision. No embedded WebView. |
| U04 | Large response handling | P | [response-body] progressively reveals text, but parses/formats full JSON and renders tree synchronously | Measure 1/10/50 MiB text/JSON; background processing and bounded visible rendering; no UI freeze. |
| U05 | JSON/XML/raw request editing | I | [body], [variable-textarea]; variable overlay + JSON beautification, not a full syntax editor | Professional highlighting/search/selection/undo/clipboard/Unicode; do not mislabel existing variable highlighting as JSON/XML syntax highlighting. |
| U06 | Full JSON/XML syntax highlighting in Body editor | N | [variable-textarea] tokenizes variable placeholders only | Explicit Native editor requirement; evaluate editor component before toolkit acceptance. |
| U07 | Tabs, deduplication by request ID, horizontal scroll, focus | I | [tabs], TabBar | Reopen request focuses existing tab; mouse/keyboard scroll and close/neighbor activation work. |
| U08 | Resizable sidebar/response panel and saved dimensions | I | [layout] uses three Local Storage keys with [theme] | Drag, resize/maximize, restart, reset layout; respect minimum sizes. |
| U09 | Keyboard shortcuts, menus, About | P | [shortcuts], [menu], [app]; only six menu action cases handled | Preserve working shortcuts (Save/Send/New tab/URL/Find); wire required actions; do not count dead menu entries as verified features. |
| U10 | Clipboard, dialogs, inline notifications and context menus | I | [import-ipc], [collection-panel], CodeGenModal, ResponsePanel | Real file dialogs/copy/paste and feedback; keyboard/mouse operation on both OS families. |
| U11 | Light/dark theme, default light | I | [theme]; invalid/missing stored value defaults light | Same saved preference/default, visible focus/selection/contrast across editors. |
| U12 | English translation and LTR layout | I | [translation], [app] forces `lang=en`, `dir=ltr` | English and Persian with application layout staying LTR. |
| U13 | Persian translation/language switch | N | Only `en.json` loaded by [translation]; Persian font bundled | Add actual Persian translations and locale selection; verify shaping, mixed text, caret/selection/clipboard/IME. |
| U14 | Branding, fonts, icon and About technology list | I | resources icons, [about], renderer public fonts, [menu] | Preserve branding; About names actual Rust stack; correct icons on all installers. |

## Additional protocols, snippets, packages, and releases

| ID | Feature | State | Source evidence / verification | Native acceptance criterion |
| --- | --- | --- | --- | --- |
| A01 | WebSocket connection, headers/subprotocols, text, ping/pong, disconnect/log | I | [websocket], protocols/WebSocketPanel | Local server proves send/receive/close/error/headers/subprotocols; current backend converts received bytes to text. |
| A02 | GraphQL HTTP operations, variables, introspection | I | [graphql], protocols/GraphQLPanel; send timeout 30 s/introspection 15 s | Preserve query/mutation/operationName/errors/schema browsing; typed network outcomes. Subscriptions are not implemented merely because schema lists them. |
| A03 | SSE streaming and event display | P | [sse], protocols/SSEPanel; basic LF parser, no retry/reconnect handling | Preserve supported data/event/id; test chunk boundaries, CRLF, multiline data, disconnect/errors. |
| A04 | gRPC | N | No service, IPC or UI found | Not part of verified parity; no unsolicited implementation. |
| A05 | Eleven snippet targets | V | [codegen], [constants]; B smoke-generates cURL, Fetch, Axios, Python Requests, C# HttpClient, .NET HttpClient, RestSharp, Java OkHttp, Go, PHP Guzzle, Dart Dio | All exist; smoke tests do not prove compilation or complete auth/body fidelity. Compile/run representative outputs, including RestSharp v114. |
| A06 | Snippet preview/copy string consistency | I | CodeGenModal keeps `code` state for highlighting and clipboard | Exact copied string equals displayed source across target switches; same resolved request as actual send. |
| A07 | Mock Server: routes/status/delay/logs | I | [mock], mock IPC, MockServerPanel; in-memory routes | Preserve enabled route matching, methods, status/headers/body, delays/start/stop/logs. No evidence of persistent routes. |
| A08 | Plugin catalog/install/settings/hooks | P | [plugin], plugin IPC/PluginManager exist; handler registration absent in IPC index; `loadPlugins`/`runHook` not called by request path | Preserve metadata/backups. Do not ship Node/vm hooks in Native; choose Rust-native equivalent for needed functions or obtain explicit scope approval. This is not automatically the Postman exclusion. |
| A09 | SQLite migration/schema and synthetic restore | V | [database], migrations 001–004; B reopens byte backup and compares all seven tables | Recoverable copy-based import including unknown JSON, IDs, flags and originals; interrupted/older/newer/corrupt schemas need additional tests. |
| A10 | npm public API loading | V | [core-index], package exports; B CommonJS/dynamic import smoke tests; pack dry-run | Keep package independent; fresh installs and API/type checks on supported architectures remain release gates. |
| A11 | macOS Intel/ARM DMG and Windows x64 NSIS configuration | I | desktop package manifest, release workflow | Actual target build, install/run/uninstall, version/icon, signature/notarization checks; configuration alone is not platform validation. |
| A12 | Versioning/publishing automation | I | root scripts/release.mjs, .github/workflows/release.yml | Separate Native workflow; no exploratory production bumps/publishing; fail required stages; all-target artifact validation. |
| A13 | Size/startup/memory/CPU improvements | N | No comparable measurement record found | Collect paired measurements using [validation protocol](VALIDATION.md); no estimated savings presented as results. |
| X01 | Pre-request/test editors, pm.*, Chai-like assertions, script sandbox/flow/mutations/results | X | [runtime-engine], runtime/script-engine, ScriptEditor/TestResultsPanel | Native contains no engine/editors/script result UI/substitute JS system; Electron remains intact. |

## Audit limits and release rule

This inventory covers code paths present in the current desktop/core packages, including additional Mock Server, OpenAPI, JSON iteration, and plugin surfaces. Source inspection is not a claim that every interactive workflow works. No real user profile, graphical session, Windows runtime, installer, language compiler for generated snippets, or Native executable was validated. Every V label is restricted to its stated test scope. Known gaps reproduced by passing characterization tests are still defects, not accepted Native behavior.

Do not replace Electron until all applicable Native criteria pass. Any proposed omission of implemented non-script behavior requires a documented scope decision; partial Electron behavior must be reported rather than silently labeled full support.

[constants]: ../../packages/core/src/constants.ts
[types]: ../../packages/core/src/types.ts
[executor]: ../../apps/desktop/src/main/runtime/request-executor.ts
[body]: ../../apps/desktop/src/renderer/components/request/BodyEditor.tsx
[auth-service]: ../../apps/desktop/src/main/services/auth-service.ts
[request-ipc]: ../../apps/desktop/src/main/ipc/request.ipc.ts
[request-service]: ../../apps/desktop/src/main/services/request-engine.ts
[urlbar]: ../../apps/desktop/src/renderer/components/request/UrlBar.tsx
[url-builder]: ../../apps/desktop/src/main/utils/url-builder.ts
[url-tests]: ../../apps/desktop/src/main/utils/url-builder.test.ts
[url-sync]: ../../apps/desktop/src/renderer/utils/url-params-sync.ts
[tabs]: ../../apps/desktop/src/renderer/store/tab-store.ts
[environment-service]: ../../apps/desktop/src/main/services/environment-service.ts
[collection-service]: ../../apps/desktop/src/main/services/collection-service.ts
[environment-panel]: ../../apps/desktop/src/renderer/components/environments/EnvironmentPanel.tsx
[environment-store]: ../../apps/desktop/src/renderer/store/environment-store.ts
[resolver]: ../../packages/core/src/utils/variable-resolver.ts
[runtime-resolver]: ../../apps/desktop/src/main/runtime/variable-resolver.ts
[runtime-engine]: ../../apps/desktop/src/main/runtime/runtime-engine.ts
[interpolation]: ../../packages/core/src/utils/interpolation.ts
[variable-textarea]: ../../apps/desktop/src/renderer/components/common/VariableHighlightTextarea.tsx
[env-resolver]: ../../apps/desktop/src/renderer/utils/env-resolver.ts
[history-service]: ../../apps/desktop/src/main/services/history-service.ts
[collection-panel]: ../../apps/desktop/src/renderer/components/collections/CollectionPanel.tsx
[imports]: ../../apps/desktop/src/main/services/import-export-service.ts
[import-ipc]: ../../apps/desktop/src/main/ipc/import-export.ipc.ts
[runner]: ../../apps/desktop/src/main/runtime/collection-runner.ts
[folder-runner]: ../../apps/desktop/src/main/runtime/folder-runner.ts
[iteration-data]: ../../apps/desktop/src/main/runtime/iteration-data-manager.ts
[runner-service]: ../../apps/desktop/src/main/services/runner-service.ts
[runner-panel]: ../../apps/desktop/src/renderer/components/runner/RunnerPanel.tsx
[runner-store]: ../../apps/desktop/src/renderer/store/runner-store.ts
[csv]: ../../packages/core/src/utils/csv-parser.ts
[response-body]: ../../apps/desktop/src/renderer/components/response/ResponseBody.tsx
[layout]: ../../apps/desktop/src/renderer/components/layout/MainLayout.tsx
[theme]: ../../apps/desktop/src/renderer/store/theme-store.ts
[shortcuts]: ../../apps/desktop/src/renderer/hooks/useKeyboardShortcuts.ts
[menu]: ../../apps/desktop/src/main/menu.ts
[app]: ../../apps/desktop/src/renderer/App.tsx
[translation]: ../../apps/desktop/src/renderer/i18n/useTranslation.ts
[about]: ../../apps/desktop/src/renderer/components/common/AboutDialog.tsx
[websocket]: ../../apps/desktop/src/main/services/websocket-service.ts
[graphql]: ../../apps/desktop/src/main/services/graphql-service.ts
[sse]: ../../apps/desktop/src/main/services/sse-service.ts
[codegen]: ../../apps/desktop/src/main/services/codegen-service.ts
[mock]: ../../apps/desktop/src/main/services/mock-service.ts
[plugin]: ../../apps/desktop/src/main/services/plugin-service.ts
[database]: ../../apps/desktop/src/main/storage/database.ts
[core-index]: ../../packages/core/src/index.ts
