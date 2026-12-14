# Native appearance aligned with Electron

Date: 2026-10-21. Host: macOS ARM64. This updates the existing egui prototype; it does not accept the GUI architecture or establish production parity.

## Delivered

- Centralized colors, spacing, typography and control states in `apps/native/src/theme.rs`. CSS OKLCH is converted through OKLab and linear sRGB, then gamma encoded; out-of-gamut channels are clipped. A reference-vector test covers primary colors, black/white and nonlinear neutral encoding.
- Light blue-gray canvas / near-white islands and dark navy layers, indigo accent, 8-point outer spacing/gaps, 12-point panel corners, 7-point control corners, subtle shadows and themed hover/selection/focus states.
- Four areas: branded scratch sidebar, HTTP/request tabs, request editor and response viewer. New profiles/reset use a 300-point sidebar; existing saved settings remain readable without rewriting the profile. Recorded panel width includes its outer gap, so the painted sidebar is slightly narrower than that total.
- Method/status-family colors, combined Send/Cancel position, Body/Headers controls, secondary TLS/timeout settings, compact response copy/save/search actions and tooltips. Toolbars wrap and request tabs scroll horizontally. Reduced ScrollArea minimum heights keep editor/viewer contents from pushing panel frames outside the available area.
- Real scratch requests in the sidebar; demo routes, fixture loading and the Persian/XML probe inside **Experiments**; limitations in About. No unimplemented collections, protocols, Runner or scripts were added.
- Inter and JetBrains Mono copied byte-for-byte from Electron assets; valid Vazirmatn fallback retained. Full font notices included. Production CLI and native menu actions unchanged.

Changed under `apps/native`: `src/app.rs`, `src/editor.rs`, `src/platform.rs`, `src/settings.rs`, `src/main.rs`, new `src/theme.rs`, font assets/notices, new `examples/design_review.rs`, README. The audit index/prototype report link here. Transport, document indexing, data contracts, Cargo manifests/lockfile, Electron and npm core were not changed. Existing untracked work was preserved; nothing was staged, committed or published.

## Reference and remaining visual differences

Reference: final rules in [Electron CSS](../../apps/desktop/src/renderer/styles/index.css), including the later request-panel minimum height, and MainLayout, Sidebar and UrlBar under the Electron renderer. Electron was **not launched**; comparison uses source, not a measured Electron screenshot or pixel-diff score.

The native shell shares Electron's visual language. OS window chrome, text rasterization/weight handling, egui menus/checkboxes, labeled theme toggle, single-layer shadows and syntax colors still differ. The editor is not Monaco. Scratch requests replace the unimplemented Collections tree; only the implemented HTTP mode is shown. At 960×640 the body editor has a small scrollable viewport; request controls and response actions remain visible. This is visual alignment, not pixel-identical or full feature parity.

## Executed checks

| Check | Actual result |
| --- | --- |
| `cargo test --locked --manifest-path apps/native/Cargo.toml` | Passed: existing 8 integration tests plus 1 new color-conversion test. |
| `cargo clippy --locked --manifest-path apps/native/Cargo.toml --all-targets -- -D warnings` | Passed, including the review example. |
| `cargo fmt --manifest-path apps/native/Cargo.toml -- --check` | Passed. |
| Four real native review windows | Passed: light/dark at logical 1280×860 and 960×640, ephemeral state, wgpu. Images inspected for panel/control clipping. Captures use 2× Retina framebuffer pixels. |
| Existing app command paths | Each review asserted real loopback 200/404 responses, cancellation of a slow request, complete-response search, tab creation/closure/active state, actual OS window resizing and application of sidebar/response sizes followed by reset. Programmatic commands, not mouse/keyboard automation. |
| Existing production `--smoke` | Passed after initial restyling; final review runs also use its screenshot/HTTP assertions. |
| Final production `--viewer-smoke`, 50 MiB JSON | Passed: 52,428,800 bytes, one final marker found and visibly highlighted, no HTTP status for the file fixture, 8 visible/overscan rows, 72 frames before capture. Not a performance comparison. |
| Source boundaries | `git diff --exit-code -- apps/desktop packages/core package.json package-lock.json` passed. No Electron profile or active database was opened. |

| Appearance | Window | Assertions |
| --- | --- | --- |
| Light 1280×860 | [PNG](evidence/design/light-1280/native-window.png) | [Commands](evidence/design/light-1280/review.json), [smoke](evidence/design/light-1280/smoke.json) |
| Dark 1280×860 | [PNG](evidence/design/dark-1280/native-window.png) | [Commands](evidence/design/dark-1280/review.json), [smoke](evidence/design/dark-1280/smoke.json) |
| Light 960×640 | [PNG](evidence/design/light-960/native-window.png) | [Commands](evidence/design/light-960/review.json), [smoke](evidence/design/light-960/smoke.json) |
| Dark 960×640 | [PNG](evidence/design/dark-960/native-window.png) | [Commands](evidence/design/dark-960/review.json), [smoke](evidence/design/dark-960/smoke.json) |
| 50 MiB viewer | [PNG](evidence/design/viewer-50MiB/native-window.png) | [Smoke](evidence/design/viewer-50MiB/smoke.json) |

The [earlier prototype image](evidence/native-macos-arm64.png) shows the prior appearance with a different scratch state.

## Reproduce and limits

From the repository root:

```sh
cargo run --locked --manifest-path apps/native/Cargo.toml --example design_review -- docs/native-migration/evidence/design/light-1280 light 1280 860
cargo run --locked --manifest-path apps/native/Cargo.toml --example design_review -- docs/native-migration/evidence/design/dark-1280 dark 1280 860
cargo run --locked --manifest-path apps/native/Cargo.toml --example design_review -- docs/native-migration/evidence/design/light-960 light 960 640
cargo run --locked --manifest-path apps/native/Cargo.toml --example design_review -- docs/native-migration/evidence/design/dark-960 dark 960 640
python3 apps/native/scripts/generate-fixtures.py /tmp/everest-native-design-fixtures --mib 50
cargo run --locked --manifest-path apps/native/Cargo.toml -- --viewer-smoke /tmp/everest-native-design-fixtures/response-50MiB.json
```

The review example reuses the actual application, menu and UI, introduces no production CLI option and bypasses profile reads/writes. It asserts results before creating its report and uses the existing screenshot success flag. A failed command/assertion/capture exits unsuccessfully.

**Not executed:** mouse-driven panel dragging, keyboard/focus/IME interaction, system clipboard round-trip, native file-dialog save and persisted-settings round-trip. Host `CGPreflightPostEventAccess()` returned false, so UI-event automation was unavailable. Copy/Save handlers retain full-text/original-byte behavior but are not interactively certified. No Windows/macOS Intel execution, screen-reader acceptance, HTML preview or Persian bidi fix is claimed. [Architecture gates](PROTOTYPE_REPORT.md#architecture-verdict-and-remaining-gates) remain open.

Font provenance: TTF metadata identifies SIL OFL 1.1. Full notices were retrieved from [Inter upstream](https://raw.githubusercontent.com/rsms/inter/master/LICENSE.txt) and [JetBrains Mono upstream](https://raw.githubusercontent.com/JetBrains/JetBrainsMono/master/OFL.txt) and stored alongside unchanged font bytes. SHA-256: Inter `4989b125924991b90d05b2d16e0e388c48f7d5bb8b30539bbf9c755278d0ccaf`; JetBrains Mono `662a196d58f1183bf2d77428b6d5283fe3f45161ab021bea4036bc98e5cac016`.
