//! M3c: the file model's TypeScript type declarations (`fileData.tsTypes`) and
//! the React entry point (`fileData.entryPoint`).
//!
//! The analyser visits `TSTypeAliasDeclaration` and `TSInterfaceDeclaration`
//! and stores the result of `getType`/`getMember`
//! (`src/analyzer/type/helper.ts`). This module ports those pure AST-to-data
//! conversions. It deliberately does not resolve type references to ids: the
//! persisted `TypeDataDeclare` carries an `id` and `name.id` that the JS side
//! derives from the file path and name, and reference resolution
//! (`FileDB.resolveTsTypeID`) only rewrites refs for imports. The gate derives
//! ids and compares the remaining structure.
//!
//! `entryPoint` mirrors `analyzer/callExpression.ts`: `createRoot(...).render`
//! and `hydrateRoot(...)` calls whose callee is imported from
//! `react-dom/client`.

use std::collections::HashMap;

use oxc_ast::ast::*;
use oxc_ast::AstKind;
use oxc_semantic::AstNodes;
use serde_json::{json, Map, Value};

use crate::{strip_parens, ImportFact, Lines};

pub(crate) struct TypeModel {
    /// One `TypeDataDeclare` without its derived `id`/`name.id`.
    pub declarations: Vec<Value>,
    /// `None` when the file has no entry-point call.
    pub entry_point: Option<Value>,
}

pub(crate) fn extract_type_model(
    nodes: &AstNodes<'_>,
    lines: &Lines<'_>,
    imports: &[ImportFact],
) -> TypeModel {
    let mut declarations = Vec::new();
    for node in nodes.iter() {
        match node.kind() {
            AstKind::TSTypeAliasDeclaration(declaration) => {
                declarations.push(type_alias(declaration, lines));
            }
            AstKind::TSInterfaceDeclaration(declaration) => {
                declarations.push(interface(declaration, lines));
            }
            _ => {}
        }
    }

    TypeModel {
        declarations,
        entry_point: entry_point(nodes, lines, imports),
    }
}

fn loc_value(lines: &Lines<'_>, offset: u32) -> Value {
    let loc = lines.loc(offset);
    json!({ "line": loc.line, "column": loc.column })
}

/// `getPattern` for a declaration identifier: `{ type, name, loc, id }`; the
/// gate derives `id` (a hash of the name).
fn name_value(lines: &Lines<'_>, name: &str, offset: u32) -> Value {
    json!({
        "type": "identifier",
        "name": name,
        "loc": loc_value(lines, offset),
    })
}

fn type_alias(declaration: &TSTypeAliasDeclaration<'_>, lines: &Lines<'_>) -> Value {
    json!({
        "type": "type",
        "name": name_value(lines, declaration.id.name.as_str(), declaration.id.span.start),
        "body": get_type(&declaration.type_annotation, lines),
        "loc": loc_value(lines, declaration.id.span.start),
    })
}

fn interface(declaration: &TSInterfaceDeclaration<'_>, lines: &Lines<'_>) -> Value {
    let mut body = Vec::new();
    for signature in &declaration.body.body {
        if let Some(member) = get_member(signature, lines) {
            body.push(member);
        }
    }

    let mut data = Map::new();
    data.insert("type".to_string(), Value::String("interface".to_string()));
    data.insert(
        "name".to_string(),
        name_value(
            lines,
            declaration.id.name.as_str(),
            declaration.id.span.start,
        ),
    );
    data.insert("body".to_string(), Value::Array(body));
    data.insert(
        "loc".to_string(),
        loc_value(lines, declaration.id.span.start),
    );

    if !declaration.extends.is_empty() {
        let mut extends = Vec::new();
        for heritage in &declaration.extends {
            match &heritage.type_name {
                TSTypeName::IdentifierReference(identifier) => {
                    extends.push(Value::String(identifier.name.to_string()));
                }
                TSTypeName::QualifiedName(qualified) => {
                    extends.push(Value::String(qualified_name(qualified).join(".")));
                }
                // Babel's `TSExpressionWithTypeArguments.expression` branch only
                // accepts Identifier / TSQualifiedName.
                TSTypeName::ThisExpression(_) => {}
            }
        }
        data.insert("extends".to_string(), Value::Array(extends));
    }

    if let Some(parameters) = &declaration.type_parameters {
        let mut params = Map::new();
        for parameter in &parameters.params {
            let mut data_param = Map::new();
            data_param.insert(
                "name".to_string(),
                Value::String(parameter.name.name.to_string()),
            );
            if let Some(constraint) = &parameter.constraint {
                data_param.insert("constraint".to_string(), get_type(constraint, lines));
            }
            if let Some(default) = &parameter.default {
                data_param.insert("default".to_string(), get_type(default, lines));
            }
            params.insert(parameter.name.name.to_string(), Value::Object(data_param));
        }
        data.insert("params".to_string(), Value::Object(params));
    }

    Value::Object(data)
}

