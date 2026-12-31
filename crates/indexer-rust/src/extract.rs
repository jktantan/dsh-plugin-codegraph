//! One-file extraction: walk a parsed tree exactly once, collecting the definitions,
//! call sites, import bindings, and heritage references the resolver needs.
//!
//! A line-for-line port of `extractFile` in `packages/tree-sitter/src/extract.ts`. The
//! JSON field names and order below are the wire contract: they are what the JS side
//! `toStrictEqual`s against, so `RawDefinition`/`RawCall`/`RawImport`/`RawHeritageRef`
//! keep the exact declaration order of their TypeScript counterparts.

use std::collections::HashSet;

use serde::Serialize;
use tree_sitter::{Node, Tree};

use crate::languages::{is_ecmascript, LanguageSpec};
use crate::rules::{self, SourceText};

/// One declaration this file introduces, before cross-file resolution.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RawDefinition {
    /// Stable position-derived key, unique within the file.
    pub key: String,
    /// The immediately enclosing definition's `key`, or `null` at module top level.
    pub parent_key: Option<String>,
    pub kind: String,
    pub name: String,
    /// Enclosing definition names, outermost first.
    pub container: Vec<String>,
    pub start_line: usize,
    pub end_line: usize,
    pub start_column: usize,
    pub end_column: usize,
    pub is_exported: bool,
    pub is_async: bool,
    pub is_static: bool,
    pub is_abstract: bool,
    pub visibility: Option<String>,
    pub signature: Option<String>,
    pub docstring: Option<String>,
    pub type_parameters: Vec<String>,
    pub decorators: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameter_count: Option<usize>,
}

/// One call site this file contains, before callee resolution.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RawCall {
    pub caller_key: Option<String>,
    pub callee_name: String,
    pub line: usize,
    pub column: usize,
    pub is_member_call: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receiver_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub argument_count: Option<usize>,
}

/// One import binding this file introduces.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RawImport {
    pub local_name: String,
    pub imported_name: String,
    pub specifier: String,
}

/// One `extends`/`implements` reference a captured class or interface declares.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RawHeritageRef {
    pub source_key: String,
    pub target_name: String,
    pub relation: String,
}

/// One `new Foo(...)` construction site, before class resolution.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RawInstantiation {
    pub source_key: Option<String>,
    pub callee_name: String,
    pub line: usize,
    pub column: usize,
}

/// One type reference, before class/interface/type-alias/enum resolution.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RawTypeReference {
    pub source_key: Option<String>,
    pub target_name: String,
    pub line: usize,
    pub column: usize,
    pub relation: String,
}

/// Everything one file's walk produced.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileExtraction {
    pub definitions: Vec<RawDefinition>,
    pub calls: Vec<RawCall>,
    pub imports: Vec<RawImport>,
    pub heritage: Vec<RawHeritageRef>,
    pub instantiations: Vec<RawInstantiation>,
    pub type_references: Vec<RawTypeReference>,
}

impl FileExtraction {
    pub fn empty() -> Self {
        Self {
            definitions: Vec::new(),
            calls: Vec::new(),
            imports: Vec::new(),
            heritage: Vec::new(),
            instantiations: Vec::new(),
            type_references: Vec::new(),
        }
    }
}

/// The scope a definition sits in, tracked so a `scopeRestricted` rule can be skipped
/// once the walk has descended into a function or method body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScopeKind {
    Module,
    Class,
    Other,
}

/// Whether two syntax nodes cover the exact same source span.
fn same_span(left: Option<&Node>, right: &Node) -> bool {
    matches!(left, Some(left) if left.start_byte() == right.start_byte() && left.end_byte() == right.end_byte())
}

/// The declaration's direct `type_parameters` child, if the grammar gives it one.
fn type_parameters_node<'t>(node: &Node<'t>) -> Option<Node<'t>> {
    rules::named_children(node)
        .into_iter()
        .find(|child| child.kind() == "type_parameters")
}

