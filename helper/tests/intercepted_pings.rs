//! Pings to the locations when something on the way answers their
//! connections itself. These need a throwaway network namespace set up by
//! `scripts/test-intercepted-pings.sh` (Linux, no root needed), so they are
//! ignored in a normal `cargo test`.
//!
//! There, 198.51.100.7 stands in for a location 40 ms away by ICMP, and
//! 192.0.2.1 (`NOWHERE`) leads nowhere. Each test is run on its own, in a
//! namespace set up for it (named in the test).

use std::time::{Duration, Instant};

const LOCATION: &str = "198.51.100.7";

fn targets() -> Vec<(String, String, u16)> {
    vec![("fr".to_string(), LOCATION.to_string(), 443)]
}

/// Accepts every connection made to `addr`, like a program answering them itself.
async fn answer_everything_on(addr: &str) {
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    tokio::spawn(async move {
        loop {
            let _ = listener.accept().await;
        }
    });
}

/// Setup "antivirus": every connection to port 443 is taken by a program
/// here (redirected to port 8443), as antivirus HTTPS scanning does.
#[tokio::test]
#[ignore]
async fn antivirus_on_443_gets_the_icmp_ping() {
    answer_everything_on("0.0.0.0:8443").await;
    // What 1.9.4 measured: a connection that "answers" at once.
    let start = Instant::now();
    tokio::net::TcpStream::connect((LOCATION, 443)).await.unwrap();
    assert!(start.elapsed() < Duration::from_millis(5), "the setup doesn't take port 443 over");

    let pings = cakevpn_helper::ping::locations_outside_tunnel(None, targets(), false).await.unwrap();
    let ms = pings["fr"].expect("the location answered pings");
    assert!((35..=80).contains(&ms), "{ms} ms, the location is 40 ms away");
}

/// Setup "antivirus-no-icmp": as "antivirus", and pings are blocked too.
#[tokio::test]
#[ignore]
async fn antivirus_on_443_without_icmp_measures_nothing() {
    answer_everything_on("0.0.0.0:8443").await;
    let measured = cakevpn_helper::ping::locations_outside_tunnel(None, targets(), false).await;
    assert!(measured.is_err(), "fake times instead of none: {measured:?}");
}

/// Setup "tunnel": every connection and every ping is answered here, as
/// sing-box does inside the tunnel when the probes end up there.
#[tokio::test]
#[ignore]
async fn a_tunnel_answering_everything_measures_nothing() {
    answer_everything_on("0.0.0.0:8443").await;
    let measured = cakevpn_helper::ping::locations_outside_tunnel(None, targets(), false).await;
    assert!(measured.is_err(), "fake times instead of none: {measured:?}");
}

/// Setup "plain": nothing in the way; the location itself listens on 443.
/// Its connection is timed (here, on this computer, about nothing), not
/// its 40 ms ICMP: no false alarm.
#[tokio::test]
#[ignore]
async fn nothing_in_the_way_times_the_connection() {
    answer_everything_on(&format!("{LOCATION}:443")).await;
    let pings = cakevpn_helper::ping::locations_outside_tunnel(None, targets(), false).await.unwrap();
    assert_eq!(pings["fr"], Some(1));
}