// ---------------------------------------------------------------------------
// `getMember` (src/analyzer/type/helper.ts)
// ---------------------------------------------------------------------------

fn signature_key_name<'a, 'b>(key: &'a PropertyKey<'b>) -> Option<&'a str> {
    match key {
        // Babel's `getMember` only accepts `Identifier` keys; string/number/
        // private/expression keys return null and the member is dropped.
        PropertyKey::StaticIdentifier(identifier) => Some(identifier.name.as_str()),
        _ => None,
    }
}

fn get_member(signature: &TSSignature<'_>, lines: &Lines<'_>) -> Option<Value> {
    match signature {
        TSSignature::TSPropertySignature(member) => {
            let name = signature_key_name(&member.key)?;
            let annotation = member.type_annotation.as_ref()?;
            let mut data = Map::new();
            data.insert(
                "signatureType".to_string(),
                Value::String("property".to_string()),
            );
            data.insert("name".to_string(), Value::String(name.to_string()));
            data.insert(
                "type".to_string(),
                get_type(&annotation.type_annotation, lines),
            );
            data.insert("loc".to_string(), loc_value(lines, member.span.start));
            if member.optional {
                data.insert("optional".to_string(), Value::Bool(true));
            }
            if member.computed {
                data.insert("computed".to_string(), Value::Bool(true));
            }
            Some(Value::Object(data))
        }
        TSSignature::TSIndexSignature(member) => {
            let mut data = Map::new();
            data.insert(
                "signatureType".to_string(),
                Value::String("index".to_string()),
            );
            data.insert(
                "type".to_string(),
                get_type(&member.type_annotation.type_annotation, lines),
            );
            data.insert(
                "parameter".to_string(),
                json!({
                    "name": member.parameter.name.as_str(),
                    "type": get_type(&member.parameter.type_annotation.type_annotation, lines),
                }),
            );
            Some(Value::Object(data))
        }
        TSSignature::TSMethodSignature(member) => {
            let name = signature_key_name(&member.key)?;
            let mut data = Map::new();
            data.insert(
                "signatureType".to_string(),
                Value::String("method".to_string()),
            );
            data.insert("name".to_string(), Value::String(name.to_string()));
            data.insert("params".to_string(), Value::Array(Vec::new()));
            data.insert("parameters".to_string(), Value::Array(Vec::new()));
            data.insert(
                "return".to_string(),
                return_type(member.return_type.as_deref(), lines),
            );
            data.insert("loc".to_string(), loc_value(lines, member.span.start));
            if member.optional {
                data.insert("optional".to_string(), Value::Bool(true));
            }
            if member.computed {
                data.insert("computed".to_string(), Value::Bool(true));
            }
            fill_type_parameters(&mut data, member.type_parameters.as_deref(), lines);
            fill_parameters(&mut data, &member.params, lines);
            Some(Value::Object(data))
        }
        TSSignature::TSCallSignatureDeclaration(member) => {
            let mut data = Map::new();
            data.insert(
                "signatureType".to_string(),
                Value::String("method".to_string()),
            );
            data.insert("name".to_string(), Value::String(String::new()));
            data.insert("params".to_string(), Value::Array(Vec::new()));
            data.insert("parameters".to_string(), Value::Array(Vec::new()));
            data.insert(
                "return".to_string(),
                return_type(member.return_type.as_deref(), lines),
            );
            fill_type_parameters(&mut data, member.type_parameters.as_deref(), lines);
            fill_parameters(&mut data, &member.params, lines);
            Some(Value::Object(data))
        }
        TSSignature::TSConstructSignatureDeclaration(member) => {
            let mut data = Map::new();
            data.insert(
                "signatureType".to_string(),
                Value::String("method".to_string()),
            );
            data.insert("name".to_string(), Value::String(String::new()));
            data.insert("params".to_string(), Value::Array(Vec::new()));
            data.insert("parameters".to_string(), Value::Array(Vec::new()));
            data.insert(
                "return".to_string(),
                return_type(member.return_type.as_deref(), lines),
            );
            fill_type_parameters(&mut data, member.type_parameters.as_deref(), lines);
            fill_parameters(&mut data, &member.params, lines);
            Some(Value::Object(data))
        }
    }
}

