use agentgate_connect::gateway::schema::validate;
use serde_json::{Value, json};

#[test]
fn adjacent_whole_numbers_are_distinct_even_beyond_exact_float_precision() {
    let id = 9_007_199_254_740_992_u64;
    for (low, high) in [
        (json!(id), json!(id + 1)),
        (json!(id as f64), json!(id + 1)),
        (json!(u64::MAX - 1), json!(u64::MAX)),
        (json!(u64::MAX), json!(u64::MAX as f64)),
        (json!(i64::MIN), json!(i64::MIN + 1)),
        (json!(-1.5), json!(-1)),
        (json!(-1), json!(-0.75)),
    ] {
        for rule in [
            json!({"const":low}),
            json!({"enum":[low]}),
            json!({"maximum":low}),
            json!({"exclusiveMaximum":high}),
        ] {
            assert!(validate(&rule, &low, false).is_ok(), "{rule}, {low}");
            assert!(validate(&rule, &high, false).is_err(), "{rule}, {high}");
        }
        for rule in [json!({"minimum":high}), json!({"exclusiveMinimum":low})] {
            assert!(validate(&rule, &high, false).is_ok());
            assert!(validate(&rule, &low, false).is_err());
        }
    }
    assert!(validate(&json!({"const":1.0}), &json!(1), false).is_ok());
    assert!(validate(&json!({"uniqueItems":true}), &json!([id, id + 1]), false).is_ok());
    assert!(validate(&json!({"uniqueItems":true}), &json!([1, 1.0]), false).is_err());
}

#[test]
fn wrongly_typed_constraints_are_invalid_schemas() {
    for key in ["minLength", "maxLength", "minItems", "maxItems"] {
        for bad in [json!("1"), json!(false), json!(-1), json!(1.5), Value::Null] {
            assert_eq!(
                validate(&json!({(key):bad}), &json!([]), false).unwrap_err(),
                "invalid or unsupported schema"
            );
        }
    }
    for value in [json!("title"), json!(1), json!([true]), Value::Null] {
        assert!(validate(&json!({"required":value}), &json!({}), false).is_err());
    }
    assert!(validate(&json!({"minLength":1.0,"maxLength":2}), &json!("ok"), false).is_ok());
}

#[test]
fn long_keys_are_borrowed_and_final_failure_paths_are_bounded() {
    let key = "x".repeat(64_000);
    let schema = json!({"additionalProperties":{"items":{"type":"number"}}});
    let mut values = vec![json!(1); 4096];
    values.push(json!(true));
    let reason = validate(&schema, &json!({(key):values}), false).unwrap_err();
    assert!(
        reason.starts_with("$.…[4096]: expected") && reason.len() < 128,
        "{reason}"
    );
    assert_eq!(
        validate(
            &json!({"properties":{"shop":{"items":{"required":["id"]}}}}),
            &json!({"shop":[{"id":1},{}]}),
            false
        )
        .unwrap_err(),
        "$.shop[1].id: required"
    );
}

#[test]
fn repeated_string_formats_use_the_same_compiled_expression() {
    for (format, valid, invalid) in [
        ("date", "2024-02-29", "2023-02-29"),
        ("date-time", "2024-02-29T23:59:59Z", "2024-02-29T25:59:59Z"),
        ("time", "12:30:01+05:30", "12:60:01+05:30"),
        ("url", "https://shop.example/cart", "file:///shop"),
    ] {
        let schema = json!({"items":{"format":format}});
        assert!(validate(&schema, &Value::Array(vec![json!(valid); 256]), false).is_ok());
        assert!(validate(&schema, &json!([invalid]), false).is_err());
    }
}
