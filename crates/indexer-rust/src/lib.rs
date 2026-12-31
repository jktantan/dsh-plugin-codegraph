//! The napi entry point: one batch call over many files, parsed and extracted in
//! parallel on rayon, answered as a JSON string.
//!
//! The JS side (`packages/tree-sitter/src/walk.ts`) already has every file's text in
//! memory when it calls here — this crate never reads or writes a file. That keeps the
//! seam honest: the walk owns filesystem policy (mtime, minified skips, cache reuse)
//! and this crate owns only parse+extract.

mod extract;
mod languages;
mod rules;

use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use napi::{bindgen_prelude::AsyncTask, Env, Task};
use napi_derive::napi;
use rayon::prelude::*;
use serde::Serialize;

pub use extract::{
    extract_file, FileExtraction, RawCall, RawDefinition, RawHeritageRef, RawImport,
};
pub use languages::{parse_rules, LanguageSpec, SUPPORTED_LANGUAGES};

/// One file to parse, as the JS side hands it over.
#[napi(object)]
pub struct ExtractInput {
    /// Workspace-relative path, echoed back verbatim in `results[].path`.
    pub path: String,
    /// Seam language label: `typescript` | `tsx` | `javascript` | `jsx`.
    pub language: String,
    /// The file's full text.
    pub text: String,
}

/// One file's extraction, tagged with the path it belongs to.
#[derive(Serialize)]
struct ExtractionResult {
    path: String,
    extraction: FileExtraction,
}

/// The whole batch answer.
#[derive(Serialize)]
struct WorkspaceOutput {
    results: Vec<ExtractionResult>,
    /// The language labels this addon can extract, derived from `rulesJson` — the JS
    /// side routes only those languages here and falls back for everything else.
    supported: Vec<String>,
}

/// One unit of parallel work: a supported input plus the spec that governs it.
struct Job<'a> {
    path: &'a str,
    text: &'a str,
    spec: &'a LanguageSpec,
}

/// One batch, executed on the libuv thread pool instead of the JavaScript thread.
///
/// The body that used to run inline runs in {@link Task::compute}: napi dispatches that to a
/// worker thread and hands the caller a promise, so a long batch no longer freezes the host's
/// event loop. Speed was never the problem — rayon already made the parse 4x faster — but a
/// synchronous native call blocks the loop for the whole call regardless, which is what took the
/// desktop down when auto-indexing ran inside the renderer.
pub struct ExtractTask {
    inputs: Vec<ExtractInput>,
    rules_json: String,
    cancellation: Option<Arc<AtomicBool>>,
}

impl Task for ExtractTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        // A panic here would otherwise abort the Node process; napi cannot turn that into a
        // rejected promise on its own, so the whole body runs inside catch_unwind.
        match catch_unwind(AssertUnwindSafe(|| {
            run_with_cancellation(&self.inputs, &self.rules_json, self.cancellation.as_deref())
        })) {
            Ok(Ok(json)) => Ok(json),
            Ok(Err(message)) => Err(napi::Error::new(napi::Status::GenericFailure, message)),
            Err(panic) => Err(napi::Error::new(
                napi::Status::GenericFailure,
                format!("codegraph indexer panicked: {}", panic_message(&panic)),
            )),
        }
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

/// Extract definitions, calls, imports, and heritage for a batch of files.
///
/// Resolves to a JSON string of `{ results: [{ path, extraction }], supported: string[] }`.
/// Inputs in a language this addon does not handle are skipped, not errored: the JS
/// side falls back to its own extractor for them. A malformed `rulesJson` is an error,
/// because extracting with no rules would report an empty graph as truth.
///
/// A file whose parse tree contains syntax errors is **omitted** from `results` (it never
/// affects `supported`, which is a per-language list). The two engines' error-recovery
/// strategies differ, so each side extracts the files it parses cleanly and the caller falls
/// back to the JS extractor for every missing path — otherwise a file both engines only
/// half-parse would contribute two different sets of garbage to the graph.
#[napi(js_name = "extractWorkspace")]
pub fn extract_workspace(
    inputs: Vec<ExtractInput>,
    rules_json: String,
    cancellation_id: Option<u32>,
) -> AsyncTask<ExtractTask> {
    let cancellation = cancellation_id.and_then(|id| {
        extraction_tokens()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&id)
            .map(Arc::clone)
    });
    AsyncTask::new(ExtractTask {
        inputs,
        rules_json,
        cancellation,
    })
}

