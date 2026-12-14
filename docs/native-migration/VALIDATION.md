# Phase 0 validation record

Historical Phase 0 record. Subsequent Native builds and runtime evidence are recorded separately in [PROTOTYPE_REPORT.md](PROTOTYPE_REPORT.md).

Audit date: 2026-10-21 (Asia/Tehran). Source revision: `f99d1ea8f536c7c83153384828877e6b8829c906`. Host: Darwin ARM64; Node `v24.14.0`, npm `11.9.0`, desktop TypeScript `7.0.2`; Rust `1.97.1`, Cargo `1.97.1` are available but no Native build was attempted.

Existing installed dependencies and `packages/core/dist` artifacts were used. No `npm install`/`npm ci`, manifest change, production build, Electron launch, database/profile discovery, release script, version bump or publish was performed. CI uses Node 22, which was not exercised here.

## Executed checks

Paths below assume the repository root unless a working directory is specified.

| Check | Command | Observed result / scope |
| --- | --- | --- |
| Existing URL builder | `cd apps/desktop` then `../../node_modules/.bin/tsx src/main/utils/url-builder.test.ts` | Exit 0; **17 passed, 0 failed**. HTTP methods in these tests concern URL building, not network sends. |
| Existing renderer cURL/params | `cd apps/desktop` then `../../node_modules/.bin/tsx src/renderer/utils/curl-import-params.test.ts` | Exit 0; **15 passed, 0 failed**. Parsing, normalization, placeholders, encoding and duplicates. |
| Existing Cucumber BDD | `npm run test:bdd -w apps/desktop` | Exit 0; **7 scenarios, 36 steps passed**. Three collection CRUD, two environment, two interpolation scenarios. |
| Existing static checks | `npm run lint` | Exit 0; TypeScript main/preload and renderer checks pass. This script is type checking, not a formatting or general lint suite. |
| New compatibility baseline | `node docs/native-migration/verify-baseline.cjs` | Exit 0; **34 passed, 0 failed**. Detailed coverage below. |
| npm package contents | `npm pack --dry-run --ignore-scripts --json -w packages/core` | Exit 0; 29 entries; 20,508 packed bytes, 118,490 unpacked bytes. No tarball written. Existing local build outputs only. |

Initial attempts to run `./node_modules/.bin/tsx` from the desktop workspace failed because `tsx` is hoisted at the root; the corrected commands above were used. The first new snippet smoke assertion also incorrectly expected RestSharp to emit one contiguous URL. It was corrected to verify the actual base-client plus resource-path representation, then all checks passed. This was an audit-test correction, not a production bug fix.

## New baseline coverage

The suite adds deterministic synthetic characterization, not a full product regression suite:

- Four URL fixtures: duplication, repeated keys/order, Unicode encoding, disabled parameters.
- Nested resolution, missing placeholders, and all five priority levels; CSV quoted commas/escaped quotes/Persian text and three rows.
- Four SQL migrations applied in memory, byte backup/reopen, integrity check and exact seven-table comparison; unknown request JSON retention through collection reads.
- Postman hierarchy, disabled headers, repeated query, Unicode body and custom naming; environment flags/Unicode; both observed import data-loss defects and lost nested requests during export; invalid import and main-process cURL normalization.
- Eleven codegen target smoke tests for destination presence. They do not compile generated programs or prove escaping/auth/body correctness.
- Loopback HTTP POST body/bearer/metrics, 404 as a response, explicit timeout and external in-flight cancellation.
- Nested collection order (six requests) and folder-only order (three requests) over three CSV rows. These tests call real Runner code without scripts or Electron UI.
- Script-free 404 returns `passed=true` and zero assertions: a **known defect reproduced**, not an accepted Native result.
- Existing npm CommonJS and dynamic import loading and CSV execution in this host environment.

Four checks labeled `KNOWN GAP` deliberately assert current defective Electron behavior: lost Postman auth/variables, lost nested requests during Postman export, zero/false environment values becoming empty strings, and 404 runner success. They must be replaced by explicit expected-difference assertions when testing Native; a green characterization suite does not mean the defects are fixed.

The script replaces only database imports with an in-memory adapter, refuses Electron imports, reads repository fixtures/migrations, and binds `127.0.0.1` on an OS-selected ephemeral port. It does not call `initDatabase`, inspect the real user profile, or execute the sentinel scripts in the Postman fixture. Sockets/agents/DB are closed after the run. Production service transitive `@everest/core` imports use existing compiled output; build/source parity is not established by these tests.

## Not executed / no passing result claimed

