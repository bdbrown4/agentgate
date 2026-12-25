use super::cases::{accepts, count, matches, schema};
use super::{
    Fault, LEGACY, MODERN, NAME, Probe, Report, VERSION, Value, advisory, contains, json, nonblank,
    require, status,
};
use std::collections::{BTreeMap, BTreeSet};

pub(super) trait Channel {
    async fn exchange(&mut self, message: Value, id: Option<usize>, version: &str) -> Probe<Value>;
    fn session(&self) -> bool {
        false
    }
}

pub(super) fn unpack(msg: &Value, id: usize) -> Probe<Option<Value>> {
    require(msg["jsonrpc"] == "2.0")?;
    if msg.get("method").is_some() || msg["id"].as_f64() != Some(id as f64) {
        return Ok(None);
    }
    if let Some(e) = msg.get("error") {
        require(e.is_object() && msg.get("result").is_none())?;
        let legacy_only = e["code"].as_f64() == Some(-32022.0)
            && e["data"]["supported"].as_array().is_some_and(|versions| {
                versions
                    .iter()
                    .all(|v| nonblank(v) && v.as_str().is_some_and(|s| s < MODERN))
                    && versions
                        .iter()
                        .any(|v| v.as_str().is_some_and(|s| LEGACY.contains(&s)))
            });
        return Err(
            if legacy_only || matches!(e["code"].as_i64(), Some(-32601 | -32600)) {
                Fault::Legacy
            } else {
                Fault::Protocol
            },
        );
    }
    require(msg["result"].is_object())?;
    Ok(Some(msg["result"].clone()))
}

struct Rpc<'a, C> {
    channel: &'a mut C,
    id: usize,
    version: String,
}

impl<C: Channel> Rpc<'_, C> {
    async fn request(&mut self, method: &str, mut params: Value) -> Probe<Value> {
        self.id += 1;
        if method == "server/discover" || self.version == MODERN {
            params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion":MODERN,"io.modelcontextprotocol/clientCapabilities":{}})
        }
        let message = json!({"jsonrpc":"2.0","id":self.id,"method":method,"params":params});
        self.channel
            .exchange(message, Some(self.id), &self.version)
            .await
    }

    async fn handshake(&mut self, legacy: bool) -> Probe<Value> {
        let discovery = if legacy {
            None
        } else {
            match self.request("server/discover", json!({})).await {
                Ok(v) => Some(v),
                Err(Fault::Timeout | Fault::Legacy) => None,
                Err(e) => return Err(e),
            }
        };
        let info = if let Some(v) = discovery {
            require(
                contains(&v["supportedVersions"], MODERN)
                    && v["supportedVersions"]
                        .as_array()
                        .is_some_and(|versions| versions.iter().all(nonblank))
                    && v.get("protocolVersion").is_none_or(|x| x == MODERN)
                    && v.get("resultType").is_none_or(|x| x == "complete"),
            )?;
            self.version = MODERN.into();
            v
        } else {
            let v=self.request("initialize",json!({"protocolVersion":LEGACY[0],"capabilities":{},"clientInfo":{"name":"agentgate-doctor-rs","version":VERSION}})).await?;
            let ver = v["protocolVersion"].as_str().ok_or(Fault::Protocol)?;
            require(LEGACY.contains(&ver))?;
            self.version = ver.to_owned();
            v
        };
        let caps = &info["capabilities"];
        require(
            caps.is_object()
                && info.get("_meta").is_none_or(Value::is_object)
                && caps.get("tools").is_none_or(Value::is_object)
                && info.get("instructions").is_none_or(Value::is_string),
        )?;
        let server = info
            .get("serverInfo")
            .or_else(|| info["_meta"].get("io.modelcontextprotocol/serverInfo"));
        if self.version != MODERN || server.is_some() {
            require(server.is_some_and(|v| nonblank(&v["name"]) && v["version"].is_string()))?
        }
        if self.version != MODERN {
            self.channel
                .exchange(
                    json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
                    None,
                    &self.version,
                )
                .await?;
        }
        Ok(info)
    }

    async fn list(&mut self) -> Probe<Vec<Value>> {
        let mut args = json!({});
        let mut tools = Vec::new();
        let mut seen = BTreeSet::new();
        for _ in 0..20 {
            let mut out = self.request("tools/list", args.clone()).await?;
            require(out.get("resultType").is_none_or(|v| v == "complete"))?;
            if self.version == MODERN {
                require(
                    count(&out["ttlMs"]).is_some()
                        && matches!(out["cacheScope"].as_str(), Some("private" | "public")),
                )?;
            }
            let page = out["tools"].as_array_mut().ok_or(Fault::Protocol)?;
            require(tools.len() + page.len() <= 4096)?;
            tools.append(page);
            let Some(cursor) = out.get("nextCursor") else {
                return Ok(tools);
            };
            let c = cursor.as_str().ok_or(Fault::Protocol)?;
            require(!c.is_empty() && c.len() <= 4096 && seen.insert(c.to_owned()))?;
            args["cursor"] = cursor.clone();
        }
        Err(Fault::Protocol)
    }
}

pub(super) type Tools = BTreeMap<String, Value>;