/// Declared type parameter texts, e.g. `["T extends Foo", "U"]`; empty outside ECMAScript.
fn ecmascript_type_parameters(source: &SourceText, node: &Node, language: &str) -> Vec<String> {
    if !is_ecmascript(language) {
        return Vec::new();
    }
    let Some(parameters) = type_parameters_node(node) else {
        return Vec::new();
    };
    rules::named_children(&parameters)
        .into_iter()
        .map(|child| source.node_text(&child).trim().to_string())
        .filter(|text| !text.is_empty())
        .collect()
}

/// Names bound by a node's own `type_parameters` child, for skipping in-scope type references.
fn ecmascript_type_parameter_names(
    source: &SourceText,
    node: &Node,
    language: &str,
) -> Vec<String> {
    if !is_ecmascript(language) {
        return Vec::new();
    }
    let Some(parameters) = type_parameters_node(node) else {
        return Vec::new();
    };
    let mut names = Vec::new();
    for parameter in rules::named_children(&parameters) {
        if let Some(name) = parameter.child_by_field_name("name") {
            names.push(source.node_text(&name).to_string());
        }
    }
    names
}

/// Declaration header text for an ECMAScript definition, never including its body or initializer.
fn ecmascript_signature(source: &SourceText, node: &Node, language: &str) -> Option<String> {
    if !is_ecmascript(language) {
        return None;
    }
    let mut anchor = *node;
    if node.kind() == "variable_declarator" {
        if let Some(parent) = node.parent() {
            if parent.kind() == "lexical_declaration" || parent.kind() == "variable_declaration" {
                let declarators = rules::named_children(&parent)
                    .into_iter()
                    .filter(|child| child.kind() == "variable_declarator")
                    .count();
                if declarators == 1 {
                    anchor = if parent.parent().map(|grandparent| grandparent.kind())
                        == Some("export_statement")
                    {
                        parent.parent().unwrap_or(parent)
                    } else {
                        parent
                    };
                }
            }
        }
    } else if node.parent().map(|parent| parent.kind()) == Some("export_statement") {
        anchor = node.parent().unwrap_or(*node);
    }
    let mut end = anchor.end_byte();
    let mut strip: Option<&str> = None;
    if matches!(
        node.kind(),
        "variable_declarator" | "public_field_definition" | "field_definition"
    ) {
        if let Some(value) = node.child_by_field_name("value") {
            if matches!(
                value.kind(),
                "arrow_function" | "function_expression" | "generator_function"
            ) {
                if let Some(body) = value.child_by_field_name("body") {
                    end = body.start_byte();
                    if value.kind() == "arrow_function" {
                        strip = Some("arrow");
                    }
                } else {
                    end = value.start_byte();
                }
            } else {
                end = value.start_byte();
                strip = Some("assign");
            }
        }
    } else if matches!(
        node.kind(),
        "function_declaration"
            | "generator_function_declaration"
            | "method_definition"
            | "class_declaration"
            | "abstract_class_declaration"
            | "interface_declaration"
            | "enum_declaration"
    ) {
        if let Some(body) = node.child_by_field_name("body") {
            end = body.start_byte();
        }
    }
    if end < anchor.start_byte() {
        end = anchor.start_byte();
    }
    let mut text = source.text_between(anchor.start_byte(), end).trim();
    if strip == Some("arrow") {
        let without = text.trim_end();
        if let Some(rest) = without.strip_suffix("=>") {
            text = rest.trim_end();
        }
    } else if strip == Some("assign") {
        let without = text.trim_end();
        if let Some(rest) = without.strip_suffix('=') {
            text = rest.trim_end();
        }
    }
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

/// Clean a JSDoc block comment into plain text lines.
fn clean_doc_comment(comment: &str) -> Option<String> {
    let mut body = comment.strip_prefix("/**").unwrap_or(comment);
    if let Some(stripped) = body.strip_suffix("*/") {
        body = stripped;
    }
    let lines: Vec<String> = body
        .split('\n')
        .map(|raw| {
            let trimmed = raw.trim();
            let line = if let Some(rest) = trimmed.strip_prefix('*') {
                rest.strip_prefix(' ').unwrap_or(rest)
            } else {
                trimmed
            };
            line.trim_end().to_string()
        })
        .collect();
    let text = lines.join("\n");
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// The cleaned JSDoc block immediately preceding an ECMAScript declaration.
fn ecmascript_docstring(source: &SourceText, node: &Node, language: &str) -> Option<String> {
    if !is_ecmascript(language) {
        return None;
    }
    let mut anchor = *node;
    if node.kind() == "variable_declarator" {
        if let Some(parent) = node.parent() {
            if parent.kind() == "lexical_declaration" || parent.kind() == "variable_declaration" {
                let declarators = rules::named_children(&parent)
                    .into_iter()
                    .filter(|child| child.kind() == "variable_declarator")
                    .count();
                if declarators == 1 {
                    anchor = if parent.parent().map(|grandparent| grandparent.kind())
                        == Some("export_statement")
                    {
                        parent.parent().unwrap_or(parent)
                    } else {
                        parent
                    };
                } else {
                    anchor = *node;
                }
            }
        }
    } else if node.parent().map(|parent| parent.kind()) == Some("export_statement") {
        anchor = node.parent().unwrap_or(*node);
    }
    let comment = anchor.prev_named_sibling()?;
    if comment.kind() != "comment" {
        return None;
    }
    let text = source.node_text(&comment);
    if !text.starts_with("/**") {
        return None;
    }
    clean_doc_comment(text)
}

/// Explicit visibility keyword on a declaration, per language's own modifier shape.
fn declaration_visibility(source: &SourceText, node: &Node, language: &str) -> Option<String> {
    if is_ecmascript(language) {
        return rules::named_children(node)
            .into_iter()
            .find(|child| child.kind() == "accessibility_modifier")
            .map(|child| source.node_text(&child).to_string());
    }
    if language == "java" {
        for keyword in ["private", "protected", "public"] {
            if rules::java_has_modifier(source, node, keyword) {
                return Some(keyword.to_string());
            }
        }
    }
    None
}

/// Whether a declaration carries an explicit `abstract` marker in its language's
/// modifier shape. Java nests the keyword in its `modifiers` child.
fn declaration_is_abstract(source: &SourceText, node: &Node, language: &str) -> bool {
    node.kind().starts_with("abstract_")
        || rules::has_keyword_child(source, node, "abstract")
        || rules::named_children(node)
            .iter()
            .any(|child| source.node_text(child) == "abstract")
        || (language == "java" && rules::java_has_modifier(source, node, "abstract"))
}

/// Whether a declaration carries `static`: Java wraps it in `modifiers`, while
/// ECMAScript puts the keyword directly on the declaration.
fn declaration_is_static(source: &SourceText, node: &Node, language: &str) -> bool {
    if language == "java" {
        return rules::java_has_modifier(source, node, "static");
    }
    rules::has_keyword_child(source, node, "static")
}

/// Argument count for ECMAScript/Java calls, used to disambiguate overloads by arity.
fn call_argument_count(node: &Node, language: &str) -> Option<usize> {
    if !is_ecmascript(language) && language != "java" {
        return None;
    }
    let args = node.child_by_field_name("arguments")?;
    Some(rules::named_children(&args).len())
}

/// Declared parameter count for ECMAScript/Java callable definitions.
fn declaration_parameter_count(node: &Node, language: &str) -> Option<usize> {
    if language == "java" {
        if node.kind() != "method_declaration" && node.kind() != "constructor_declaration" {
            return None;
        }
        let params = node.child_by_field_name("parameters")?;
        return Some(rules::named_children(&params).len());
    }
    if !is_ecmascript(language) {
        return None;
    }
    if matches!(
        node.kind(),
        "function_declaration"
            | "function_expression"
            | "generator_function_declaration"
            | "method_definition"
            | "arrow_function"
    ) {
        let params = node.child_by_field_name("parameters")?;
        return Some(rules::named_children(&params).len());
    }
    if node.kind() == "variable_declarator" {
        if let Some(value) = node.child_by_field_name("value") {
            if matches!(
                value.kind(),
                "arrow_function" | "function_expression" | "generator_function"
            ) {
                let params = value.child_by_field_name("parameters")?;
                return Some(rules::named_children(&params).len());
            }
        }
    }
    None
}

/// Declaration header text for a Java class/interface/enum/record/method/constructor: everything
/// from the declaration start up to its `body` (or the header without the trailing `;` for an
/// abstract/interface method). Field variable declarators have no header signature.
fn java_signature(source: &SourceText, node: &Node) -> Option<String> {
    if !matches!(
        node.kind(),
        "class_declaration"
            | "record_declaration"
            | "interface_declaration"
            | "enum_declaration"
            | "method_declaration"
            | "constructor_declaration"
    ) {
        return None;
    }
    let body = node.child_by_field_name("body");
    let end = body
        .map(|body| body.start_byte())
        .unwrap_or_else(|| node.end_byte());
    let raw = source.text_between(node.start_byte(), end).trim();
    let text = if body.is_none() {
        raw.trim_end_matches(';').trim_end()
    } else {
        raw
    };
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

/// Cleaned Javadoc block immediately preceding a Java type, method, constructor, or field.
fn java_docstring(source: &SourceText, node: &Node) -> Option<String> {
    let anchor = if node.kind() == "variable_declarator" {
        node.parent()?
    } else {
        *node
    };
    let comment = anchor.prev_named_sibling()?;
    if comment.kind() != "block_comment" {
        return None;
    }
    let text = source.node_text(&comment);
    if !text.starts_with("/**") {
        return None;
    }
    clean_doc_comment(text)
}

/// Java annotation names applied to a declaration, in source order.
fn java_decorators(source: &SourceText, node: &Node) -> Vec<String> {
    let Some(modifiers) = rules::java_modifiers_node(node) else {
        return Vec::new();
    };
    rules::named_children(&modifiers)
        .into_iter()
        .filter(|child| matches!(child.kind(), "marker_annotation" | "annotation"))
        .filter_map(|child| {
            child
                .child_by_field_name("name")
                .map(|name| source.node_text(&name).to_string())
        })
        .filter(|name| !name.is_empty())
        .collect()
}

/// The receiver's simple name for a call whose receiver is statically nameable:
/// `this`, `super`, or a bare identifier. Java puts it in
/// `method_invocation.object`; ECMAScript wraps the callee in a `member_expression`
/// whose `object` is the receiver. Other shapes return `None`.
fn call_receiver_name(
    source: &SourceText,
    node: &Node,
    callee: &Node,
    language: &str,
) -> Option<String> {
    let receiver = if language == "java" {
        node.child_by_field_name("object")?
    } else if is_ecmascript(language) && callee.kind() == "member_expression" {
        callee.child_by_field_name("object")?
    } else {
        return None;
    };
    if matches!(receiver.kind(), "this" | "super" | "identifier") {
        Some(source.node_text(&receiver).to_string())
    } else {
        None
    }
}

/// The simple type name inside a Java object-creation `type` field: a bare
/// `type_identifier`, the base of a `generic_type` (never its type arguments), or the
/// final segment of a `scoped_type_identifier`.
fn java_type_name_node<'t>(node: &Node<'t>) -> Option<Node<'t>> {
    match node.kind() {
        "type_identifier" => Some(*node),
        "generic_type" => rules::named_children(node)
            .into_iter()
            .find(|child| child.kind() != "type_arguments")
            .and_then(|base| java_type_name_node(&base)),
        "scoped_type_identifier" => rules::named_children(node)
            .into_iter()
            .rfind(|child| child.kind() == "type_identifier"),
        _ => None,
    }
}

/// Whether a Java `type_identifier` is part of the class being instantiated by an enclosing
/// `object_creation_expression` (its `type` field, outside any `type_arguments`).
fn is_java_instantiation_type_name(node: &Node) -> bool {
    let mut current = *node;
    let mut parent = node.parent();
    while let Some(candidate) = parent {
        if candidate.kind() == "type_arguments" {
            return false;
        }
        if candidate.kind() == "object_creation_expression" {
            return candidate
                .child_by_field_name("type")
                .map(|type_node| same_span(Some(&type_node), &current))
                .unwrap_or(false);
        }
        current = candidate;
        parent = candidate.parent();
    }
    false
}

struct Walker<'a> {
    source: &'a SourceText<'a>,
    definitions: Vec<RawDefinition>,
    calls: Vec<RawCall>,
    imports: Vec<RawImport>,
    heritage: Vec<RawHeritageRef>,
    instantiations: Vec<RawInstantiation>,
    type_references: Vec<RawTypeReference>,
    container_names: Vec<String>,
    container_keys: Vec<Option<String>>,
    scope_kinds: Vec<ScopeKind>,
    type_param_scopes: Vec<Vec<String>>,
    common_js_exports: HashSet<String>,
}

