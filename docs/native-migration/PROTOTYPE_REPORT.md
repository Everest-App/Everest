# Phase 1 native prototype: result and architecture gate

Date: 2026-10-21 (Asia/Tehran). Host: macOS 27.0.1, Apple M5, ARM64. Rust/Cargo 1.97.1. Independent package: [apps/native](../../apps/native/README.md). This records prototype evidence, not production parity.

**Result:** the native window → HTTP → response vertical slice works on this Mac. **The GUI architecture is not accepted for full migration:** Persian bidi, complete editing/accessibility and HTML preview remain unresolved, and Windows/Intel runtime validation is missing.

Appearance update: [Electron-aligned Native shell](DESIGN_ALIGNMENT.md) adds centralized tokens/fonts, four size/theme captures and command-path regression evidence. Checks below remain historical; the architecture verdict is unchanged.

## Delivered code and boundaries

- Standalone Cargo manifest/lockfile with egui/eframe 0.37.0 + wgpu rendering, Tokio/reqwest transport, native muda menus and rfd dialogs. No root Cargo workspace, npm manifest or Electron production code changes.
- UI-independent editable/resolved request types, typed invalid/network/timeout/cancel errors, pooled HTTP clients and per-execution cancellation. 2xx/non-2xx classification does not invent script-test results.
- Native window, scratch tabs, deduplication when reopening demo URLs, resizable sidebar/response, theme switching, working action wiring, JSON/XML highlighting/JSON formatting and body find/selection. No collection database or request persistence is implied by the scratch sidebar.
- Response pretty/raw text, headers/status/time/bytes, full raw-text clipboard command, original-byte file save, whole-response search and virtual rows. Long logical lines are divided into bounded display segments; original content is retained.
- Local-only Rust echo/404/slow fixture service. Native file dialogs and drop-to-body handling; background file reads/response indexing/search/JSON preparation. Settings read/write only `apps/native/.prototype-profile/settings.json`; `--ephemeral` and both smoke modes bypass profile persistence.
- Vendored valid Vazirmatn TTF with SIL OFL notice. The existing Electron `Vazirmatn-Variable.woff2` was inspected and is only 9 bytes of ASCII; it was not reused or modified. Native still has a bidi correctness blocker despite a valid font.

TLS verification defaults **on** for this prototype, with an explicit per-request checkbox to disable it. The setting and credentials are not persisted. This is a documented difference from Electron's currently disabled verification, not a final production compatibility decision. Default timeout is 300,000 ms per the migration specification. Environment/collection resolution, Params editor, Runner/protocols/import/storage migration are not yet implemented in Native.

## Executed validation

| Check | Result / exact scope |
| --- | --- |
| Rust build/type check | Native binary built successfully for this host; debug binary, no installer. |
| `cargo test --locked --manifest-path apps/native/Cargo.toml` | **8 integration tests passed**: POST/headers/body/query/non-2xx, timeout, pre-cancel, concurrent independent cancel, request validation/default timeout, large-tail/Unicode indexing, long-line segmentation, original binary bytes. |
| `cargo clippy --locked --manifest-path apps/native/Cargo.toml --all-targets -- -D warnings` | Passed. Formatting checked separately with `cargo fmt --check`. |
| Native window/HTTP smoke | Real macOS native window and native menu initialized, local HTTP 200 captured, Unicode bytes retained, framebuffer screenshot saved, process exits successfully. This is not an interactive menu/clipboard certification. |
| 50 MiB viewer smoke | Actual window opens generated 52,428,800-byte JSON fixture; background search finds one final marker and scrolls both axes to its row; only visible/overscan rows are rendered. Screenshot inspected: marker visible/highlighted; loaded data is labeled a file fixture and has no fabricated HTTP status. |
| Failed-smoke exit behavior | Unwritable `/dev/null/native-smoke` destination produces a nonzero process exit; stale evidence cannot make the in-process success flag pass. |
| Electron TypeScript regression check | `npm run lint` still passes after adding the Rust app under `apps/`; production source and npm manifests remain unchanged. |
| Native runtime dependencies | `otool -L` lists native system frameworks including AppKit/CoreText/Metal; active macOS Cargo tree contains no Electron, Node.js, Tauri, WebKit or JavaScriptCore package. Static source/manifest inspection agrees; no embedded web frontend is built. |
| Dependency metadata/licenses | Cargo metadata inspected for all resolved packages; direct dependencies use MIT/Apache-2.0 alternatives except rfd (MIT). Font has its own OFL notice; bundled default-font and transitive license notices remain packaging obligations. Not a legal certification. |
| Advisory lookup | OSV queried **492 registry packages** from Cargo.lock. Five informational maintenance advisories found; command intentionally exits nonzero. Details below. |

Evidence is retained under [evidence](evidence/): [HTTP smoke JSON](evidence/native-macos-arm64.json), [HTTP window](evidence/native-macos-arm64.png), [50 MiB viewer JSON](evidence/viewer-50MiB.json), [viewer window](evidence/viewer-50MiB.png), and [advisory result](evidence/dependency-advisories.json). These are synthetic app-only captures; source package revision is the uncommitted Native addition on top of the Phase 0 audited source, not an already released build.

Reproduce:

```sh
cargo run --locked --manifest-path apps/native/Cargo.toml -- --smoke
python3 apps/native/scripts/generate-fixtures.py /tmp/everest-native-fixtures --mib 50
cargo run --locked --manifest-path apps/native/Cargo.toml -- --viewer-smoke /tmp/everest-native-fixtures/response-50MiB.json
```

