namespace AgentGate.Connect.Payments;

// Scope a loopback exemption to this request only. Registering the same
// adapter on another host never carries permission over to that host.
internal static class SandboxAccess
{
    private static readonly AsyncLocal<bool> Loopback = new();
    internal static bool OptIn => Environment.GetEnvironmentVariable("AGENTGATE_ALLOW_SANDBOX") == "1";
    internal static bool ExplicitProduction =>
        new[] { "NODE_ENV", "DOTNET_ENVIRONMENT", "ASPNETCORE_ENVIRONMENT" }.Any(name =>
            Environment.GetEnvironmentVariable(name)?.Equals("production", StringComparison.OrdinalIgnoreCase) == true);
    internal static bool Allowed => OptIn || Loopback.Value && !ExplicitProduction;
    internal static IDisposable Enter(bool enabled)
    {
        var previous = Loopback.Value;
        Loopback.Value = enabled;
        return new Reset(previous);
    }
    private sealed class Reset(bool value) : IDisposable
    {
        public void Dispose() => Loopback.Value = value;
    }
}
