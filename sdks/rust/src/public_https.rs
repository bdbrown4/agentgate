//! Validate every DNS answer before binding a one-shot HTTPS client.
//! TLS validation uses the original host. No proxy or automatic redirect.
use ipnet::IpNet;
use reqwest::{Client, redirect::Policy};
use std::{net::IpAddr, sync::LazyLock, time::Duration};
use tokio::net::lookup_host;
use url::{Host, Url};

static EXCLUDED: LazyLock<Vec<IpNet>> = LazyLock::new(|| {
    [
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.0.0.0/24",
        "192.0.2.0/24",
        "192.88.99.0/24",
        "192.168.0.0/16",
        "198.18.0.0/15",
        "198.51.100.0/24",
        "203.0.113.0/24",
        "224.0.0.0/4",
        "240.0.0.0/4",
        "::/96",
        "::ffff:0:0:0/96",
        "fc00::/7",
        "fe80::/10",
        "fec0::/10",
        "ff00::/8",
        "2001::/32",
        "2001:db8::/32",
        "2002::/16",
        "64:ff9b::/96",
        "64:ff9b:1::/48",
        "100::/64",
    ]
    .iter()
    .map(|s| s.parse().expect("constant network"))
    .collect()
});
pub(crate) fn allowed(ip: IpAddr) -> bool {
    !EXCLUDED.iter().any(|n| n.contains(&ip.to_canonical()))
}

pub(crate) async fn client(u: &Url, per: Duration) -> Option<Client> {
    if u.scheme() != "https" || u.password().is_some() || !u.username().is_empty() {
        return None;
    }
    let mut builder = Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(per);
    match u.host()? {
        Host::Ipv4(ip) if allowed(ip.into()) => {}
        Host::Ipv6(ip) if allowed(ip.into()) => {}
        Host::Domain(host) => {
            let addresses =
                tokio::time::timeout(per, lookup_host((host, u.port_or_known_default()?)))
                    .await
                    .ok()?
                    .ok()?
                    .collect::<Vec<_>>();
            if addresses.is_empty() || !addresses.iter().all(|a| allowed(a.ip())) {
                return None;
            }
            builder = builder.resolve_to_addrs(host, &addresses);
        }
        _ => return None,
    }
    builder.build().ok()
}
