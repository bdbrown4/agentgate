from agentgate_connect import (
    catalog_menu_json_ld, catalog_product_json_ld, serialize_json_ld, WebMcpForm,
    content_signal_headers, pick_fields, select_response,
)
import json


def run(c):
    try:
        match c["action"]:
            case "product" | "menu":
                if c["action"] == "product":
                    doc = catalog_product_json_ld(c["business"], c["item"])
                else:
                    doc = catalog_menu_json_ld(c["business"], c.get("items"), c.get("menuName", "Menu"))
                raw = serialize_json_ld(doc)
                return dict(result=json.loads(raw), safe="<" not in raw)
            case "form":
                options = c["form"]
                form = WebMcpForm(options["name"], options["description"], enabled=options.get("enabled", True),
                                  reserved_names=options.get("reservedNames", []))
                return dict(form=form.form, fields=[form.field(**f) for f in c["fields"]])
            case "signals":
                return content_signal_headers(c["signals"], c.get("headers"))
            case "format":
                calls = 0

                def compact(record):
                    nonlocal calls
                    calls += 1
                    return pick_fields(record, c["fields"])

                value = select_response(c["value"], c.get("mode"), compact)
                return dict(calls=calls, value=value)
    except (TypeError, ValueError, KeyError):
        return dict(invalid=True)
    raise ValueError("unknown markup operation")