/// `{ type: "void" }` when a signature has no return annotation. Babel's
/// `getMember` only asserts the annotation for call/construct signatures and
/// uses void for methods.
fn return_type(annotation: Option<&TSTypeAnnotation<'_>>, lines: &Lines<'_>) -> Value {
    match annotation {
        Some(annotation) => get_type(&annotation.type_annotation, lines),
        None => json!({ "type": "void" }),
    }
}

fn fill_type_parameters(
    data: &mut Map<String, Value>,
    parameters: Option<&TSTypeParameterDeclaration<'_>>,
    lines: &Lines<'_>,
) {
    let Some(parameters) = parameters else {
        return;
    };
    let params = parameters
        .params
        .iter()
        .map(|parameter| type_parameter(parameter, lines))
        .collect::<Vec<_>>();
    data.insert("params".to_string(), Value::Array(params));
}

fn fill_parameters(
    data: &mut Map<String, Value>,
    params: &FormalParameters<'_>,
    lines: &Lines<'_>,
) {
    let mut parameters = Vec::new();
    for parameter in &params.items {
        parameters.push(parameter_value(
            &parameter.pattern,
            parameter.type_annotation.as_deref(),
            parameter.optional,
            lines,
        ));
    }
    if let Some(rest) = &params.rest {
        let mut data = Map::new();
        data.insert(
            "param".to_string(),
            rest_element(&rest.rest.argument)
                .unwrap_or_else(|| json!({ "type": "rest-element", "name": "" })),
        );
        if let Some(annotation) = rest.type_annotation.as_deref() {
            data.insert(
                "typeData".to_string(),
                get_type(&annotation.type_annotation, lines),
            );
        }
        parameters.push(Value::Object(data));
    }
    data.insert("parameters".to_string(), Value::Array(parameters));
}

fn parameter_value(
    pattern: &BindingPattern<'_>,
    annotation: Option<&TSTypeAnnotation<'_>>,
    optional: bool,
    lines: &Lines<'_>,
) -> Value {
    let mut data = Map::new();
    data.insert(
        "param".to_string(),
        get_func_param(pattern).unwrap_or_else(|| json!({ "type": "named", "name": "" })),
    );
    if let Some(annotation) = annotation {
        data.insert(
            "typeData".to_string(),
            get_type(&annotation.type_annotation, lines),
        );
    }
    if optional {
        data.insert("optional".to_string(), Value::Bool(true));
    }
    Value::Object(data)
}

fn type_parameter(parameter: &TSTypeParameter<'_>, lines: &Lines<'_>) -> Value {
    let mut data = Map::new();
    data.insert(
        "name".to_string(),
        Value::String(parameter.name.name.to_string()),
    );
    if let Some(constraint) = &parameter.constraint {
        data.insert("constraint".to_string(), get_type(constraint, lines));
    }
    if let Some(default) = &parameter.default {
        data.insert("default".to_string(), get_type(default, lines));
    }
    if parameter.r#in {
        data.insert("in".to_string(), Value::Bool(true));
    }
    if parameter.out {
        data.insert("out".to_string(), Value::Bool(true));
    }
    Value::Object(data)
}

// ---------------------------------------------------------------------------
// `getFuncParam` (src/analyzer/type/helper.ts)
// ---------------------------------------------------------------------------

fn get_func_param(pattern: &BindingPattern<'_>) -> Option<Value> {
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => Some(json!({
            "type": "named",
            "name": identifier.name.as_str(),
        })),
        BindingPattern::ObjectPattern(object) => {
            let mut properties = Vec::new();
            for property in &object.properties {
                let key = signature_key_name(&property.key)?;
                properties.push(json!({
                    "type": "object-property",
                    "shorthand": property.shorthand,
                    "key": key,
                    "value": get_func_param(&property.value)?,
                }));
            }
            if let Some(rest) = &object.rest {
                properties.push(rest_element(&rest.argument)?);
            }
            Some(json!({ "type": "object-pattern", "property": properties }))
        }
        BindingPattern::ArrayPattern(array) => {
            let mut elements = Vec::new();
            for element in array.elements.iter().flatten() {
                elements.push(get_func_param(element)?);
            }
            if let Some(rest) = &array.rest {
                elements.push(rest_element(&rest.argument)?);
            }
            Some(json!({ "type": "array-pattern", "elements": elements }))
        }
        // Babel's parameter type union has no assignment pattern; recurse into
        // the left side instead of failing.
        BindingPattern::AssignmentPattern(assignment) => get_func_param(&assignment.left),
    }
}

