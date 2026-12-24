using System.Net;
using System.Net.Sockets;

namespace AgentGate.Connect;

/// <summary>New public connections validate all DNS results at socket creation.</summary>
internal static class PublicHttps
{
    private static readonly IPNetwork[] Restricted = new[]
    {
        "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
        "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24",
        "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4", "::/96", "::ffff:0:0:0/96", "fc00::/7", "fe80::/10",
        "fec0::/10", "ff00::/8", "2001::/32", "2001:db8::/32", "2002::/16", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64"
    }.Select(x => IPNetwork.Parse(x)).ToArray();

    internal static bool Allowed(IPAddress ip)
    {
        if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
        return (ip.AddressFamily == AddressFamily.InterNetwork ||
            ip.AddressFamily == AddressFamily.InterNetworkV6 && ip.ScopeId == 0) && !Restricted.Any(n => n.Contains(ip));
    }

    private static async ValueTask<Stream> Connect(SocketsHttpConnectionContext context, CancellationToken token)
    {
        var host = context.DnsEndPoint;
        if (context.InitialRequestMessage.RequestUri is not { Scheme: "https", UserInfo.Length: 0 } ||
            host.Host.Contains('%')) throw new InvalidDataException();
        var answers = await Dns.GetHostAddressesAsync(host.Host, token);
        if (answers.Length == 0 || !answers.All(Allowed)) throw new InvalidDataException();
        foreach (var ip in answers)
        {
            var socket = new Socket(ip.AddressFamily, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
            try
            {
                // SocketsHttpHandler performs TLS with the original DNS name.
                await socket.ConnectAsync(new IPEndPoint(ip, host.Port), token);
                return new NetworkStream(socket, ownsSocket: true);
            }
            catch (SocketException) { socket.Dispose(); }
            catch { socket.Dispose(); throw; }
        }
        throw new HttpRequestException("Public HTTPS transport unavailable");
    }

    internal static HttpClient Create() => new(new SocketsHttpHandler
    {
        UseProxy = false, UseCookies = false, MaxResponseHeadersLength = 64, AllowAutoRedirect = false, ConnectCallback = Connect
    }) { Timeout = Timeout.InfiniteTimeSpan };
}
