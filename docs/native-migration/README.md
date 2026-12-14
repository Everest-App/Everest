# Native migration: Phase 0

> **Status (2026-12-14):** deferred. Everest continues on Electron. The `apps/native` prototype was removed without being committed, so links and commands that refer to it no longer work.

Audit date: 2026-10-21 (Asia/Tehran). Source revision: `f99d1ea8f536c7c83153384828877e6b8829c906`.

Phase 0 establishes an evidence-based Electron baseline and a conditional Native architecture recommendation. It does not establish Native parity or platform support. No Rust desktop implementation or Native installer exists as an output of this audit.

The inventory contains 69 feature rows: 14 verified within stated test limits, 31 implemented but insufficiently tested, 17 partial, 6 requested but not implemented, and 1 explicitly excluded script-runtime category.

## Deliverables

- [Feature inventory and acceptance criteria](FEATURE_PARITY.md)
- [Storage, backup, restoration, and npm compatibility](COMPATIBILITY.md)
- [Architecture recommendation and prototype gate](ARCHITECTURE_DECISION.md)
- [Executed checks, limitations, and performance baseline protocol](VALIDATION.md)
- [Shared synthetic fixtures and expected Native differences](fixtures/README.md)
- [Next-session prototype brief and dependent work](NEXT_STEPS.md)
- [Phase 1 prototype result and unresolved architecture gates](PROTOTYPE_REPORT.md)
- [Native appearance alignment, screenshots and verification limits](DESIGN_ALIGNMENT.md)

Run the new characterization suite from the repository root:

```sh
node docs/native-migration/verify-baseline.cjs
```

It uses existing installed dependencies, an in-memory SQLite database, and an ephemeral loopback HTTP server. It blocks Electron imports, never opens a user profile, and does not execute imported scripts. It requires the existing `@everest/core` build outputs; see [validation](VALIDATION.md) for reproducibility limits.

## Findings that change the migration plan

1. Request behavior is not as uniform as the existing architecture notes imply. Manual Send, the legacy request service, GraphQL, and Runner have different configuration paths. In particular, no five-minute timeout default is present in the inspected HTTP Send/Runner path.
2. Binary upload is a placeholder. Form Data uses a URL-encoded text shim. OAuth2 and query API-key configuration are not fully applied by the active executor.
3. English is the only active translation. A bundled Persian font and Persian BDD scenarios do not establish Persian UI support.
4. Postman import loses collection variables and authentication. Environment import converts numeric zero/false to empty strings. The new fixture suite reproduces these gaps.
5. A script-free 404 is recorded as `passed=true` with zero assertions. Native must report the HTTP outcome independently of script tests.
6. Mock Server is an additional non-script capability. Plugin management is partly wired; existing plugin code uses Node `vm`. Preserving plugin metadata must not silently introduce a JavaScript runtime into Native.
7. HTML response preview currently relies on an iframe. Preserving its useful behavior without an embedded browser is an unresolved rendering acceptance risk, not an approved omission.

## Boundaries

Phase 0 additions live in this directory; subsequent isolated prototype code lives in `apps/native`. Electron production code, npm package manifests, release workflows, and active databases are unchanged. Private user databases were not inspected. Only synthetic SQLite rows and import payloads were used.

Phase 1 now has an [isolated working prototype](../../apps/native/README.md), with [recorded macOS evidence](PROTOTYPE_REPORT.md). Toolkit acceptance remains pending resolution of Persian text/editor/accessibility/preview gates and real Windows/Intel runtime checks. No performance reduction, installer signing, or migration of real user data is claimed.
