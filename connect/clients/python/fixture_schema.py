from agentgate_connect import validate_json_schema


def run(call):
    return [validate_json_schema(schema, value, strict_formats=strict) is None for schema, value, strict in call["rows"]]