fn inspect_tools(
    r: &mut Report,
    raw: Vec<Value>,
    info: &Value,
    expected: &[String],
    modern: bool,
) -> Probe<Tools> {
    let mut tools = Tools::new();
    let mut names = vec![];
    let (mut schemas, mut descriptions, mut hints, mut valid_names) = (true, true, true, true);
    let stdio = r.transport == "stdio";
    let (mut conflict, mut missing, mut unusual) = (false, false, false);
    let (mut read, mut other) = (0, 0);
    for t in raw {
        let name = t["name"].as_str().unwrap_or_default();
        let valid = if stdio {
            NAME.is_match(name)
        } else {
            !name.is_empty()
                && !name
                    .chars()
                    .any(|c| c.is_whitespace() || c < ' ' || c as u32 == 127)
        };
        if !valid || tools.contains_key(name) {
            valid_names = false;
            continue;
        }
        unusual |= name.contains(['/', ':']);
        schemas &= schema(&t["inputSchema"], false) && t["inputSchema"]["type"] == "object";
        if let Some(s) = t.get("outputSchema") {
            schemas &= schema(s, false) && (modern || s["type"] == "object")
        }
        descriptions &= ["description", "title"]
            .iter()
            .all(|key| t.get(key).is_none_or(Value::is_string));
        missing |= !nonblank(&t["description"]);
        if let Some(a) = t.get("annotations") {
            let keys = [
                "readOnlyHint",
                "destructiveHint",
                "idempotentHint",
                "openWorldHint",
            ];
            hints &= a.is_object()
                && a.get("title").is_none_or(Value::is_string)
                && keys.iter().all(|k| a.get(k).is_none_or(Value::is_boolean));
            if a["readOnlyHint"] == true {
                read += 1;
                conflict |= a["destructiveHint"] == true;
            } else if keys.iter().any(|k| a.get(k).is_some()) {
                other += 1
            }
        }
        names.push(name.to_owned());
        tools.insert(name.to_owned(), t);
    }
    require(stdio || (valid_names && schemas && descriptions && hints))?;
    let len = names.len();
    r.tools.listed = names;
    r.tools.count = len;
    r.add(
        "mcp.tools-list",
        if valid_names {
            advisory(!stdio || !unusual)
        } else {
            "fail"
        },
        &format!("{len} tools"),
    );
    if len != 0 && r.transport == "stdio" {
        r.add("mcp.schemas", status(schemas), "");
        r.add(
            "mcp.descriptions",
            if descriptions {
                advisory(!missing)
            } else {
                "fail"
            },
            "",
        );
        r.add(
            "mcp.annotations",
            if hints { advisory(!conflict) } else { "fail" },
            &format!(
                "{read} marked read-only, {other} with other hints, {} using MCP defaults",
                len - read - other
            ),
        );
    }
    if let Some(compact) =
        super::compact::guidance(&tools, info["instructions"].as_str().unwrap_or_default())
    {
        r.add("mcp.compact-guidance", advisory(compact), "");
    }
    if !expected.is_empty() {
        r.add(
            "mcp.expected-tools",
            status(expected.iter().all(|n| tools.contains_key(n))),
            "",
        )
    }
    Ok(tools)
}

pub(super) async fn inspect(
    r: &mut Report,
    ch: &mut impl Channel,
    expected: &[String],
    legacy: bool,
    cases: &[Value],
) -> Tools {
    let mut rpc = Rpc {
        channel: ch,
        id: 0,
        version: String::new(),
    };
    let mut stage = String::from("mcp.handshake");
    let result:Probe<Tools>=async{
  let info=rpc.handshake(legacy).await?;
  let modern=rpc.version==MODERN;
  r.handshake=json!({"method":if modern{"server/discover"}else{"initialize"},"protocolVersion":rpc.version});
  if r.transport!="stdio"{
      r.handshake["session"]=json!(rpc.channel.session());
      let server = info.get("serverInfo").unwrap_or(&info["_meta"]["io.modelcontextprotocol/serverInfo"]);
      if let Some(name) = server["name"].as_str().filter(|s| s.chars().count() <= 128 && !s.chars().any(|c| c.is_control() || matches!(c,'\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))) {
          r.handshake["serverName"]=json!(name);
      }
  }
  r.add(&stage,"pass",&rpc.version);
  stage="mcp.tools-list".into();
  if info["capabilities"].get("tools").is_none(){
   r.add(&stage,"skip","No tools capability");
   if !expected.is_empty()||!cases.is_empty(){r.add("mcp.expected-tools","fail","")}
   return Ok(Tools::new())
  }
  let tools=inspect_tools(r,rpc.list().await?,&info,expected,modern)?;
  if cases.is_empty()||!r.ok{return Ok(tools)}
  if !cases.iter().all(|c|tools.get(c["tool"].as_str().unwrap_or("")).is_some_and(|t|accepts(&t["inputSchema"],&c["arguments"]))){
   r.add("mcp.preflight","fail","No calls sent");
   return Ok(tools)
  }
  for c in cases{
   r.tool_calls+=1;
   stage=format!("mcp.case.{}",r.tool_calls);
   let out=rpc.request("tools/call",json!({"name":c["tool"],"arguments":c["arguments"]})).await?;
   if !matches(&out,&c["expect"],modern){r.add(&stage,"fail","Result mismatch or tool error");break}
   r.add(&stage,"pass","Expectations matched")
  }
  Ok(tools)
 }.await;
    let tools = result.unwrap_or_else(|e| {
        r.failure(&stage, e);
        Tools::new()
    });
    for i in r.tool_calls + 1..=cases.len() {
        r.add(&format!("mcp.case.{i}"), "skip", "")
    }
    tools
}
