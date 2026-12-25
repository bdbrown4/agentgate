//! Optional merchant-operated payment adapters. All hosts and routes are explicit.
mod budget;
mod lease;
mod money;
pub use budget::*;
pub use money::*;
mod engine;
pub use engine::*;
mod surface;
pub use surface::*;
mod acp;
pub use acp::*;
mod acp_sandbox;
pub use acp_sandbox::*;
mod ap2;
pub use ap2::*;
mod mpp;
pub use mpp::*;

// Native applications rarely set NODE_ENV. A missing environment must
// never enable simulated transactions or well-known development secrets.
fn sandbox_enabled() -> bool {
    std::env::var("AGENTGATE_ALLOW_SANDBOX").as_deref() == Ok("1")
        && !std::env::var("NODE_ENV").is_ok_and(|v| v.eq_ignore_ascii_case("production"))
}