fn rest_element(pattern: &BindingPattern<'_>) -> Option<Value> {
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => Some(json!({
            "type": "rest-element",
            "name": identifier.name.as_str(),
        })),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// `getType` (src/analyzer/type/helper.ts)
// ---------------------------------------------------------------------------

fn get_type(ts_type: &TSType<'_>, lines: &Lines<'_>) -> Value {
    match ts_type {
        TSType::TSStringKeyword(_) => json!({ "type": "string" }),
        TSType::TSNumberKeyword(_) => json!({ "type": "number" }),
        TSType::TSBooleanKeyword(_) => json!({ "type": "boolean" }),
        TSType::TSLiteralType(literal) => json!({
            "type": "literal-type",
            "literal": literal_type(&literal.literal),
        }),
        TSType::TSNullKeyword(_) => json!({ "type": "null" }),
        TSType::TSUndefinedKeyword(_) => json!({ "type": "undefined" }),
        TSType::TSVoidKeyword(_) => json!({ "type": "void" }),
        TSType::TSUnknownKeyword(_) => json!({ "type": "unknown" }),
        TSType::TSNeverKeyword(_) => json!({ "type": "never" }),
        TSType::TSBigIntKeyword(_) => json!({ "type": "bigint" }),
        TSType::TSTypeReference(reference) => type_reference(&**reference, lines),
        TSType::TSArrayType(array) => json!({
            "type": "array",
            "element": get_type(&array.element_type, lines),
        }),
        TSType::TSAnyKeyword(_) => json!({ "type": "any" }),
        TSType::TSObjectKeyword(_) => json!({ "type": "object" }),
        TSType::TSSymbolKeyword(_) => json!({ "type": "symbol" }),
        TSType::TSThisType(_) => json!({ "type": "this" }),
        TSType::TSUnionType(union) => json!({
            "type": "union",
            "members": union.types.iter().map(|member| get_type(member, lines)).collect::<Vec<_>>(),
        }),
        TSType::TSIntersectionType(intersection) => json!({
            "type": "intersection",
            "members": intersection.types.iter().map(|member| get_type(member, lines)).collect::<Vec<_>>(),
        }),
        TSType::TSTypeLiteral(literal) => {
            let members = literal
                .members
                .iter()
                .filter_map(|member| get_member(member, lines))
                .collect::<Vec<_>>();
            json!({ "type": "type-literal", "members": members })
        }
        TSType::TSParenthesizedType(parenthesis) => json!({
            "type": "parenthesis",
            "members": get_type(&parenthesis.type_annotation, lines),
        }),
        TSType::TSFunctionType(function) => function_type(&**function, lines),
        TSType::TSTupleType(tuple) => tuple_type(&**tuple, lines),
        TSType::TSIndexedAccessType(index) => json!({
            "type": "index-access",
            "indexType": get_type(&index.index_type, lines),
            "objectType": get_type(&index.object_type, lines),
        }),
        TSType::TSTypeQuery(query) => type_query(&**query),
        TSType::TSImportType(import) => import_type(&**import),
        TSType::TSTemplateLiteralType(template) => json!({
            "type": "literal-type",
            "literal": {
                "type": "template",
                "expression": template.types.iter().map(|member| get_type(member, lines)).collect::<Vec<_>>(),
                "quasis": template
                    .quasis
                    .iter()
                    .map(|quasi| Value::String(quasi.value.raw.as_str().to_string()))
                    .collect::<Vec<_>>(),
            },
        }),
        TSType::TSIntrinsicKeyword(_) => json!({ "type": "intrinsic" }),
        TSType::TSTypeOperatorType(operator) => json!({
            "type": "type-operator",
            "operator": type_operator(operator.operator),
            "typeAnnotation": get_type(&operator.type_annotation, lines),
        }),
        TSType::TSConstructorType(constructor) => constructor_type(&**constructor, lines),
        TSType::TSTypePredicate(predicate) => type_predicate(&**predicate, lines),
        TSType::TSConditionalType(conditional) => json!({
            "type": "conditional-type",
            "checkType": get_type(&conditional.check_type, lines),
            "extendsType": get_type(&conditional.extends_type, lines),
            "trueType": get_type(&conditional.true_type, lines),
            "falseType": get_type(&conditional.false_type, lines),
        }),
        TSType::TSInferType(infer) => {
            let mut data = Map::new();
            data.insert("type".to_string(), Value::String("infer-type".to_string()));
            data.insert(
                "name".to_string(),
                Value::String(infer.type_parameter.name.name.to_string()),
            );
            if let Some(constraint) = &infer.type_parameter.constraint {
                data.insert("constraint".to_string(), get_type(constraint, lines));
            }
            Value::Object(data)
        }
        TSType::TSMappedType(mapped) => mapped_type(&**mapped, lines),
        // `getType` has no branch for a named tuple member outside a tuple; the
        // tuple branch handles it explicitly.
        TSType::TSNamedTupleMember(_) => json!({ "type": "any" }),
        // JSDoc types fall through to the default branch.
        TSType::JSDocNullableType(_)
        | TSType::JSDocNonNullableType(_)
        | TSType::JSDocUnknownType(_) => json!({ "type": "any" }),
    }
}

fn literal_type(literal: &TSLiteral<'_>) -> Value {
    match literal {
        TSLiteral::BooleanLiteral(literal) => {
            json!({ "type": "boolean", "value": literal.value })
        }
        TSLiteral::NumericLiteral(literal) => {
            json!({ "type": "number", "value": number_value(literal.value) })
        }
        TSLiteral::StringLiteral(literal) => {
            json!({ "type": "string", "value": literal.value.display().to_string() })
        }
        TSLiteral::BigIntLiteral(literal) => {
            json!({ "type": "bigint", "value": literal.value.as_str() })
        }
        TSLiteral::TemplateLiteral(literal) => {
            // Only a no-substitution template reaches this branch, so
            // `expressions` is empty.
            json!({
                "type": "template",
                "expression": literal
                    .expressions
                    .iter()
                    .map(expression_type_fallback)
                    .collect::<Vec<_>>(),
                "quasis": literal
                    .quasis
                    .iter()
                    .map(|quasi| Value::String(quasi.value.raw.as_str().to_string()))
                    .collect::<Vec<_>>(),
            })
        }
        TSLiteral::UnaryExpression(literal) => {
            let argument = match &literal.argument {
                Expression::NumericLiteral(number) => {
                    json!({ "type": "number", "value": number_value(number.value) })
                }
                Expression::BigIntLiteral(bigint) => {
                    json!({ "type": "bigint", "value": bigint.value.as_str() })
                }
                _ => json!({ "type": "string", "value": "" }),
            };
            json!({
                "type": "unary",
                "operator": unary_operator(literal.operator),
                "prefix": true,
                "argument": argument,
            })
        }
    }
}

/// `JSON.stringify` of a JS number; non-finite values are not valid JSON and
/// cannot come from a TypeScript literal type in practice.
fn number_value(value: f64) -> Value {
    serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number)
}

