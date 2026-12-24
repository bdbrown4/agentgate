using System.Diagnostics;
using System.Text.Json.Nodes;
using static AgentGate.Connect.AgentGateway;

namespace AgentGate.Connect;

public static partial class Federation
{
    internal sealed partial class Peer
    {
        private delegate Task<JsonObject> Request(string method,JsonObject args);

        private async Task CloseAsync(Dictionary<string,string> headers)
        {
            try{await ExchangeAsync("close",null,headers,CancellationToken.None);}
            catch{ /* Cleanup must not mask a completed result. */ }
        }

        private async Task WithConnectionAsync(Func<Request,Task> execute,bool startup,CancellationToken token,Func<bool> expired)
        {
            if(Version==Current)
            {
                await execute(async(method,args)=>{
                    Dictionary<string,string> h=new(){["mcp-protocol-version"]=Current,["mcp-method"]=method};
                    if(method=="tools/call")h["mcp-name"]=Str(args["name"])!;
                    args["_meta"]=new JsonObject{
                        ["io.modelcontextprotocol/protocolVersion"]=Current,
                        ["io.modelcontextprotocol/clientCapabilities"]=new JsonObject()
                    };
                    return (await ExchangeAsync(method,args,h,token,expired)).Result!;
                });
                return;
            }
            var init=await ExchangeAsync("initialize",new JsonObject{
                ["protocolVersion"]="2025-11-25",["capabilities"]=new JsonObject(),
                ["clientInfo"]=new JsonObject{["name"]="agentgate",["version"]="0.1.0"}
            },null,token,expired);
            Dictionary<string,string> headers=[];
            if(!string.IsNullOrEmpty(init.Session))headers["mcp-session-id"]=init.Session;
            try
            {
                var revision=Str(init.Result!["protocolVersion"]);
                Check(revision!=null&&revision!=Current&&ProtocolVersions.Contains(revision));
                if(startup)VersionSeen(revision,Str(init.Result["serverInfo"]?["version"]),true);
                headers["mcp-protocol-version"]=revision;
                await ExchangeAsync("notifications/initialized",new(),headers,token,expired);
                await execute(async(method,args)=>(await ExchangeAsync(method,args,headers,token,expired)).Result!);
            }
            finally
            {
                if(!string.IsNullOrEmpty(init.Session))_=CloseAsync(headers);
            }
        }

        private static JsonObject Descriptor(JsonObject raw)
        {
            JsonObject selected=new();
            foreach(var k in new[]{"inputSchema","outputSchema"})
            {
                if(k=="outputSchema"&&!raw.ContainsKey(k))continue;
                var schema=raw[k] as JsonObject??throw Invalid();
                Check(Str(schema["type"])=="object"&&!schema.ContainsKey("~standard"));
                if(k=="outputSchema"){
                    JsonObject tool=new(){["inputSchema"]=new JsonObject{["type"]="object"},["outputSchema"]=schema.DeepClone()};
                    var project=GatewaySchema.Compact(tool);
                    selected[k]=(project==null?tool[k]:tool[k]!["anyOf"]![0])!.DeepClone();
                }
                else selected[k]=schema.DeepClone();
            }
            if(raw.ContainsKey("annotations"))
            {
                foreach(var (key,item) in raw["annotations"] as JsonObject??throw Invalid())
                    Check(!Hint(key)||item is JsonValue v&&v.TryGetValue<bool>(out _));
            }
            if(Str(raw["title"]) is { } title)selected["title"]=CleanMetadata(title,256);
            if(Str(raw["description"]) is { } text)selected["description"]=CleanMetadata(text);
            return selected;
        }

        internal async Task DiscoverToolsAsync(CancellationToken parent)
        {
            using var deadline=CancellationTokenSource.CreateLinkedTokenSource(parent);
            deadline.CancelAfter(Spec.TimeoutMs??30000);
            var policies=((FederatedMcp)Spec).Tools;
            Dictionary<string,JsonObject> selected=new(StringComparer.Ordinal);
            await WithConnectionAsync(async request=>{
                if(Version==Current)
                {
                    var info=await request("server/discover",new());
                    Check(info["supportedVersions"] is JsonArray revisions&&revisions.Any(v=>Str(v)==Current));
                    var server=info["_meta"]?["io.modelcontextprotocol/serverInfo"]??info["serverInfo"];
                    VersionSeen(Current,Str(server?["version"]));
                }
                HashSet<string> cursors=new(StringComparer.Ordinal);
                JsonObject query=new();
                for(int page=0;page<20;page++){
                    var doc=await request("tools/list",query);
                    foreach(var item in doc["tools"] as JsonArray??throw Invalid())
                    {
                        var key=Str(item?["name"])??throw Invalid();
                        if(policies.ContainsKey(key))selected.Add(key,Descriptor(item!.AsObject()));
                    }
                    if(!doc.ContainsKey("nextCursor"))return;
                    var cursor=Str(doc["nextCursor"]);
                    Check(!string.IsNullOrEmpty(cursor)&&cursors.Add(cursor));
                    query=new(){["cursor"]=cursor};
                }
                throw Invalid();
            },true,deadline.Token,()=>deadline.IsCancellationRequested&&!parent.IsCancellationRequested);

            foreach(var (name,policy) in policies)
            {
                var spec=selected[name];
                spec["name"]=Prefix+name;
                Tools.Add(new(Prefix+name,Str(spec["description"])??"",spec["inputSchema"]!.AsObject(),
                    (args,call)=>InvokeToolAsync(name,args,call),policy.Public,policy.Scopes,Str(spec["title"]),
                    spec["outputSchema"] as JsonObject,policy.Annotations,Spec.TimeoutMs,policy.RequiresApproval));
            }
            Contracts(selected.Values);
        }

        private async ValueTask<JsonObject> InvokeToolAsync(string name,JsonObject args,CallContext call)
        {
            try
            {
                var start=Stopwatch.GetTimestamp();
                JsonObject result=new();
                await WithConnectionAsync(async request=>{
                    var reply=await request("tools/call",new JsonObject{["name"]=name,["arguments"]=args.DeepClone()});
                    Check(!reply.ContainsKey("error")&&(!reply.ContainsKey("isError")||(bool?)reply["isError"]==false)
                        &&(!reply.ContainsKey("resultType")||Str(reply["resultType"])=="complete")
                        &&reply["content"] is JsonArray parts&&parts.All(v=>Str(v?["type"])!=null));
                    result["content"]=reply["content"]!.DeepClone();
                    if(reply.ContainsKey("structuredContent"))
                        result["structuredContent"]=(reply["structuredContent"] as JsonObject??throw Invalid()).DeepClone();
                },false,call.Cancellation,()=>call.TimeoutElapsed?.Invoke()??Stopwatch.GetElapsedTime(start).TotalMilliseconds>=(Spec.TimeoutMs??30000));
                return result;
            }
            catch{
                return new JsonObject{["isError"]=true,["content"]=new JsonArray(new JsonObject{
                    ["type"]="text",["text"]="The upstream MCP tool could not complete the request."})};
            }
        }
    }
}
