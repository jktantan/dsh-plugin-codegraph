# indexer-rust — native extraction engine

A napi addon that parses TypeScript / TSX / JavaScript / JSX and Java with tree-sitter compiled
into the addon, and returns the same extraction the JS/WASM extractor in
`packages/tree-sitter/src/extract.ts` produces. Vue SFCs are accelerated on the JS side by
sending each supported script block to this addon as an ordinary ECMAScript input.

`extract.ts` is the behaviour spec. This crate is measured against it, never the other
way round: every fixture's expected JSON is written by running the JS extractor
(`tools/gen-expected.mjs`), and `cargo test` fails on any field-level difference.

## Contract

```ts
interface ExtractInput {
  readonly path: string
  readonly language: 'typescript' | 'tsx' | 'javascript' | 'jsx' | 'java'
  readonly text: string
}
declare function extractWorkspace(inputs: ExtractInput[], rulesJson: string, cancellationId?: number): Promise<string>
declare function beginExtraction(): number
declare function cancelExtraction(id: number): void
declare function endExtraction(id: number): void
// => JSON: { results: [{ path, extraction: { definitions, calls, imports, heritage, instantiations, typeReferences } }], supported: string[] }
```

- `rulesJson` is `LANGUAGE_TABLE`'s `LanguageSpec[]` for the supported languages — the
  rule table is data, never duplicated in Rust. A `{ languages: [...] }` wrapper is also
  accepted; anything else is rejected.
- `supported` lists the languages this addon can extract **given that `rulesJson`** — the
  caller routes only those here and falls back to JS for the rest. Inputs in any other
  language are omitted from `results` (not an error), so one batch can carry mixed input.
- **A file whose parse tree contains syntax errors is omitted from `results`** (it never
  affects `supported`, which is a per-language list). The two engines' error recovery differs,
  so each side extracts the files it parses cleanly and the caller extracts the missing paths
  itself; the graph then records one interpretation per file instead of two different
  recoveries. `examples/parse-errors` proves the omitted set is exactly the Rust-side
  parse-error set.
- Every `extraction` object has exactly the six `FileExtraction` fields, in the JS
  declaration order, with `null` (never a missing key) for `parentKey`/`callerKey` when
  there is no enclosing definition.
- Malformed `rulesJson` rejects. The last successfully parsed rule JSON is cached and reused
  across identical batches and calls; a different rules string replaces it.
- Each file extraction is isolated: a native panic omits only that file (so JS extracts it)
  while other files in the batch and already-completed siblings keep their results. The whole
  body also runs under `catch_unwind`, so the host process is never aborted.
- Extraction is cooperatively cancellable. The caller registers a unique token with
  `beginExtraction()`, passes its id as `cancellationId`, and may call `cancelExtraction(id)`
  from another thread; cancellation is checked between files and around parse/extract work and
  rejects with `extraction cancelled`. `endExtraction(id)` releases the token when the call
  settles; unknown or repeated ids are harmless. A fresh id is never pre-cancelled.- No file I/O: text in, JSON out. The walk owns filesystem policy (mtime, minified skips,
  cache reuse) on the JS side.

## Build

```sh
cd crates/indexer-rust
npx --yes -p @napi-rs/cli@3.13.0 napi build --platform --release --output-dir artifacts
# => artifacts/codegraph-indexer.<suffix>.node (+ generated index.js/index.d.ts)
```

The build and release workflows pin `@napi-rs/cli@3.13.0` (Node 20.17+, 22.13+ or 23.5+) and Rust `1.100.1`, installed through `dtolnay/rust-toolchain@1.100.1`; they also cache Cargo under `crates/indexer-rust/target`. `Cargo.toml` keeps `rust-version = "1.82"` as the crate's declared MSRV and `Cargo.lock` remains committed, but the CI toolchain is the pinned 1.100.1 rather than floating `stable`. The native CI job installs the `rustfmt` and `clippy` components and runs `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings` before its tests.

The suffix is the published platform suffix: `darwin-arm64`, `darwin-x64`,
`linux-x64-gnu`, `linux-arm64-gnu`, or `win32-x64-msvc`. The workflow in
`.github/workflows/publish.yml` stages the artifact under that name into the matching
`npm/<suffix>/` package, whose `main` and `files` entries use it, and the tree-sitter loader's
checkout candidates use `nativeArtifactName(...)` so they agree with the packaged `main`.