/// Per-call cancellation tokens. Every async extraction owns a unique id, so cancelling one
/// caller can never set the flag observed by another concurrent or later call.
fn extraction_tokens() -> &'static Mutex<HashMap<u32, Arc<AtomicBool>>> {
    static TOKENS: OnceLock<Mutex<HashMap<u32, Arc<AtomicBool>>>> = OnceLock::new();
    TOKENS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_token_id() -> u32 {
    static NEXT_ID: AtomicU32 = AtomicU32::new(1);
    NEXT_ID.fetch_add(1, Ordering::Relaxed)
}

/// Register a cancellation token for one extraction call and return its id.
#[napi(js_name = "beginExtraction")]
pub fn begin_extraction() -> u32 {
    let id = next_token_id();
    extraction_tokens()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id, Arc::new(AtomicBool::new(false)));
    id
}

/// Request cooperative cancellation of the extraction call identified by id.
#[napi(js_name = "cancelExtraction")]
pub fn cancel_extraction(id: u32) {
    if let Some(token) = extraction_tokens()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&id)
    {
        token.store(true, Ordering::SeqCst);
    }
}

/// Drop a cancellation token when its JS call settles; unknown or repeated ids are harmless.
#[napi(js_name = "endExtraction")]
pub fn end_extraction(id: u32) {
    extraction_tokens()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
}

fn panic_message(panic: &Box<dyn std::any::Any + Send>) -> String {
    if let Some(message) = panic.downcast_ref::<&str>() {
        (*message).to_string()
    } else if let Some(message) = panic.downcast_ref::<String>() {
        message.clone()
    } else {
        "unknown panic payload".to_string()
    }
}

/// Parsed rule sets are immutable and expensive to deserialize; reuse the last successful
/// parse for identical JSON across batches (and across calls). A new rules string replaces it.
type RulesCache = Mutex<Option<(String, Arc<Vec<LanguageSpec>>)>>;

fn cached_rules(rules_json: &str) -> Result<Arc<Vec<LanguageSpec>>, String> {
    static RULES: OnceLock<RulesCache> = OnceLock::new();
    let cache = RULES.get_or_init(|| Mutex::new(None));
    {
        let guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((cached_json, specs)) = guard.as_ref() {
            if cached_json == rules_json {
                return Ok(Arc::clone(specs));
            }
        }
    }
    let specs = Arc::new(parse_rules(rules_json)?);
    let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some((rules_json.to_string(), Arc::clone(&specs)));
    Ok(specs)
}

fn cancelled(token: Option<&AtomicBool>) -> bool {
    token.is_some_and(|flag| flag.load(Ordering::SeqCst))
}

#[cfg(test)]
static TEST_PANIC_PATH: Mutex<Option<String>> = Mutex::new(None);

#[cfg(test)]
fn run(inputs: &[ExtractInput], rules_json: &str) -> Result<String, String> {
    run_with_cancellation(inputs, rules_json, None)
}