fn type_reference(reference: &TSTypeReference<'_>, lines: &Lines<'_>) -> Value {
    let mut data = match &reference.type_name {
        TSTypeName::IdentifierReference(identifier) => {
            let mut data = Map::new();
            data.insert("type".to_string(), Value::String("ref".to_string()));
            data.insert("refType".to_string(), Value::String("named".to_string()));
            data.insert(
                "name".to_string(),
                Value::String(identifier.name.to_string()),
            );
            data
        }
        TSTypeName::QualifiedName(qualified) => {
            let mut data = Map::new();
            data.insert("type".to_string(), Value::String("ref".to_string()));
            data.insert(
                "refType".to_string(),
                Value::String("qualified".to_string()),
            );
            data.insert(
                "names".to_string(),
                Value::Array(
                    qualified_name(qualified)
                        .into_iter()
                        .map(Value::String)
                        .collect(),
                ),
            );
            data
        }
        // Babel's `TSTypeReference.typeName` is an identifier or a qualified
        // name; any other node becomes `any`.
        TSTypeName::ThisExpression(_) => return json!({ "type": "any" }),
    };
    if let Some(arguments) = &reference.type_arguments {
        data.insert(
            "params".to_string(),
            Value::Array(
                arguments
                    .params
                    .iter()
                    .map(|member| get_type(member, lines))
                    .collect(),
            ),
        );
    }
    Value::Object(data)
}

fn qualified_name(name: &TSQualifiedName<'_>) -> Vec<String> {
    let mut names = Vec::new();
    qualified_name_into(name, &mut names);
    names
}

fn qualified_name_into(name: &TSQualifiedName<'_>, names: &mut Vec<String>) {
    match &name.left {
        TSTypeName::IdentifierReference(identifier) => names.push(identifier.name.to_string()),
        TSTypeName::QualifiedName(qualified) => qualified_name_into(qualified, names),
        TSTypeName::ThisExpression(_) => {}
    }
    names.push(name.right.name.to_string());
}

