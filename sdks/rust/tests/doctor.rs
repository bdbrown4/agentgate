use agentgate_connect::{
    Doctor,
    doctor::{SiteOptions, StdioOptions},
};

#[tokio::test]
async fn reject_invalid_targets_and_credentials_before_connecting() {
    for url in [
        "https://user@host/",
        "https://host/?query=1",
        "file:///data",
        "/relative",
    ] {
        assert!(
            Doctor::default()
                .check(url, SiteOptions::default())
                .await
                .is_err()
        );
    }
    for (key, value, url) in [
        ("Cookie", "a", "http://127.0.0.1/"),
        ("X-API-Key", "a", "http://localhost/"),
        ("Authorization", " ", "https://host/"),
    ] {
        let mut opts = SiteOptions::default();
        opts.headers.insert(key.into(), value.into());
        assert!(Doctor::default().check(url, opts).await.is_err());
    }
}

#[tokio::test]
async fn reject_incomplete_allowlist_before_starting_a_child() {
    let opts = StdioOptions {
        allow_tools: vec!["lookup".into()],
        ..Default::default()
    };
    assert!(
        Doctor::default()
            .check_stdio(&["no-such-program".into()], opts)
            .await
            .is_err()
    );
}
