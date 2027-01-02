"""Build the three advisory views using only structured, redacted observations."""

from __future__ import annotations

_SIGNAL = {
    "head-metadata": "HTML head",
    "http-header": "HTTP Link",
    "ai-catalog": "linked AI Catalog",
    "server-card": "linked server card",
}
_POINTER = {
    "url": "absolute URL",
    "path": "relative path",
    "link": "link target only",
    "none": "no endpoint",
    "skip": "not checked",
    "unavailable": "unavailable",
}
_SKIP = {
    "disabled": "MCP checks disabled.",
    "incomplete": "The homepage could not be read.",
    "no-endpoint": "No MCP endpoint to verify.",
}


def assess(
    report, outcome, *, signals=(), html="skip", markdown="skip", llms="skip", expected=False
):
    machine = {"signals": list(signals), "status": "pass" if signals else "warn"}
    if outcome in ("disabled", "incomplete"):
        machine.update(status="skip", summary=_SKIP[outcome])
    elif signals:
        machine["summary"] = "MCP advertised via " + ", ".join(_SIGNAL[s] for s in signals) + "."
    else:
        machine.update(
            summary="No explicit metadata or linked card identifies the MCP server.",
            guidance='Publish rel="mcp" in the HTML head or HTTP Link header, or link an AI Catalog with a connection card.',
        )
    visible = "url" in (html, markdown)
    text = {
        "html": html,
        "markdown": markdown,
        "llmsTxt": llms,
        "status": "pass" if visible else "warn",
        "summary": f"HTML: {_POINTER[html]}, Markdown: {_POINTER[markdown]}, llms.txt: {_POINTER[llms]}.",
    }
    if outcome in _SKIP:
        text.update(
            status="skip", summary=_SKIP[outcome], html="skip", markdown="skip", llmsTxt="skip"
        )
    elif not visible:
        text["guidance"] = (
            "Print the full MCP URL in homepage text or Markdown. Readers can discard link targets."
            + (" Use --front-door to check negotiated Markdown." if markdown == "skip" else "")
        )
    connection = {"outcome": outcome, "status": "fail"}
    stage = "tools/list" if report.handshake else "The MCP handshake"
    if outcome in _SKIP:
        connection.update(status="skip", summary=_SKIP[outcome])
    elif outcome == "off-origin":
        connection.update(
            status="skip",
            summary="The advertised remote is outside the allowed origin.",
            guidance="Confirm the intended server origin before allowing cross-origin probes.",
        )
    elif outcome == "ready":
        n = len(report.listed)
        connection.update(
            status="pass",
            summary=f"{report.handshake['method']} and tools/list succeeded for this caller ({n} {'tool' if n == 1 else 'tools'}).",
        )
    elif outcome == "no-tools":
        connection.update(
            status="fail" if expected else "skip",
            summary="The server answered the handshake without declaring a tools capability. Doctor skipped tools/list.",
        )
    elif outcome in ("unauthorized", "forbidden"):
        connection.update(
            summary=f"{stage} did not complete. The server returned HTTP {401 if outcome == 'unauthorized' else 403}.",
            guidance="Check the intended access policy and retry with authorized credentials if required.",
        )
    else:
        connection.update(
            summary=f"{stage} failed for this caller.",
            guidance="Check the tools/list response and pagination."
            if report.handshake
            else "Check the endpoint and supported MCP versions.",
        )
    report.assessments = {
        "machineReadable": machine,
        "textOnly": text,
        "connection": connection,
        "clientNote": "Clients decide which servers to offer or use. A user or administrator may need to configure or approve the connection.",
    }