Smoke modes use temporary in-memory request/response state and no saved prototype profile. Screenshots are supporting evidence, not parity evidence for unsimulated interactions. The GUI's normal idle path repaints for input/work completion rather than a permanent timer; smoke mode deliberately schedules frames for automation.

## Data preparation probe, not an Electron comparison

`cargo run --locked --manifest-path apps/native/Cargo.toml --example viewer_probe` was executed once on this host, using the **unoptimized debug** build. It creates exact-sized single-line JSON, formats/indexes it off the GUI thread and searches a final marker:

| Bytes | Preparation ms | Search ms | Raw display rows | Tail matches |
| ---: | ---: | ---: | ---: | ---: |
| 1,048,576 | 97 | 0 | 512 | 1 |
| 10,485,760 | 1,030 | 2 | 5,120 | 1 |
| 52,428,800 | 4,794 | 11 | 25,600 | 1 |

These are single-run CPU data-path observations, not startup/idle-memory/GUI-scroll benchmarks. The 50 MiB GUI smoke separately confirms drawing/search navigation after preparation. No comparable Electron measurements, release size, resource reductions or performance percentages are claimed. Large JSON pretty preparation can still take seconds and retain multiple representations; cancellation cannot forcibly interrupt an already running `spawn_blocking` parser.

## Architecture verdict and remaining gates

| Gate | Status / next evidence |
| --- | --- |
| Native compilation and real HTTP on macOS ARM64 | Demonstrated by build, loopback tests and real native window smoke. |
| Persian visual order/editing | **Failed feasibility gate for the current text path.** Window capture shows incorrect Persian visual ordering; upstream epaint 0.37.0 source explicitly leaves bidi handling unfinished. Do not reverse stored text or apply presentation-form hacks that break selection/copy. |
| Professional JSON/XML editing | Syntax highlighting and find/select implemented. Real IME, multi-step undo/redo, indentation, large-body editing, paste and navigation still require interaction testing. File-loaded body editing has an explicit 1 MiB prototype limit. |
| Response selection/full copy | Full raw copy command and exact-byte save implemented. Clipboard bytes and file dialog interaction not automated; cross-row/offscreen selection is incomplete. Search navigates first 10,000 results while reporting total matches. |
| Accessibility | AccessKit enabled. VoiceOver/Narrator labeling, focus, editor reading and menu actions not interactively verified. |
| HTML preview | Not implemented. Raw HTML is not a replacement accepted by the migration requirements. |
| Resize/theme/menu/dialog interactions | Implemented and visible/source inspected; no complete mouse/keyboard regression run. Saved settings restoration exists but a human restart/drag test is pending. |
| Windows x64 / macOS Intel | Not built or run; no support certification. Native Windows menu code is conditional and unvalidated. |
| Packaging, signing, notarization, npm | Not changed or released. Existing Electron/npm paths remain untouched. |

The upstream [epaint text source](https://github.com/emilk/egui/tree/0.37.0/crates/epaint/src/text) is the primary reference for the bidi limitation (`unicode.rs`, `text_layout.rs` in the locally resolved source). The glyph bytes surviving transport is independent of correct text direction and editing.

Alternative investigation: [COSMIC Text](https://docs.rs/cosmic-text/latest/cosmic_text/) exposes bidi paragraph/layout and editing primitives, making a native-rendered editor adapter worth testing. [Iced's text editor](https://docs.rs/iced/0.14.0/iced/widget/text_editor/index.html) and [native renderer architecture](https://github.com/iced-rs/iced) offer a second shared Rust frontend candidate. These are investigated options, **not adopted dependencies or verified replacements**. A custom adapter still needs selection/caret/IME/accessibility proof; changing toolkits does not automatically solve HTML preview.

Next decision work: compare a COSMIC Text editor integration against a small Iced editor experiment using the same Persian/JSON/XML cases; preserve an LTR application layout. If neither satisfies text/accessibility requirements, revisit the already documented AppKit/Windows-widget alternative. Do not start full product UI migration while this gate is unresolved.

## Dependency advisory detail

The [OSV batch API](https://google.github.io/osv.dev/api/) returned:

- `bincode 1.3.3`: [RUSTSEC-2025-0141](https://rustsec.org/advisories/RUSTSEC-2025-0141.html), informational/unmaintained.
- `yaml-rust 0.4.5`: [RUSTSEC-2024-0320](https://rustsec.org/advisories/RUSTSEC-2024-0320.html), informational/unmaintained.
- `zbus_names 4.3.5`, `zvariant 5.15.1`, `zvariant_derive 5.15.1`: [0371](https://rustsec.org/advisories/RUSTSEC-2026-0371.html), [0370](https://rustsec.org/advisories/RUSTSEC-2026-0370.html), [0372](https://rustsec.org/advisories/RUSTSEC-2026-0372.html), informational/unmaintained after consolidation into zbus 6.

The first two are active transitive dependencies through `syntect → egui_extras`. They are not exposed as arbitrary YAML or bincode import APIs by this prototype, but the maintenance notices remain unresolved. The zbus family is present for other targets, not the active macOS build. No findings were suppressed and no advisory-free security claim is made. Resolve dependency policy before production adoption rather than blindly replacing transitive crates with incompatible versions.