impl<'a> Walker<'a> {
    fn new(source: &'a SourceText<'a>, common_js_exports: HashSet<String>) -> Self {
        Self {
            source,
            definitions: Vec::new(),
            calls: Vec::new(),
            imports: Vec::new(),
            heritage: Vec::new(),
            instantiations: Vec::new(),
            type_references: Vec::new(),
            container_names: Vec::new(),
            container_keys: vec![None],
            scope_kinds: vec![ScopeKind::Module],
            type_param_scopes: Vec::new(),
            common_js_exports,
        }
    }

    fn finish(self) -> FileExtraction {
        FileExtraction {
            definitions: self.definitions,
            calls: self.calls,
            imports: self.imports,
            heritage: self.heritage,
            instantiations: self.instantiations,
            type_references: self.type_references,
        }
    }

    fn visit(&mut self, node: &Node, spec: &LanguageSpec) {
        let matched = rules::match_definition(node, &spec.definitions);
        // A `scopeRestricted` rule matched inside a function/method body is treated as
        // no match at all — the node still gets visited below, just without becoming a
        // definition or a container.
        let captured = matched.filter(|index| {
            let rule = &spec.definitions[*index];
            rule.scope_restricted != Some(true)
                || self.scope_kinds.last() != Some(&ScopeKind::Other)
        });
        if let Some(index) = captured {
            let rule = &spec.definitions[index];
            if let Some(name_node) = rules::visit_name_node(node, rule) {
                self.capture(node, spec, rule, &name_node);
                return;
            }
        }

        if is_ecmascript(&spec.language) {
            if node.kind() == "new_expression" {
                if let Some(constructor) = node.child_by_field_name("constructor") {
                    if constructor.kind() == "identifier" {
                        let start = node.start_position();
                        self.instantiations.push(RawInstantiation {
                            source_key: self.container_keys.last().cloned().flatten(),
                            callee_name: self.source.node_text(&constructor).to_string(),
                            line: start.row + 1,
                            column: self.source.utf16_column(start.row, start.column),
                        });
                    }
                }
            } else if node.kind() == "type_identifier" {
                self.record_type_reference(node);
            }
        }

        if spec.language == "java" {
            if node.kind() == "object_creation_expression" {
                if let Some(type_node) = node.child_by_field_name("type") {
                    if let Some(name_node) = java_type_name_node(&type_node) {
                        let start = node.start_position();
                        self.instantiations.push(RawInstantiation {
                            source_key: self.container_keys.last().cloned().flatten(),
                            callee_name: self.source.node_text(&name_node).to_string(),
                            line: start.row + 1,
                            column: self.source.utf16_column(start.row, start.column),
                        });
                    }
                }
            } else if node.kind() == "type_identifier" {
                self.record_java_type_reference(node);
            }
        }

        if spec.call_types.iter().any(|kind| kind == node.kind()) {
            let field = spec
                .call_function_field_by_type
                .as_ref()
                .and_then(|by_type| by_type.get(node.kind()))
                .map(String::as_str)
                .unwrap_or(&spec.call_function_field);
            if let Some(callee) = node.child_by_field_name(field) {
                if let Some(name) = rules::callee_name(self.source, &callee) {
                    let callee_kind = callee.kind();
                    let is_bare_callee = callee_kind == "identifier" || callee_kind == "name";
                    // The `object`/`scope`/`receiver` checks cover call node shapes whose
                    // receiver sits in a sibling field rather than wrapping the callee.
                    let is_member_call = !is_bare_callee
                        || node.child_by_field_name("object").is_some()
                        || node.child_by_field_name("scope").is_some()
                        || node.child_by_field_name("receiver").is_some();
                    let start = node.start_position();
                    self.calls.push(RawCall {
                        caller_key: self.container_keys.last().cloned().flatten(),
                        callee_name: name,
                        line: start.row + 1,
                        column: self.source.utf16_column(start.row, start.column),
                        is_member_call,
                        receiver_name: call_receiver_name(
                            self.source,
                            node,
                            &callee,
                            &spec.language,
                        ),
                        argument_count: call_argument_count(node, &spec.language),
                    });
                }
            }
        }

        if spec.import_types.iter().any(|kind| kind == node.kind()) {
            let imports = if spec.language == "java" {
                rules::java_imports(self.source, node)
            } else {
                rules::ecmascript_imports(self.source, node)
            };
            self.imports.extend(imports);
        }

        if node.kind() == "call_expression" && is_ecmascript(&spec.language) {
            if let Some(require_import) = rules::common_js_require_import(self.source, node) {
                self.imports.push(require_import);
            }
        }

        // A callback or IIFE's function value is never itself captured as a definition,
        // but a `const`/`var` in its body is still function-local, so its scope must flip
        // to `Other` here regardless.
        let enters_bare_function_scope = spec
            .bare_function_scope_types
            .iter()
            .any(|kind| kind == node.kind());
        if enters_bare_function_scope {
            self.scope_kinds.push(ScopeKind::Other);
        }
        let own_type_params = ecmascript_type_parameter_names(self.source, node, &spec.language);
        let pushed_type_params = !own_type_params.is_empty();
        if pushed_type_params {
            self.type_param_scopes.push(own_type_params);
        }
        for child in rules::named_children(node) {
            self.visit(&child, spec);
        }
        if pushed_type_params {
            self.type_param_scopes.pop();
        }
        if enters_bare_function_scope {
            self.scope_kinds.pop();
        }
    }

