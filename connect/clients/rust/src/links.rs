use super::*;
use agentgate_connect::gateway::{
    AgentGateway, Guides, NoticeOptions, Options, Page, TokenCounter, estimate_markdown_tokens,
    negotiate_markdown, parse_link_header, prefers_markdown,
};
use axum::http::{HeaderMap, HeaderName, Method};

fn lower(h: &HeaderMap) -> Value {
    Value::Object(
        h.iter()
            .map(|(k, v)| (k.to_string(), json!(v.to_str().unwrap())))
            .collect(),
    )
}
pub async fn run(_store: &SharedStore, c: &Value) -> StoreResult<Value> {
    let invalid = json!({"invalid":true});
    let mut h = HeaderMap::new();
    if c["action"] == "markdown" {
        for (k, v) in c["headers"].as_object().unwrap() {
            h.insert(
                HeaderName::from_bytes(k.as_bytes())?,
                v.as_str().unwrap().parse()?,
            );
        }
        let method = text(c, "method").parse::<Method>()?;
        let accept = text(c, "accept");
        let mut rendered = 0;
        let count = |s: &str| {
            c["exact"]
                .as_i64()
                .unwrap_or_else(|| estimate_markdown_tokens(s) as i64)
        };
        let tokens =
            (c["tokens"] == true || c["exact"].is_number()).then_some(&count as TokenCounter);
        let Ok(resp) = negotiate_markdown(
            &method,
            accept,
            &h,
            || {
                rendered += 1;
                c["body"].as_str().map(String::from)
            },
            tokens,
        ) else {
            return Ok(invalid);
        };
        let mut val = json!({"rendered":rendered,"preferred":prefers_markdown(accept)});
        if let Some(resp) = resp {
            val["headers"] = lower(resp.headers());
            val["body"] = json!(String::from_utf8(
                axum::body::to_bytes(resp.into_body(), 4 * 1024 * 1024)
                    .await?
                    .to_vec()
            )?);
        }
        return Ok(val);
    }
    let g = AgentGateway::new(Options {
        base_path: "/api".into(),
        guides: Guides {
            agents: true,
            agents_markdown: true,
            ..Default::default()
        },
        disabled: serde_json::from_value(c["off"].clone()).unwrap_or_default(),
        ..Options::site("Buns & rolls", approval::SITE)
    })?;
    let mut page: Page = serde_json::from_value(c["page"].clone()).unwrap_or_default();
    if c["page"].is_object() {
        page.links.get_or_insert_with(Default::default);
    }
    page.absolute = c["absolute"] == true;
    let opts: NoticeOptions = serde_json::from_value(c["notice"].clone()).unwrap_or_default();
    let Ok(notice) = g.agent_notice(&page, &opts) else {
        return Ok(invalid);
    };
    for name in ["link", "vary"] {
        if let Some(v) = c[name].as_str() {
            h.insert(name, v.parse()?);
        }
    }
    if g.discovery_headers(&mut h, &page).is_err() {
        return Ok(invalid);
    }
    let headers = lower(&h);
    g.discovery_headers(&mut h, &page)?;
    Ok(
        json!({"targets":g.discovery_targets(&page)?,"head":g.head_tags(&page)?,"headers":headers,"again":lower(&h),
              "parsed":parse_link_header(h["link"].to_str()?),"notice":notice,"robots":g.robots_txt(),"tag":g.catalog_link_tag()}),
    )
}
