# Native architecture decision: conditional Rust-rendered frontend

Status: **recommended for the prototype, not accepted for full migration**. Date: 2026-10-21. Product requires native compilation without Electron, Node backend, JavaScript UI/runtime, Tauri, or embedded WebView. OS-provided widgets are an alternative to evaluate, not an already established requirement.

Phase 1 update: the [prototype report](PROTOTYPE_REPORT.md) records a running macOS ARM64 window and transport/viewer checks. The current egui text path fails the Persian bidi feasibility gate. Keep the architecture unaccepted; investigate a COSMIC Text editor adapter / Iced experiment before proceeding to full UI migration.

## Options and recommendation

| Criterion | Rust-rendered GUI: egui/eframe candidate | Separate macOS and Windows widget frontends |
| --- | --- | --- |
| Implementation | One Rust view/state implementation; rendered widgets in a native window | AppKit frontend on macOS; Windows native control frontend; shared Rust core through a narrow FFI boundary |
| Native meaning | Compiled executable, GPU-rendered controls; not OS widgets | Compiled executable plus platform-specific system widgets |
| Maintenance/cost | Shared layout, themes and interactions; smaller frontend surface to maintain | Two UI implementations, FFI ownership/threading, duplicated interaction tests and platform expertise |
| Accessibility | AccessKit integration exists; every custom editor/tree/focus path still needs VoiceOver/Narrator validation | System control accessibility can reduce custom work; app labeling/focus/custom drawing still require testing |
| Editing | TextEdit supports editing/selection/custom layout; professional JSON/XML editor behavior is additional work | AppKit text system and Windows text controls are stronger platform starting points; syntax highlighting/search still require implementation |
| Persian/IME | Correct shaping, bidi caret/selection and IME are explicit prototype risks; loading a font is insufficient | Native text stacks are candidates for mature text behavior, but cross-platform equivalence is not assumed |
| Large responses | Cached parsing, background work and bounded rendering must be designed and measured | Same core/background work required; system controls are not a guarantee of large-document performance |
| Branding/menus | Shared branding; native menu/dialog adapters needed | Platform widgets/menus require separate styling and integration |
| Performance | Measure actual startup/idle/GPU/large-text costs | Measure both apps; no theoretical savings awarded |

**Recommendation:** prototype egui/eframe with a native renderer first because Everest benefits from a shared custom layout and Rust domain core. Gate on editor quality, Persian text, accessibility and HTML response preview. If a critical gate fails, evaluate a native-rendered editor component before discarding the toolkit. If no acceptable component meets requirements, take a documented decision on two OS-native frontends; do not fall back to a WebView or silently omit the feature.