fn run_with_cancellation(
    inputs: &[ExtractInput],
    rules_json: &str,
    cancellation: Option<&AtomicBool>,
) -> Result<String, String> {
    if cancelled(cancellation) {
        return Err("extraction cancelled".to_string());
    }
    let specs = cached_rules(rules_json)?;
    let mut by_language: HashMap<&str, &LanguageSpec> = HashMap::new();
    let mut supported: Vec<String> = Vec::new();
    for spec in specs.iter() {
        if !languages::is_supported(&spec.language)
            || languages::grammar_for(&spec.language).is_none()
        {
            continue;
        }
        if by_language.insert(spec.language.as_str(), spec).is_none() {
            supported.push(spec.language.clone());
        }
    }

    let jobs: Vec<Job<'_>> = inputs
        .iter()
        .filter_map(|input| {
            let spec = by_language.get(input.language.as_str())?;
            Some(Job {
                path: &input.path,
                text: &input.text,
                spec,
            })
        })
        .collect();

    // `map_init` gives every rayon worker one reused parser; `set_language` per item
    // keeps mixed-language batches correct without paying a parser construction cost.
    // `None` means "leave this path out of the answer" — see `extract_workspace`'s doc.
    // Each job is isolated: a native panic leaves that file absent (so JS extracts it) while
    // other files in the same batch and its already-completed siblings keep their results.
    if cancelled(cancellation) {
        return Err("extraction cancelled".to_string());
    }
    let extracted: Vec<Result<Option<ExtractionResult>, String>> = jobs
        .par_iter()
        .map_init(
            tree_sitter::Parser::new,
            |parser, job| -> Result<Option<ExtractionResult>, String> {
                if cancelled(cancellation) {
                    return Err("extraction cancelled".to_string());
                }
                let attempt = catch_unwind(AssertUnwindSafe(
                    || -> Result<Option<ExtractionResult>, String> {
                        #[cfg(test)]
                        {
                            if TEST_PANIC_PATH
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .as_deref()
                                == Some(job.path)
                            {
                                panic!("injected extraction panic for {}", job.path);
                            }
                        }
                        let language =
                            languages::grammar_for(&job.spec.language).ok_or_else(|| {
                                format!("no grammar for language {:?}", job.spec.language)
                            })?;
                        parser.set_language(&language).map_err(|error| {
                            format!("cannot load {:?} grammar: {error}", job.spec.language)
                        })?;
                        let tree = parser
                            .parse(job.text, None)
                            .ok_or_else(|| format!("parse returned no tree for {}", job.path))?;
                        if cancelled(cancellation) {
                            return Err("extraction cancelled".to_string());
                        }
                        // Error recovery is grammar-version-specific: extracting from a recovered tree
                        // would put a second, different interpretation of a broken file into the graph.
                        // Omit the path so the caller extracts it with its own parser instead.
                        if tree.root_node().has_error() {
                            return Ok(None);
                        }
                        if cancelled(cancellation) {
                            return Err("extraction cancelled".to_string());
                        }
                        Ok(Some(ExtractionResult {
                            path: job.path.to_string(),
                            extraction: extract_file(&tree, job.text, job.spec),
                        }))
                    },
                ));
                match attempt {
                    Ok(result) => result,
                    Err(_) => {
                        // A parser that panicked must not be reused in an unknown state.
                        *parser = tree_sitter::Parser::new();
                        Ok(None)
                    }
                }
            },
        )
        .collect();

    if cancelled(cancellation) {
        return Err("extraction cancelled".to_string());
    }
    let mut results = Vec::with_capacity(extracted.len());
    for result in extracted {
        if cancelled(cancellation) {
            return Err("extraction cancelled".to_string());
        }
        if let Some(result) = result? {
            results.push(result);
        }
    }

    serde_json::to_string(&WorkspaceOutput { results, supported })
        .map_err(|error| format!("cannot serialize extraction: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules_for(languages: &[&str]) -> String {
        let table: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/language-rules.json"))
                .expect("bundled rules parse");
        let filtered: Vec<serde_json::Value> = table
            .as_array()
            .expect("rules are an array")
            .iter()
            .filter(|spec| {
                spec["language"]
                    .as_str()
                    .map(|language| languages.contains(&language))
                    .unwrap_or(false)
            })
            .cloned()
            .collect();
        serde_json::to_string(&filtered).expect("rules serialize")
    }

    #[test]
    fn unsupported_languages_are_skipped_and_reported() {
        let rules = rules_for(&["typescript", "python"]);
        let inputs = vec![
            ExtractInput {
                path: "a.ts".to_string(),
                language: "typescript".to_string(),
                text: "export function foo() {}\n".to_string(),
            },
            ExtractInput {
                path: "b.py".to_string(),
                language: "python".to_string(),
                text: "def foo(): pass\n".to_string(),
            },
        ];
        let json = run(&inputs, &rules).expect("batch extraction");
        let value: serde_json::Value = serde_json::from_str(&json).expect("json");
        assert_eq!(value["supported"], serde_json::json!(["typescript"]));
        assert_eq!(value["results"].as_array().expect("results").len(), 1);
        assert_eq!(value["results"][0]["path"], "a.ts");
    }

    #[test]
    fn files_with_parse_errors_are_omitted_so_the_js_side_can_fall_back() {
        let rules = rules_for(&["typescript"]);
        let inputs = vec![
            ExtractInput {
                path: "broken.ts".to_string(),
                language: "typescript".to_string(),
                // Unrecoverable: this cannot parse as a declaration.
                text: "function broken( {\n  const = ;\n}\n".to_string(),
            },
            ExtractInput {
                path: "ok.ts".to_string(),
                language: "typescript".to_string(),
                text: "export const ok = 1\n".to_string(),
            },
        ];
        let json = run(&inputs, &rules).expect("batch extraction");
        let value: serde_json::Value = serde_json::from_str(&json).expect("json");
        let paths: Vec<&str> = value["results"]
            .as_array()
            .expect("results")
            .iter()
            .map(|result| result["path"].as_str().expect("path"))
            .collect();
        assert_eq!(
            paths,
            vec!["ok.ts"],
            "a file whose parse has errors must be omitted, not extracted"
        );
        // Omission is per file; the language list is unchanged.
        assert_eq!(value["supported"], serde_json::json!(["typescript"]));
    }

    #[test]
    fn malformed_rules_json_is_an_error() {
        let error = run(&[], "not json").expect_err("must fail");
        assert!(error.contains("rulesJson"), "unexpected error: {error}");
    }

    #[test]
    fn parsed_rules_are_cached_for_identical_json_and_refreshed_for_new_rules() {
        let rules = rules_for(&["typescript"]);
        let first = cached_rules(&rules).expect("first parse");
        let second = cached_rules(&rules).expect("cached parse");
        assert!(
            Arc::ptr_eq(&first, &second),
            "identical rules JSON must reuse the parsed table"
        );
        let other = rules_for(&["typescript", "javascript"]);
        let refreshed = cached_rules(&other).expect("new rules parse");
        assert_eq!(refreshed.len(), 2);
        let again = cached_rules(&rules).expect("replaced cache parses again");
        assert_eq!(again.len(), 1);
    }

    #[test]
    fn a_panicking_job_is_omitted_without_discarding_other_files() {
        let rules = rules_for(&["typescript"]);
        let inputs = vec![
            ExtractInput {
                path: "good.ts".to_string(),
                language: "typescript".to_string(),
                text: "export function preserved() {}
"
                .to_string(),
            },
            ExtractInput {
                path: "panic.ts".to_string(),
                language: "typescript".to_string(),
                text: "export function exploded() {}
"
                .to_string(),
            },
            ExtractInput {
                path: "tail.ts".to_string(),
                language: "typescript".to_string(),
                text: "export const tail = 1
"
                .to_string(),
            },
        ];
        *TEST_PANIC_PATH.lock().unwrap_or_else(|e| e.into_inner()) = Some("panic.ts".to_string());
        let outcome = run(&inputs, &rules);
        *TEST_PANIC_PATH.lock().unwrap_or_else(|e| e.into_inner()) = None;
        let json = outcome.expect("whole batch must not fail");
        let value: serde_json::Value = serde_json::from_str(&json).expect("json");
        let mut paths: Vec<&str> = value["results"]
            .as_array()
            .expect("results")
            .iter()
            .map(|r| r["path"].as_str().expect("path"))
            .collect();
        paths.sort();
        assert_eq!(paths, vec!["good.ts", "tail.ts"]);
        assert_eq!(value["supported"], serde_json::json!(["typescript"]));
    }

    #[test]
    fn cancellation_ids_are_isolated_and_removed_on_end() {
        let rules = rules_for(&["typescript"]);
        let inputs = vec![ExtractInput {
            path: "a.ts".to_string(),
            language: "typescript".to_string(),
            text: "export const a = 1
"
            .to_string(),
        }];
        let first = begin_extraction();
        let second = begin_extraction();
        assert_ne!(first, second);
        cancel_extraction(first);
        let first_token = extraction_tokens()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&first)
            .cloned()
            .expect("first token");
        let second_token = extraction_tokens()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&second)
            .cloned()
            .expect("second token");
        assert!(run_with_cancellation(&inputs, &rules, Some(&first_token))
            .expect_err("cancelled")
            .contains("cancelled"));
        assert!(
            run_with_cancellation(&inputs, &rules, Some(&second_token)).is_ok(),
            "another call's token stays untouched"
        );
        end_extraction(first);
        end_extraction(second);
        end_extraction(second);
        assert!(extraction_tokens()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&first)
            .is_none());
        let third = begin_extraction();
        let third_token = extraction_tokens()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&third)
            .cloned()
            .expect("third token");
        assert!(
            run_with_cancellation(&inputs, &rules, Some(&third_token)).is_ok(),
            "a fresh id is never pre-cancelled"
        );
        end_extraction(third);
    }
}