`target/` and `artifacts/` are gitignored: building the addon is a local/CI step, not a
committed artifact. A checkout that has not built the addon uses the JavaScript extractor;
published installs receive a prebuilt optional binary for one of the five platform packages.

Two environment facts this command depended on, both verified on the original Apple-silicon
development host (a Windows build uses the MSVC toolchain):

1. **`npx @napi-rs/cli …` does not run the CLI.** The package's binary is named `napi`,
   and npm cannot pick it from the bare package name (`npm error could not determine
   executable to run`). `-p @napi-rs/cli napi …` is the working spelling.
2. **The default Rust toolchain here is `x86_64-apple-darwin`, while Node is arm64**
   (`rustc -vV` host). A default build therefore produces an x64 `.node` that Node refuses
   to `dlopen` (`incompatible architecture`). Build with the already-installed native
   toolchain:

   ```sh
   RUSTUP_TOOLCHAIN=1.100.1-aarch64-apple-darwin \
     npx --yes -p @napi-rs/cli@3.13.0 napi build --platform --release --output-dir artifacts
   ```

   or keep the default toolchain and cross-build with
   `--target aarch64-apple-darwin` after `rustup target add aarch64-apple-darwin`.

## Test

```sh
cd crates/indexer-rust
cargo test                                                     # unit + fixture parity
node --experimental-strip-types tools/gen-expected.mjs         # regenerate expectations from JS
node --experimental-strip-types tools/gen-expected.mjs --check # read-only drift gate (CI)
node tools/check-addon.mjs                                      # contract assertions on the built .node
node --experimental-strip-types tools/parity-adx.mjs [root]    # real-workspace parity + timing
cargo run --release --example bench -- <inputs.json> <rules.json>   # parse/extract/serialize split
```

`gen-expected.mjs --check` recomputes every expectation and `tests/fixtures/language-rules.json` in memory, reports each missing or out-of-date file and exits non-zero without writing anything. The CI native job runs this gate after the frozen install and before `cargo test`; after changing `extract.ts` or adding a fixture, regenerate with the write form and commit the results.

Seventeen fixtures live in `tests/fixtures/{ts,tsx,js,jsx,java}` (5 TS, 3 TSX, 4 JS, 3 JSX,
2 Java), each beside the `.expected.json` the JS extractor wrote for it. The Java fixtures
cover classes, records, interfaces, enums, constructors, fields, methods, modifiers and
visibility, static/wildcard/single-segment imports, heritage, calls, object creation, type
references, and UTF-16 columns. The
ECMAScript fixtures cover: containers and
scope stack, arrow/function/generator definitions, class fields (public/private/static),
enum members (bare and valued), `import` clauses (named/renamed/default/namespace/
side-effect/empty specifier), CommonJS `require` + `module.exports`, heritage
(`extends`/`implements`/mixin/generic/non-bare), computed-callee rejection, destructuring
rejection, function-local `const` exclusion (including callbacks and IIFEs), UTF-8
identifiers/strings, CRLF line endings, and TSX/JSX component bodies.

## Column semantics: UTF-16, not bytes

tree-sitter's native `Point.column` is a **byte** offset; web-tree-sitter reports a
**UTF-16 code-unit** offset (verified: `const 变量 = foo(1)` puts the call at UTF-16 column
11, byte column 15; an emoji counts as 2). Definition keys are `row:column`, so this is
load-bearing, not cosmetic. `SourceText::utf16_column` converts, fast-pathing ASCII lines
and counting `char::len_utf16` only on lines that actually hold non-ASCII text.

## Grammar versions

The JS side now ships the official prebuilt WASM builds from `tree-sitter-typescript@0.23.2`
(TS/TSX) and `tree-sitter-javascript@0.25.0` (JS/JSX), the same grammar versions as the crates
compiled against `tree-sitter 0.27.1`. The npm tarballs' generated grammar sources (`parser.c`, and `scanner.c` where present) match
the crate sources byte-for-byte; checksums and provenance are in `packages/tree-sitter/grammars/`. This
removed the old error-recovery drift (for example the 0.20 TypeScript grammar falsely marked the
regex in `packages/tree-sitter/src/vue.ts` as a root parse error, while 0.23.2 does not).