The upstream [egui repository](https://github.com/emilk/egui) distinguishes custom rendered widgets from native-looking widgets. [eframe documentation](https://docs.rs/eframe/latest/eframe/) describes native execution, clipboard and AccessKit integration. Neither establishes Everest's runtime accessibility or text correctness.

## Proposed boundaries

Start smaller than the speculative eleven-crate layout; no Cargo files are added by Phase 0:

- `apps/native`: view state, commands, editor/tree/tab widgets, light/dark tokens, localization and focus. No database or direct HTTP calls inside widget drawing.
- `crates/everest-core`: typed domain and application modules for collections/imports, variables, request preparation, Runner, snippets and structured report models. Modules are independent of the GUI. Extract crates only when reuse or dependency isolation justifies it.
- `crates/everest-storage`: SQLite adapter, copy-based imports/schema versioning and backup/restore validation. This boundary prevents experimental profile logic from reaching Electron data.
- `crates/everest-platform`: file dialogs, native menus/accelerators, clipboard and profile paths. OS-thread restrictions stay behind this interface.

Keep HTTP/protocol adapters in explicit core modules initially; isolate external dependencies behind typed interfaces so they can become separate crates later. `serde`-serializable request models, typed errors and structured results form the future seam, not React components or Electron IPC payloads. Postman script models/execution are absent from Native's active domain.

Request flow: editable model + immutable scope snapshot → prepare/resolve → resolved request → shared executor → typed response/outcome → structured reporting/UI event. Send, collection, folder and CSV use this pipeline. Codegen consumes the same resolved request. CSV precedence is data > environment > collection > global; no script-local variables. Missing tokens remain inspectable with diagnostics; cycles are bounded.

Use per-execution cancellation IDs/tokens and separate immutable results. Do not port the executor's single mutable `currentAbortController` across concurrently active tabs. Classify 2xx, non-2xx, network error, timeout and cancellation independently of script assertions. Native default timeout is 300,000 ms per the provided requirement; the discrepancy with actual Electron behavior must remain visible in tests/release notes.

Networking/storage/parsing run off the GUI thread. Typed events return results and progress; repaint requests do not poll continuously. Bound active UI result rendering while retaining complete export data. Response bodies must preserve bytes/content metadata; text decoding and pretty formatting are separate views.

## Dependency candidates and adoption checks

No new runtime dependency was adopted by this audit. Resolve and pin versions during the prototype, commit its lockfile, inspect licenses/platform requirements/transitive security advisories and record actual build results before acceptance.

| Candidate | Reason to evaluate / verification needed |
| --- | --- |
| egui/eframe | Native renderer and shared widgets. Prototype both text correctness and actual accessibility; benchmark chosen renderer rather than enable every backend. |
| reqwest + Tokio | Shared async HTTP engine with body/auth/timeout/cancel policy; use a pooled client. Verify redirect/cookie/TLS/error behavior against fixtures. |
| rusqlite | Direct SQLite access and recoverable migrations; choose bundled/system policy after platform/license/size checks. Synthetic sql.js restore is not Rust-driver validation. |
| tokio-tungstenite; SSE adapter | Implement existing WebSocket behavior and tested streaming parser; GraphQL HTTP goes through shared transport. Check compatibility/maintenance before adoption. |
| muda; native file/clipboard adapter | Candidate OS menus/dialogs/clipboard. Validate menu threading and shortcuts on macOS and Windows. |

Primary references: [reqwest](https://docs.rs/reqwest/latest/reqwest/) documents async clients, request bodies and client reuse; [Tokio](https://docs.rs/tokio/latest/tokio/) documents async tasks and blocking-work separation. [muda](https://docs.rs/muda/latest/muda/) documents OS menus and platform event-loop restrictions. These are library capabilities, not measured Everest outcomes.

Actual executor source sets `rejectUnauthorized: false`. Decide and document TLS verification compatibility before implementing the Native transport; neither silently copy that default nor claim strict TLS parity. Cookie handling is hostname-only in Runner and a no-op jar in manual Send. These are compatibility decisions requiring dedicated fixtures, not complete browser-cookie semantics.

## Prototype acceptance gate

Build/run on macOS ARM64, macOS Intel and Windows x64 before declaring those targets supported. At minimum macOS and Windows execution evidence is required before full UI implementation. Cross-compilation or CI success alone does not pass interaction tests.

| Area | Required exercise / evidence |
| --- | --- |
| Native window | Isolated profile, no Electron/Node/WebView child process/runtime; resize/maximize/minimum size, high-DPI rendering, correct icon. |
| Workflows | Resizable sidebar/response, persistent dimensions, multiple deduplicated tabs, active-tab scrolling, real loopback HTTP, menus/actions and theme switching. |
| JSON/XML editor | Syntax highlighting, multiline selection, search, undo/redo, clipboard, indentation, scrolling and keyboard navigation in both themes. TextEdit alone is not a finished code editor. |
| Persian/Unicode | `سلام دنیا`, mixed `GET /کارها/1001`, JSON Persian values, combining marks and emoji. Check connected glyphs, bidi selection/caret, keyboard/IME composition, exact copy/paste, while app layout remains LTR. |
| Accessibility | VoiceOver/Narrator can name/activate tabs/tree/request controls, read values/errors and move focus without traps. Test custom editor and menu accelerators. |
| Large text | 1/10/50 MiB text and JSON; full copy/search including beyond first visible region. Record stalls/frame times; keep parsing off UI thread. No truncation in exports. |
| Preview | Existing HTML fixture includes heading, table, links/styles and Unicode. Evaluate passive native-rendered HTML; record unsupported behavior. Raw text or external browser alone does not establish existing in-app preview parity. |
| Integration | Real native menus, clipboard, file dialogs, keyboard shortcuts, drag/drop and context menus work on both OS families. |

[TextEdit documentation](https://docs.rs/egui/latest/egui/widgets/text_edit/struct.TextEdit.html) exposes a custom layouter and text-editing primitives; it does not promise a full JSON/XML editor. For the OS-widget alternative, evaluate [AppKit NSTextView](https://developer.apple.com/documentation/appkit/nstextview) and [Windows text controls](https://learn.microsoft.com/en-us/windows/apps/develop/ui/controls/rich-edit-box); do not assume a rich-text control automatically solves code editing.

Missing Windows/Intel hardware or accessibility tooling remains an **unverified gate**, not a passing result. Phase 0 did not launch any GUI or compile a Rust app. [Next steps](NEXT_STEPS.md) specify the implementation handoff.