fn function_type(function: &TSFunctionType<'_>, lines: &Lines<'_>) -> Value {
    let mut data = Map::new();
    data.insert("type".to_string(), Value::String("function".to_string()));
    data.insert("params".to_string(), Value::Array(Vec::new()));
    data.insert("parameters".to_string(), Value::Array(Vec::new()));
    data.insert(
        "return".to_string(),
        get_type(&function.return_type.type_annotation, lines),
    );
    fill_type_parameters(&mut data, function.type_parameters.as_deref(), lines);
    fill_parameters(&mut data, &function.params, lines);
    prepend_this_parameter(&mut data, function.this_param.as_deref(), lines);
    Value::Object(data)
}

/// Babel exposes `(this: T) => U` as an ordinary first parameter named `this`;
/// oxc stores it separately.
fn prepend_this_parameter(
    data: &mut Map<String, Value>,
    this_param: Option<&TSThisParameter<'_>>,
    lines: &Lines<'_>,
) {
    let Some(this_param) = this_param else {
        return;
    };
    let Some(parameters) = data.get_mut("parameters").and_then(Value::as_array_mut) else {
        return;
    };
    let mut parameter = Map::new();
    parameter.insert(
        "param".to_string(),
        json!({ "type": "named", "name": "this" }),
    );
    if let Some(annotation) = &this_param.type_annotation {
        parameter.insert(
            "typeData".to_string(),
            get_type(&annotation.type_annotation, lines),
        );
    }
    parameters.insert(0, Value::Object(parameter));
}

fn constructor_type(constructor: &TSConstructorType<'_>, lines: &Lines<'_>) -> Value {
    let mut data = Map::new();
    data.insert("type".to_string(), Value::String("constructor".to_string()));
    data.insert("params".to_string(), Value::Array(Vec::new()));
    data.insert("parameters".to_string(), Value::Array(Vec::new()));
    data.insert(
        "return".to_string(),
        get_type(&constructor.return_type.type_annotation, lines),
    );
    if constructor.r#abstract {
        data.insert("abstract".to_string(), Value::Bool(true));
    }
    fill_type_parameters(&mut data, constructor.type_parameters.as_deref(), lines);
    fill_parameters(&mut data, &constructor.params, lines);
    Value::Object(data)
}

fn tuple_type(tuple: &TSTupleType<'_>, lines: &Lines<'_>) -> Value {
    let mut elements = Vec::new();
    for element in &tuple.element_types {
        match element {
            TSTupleElement::TSNamedTupleMember(member) => elements.push(json!({
                "type": "named",
                "name": member.label.name.as_str(),
                "optional": member.optional,
                "typeData": member.element_type.as_ts_type().map_or_else(|| json!({ "type": "any" }), |element| get_type(element, lines)),
            })),
            TSTupleElement::TSOptionalType(optional) => elements.push(json!({
                "type": "unnamed",
                "optional": true,
                "typeData": get_type(&optional.type_annotation, lines),
            })),
            TSTupleElement::TSRestType(rest) => elements.push(json!({
                "type": "unnamed",
                "rest": true,
                "typeData": get_type(&rest.type_annotation, lines),
            })),
            other => {
                if let Some(ts_type) = other.as_ts_type() {
                    elements.push(json!({
                        "type": "unnamed",
                        "typeData": get_type(ts_type, lines),
                    }));
                }
            }
        }
    }
    json!({ "type": "tuple", "elements": elements })
}

fn type_query(query: &TSTypeQuery<'_>) -> Value {
    let expr = match &query.expr_name {
        TSTypeQueryExprName::TSImportType(import) => {
            let mut data = Map::new();
            data.insert("type".to_string(), Value::String("import".to_string()));
            data.insert(
                "name".to_string(),
                Value::String(import.source.value.display().to_string()),
            );
            if let Some(qualifier) = &import.qualifier {
                match qualifier {
                    TSImportTypeQualifier::Identifier(identifier) => {
                        data.insert(
                            "qualifier".to_string(),
                            Value::String(identifier.name.to_string()),
                        );
                    }
                    // Babel's branch returns `any` when the qualifier is not an
                    // identifier; `getType` then returns that instead of a query.
                    TSImportTypeQualifier::QualifiedName(_) => return json!({ "type": "any" }),
                }
            }
            Value::Object(data)
        }
        other => match other.as_ts_type_name() {
            Some(TSTypeName::IdentifierReference(identifier)) => {
                let mut data = Map::new();
                data.insert("type".to_string(), Value::String("ref".to_string()));
                data.insert("refType".to_string(), Value::String("named".to_string()));
                data.insert(
                    "name".to_string(),
                    Value::String(identifier.name.to_string()),
                );
                Value::Object(data)
            }
            Some(TSTypeName::QualifiedName(qualified)) => {
                let mut data = Map::new();
                data.insert("type".to_string(), Value::String("ref".to_string()));
                data.insert(
                    "refType".to_string(),
                    Value::String("qualified".to_string()),
                );
                data.insert(
                    "names".to_string(),
                    Value::Array(
                        qualified_name(qualified)
                            .into_iter()
                            .map(Value::String)
                            .collect(),
                    ),
                );
                Value::Object(data)
            }
            _ => return json!({ "type": "any" }),
        },
    };
    json!({ "type": "query", "expr": expr })
}

