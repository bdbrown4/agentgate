using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private static bool[] ValidateSchemas(JsonObject c) =>
        c["rows"]!.AsArray().Select(node => {
            var row = node!.AsArray();
            return GatewaySchema.Validate(row[0]!.AsObject(), row[1], output: false, strictFormats: (bool)row[2]!) == null;
        }).ToArray();

}