| Requirement | Status and missing evidence |
| --- | --- |
| Interactive Electron baseline | Not executed: no mouse/keyboard/clipboard/screen-reader or graphical behavior verified. |
| Rust GUI/toolkit | Not implemented or built in Phase 0. Architecture is conditional. |
| Windows x64, macOS Intel | No build or runtime validation; this host is macOS ARM64 only. |
| Native macOS ARM64 runtime | No Native app yet; host availability is not validation. |
| Request engine completeness | HTTPS certificates/TLS/proxy/redirect/cookies, all body formats/methods/auth, pre-aborted signals, concurrent tabs and network-error outcome propagation require fixtures/tests. |
| Runner controls/scale | Pause/resume, cancellation while paused/delayed, stop-on-error/non-2xx, thousands of requests and memory bounds need additional tests. |
| Native Postman import | No importer exists; six ignored script events plus explicit warning and retained supported data remain acceptance work. |
| File migration/real data restoration | No real profile touched; crash-safe filesystem activation, older/newer/corrupt DBs, settings extraction and Rust driver compatibility untested. |
| WebSocket/GraphQL/SSE/Mock Server/plugins | Source inspected, no protocol or plugin runtime tests executed. |
| Large body/search/full copy/editor/Persian UI | Source inspected; no rendering, selection, IME, bidi, responsiveness or accessibility measurement. |
| Reports/export round trips | Source inspected; runtime markdown wiring is a stub, UI JSON/text paths exist; files/download interaction and full fidelity not verified. |
| npm release compatibility | No fresh tarball install, rebuilt declarations, browser bundler, Node 22, macOS Intel or Windows smoke tests. |
| Installers/signing/notarization | Configuration inspected only. Electron workflow disables signing auto-discovery; Native signing/notarization is unconfigured and unverified. No installers produced. |

## Packaging and release evidence

The desktop manifest configures two macOS DMG architectures and Windows x64 NSIS. It also has Linux targets, but Linux is not a mandatory Native target in the supplied specification. Existing release workflow builds OS matrix artifacts and publishes a release after `needs: build`; it runs on main pushes, tags and manual dispatch. Do not reuse that publish trigger for a prototype.

The manifest's Electron dependency is `^44.4.3` while packaging pins `electronVersion: 42.4.0`. This configuration discrepancy is recorded, not changed. The current workflow does not run the test suites or `npm run lint` explicitly before packaging; it disables `CSC_IDENTITY_AUTO_DISCOVERY`, and the mac configuration disables hardened runtime. None of this proves an existing shipped artifact is signed or unsigned; actual artifacts were not inspected.

`scripts/release.mjs` can bump manifests, publish npm and commit/tag. It was read only. Native needs a separate no-publish build/validation workflow, all required targets/artifacts passing before publishing, explicit signing/notarization status, and unchanged rollback paths to Electron.

## Performance: measurement protocol, no results yet

Neither Electron nor Native performance was measured. npm pack byte counts above describe the utility package only. There are no before/after values or inferred savings to report.

Capture paired release builds on the same machine/architecture/OS/display scaling, with identical synthetic collections and loopback server. Report process-tree memory (not only the parent process), peak usage, CPU measurement interval, GPU/backend and warm/cold run definitions. Separate idle startup from background indexing/import work. Use at least five runs, retaining raw samples and reporting median/range.

| Metric | Scenario / measurement |
| --- | --- |
| Installer and installed size | Bytes of exact per-architecture artifact; installed app/directory bytes, same inclusion rules for both products. |
| Startup | Process start to first usable request editor. Cold first launch and warm launch separately; five runs each. |
| Idle memory | Same empty profile after 30 seconds settled idle; process-tree RSS/private memory as available, disclose OS-specific method. |
| Large response | 1/10/50 MiB text and JSON, same bytes; memory peak, search latency and scroll/selection stall measurements. |
| Runner CPU/memory | 1,000 ordered loopback requests, fixed response size/CSV/environment, no scripts; record completion time, CPU interval and peak memory. |
| Request execution | Same loopback request, headers/body/timeout, latency samples; separate network service time from UI work. |
| Inspection responsiveness | Find near end of 50 MiB body, select, copy entire content and verify bytes/hash; record UI stalls rather than screenshots alone. |

For each metric record `before`, `after`, `absolute difference = after - before`, and `percentage difference = 100 * (after - before) / before`; negative means reduction. For zero or missing baselines percentage is unavailable. Include source revision, tool versions, build flags, target architecture and test limitations. No resource-efficiency claim can be accepted before parity and this paired evidence exist.
