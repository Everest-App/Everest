# Implementation handoff after Phase 0

Phase 0 is complete to the verification limits in [VALIDATION](VALIDATION.md). Its original handoff called for an **isolated prototype**, followed by a revised implementation specification and small dependency-linked build tickets. The entries below are a local handoff/backlog, not issues published to an external tracker. Current completion and open gates are recorded below.

Progress update: [the Phase 1 vertical slice is now implemented](PROTOTYPE_REPORT.md) under `apps/native` and runs on macOS ARM64. P1-A has automated window/transport evidence; P1-B remains open because the current text path fails the Persian bidi gate, with accessibility/HTML/editor interaction also pending. P1-C, S1 and S2 remain blocked. Do not treat the following original brief as a claim of full Phase 1 acceptance.

## Prototype brief

Create `apps/native` with its own Cargo manifest/lockfile and development profile. Do not alter Electron's source, active user profile, package manifests or release workflow. Start with egui/eframe as a candidate and a real Rust asynchronous request path. A minimal workspace can be introduced only for new Native code; do not generate the full speculative crate list.

Required working vertical slice: native window → tabs and URL editor → real HTTP Send → pretty/raw JSON response with search and full copy. Include sidebar/response resizing, saved dimensions, light-first theme switching, native app menu, keyboard focus and working menu actions. Use synthetic profiles only. No Node, JS frontend/runtime, WebView, Postman engine or script editor.

Do not call the prototype production-ready. Validate JSON/XML highlighting and editing, Persian shaping/selection/IME, accessibility, large-response responsiveness and passive HTML preview using the [architecture gate](ARCHITECTURE_DECISION.md). Record per-platform build and interaction evidence, including screenshots as supporting evidence only. Stop full UI implementation if a critical editor/accessibility/preview gate fails; evaluate alternative native-rendered editor components or OS-widget frontends.

## Dependent work

| Work ID | Blocked by | Concrete completion criteria |
| --- | --- | --- |
| P1-A: isolated native shell and transport slice | Phase 0 | Working prototype brief above; dependency versions/license/security checks recorded; builds/runs locally; no shared Electron profile. |
| P1-B: editor, Persian, accessibility and preview experiments | P1-A | All gate exercises recorded; prototype component choice justified against failures; no placeholder controls counted as implemented. |
| P1-C: platform execution and architecture decision | P1-B | Actual macOS + Windows runtime evidence; Intel macOS additionally validated before that target is claimed. Missing platform marked pending; toolkit decision accepted only when required gates pass. |
| S1: consolidate build specification | P1-C | Resolve gate findings, TLS compatibility, HTML rendering and plugin behavior policy; distinguish existing defects from required additions; preserve all verified non-script functionality. |
| S2: create small implementation tickets | S1 | Each ticket has source/fixture references, acceptance commands, blocking IDs and scope; work blockers-first, fresh implementation context per ticket. |

Candidate build sequence for S2 (final split follows prototype results):

1. Domain + centralized variable/request preparation with shared fixture tests.
2. Copy-based storage import, original backup and crash-recovery tests; npm remains independent.
3. Shared transport plus per-execution cancellation/outcomes, wired to manual Send.
4. Collection/environment editing, supported imports/exports and ignored-script diagnostics.
5. Collection/folder/CSV Runner and structured JSON/Markdown/text reports.
6. Remaining audited protocols, snippets, Mock Server and complete desktop workflows.
7. Regression/interactive parity, actual performance comparison and separate Native packaging workflow.

The first domain/transport work must specify `EditableRequest`, `ResolvedRequest`, scope snapshot, execution ID, typed error/outcome and structured result concepts without UI dependencies. Do not perpetuate string-matched cancellation, global-scope wiring gaps, 404-as-test-success, or scripted flow control.

## Required decisions before full implementation

- TLS verification: current HTTP executor disables certificate verification. Record the desired Native default and any explicit insecure-mode compatibility; do not change this silently.
- HTML preview: find an acceptable native-rendered solution. If full useful behavior cannot be retained, obtain a documented scope decision before omitting it.
- Plugins: metadata/catalog/settings exist but runtime wiring is incomplete. Decide required built-in functions and Rust-native replacements; arbitrary Node/vm code cannot accompany Native. This requires explicit scope handling independently of Postman script exclusion.
- Native additions: Persian translation, professional syntax editing, actual multipart/binary, auth preservation and correct HTTP outcomes are required gaps/additions; do not mislabel them already verified Electron parity.
- Persistence: specify copied-profile settings extraction and supported legacy schema prefixes; unknown source data cannot be silently discarded.

No release/publish/version bump belongs in the prototype. Keep the stable Electron release path available. Production migration remains gated on all applicable parity checks, recoverable data transfer and real platform/runtime/installer validation.