Java uses `tree-sitter-java 0.23.5`, matched by the vendored `tree-sitter-java.wasm`; the Java
fixtures and the real-addon parity suite pin field-for-field equality, including modifier,
visibility, export, import, and heritage semantics. Matching grammars do not make the compiled
and WASM runtimes identical: the addon still omits any file whose root tree has a parse error,
and the walk extracts that file with JS. The native parity suite (including
`CODEGRAPH_PARITY_WORKSPACE`) remains the end-to-end equality gate.

## Historical measured parity against `/Users/admin/www/adx-admin-backend` (Apple-silicon development host)

File set comes from the JS walker itself (`walkAndExtract` with the indexer's defaults), so
both engines see one identical batch.

| set | files | result |
|---|---|---|
| production (indexer's own walk) | 337 (336 native + 1 `.py` handled by JS) | **337/337 accounted**: 334 returned and field-exact, 2 omitted -> JS fallback, 1 non-native language |
| + 23 minified files kept for stress | 359 | 355 returned, **all 355 field-exact**; 4 omitted |

Four files are omitted, and they are exactly the four this crate's grammar parses into an
error tree (checked independently with `examples/parse-errors`; the omitted set and the
Rust parse-error set were byte-for-byte identical):

- `canvases/hera-pages.canvas.tsx` — not valid TSX: a JSX text node holds a bare `&`
  (`配置（底价&利润）`). The JS grammar also errors on it.
- `src/pages/demand-ad-slot/BindAdSlotPage.tsx` — the JS grammar errors on it too.
- `dist-test/js/@ant-design/@ant-design.BDp91I8a.js` and
  `dist-test/js/@rc-component/@rc-component.SyV4LPoI.js` — minified bundles where 0.25 hits
  `ERROR` nodes the older grammar tolerated; both are skipped by the indexer's minified
  filter anyway.

Before the omission policy these four contributed the only divergences (a phantom
`method` named `if`, an off-by-one column, a mis-read `in as P` import, an extra `await`
call). With the policy in place the returned set matches field for field, and the
previously-differing `src/pages/ad-slot/ConfigAdSlotPage.tsx` turns out to parse cleanly in
both grammars and its extraction is byte-identical.

## Historical timing (same 336 files, 2,966,770 bytes, Apple silicon, 8 cores; not re-measured for this revision)

| phase | JS / WASM | Rust native (serial) |
|---|---|---|
| parse | 313.7–336.4 ms | 252.8–270.3 ms |
| extract | 421.2–457.3 ms | 253.4–272.5 ms |
| serialize | — | 2.6–2.7 ms |
| **pipeline** | **735.8–806.6 ms** | **508.8–545.4 ms** |
| addon, rayon + napi marshalling | — | **84–90 ms** (3 runs, best of 3 inside each) |

The addon call — napi object marshalling + parallel parse/extract on 8 rayon workers +
JSON serialization — lands around **85–90 ms** against **784–806 ms** for the JS pipeline
measured the same way (median of three runs: 786.3 ms vs 89.7 ms, ≈ 8.8×). Numbers move by
±10% between runs because the machine is shared. The JS timing covers all 336 native files
while the addon omits the 2 its grammar cannot parse, so the ratio is, if anything, slightly
flattering to Rust — though those two files are a rounding error (2 of 336).

The indexer's quoted baseline (425 ms parse + 491 ms extract) was measured on different
hardware/run conditions; the table is the original development host, re-measured by
`tools/parity-adx.mjs`. Treat the parity and timing figures as history, not as a benchmark of
the current Windows checkout: no native addon was built or benchmarked here, and absent a
compatible optional package the plugin falls back to JavaScript.

## Layout

| file | role |
|---|---|
| `src/lib.rs` | napi entry, rayon batch, panic→reject, output JSON |
| `src/languages.rs` | `LanguageSpec`/`DefinitionRule` deserialization, grammar lookup |
| `src/rules.rs` | `matchDefinition`, names, callees, imports, CommonJS exports, heritage |
| `src/extract.rs` | the single-pass walk, container/scope stacks, `FileExtraction` wire types |
| `tests/fixtures.rs` | fixture parity test with a first-difference diff |
| `tools/` | expectation generator, addon contract check, real-workspace parity/bench |
| `examples/` | `bench` (phase timings), `parse-errors` (which files the Rust grammar cannot parse), `first-error` (grammar-drift diagnosis) |