fn import_type(import: &TSImportType<'_>) -> Value {
    let mut data = Map::new();
    data.insert("type".to_string(), Value::String("import".to_string()));
    data.insert(
        "name".to_string(),
        Value::String(import.source.value.display().to_string()),
    );
    if let Some(qualifier) = &import.qualifier {
        match qualifier {
            TSImportTypeQualifier::Identifier(identifier) => {
                data.insert(
                    "qualifier".to_string(),
                    Value::String(identifier.name.to_string()),
                );
            }
            TSImportTypeQualifier::QualifiedName(_) => return json!({ "type": "any" }),
        }
    }
    Value::Object(data)
}

fn type_predicate(predicate: &TSTypePredicate<'_>, lines: &Lines<'_>) -> Value {
    let parameter_name = match &predicate.parameter_name {
        TSTypePredicateName::Identifier(identifier) => Value::String(identifier.name.to_string()),
        TSTypePredicateName::This(_) => json!({ "type": "this" }),
    };
    let mut data = Map::new();
    data.insert(
        "type".to_string(),
        Value::String("type-predicate".to_string()),
    );
    data.insert("parameterName".to_string(), parameter_name);
    if predicate.asserts {
        data.insert("asserts".to_string(), Value::Bool(true));
    }
    if let Some(annotation) = &predicate.type_annotation {
        data.insert(
            "typeAnnotation".to_string(),
            get_type(&annotation.type_annotation, lines),
        );
    }
    Value::Object(data)
}

fn mapped_type(mapped: &TSMappedType<'_>, lines: &Lines<'_>) -> Value {
    let mut type_parameter = Map::new();
    type_parameter.insert(
        "name".to_string(),
        Value::String(mapped.key.name.to_string()),
    );
    type_parameter.insert(
        "constraint".to_string(),
        get_type(&mapped.constraint, lines),
    );

    let mut data = Map::new();
    data.insert("type".to_string(), Value::String("mapped-type".to_string()));
    data.insert("typeParameter".to_string(), Value::Object(type_parameter));
    if let Some(readonly) = mapped.readonly {
        data.insert("readonly".to_string(), modifier(readonly));
    }
    if let Some(optional) = mapped.optional {
        data.insert("optional".to_string(), modifier(optional));
    }
    if let Some(name_type) = &mapped.name_type {
        data.insert("nameType".to_string(), get_type(name_type, lines));
    }
    if let Some(annotation) = &mapped.type_annotation {
        data.insert("typeAnnotation".to_string(), get_type(annotation, lines));
    }
    Value::Object(data)
}

fn modifier(operator: TSMappedTypeModifierOperator) -> Value {
    match operator {
        TSMappedTypeModifierOperator::True => Value::Bool(true),
        TSMappedTypeModifierOperator::Plus => Value::String("+".to_string()),
        TSMappedTypeModifierOperator::Minus => Value::String("-".to_string()),
    }
}

fn type_operator(operator: TSTypeOperatorOperator) -> Value {
    Value::String(
        match operator {
            TSTypeOperatorOperator::Keyof => "keyof",
            TSTypeOperatorOperator::Unique => "unique",
            TSTypeOperatorOperator::Readonly => "readonly",
        }
        .to_string(),
    )
}

fn unary_operator(operator: UnaryOperator) -> Value {
    Value::String(
        match operator {
            UnaryOperator::UnaryPlus => "+",
            UnaryOperator::UnaryNegation => "-",
            UnaryOperator::LogicalNot => "!",
            UnaryOperator::BitwiseNot => "~",
            UnaryOperator::Typeof => "typeof",
            UnaryOperator::Void => "void",
            UnaryOperator::Delete => "delete",
        }
        .to_string(),
    )
}

/// Expressions inside a `TSLiteral::TemplateLiteral` are parser artifacts; the
/// only substitution-free template that reaches here has none.
fn expression_type_fallback(expression: &Expression<'_>) -> Value {
    match expression {
        Expression::Identifier(identifier) => {
            json!({ "type": "ref", "refType": "named", "name": identifier.name.as_str() })
        }
        _ => json!({ "type": "any" }),
    }
}