    /// Record one captured definition, its heritage, and then recurse into its children
    /// with the definition pushed onto the container/scope stacks.
    fn capture(
        &mut self,
        node: &Node,
        spec: &LanguageSpec,
        rule: &crate::languages::DefinitionRule,
        name_node: &Node,
    ) {
        let start = node.start_position();
        let end = node.end_position();
        let key = format!(
            "{}:{}",
            start.row,
            self.source.utf16_column(start.row, start.column)
        );
        let parent_key = self.container_keys.last().cloned().flatten();
        let name = self.source.node_text(name_node).to_string();
        let kind = rule.kind.clone();
        let is_abstract = declaration_is_abstract(self.source, node, &spec.language);
        let visibility = declaration_visibility(self.source, node, &spec.language);
        let signature = if spec.language == "java" {
            java_signature(self.source, node)
        } else {
            ecmascript_signature(self.source, node, &spec.language)
        };
        let docstring = if spec.language == "java" {
            java_docstring(self.source, node)
        } else {
            ecmascript_docstring(self.source, node, &spec.language)
        };
        let type_parameters = ecmascript_type_parameters(self.source, node, &spec.language);
        let captured_type_params =
            ecmascript_type_parameter_names(self.source, node, &spec.language);

        self.definitions.push(RawDefinition {
            key: key.clone(),
            parent_key,
            kind: kind.clone(),
            name: name.clone(),
            container: self.container_names.clone(),
            start_line: start.row + 1,
            end_line: end.row + 1,
            start_column: self.source.utf16_column(start.row, start.column),
            end_column: self.source.utf16_column(end.row, end.column),
            is_exported: rules::is_exported(
                self.source,
                node,
                &spec.language,
                &name,
                &self.common_js_exports,
            ),
            is_async: rules::has_keyword_child(self.source, node, "async"),
            is_static: declaration_is_static(self.source, node, &spec.language),
            is_abstract,
            visibility,
            signature,
            docstring,
            type_parameters,
            decorators: if spec.language == "java" {
                java_decorators(self.source, node)
            } else {
                Vec::new()
            },
            parameter_count: declaration_parameter_count(node, &spec.language),
        });

        // Java routes class/record/interface heritage through its own helpers; the
        // ECMAScript-family grammars keep their existing class/interface extraction.
        let heritage = match kind.as_str() {
            "class" if spec.language == "java" => {
                rules::java_class_heritage(self.source, node, &key)
            }
            "interface" if spec.language == "java" => {
                rules::java_interface_heritage(self.source, node, &key)
            }
            "class" => rules::ecmascript_class_heritage(self.source, node, &key),
            "interface" => rules::ts_interface_heritage(self.source, node, &key),
            _ => Vec::new(),
        };
        self.heritage.extend(heritage);

        self.container_names.push(name);
        self.container_keys.push(Some(key));
        self.scope_kinds.push(match kind.as_str() {
            "class" | "struct" => ScopeKind::Class,
            "namespace" => ScopeKind::Module,
            _ => ScopeKind::Other,
        });
        self.type_param_scopes.push(captured_type_params);
        for child in rules::named_children(node) {
            self.visit(&child, spec);
        }
        self.type_param_scopes.pop();
        self.scope_kinds.pop();
        self.container_keys.pop();
        self.container_names.pop();
    }

    /// Record one Java `type_identifier` as a type reference unless it is a heritage clause
    /// (already an edge), a type-parameter declaration name, an instantiated class name, or a
    /// non-final segment of a scoped type name.
    fn record_java_type_reference(&mut self, node: &Node) {
        if is_java_instantiation_type_name(node) {
            return;
        }
        let Some(parent) = node.parent() else {
            return;
        };
        if parent.kind() == "type_parameter" {
            if let Some(first) = rules::named_children(&parent).into_iter().next() {
                if same_span(Some(&first), node) {
                    return;
                }
            }
        }
        let mut outermost = *node;
        while outermost.parent().map(|candidate| candidate.kind()) == Some("scoped_type_identifier")
        {
            outermost = outermost.parent().unwrap_or(outermost);
        }
        if !same_span(Some(&outermost), node) {
            let Some(last) = rules::named_children(&outermost).into_iter().last() else {
                return;
            };
            if !same_span(Some(&last), node) {
                return;
            }
        }
        let mut ancestor = Some(parent);
        while let Some(current) = ancestor {
            if matches!(
                current.kind(),
                "superclass" | "super_interfaces" | "extends_interfaces"
            ) {
                return;
            }
            ancestor = current.parent();
        }
        let start = node.start_position();
        self.type_references.push(RawTypeReference {
            source_key: self.container_keys.last().cloned().flatten(),
            target_name: self.source.node_text(node).to_string(),
            line: start.row + 1,
            column: self.source.utf16_column(start.row, start.column),
            relation: "references".to_string(),
        });
    }