// ---------------------------------------------------------------------------
// `entryPoint` (src/analyzer/callExpression.ts)
// ---------------------------------------------------------------------------

const REACT_DOM_CLIENT: &str = "react-dom/client";

fn entry_point(nodes: &AstNodes<'_>, lines: &Lines<'_>, imports: &[ImportFact]) -> Option<Value> {
    // `isImportFromSource` only compares the statement source for a local name.
    let mut import_sources: HashMap<&str, &str> = HashMap::new();
    for import in imports {
        for specifier in &import.specifiers {
            import_sources.insert(specifier.local_name.as_str(), import.source.as_str());
        }
    }
    let imported_from_react_dom =
        |name: &str| import_sources.get(name).copied() == Some(REACT_DOM_CLIENT);

    let mut entry_point = None;
    // Babel's enter order is source order; the last matching call wins because
    // every match overwrites the file's entry point.
    for node in nodes.iter() {
        let AstKind::CallExpression(call) = node.kind() else {
            continue;
        };
        let loc = loc_value(lines, call.span.start);

        if let Expression::StaticMemberExpression(member) = strip_parens(&call.callee) {
            if member.property.name == "render" {
                if let Expression::CallExpression(inner) = &member.object {
                    let inner_callee = strip_parens(&inner.callee);
                    let matches_create_root = match inner_callee {
                        Expression::Identifier(identifier) => {
                            identifier.name == "createRoot" && imported_from_react_dom("createRoot")
                        }
                        Expression::StaticMemberExpression(inner_member) => {
                            inner_member.property.name == "createRoot"
                                && is_react_dom_object(
                                    &inner_member.object,
                                    &imported_from_react_dom,
                                )
                        }
                        _ => false,
                    };
                    if matches_create_root {
                        entry_point = Some(entry_point_value(
                            "createRoot",
                            loc.clone(),
                            jsx_tag_name(call.arguments.first()),
                        ));
                    }
                }
            }

            if member.property.name == "hydrateRoot"
                && is_react_dom_object(&member.object, &imported_from_react_dom)
            {
                entry_point = Some(entry_point_value(
                    "hydrateRoot",
                    loc.clone(),
                    jsx_tag_name(call.arguments.get(1)),
                ));
            }
        } else if let Expression::Identifier(identifier) = strip_parens(&call.callee) {
            if identifier.name == "hydrateRoot" && imported_from_react_dom("hydrateRoot") {
                entry_point = Some(entry_point_value(
                    "hydrateRoot",
                    loc,
                    jsx_tag_name(call.arguments.get(1)),
                ));
            }
        }
    }
    entry_point
}

/// `isCreateRootMemberExpression` / `isHydrateRootMemberExpression`: the object
/// must be an identifier imported from `react-dom/client`.
fn is_react_dom_object(
    object: &Expression<'_>,
    imported_from_react_dom: &impl Fn(&str) -> bool,
) -> bool {
    match strip_parens(object) {
        Expression::Identifier(identifier) => imported_from_react_dom(identifier.name.as_str()),
        _ => false,
    }
}

fn entry_point_value(kind: &str, loc: Value, component: Option<String>) -> Value {
    let mut data = Map::new();
    data.insert("kind".to_string(), Value::String(kind.to_string()));
    data.insert("loc".to_string(), loc);
    if let Some(component) = component {
        data.insert("component".to_string(), Value::String(component));
    }
    Value::Object(data)
}

fn jsx_tag_name(argument: Option<&Argument<'_>>) -> Option<String> {
    let expression = argument?.as_expression()?;
    jsx_tag_name_expression(expression)
}

/// `getJSXTagName`: a JSX element with a plain identifier name, or a fragment
/// as `Fragment`; parens are transparent (the parser disables paren nodes).
fn jsx_tag_name_expression(expression: &Expression<'_>) -> Option<String> {
    match expression {
        Expression::JSXElement(element) => match &element.opening_element.name {
            JSXElementName::Identifier(identifier) => Some(identifier.name.to_string()),
            JSXElementName::IdentifierReference(identifier) => Some(identifier.name.to_string()),
            _ => None,
        },
        Expression::JSXFragment(_) => Some("Fragment".to_string()),
        Expression::ParenthesizedExpression(parenthesized) => {
            jsx_tag_name_expression(&parenthesized.expression)
        }
        _ => None,
    }
}

/// The `getType` payload for one type node, for consumers outside the file
/// model (class prop/state types and prop extraction in `vars.rs`).
pub(crate) fn type_data_for(type_: &TSType<'_>, lines: &Lines<'_>) -> Value {
    get_type(type_, lines)
}