    /// Record one ECMAScript `type_identifier` as a type reference unless it is a name being
    /// declared, a type parameter in scope, part of a qualified name, or a heritage clause.
    fn record_type_reference(&mut self, node: &Node) {
        let name = self.source.node_text(node);
        if self
            .type_param_scopes
            .iter()
            .any(|scope| scope.iter().any(|bound| bound == name))
        {
            return;
        }
        let Some(parent) = node.parent() else {
            return;
        };
        if parent.kind() == "nested_type_identifier" {
            return;
        }
        if parent.kind() == "type_parameter"
            && same_span(parent.child_by_field_name("name").as_ref(), node)
        {
            return;
        }
        if matches!(
            parent.kind(),
            "interface_declaration"
                | "class_declaration"
                | "abstract_class_declaration"
                | "type_alias_declaration"
                | "enum_declaration"
        ) && same_span(parent.child_by_field_name("name").as_ref(), node)
        {
            return;
        }
        let mut ancestor = Some(parent);
        while let Some(current) = ancestor {
            if matches!(
                current.kind(),
                "implements_clause" | "extends_type_clause" | "extends_clause"
            ) {
                return;
            }
            ancestor = current.parent();
        }
        let mut relation = "references";
        let mut annotation = Some(parent);
        while let Some(current) = annotation {
            if current.kind() == "type_annotation" {
                break;
            }
            annotation = current.parent();
        }
        if let Some(annotation) = annotation {
            if let Some(owner) = annotation.parent() {
                if matches!(
                    owner.kind(),
                    "variable_declarator" | "public_field_definition"
                ) && same_span(owner.child_by_field_name("type").as_ref(), &annotation)
                {
                    relation = "type_of";
                }
            }
        }
        let start = node.start_position();
        self.type_references.push(RawTypeReference {
            source_key: self.container_keys.last().cloned().flatten(),
            target_name: name.to_string(),
            line: start.row + 1,
            column: self.source.utf16_column(start.row, start.column),
            relation: relation.to_string(),
        });
    }
}

/// Extract every definition, call, import, and heritage ref from one parsed file.
pub fn extract_file(tree: &Tree, text: &str, spec: &LanguageSpec) -> FileExtraction {
    let source = SourceText::new(text);
    let root = tree.root_node();
    let common_js_exports = if is_ecmascript(&spec.language) {
        rules::common_js_exported_names(&source, &root)
    } else {
        HashSet::new()
    };
    let mut walker = Walker::new(&source, common_js_exports);
    walker.visit(&root, spec);
    walker.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_columns_match_web_tree_sitter() {
        let source = SourceText::new("const 变量 = foo(1)\nconst 😀 = bar(2)\n");
        // `foo(` sits at byte 15 and `bar(` at byte 13; the JS side reports the UTF-16
        // offsets instead, 11 for both.
        assert_eq!(source.utf16_column(0, 15), 11);
        assert_eq!(source.utf16_column(1, 13), 11);
        // Pure ASCII stays byte-identical.
        let ascii = SourceText::new("const a = foo(1)\n");
        assert_eq!(ascii.utf16_column(0, 12), 12);
    }

    #[test]
    fn descendants_of_type_is_depth_first_preorder() {
        let mut parser = tree_sitter::Parser::new();
        let language: tree_sitter::Language = tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into();
        parser.set_language(&language).expect("typescript grammar");
        let tree = parser
            .parse("const a = { b: 1 }\n", None)
            .expect("tree for source");
        let found = rules::descendants_of_type(&tree.root_node(), &["object", "pair"]);
        let kinds: Vec<&str> = found.iter().map(|node| node.kind()).collect();
        assert_eq!(kinds, vec!["object", "pair"]);
    }
}
