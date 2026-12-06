//! Builds the sing-box configuration for one connection.

use cakevpn_proto::ConnectParams;
use serde_json::{json, Value};
use std::path::Path;

/// The ad and tracker list (see assets/README.md), written next to the
/// config when blocking is on.
pub const ADS_RULE_SET: &[u8] = include_bytes!("../assets/ads.srs");

/// How the tunnel takes over traffic.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Capture {
    /// A TUN interface that carries all traffic of the computer.
    Tun,
    /// Only a local SOCKS/HTTP port. Used to test the helper without touching routes.
    LocalPort(u16),
    /// Android: the phone's own VPN interface (see `tunnel::Attach`) passes
    /// everything to a local port picked for each connection.
    Device,
}

/// The user name on the phone's local port (see `Settings::device_secret`).
pub const DEVICE_USER: &str = "cakevpn";

pub struct Settings<'a> {
    pub params: &'a ConnectParams,
    pub capture: Capture,
    pub api_port: u16,
    pub api_secret: &'a str,
    /// Where ADS_RULE_SET was written; needed when `params.block_ads` is on.
    pub ads_rule_set: Option<&'a Path>,
    /// The addresses of the skipped websites (see skip.rs), when there are any.
    pub skip_rule_set: Option<&'a Path>,
    /// The local port for `Capture::Device`.
    pub device_port: u16,
    /// The password for that port: every app on a phone can reach 127.0.0.1,
    /// and without one any of them could use the VPN through it (and see
    /// that one is running), even apps the person chose to leave out.
    pub device_secret: &'a str,
}

/// The tunnel sends all TCP and UDP through the VPN, like a normal network.
/// DNS goes through the tunnel as well, so blocked sites resolve correctly.
/// IPv6 is refused inside the tunnel, which makes apps use IPv4 right away:
/// some IPv6 paths through the server stalled for users in the past.
/// QUIC (UDP 443) is refused too, so browsers and Discord use HTTPS over TCP:
/// the Oracle exits drop UDP packets over about 1390 bytes, which made
/// Discord uploads hang, and QUIC inside a TCP tunnel is slower anyway.
pub fn config(s: &Settings) -> Value {
    let p = s.params;
    let device = s.capture == Capture::Device;
    // Users with their own IPv6 exit get IPv6 too, but IPv4 stays first: all
    // IPv6 leaves through one Oracle VM, so it shouldn't carry everything.
    let dns_strategy = if p.ipv6 { "prefer_ipv4" } else { "ipv4_only" };
    let mut rules = vec![json!({ "action": "sniff" }), json!({ "protocol": "dns", "action": "hijack-dns" })];
    let mut dns_rules = vec![];
    let mut rule_sets = vec![];

    // Split tunneling: these sites and apps go straight out, and their names
    // are looked up outside the VPN too, so they get nearby servers.
    // A connection that names no site (a game such as Minecraft) is known by
    // the name it looked up just before, or by an address one of the skipped
    // names had. Web traffic always names its site, and many sites share one
    // address, so the addresses only decide for everything else.
    if !p.bypass_domains.is_empty() {
        let sites = json!({ "domain_suffix": p.bypass_domains });
        rules.push(straight_out(vec![sites.clone()], device));
        if p.ipv6 && !device {
            dns_rules.push(no_ipv6_answers(sites));
        }
        dns_rules.push(json!({ "domain_suffix": p.bypass_domains, "server": "local" }));
        if let Some(path) = s.skip_rule_set {
            rule_sets.push(json!({ "type": "local", "tag": "skip-addresses", "format": "source", "path": path }));
            rules.push(straight_out(
                vec![json!({ "rule_set": "skip-addresses" }), json!({ "protocol": ["tls", "http", "quic"], "invert": true })],
                device,
            ));
        }
    }
    // On Android, apps skip the VPN by being left out of the VPN itself.
    if !p.bypass_apps.is_empty() && !device {
        let apps = json!({ "process_path_regex": app_patterns(&p.bypass_apps, THIS_OS) });
        rules.push(straight_out(vec![apps.clone()], device));
        if p.ipv6 {
            dns_rules.push(no_ipv6_answers(apps.clone()));
        }
        let mut lookups = apps;
        lookups["server"] = json!("local");
        dns_rules.push(lookups);
    }

    // Ad blocking: ad names don't resolve, and connections that still name
    // one (found by sniffing) are refused.
    if let (true, Some(path)) = (p.block_ads, s.ads_rule_set) {
        rule_sets.push(json!({ "type": "local", "tag": "ads", "format": "binary", "path": path }));
        dns_rules.push(json!({ "rule_set": "ads", "action": "predefined", "rcode": "NXDOMAIN" }));
        rules.push(json!({ "rule_set": "ads", "action": "reject" }));
    }

    // On a phone, the VPN's own addresses answer DNS only (hijacked above).
    // Android first tries encrypted DNS there (port 853); refusing it at
    // once saves a timeout before it falls back to plain DNS.
    if device {
        rules.push(json!({ "ip_cidr": ["172.19.0.0/30"], "action": "reject" }));
    }
    rules.push(json!({ "network": "udp", "port": 443, "action": "reject" }));
    if !p.ipv6 {
        rules.push(json!({ "ip_version": 6, "action": "reject" }));
    }
    rules.push(json!({ "ip_is_private": true, "outbound": "direct" }));
    let inbound = match s.capture {
        Capture::Tun => {
            let mut tun = json!({
                "type": "tun",
                "tag": "tun-in",
                "address": ["172.19.0.1/30", "fdfe:dcba:9876::1/126"],
                "mtu": 9000,
                "auto_route": true,
                "strict_route": true,
                "stack": "mixed"
            });
            if cfg!(windows) {
                tun["interface_name"] = json!("CakeVPN");
            }
            tun
        }
        Capture::LocalPort(port) => json!({
            "type": "mixed",
            "tag": "local-in",
            "listen": "127.0.0.1",
            "listen_port": port
        }),
        Capture::Device => {
            let mut inbound = json!({
                "type": "mixed",
                "tag": "device-in",
                "listen": "127.0.0.1",
                "listen_port": s.device_port
            });
            if !s.device_secret.is_empty() {
                inbound["users"] = json!([{ "username": DEVICE_USER, "password": s.device_secret }]);
            }
            inbound
        }
    };
    // sing-box on Android has no system resolver to ask (it runs as a plain
    // program there), so names outside the VPN go to Cloudflare directly.
    // The app's own traffic is left out of the phone's VPN, so this doesn't loop.
    let local_dns = if device {
        json!({ "type": "udp", "tag": "local", "server": "1.1.1.1" })
    } else {
        json!({ "type": "local", "tag": "local" })
    };

    json!({
        "log": { "level": "warn", "timestamp": true },
        "dns": {
            "servers": [
                { "type": "https", "tag": "remote", "server": "1.1.1.1", "detour": "proxy" },
                local_dns
            ],
            "rules": dns_rules,
            "final": "remote",
            "strategy": dns_strategy,
            // Remembers which name each answer was for (see above).
            "reverse_mapping": !p.bypass_domains.is_empty()
        },
        "inbounds": [inbound],
        "outbounds": [
            {
                "type": "vless",
                "tag": "proxy",
                "server": p.host,
                "server_port": p.port,
                "uuid": p.uuid,
                "flow": p.flow,
                "packet_encoding": "xudp",
                "tls": {
                    "enabled": true,
                    "server_name": p.sni,
                    "utls": { "enabled": true, "fingerprint": p.fingerprint },
                    "reality": { "enabled": true, "public_key": p.public_key, "short_id": p.short_id }
                }
            },
            { "type": "direct", "tag": "direct" }
        ],
        "route": {
            "rules": rules,
            "rule_set": rule_sets,
            "final": "proxy",
            "auto_detect_interface": !device,
            "find_process": !p.bypass_apps.is_empty() && !device,
            "default_domain_resolver": "local"
        },
        "experimental": {
            "clash_api": {
                "external_controller": format!("127.0.0.1:{}", s.api_port),
                "secret": s.api_secret
            }
        }
    })
}

/// The kind of computer the helper runs on, for how its programs are named.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Os {
    Windows,
    Mac,
    Other,
}

const THIS_OS: Os = if cfg!(windows) {
    Os::Windows
} else if cfg!(target_os = "macos") {
    Os::Mac
} else {
    Os::Other
};

/// The skipped apps as patterns for the program's full path.
///
/// sing-box's `process_name` must match the program's file name exactly,
/// capitals included, so "discord.exe" never matched Discord.exe, and a Mac
/// app's name ("Steam") isn't its program's (steam_osx). So: any case; on
/// Windows with or without ".exe"; on a Mac everything inside "Steam.app"
/// (an app's helper programs, which do much of its networking, live there
/// too) or a program called that.
fn app_patterns(apps: &[String], os: Os) -> Vec<String> {
    fn without_suffix<'a>(name: &'a str, suffix: &str) -> &'a str {
        let cut = name.len().saturating_sub(suffix.len());
        match name.get(cut..) {
            Some(end) if cut > 0 && end.eq_ignore_ascii_case(suffix) => &name[..cut],
            _ => name,
        }
    }
    apps.iter()
        .map(|app| {
            let name = app.trim();
            match os {
                Os::Windows => format!(r"(?i)[\\/]{}(\.exe)?$", escape(without_suffix(name, ".exe"))),
                Os::Mac => format!(r"(?i)/{}(\.app/|$)", escape(without_suffix(name, ".app"))),
                Os::Other => format!(r"(?i)/{}$", escape(name)),
            }
        })
        .collect()
}

/// An app name, letter for letter, inside a pattern. App names hold only
/// letters, digits, spaces and ._-+() (see `is_app_name`); of those only
/// . + ( and ) mean something in a pattern.
fn escape(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 4);
    for c in name.chars() {
        if ".+()".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// Matches while the computer's own network (outside the VPN) has no public
/// IPv6 address. sing-box follows that network as it changes; it can on
/// Windows, macOS and Linux, but not as the plain program it is on Android.
///
/// Skipped traffic needs it: the VPN gives the computer IPv6 when the plan
/// has it, so Chrome (and others) see IPv6 working and pick a skipped site's
/// IPv6 address, which can't go straight out when the network itself has
/// none. Firefox gets over it by retrying IPv4; Chrome showed an error.
fn no_ipv6_outside() -> Value {
    json!({ "default_interface_address": ["2000::/3"], "invert": true })
}

/// Sends what all of `parts` match straight out, except (on a computer) a
/// connection to an IPv6 address while there is no IPv6 outside the VPN:
/// that one goes through the VPN instead, which has IPv6 when the plan does,
/// so the site still opens.
fn straight_out(mut parts: Vec<Value>, device: bool) -> Value {
    if !device {
        parts.push(json!({
            "type": "logical",
            "mode": "and",
            "rules": [{ "ip_version": 6 }, no_ipv6_outside()],
            "invert": true
        }));
    }
    json!({ "type": "logical", "mode": "and", "rules": parts, "outbound": "direct" })
}

/// Answers IPv6 lookups (AAAA) for what `skipped` matches with no addresses
/// while there is no IPv6 outside the VPN, so apps use the site's IPv4
/// addresses, which go straight out. Must come before the skipped names'
/// own DNS rule.
fn no_ipv6_answers(skipped: Value) -> Value {
    json!({
        "type": "logical",
        "mode": "and",
        "rules": [skipped, { "query_type": ["AAAA"] }, no_ipv6_outside()],
        "action": "predefined",
        "rcode": "NOERROR"
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn params() -> ConnectParams {
        ConnectParams {
            host: "147.135.128.62".into(),
            port: 443,
            uuid: "24c7a93b-bbc7-4f9f-bccb-2bfe437c2fbb".into(),
            flow: "xtls-rprx-vision".into(),
            sni: "www.google.com".into(),
            public_key: "_OU5fl_xBw2CuAdTyvqgl4jDgxo0PN1DiaxEd7JQslE".into(),
            short_id: "26bd688ca4".into(),
            fingerprint: "chrome".into(),
            ipv6: false,
            block_ads: false,
            kill_switch: false,
            bypass_domains: vec![],
            bypass_apps: vec![],
        }
    }

    fn settings(p: &ConnectParams) -> Settings<'_> {
        Settings {
            params: p,
            capture: Capture::Tun,
            api_port: 9095,
            api_secret: "s",
            ads_rule_set: Some(Path::new("/x/ads.srs")),
            skip_rule_set: Some(Path::new("/x/skip-addresses.json")),
            device_port: 0,
            device_secret: "",
        }
    }

    #[test]
    fn nothing_extra_by_default() {
        let c = config(&settings(&params()));
        assert_eq!(c["dns"]["rules"], json!([]));
        assert_eq!(c["route"]["rule_set"], json!([]));
        assert_eq!(c["route"]["find_process"], false);
        assert_eq!(c["dns"]["reverse_mapping"], false);
    }

    #[test]
    fn ads_are_blocked_by_name_and_connection() {
        let mut p = params();
        p.block_ads = true;
        let c = config(&settings(&p));
        assert_eq!(c["route"]["rule_set"][0]["path"], "/x/ads.srs");
        assert!(c["dns"]["rules"].as_array().unwrap().iter().any(|r| r["rule_set"] == "ads" && r["rcode"] == "NXDOMAIN"));
        let rules = c["route"]["rules"].as_array().unwrap();
        let ads = rules.iter().position(|r| r["rule_set"] == "ads" && r["action"] == "reject").expect("no ad rule");
        let final_rules = rules.iter().position(|r| r["ip_is_private"] == true).unwrap();
        assert!(ads < final_rules);
    }

    #[test]
    fn skipped_sites_and_apps_go_direct() {
        let mut p = params();
        p.bypass_domains = vec!["mybank.com".into()];
        p.bypass_apps = vec!["steam.exe".into()];
        let c = config(&settings(&p));
        let rules = c["route"]["rules"].as_array().unwrap();
        let direct = |key: &str, value: Value| rules.iter().any(|r| r["outbound"] == "direct" && r["rules"][0][key] == value);
        assert!(direct("domain_suffix", json!(["mybank.com"])));
        assert!(direct("process_path_regex", json!(app_patterns(&["steam.exe".into()], THIS_OS))));
        assert_eq!(c["route"]["find_process"], true);
        assert!(c["dns"]["rules"].as_array().unwrap().iter().any(|r| r["domain_suffix"] == json!(["mybank.com"]) && r["server"] == "local"));
    }

    /// What the patterns match was checked with Go's regexp (sing-box's
    /// own) against real program paths; these pin the patterns down.
    #[test]
    fn skipped_apps_match_whatever_the_case() {
        let win = |app: &str| app_patterns(&[app.to_string()], Os::Windows).remove(0);
        for typed in ["discord.exe", "discord", "DISCORD.EXE"] {
            assert_eq!(win(typed).to_lowercase(), r"(?i)[\\/]discord(\.exe)?$", "{typed}");
        }
        assert_eq!(win("Microsoft Teams (work).exe"), r"(?i)[\\/]Microsoft Teams \(work\)(\.exe)?$");
        assert_eq!(win("C++ app+.exe"), r"(?i)[\\/]C\+\+ app\+(\.exe)?$");
        assert_eq!(win(".exe"), r"(?i)[\\/]\.exe(\.exe)?$", "nothing left to cut");

        let mac = |app: &str| app_patterns(&[app.to_string()], Os::Mac).remove(0);
        assert_eq!(mac("Steam"), r"(?i)/Steam(\.app/|$)");
        assert_eq!(mac("Discord.app"), r"(?i)/Discord(\.app/|$)");
        assert_eq!(app_patterns(&["firefox".into()], Os::Other), vec![r"(?i)/firefox$".to_string()]);
    }

    /// Minecraft connects to an address and names no site.
    #[test]
    fn skipped_sites_skip_by_address_too() {
        let mut p = params();
        p.bypass_domains = vec!["donutsmp.net".into()];
        let c = config(&settings(&p));
        assert_eq!(c["dns"]["reverse_mapping"], true);
        assert!(c["route"]["rule_set"].as_array().unwrap().iter().any(|r| r["tag"] == "skip-addresses" && r["path"] == "/x/skip-addresses.json"));
        let rules = c["route"]["rules"].as_array().unwrap();
        let by_address = rules.iter().position(|r| r["outbound"] == "direct" && r["rules"][0]["rule_set"] == "skip-addresses").expect("no address rule");
        let parts = &rules[by_address]["rules"];
        assert_eq!(parts[0]["rule_set"], "skip-addresses");
        assert_eq!(parts[1]["protocol"], json!(["tls", "http", "quic"]));
        assert_eq!(parts[1]["invert"], true, "web traffic is decided by its own name");
        // Before anything that would send it through the VPN or refuse it.
        let private = rules.iter().position(|r| r["ip_is_private"] == true).unwrap();
        let quic = rules.iter().position(|r| r["port"] == 443).unwrap();
        assert!(by_address < private && by_address < quic);
    }

    /// The VPN has IPv6, the computer's own network has none: a skipped
    /// site's IPv6 address can't go straight out (Chrome failed on YouTube).
    #[test]
    fn skipped_sites_use_ipv4_where_the_network_has_no_ipv6() {
        let mut p = params();
        p.ipv6 = true;
        p.bypass_domains = vec!["youtube.com".into()];
        p.bypass_apps = vec!["steam.exe".into()];
        let c = config(&settings(&p));

        // Lookups: no IPv6 answers for skipped names, before they go to the
        // computer's own DNS (the first rule that matches decides).
        let dns = c["dns"]["rules"].as_array().unwrap();
        for (key, value) in [("domain_suffix", json!(["youtube.com"])), ("process_path_regex", json!(app_patterns(&["steam.exe".into()], THIS_OS)))] {
            let blank = dns.iter().position(|r| r["action"] == "predefined" && r["rules"][0][key] == value).expect("no IPv6 rule");
            let parts = &dns[blank]["rules"];
            assert_eq!(parts[1]["query_type"], json!(["AAAA"]));
            assert_eq!(parts[2], no_ipv6_outside());
            assert_eq!(dns[blank]["rcode"], "NOERROR", "an empty answer, not \"no such site\"");
            let local = dns.iter().position(|r| r[key] == value && r["server"] == "local").unwrap();
            assert!(blank < local);
        }
        assert_eq!(no_ipv6_outside()["default_interface_address"], json!(["2000::/3"]));
        assert_eq!(no_ipv6_outside()["invert"], true);

        // Connections: every way of skipping leaves IPv6 to the VPN then.
        let rules = c["route"]["rules"].as_array().unwrap();
        let direct: Vec<_> = rules.iter().filter(|r| r["outbound"] == "direct" && r["type"] == "logical").collect();
        assert_eq!(direct.len(), 3, "sites, their addresses, apps");
        for rule in direct {
            let last = rule["rules"].as_array().unwrap().last().unwrap();
            assert_eq!(last["invert"], true);
            assert_eq!(last["rules"], json!([{ "ip_version": 6 }, no_ipv6_outside()]));
        }

        // Without IPv6 in the plan nothing gets IPv6 answers anyway.
        p.ipv6 = false;
        let c = config(&settings(&p));
        assert!(!c["dns"]["rules"].as_array().unwrap().iter().any(|r| r["action"] == "predefined"));
    }

    #[test]
    fn tun_config_sends_everything_through_the_vpn() {
        let p = params();
        let c = config(&settings(&p));
        assert_eq!(c["inbounds"][0]["type"], "tun");
        assert_eq!(c["inbounds"][0]["auto_route"], true);
        assert_eq!(c["route"]["final"], "proxy");
        assert_eq!(c["outbounds"][0]["flow"], "xtls-rprx-vision");
        assert_eq!(c["outbounds"][0]["tls"]["reality"]["public_key"], p.public_key);
        assert_eq!(c["dns"]["strategy"], "ipv4_only");
        // A network that blocks sites by their names (airport Wi-Fi) never sees the lookups.
        assert_eq!(c["dns"]["final"], "remote");
        assert_eq!(c["dns"]["servers"][0]["tag"], "remote");
        assert_eq!(c["dns"]["servers"][0]["detour"], "proxy");
        assert_eq!(c["dns"]["rules"], json!([]));
        let rules = c["route"]["rules"].as_array().unwrap();
        assert!(rules.iter().any(|r| r["protocol"] == "dns" && r["action"] == "hijack-dns"), "DNS sent to the network's own server must be answered by the VPN");
        assert!(rules.iter().any(|r| r["network"] == "udp" && r["port"] == 443 && r["action"] == "reject"), "QUIC is not refused");
    }

    #[test]
    fn android_takes_traffic_on_a_local_port() {
        let mut p = params();
        p.bypass_apps = vec!["com.example.bank".into()];
        let mut s = settings(&p);
        s.capture = Capture::Device;
        s.device_port = 40000;
        s.device_secret = "pw";
        let c = config(&s);
        assert_eq!(c["inbounds"][0]["type"], "mixed");
        assert_eq!(c["inbounds"][0]["users"][0]["username"], DEVICE_USER);
        assert_eq!(c["inbounds"][0]["users"][0]["password"], "pw");
        assert_eq!(c["inbounds"][0]["listen"], "127.0.0.1");
        assert_eq!(c["inbounds"][0]["listen_port"], 40000);
        assert_eq!(c["route"]["auto_detect_interface"], false);
        assert_eq!(c["route"]["find_process"], false);
        assert_eq!(c["dns"]["servers"][1]["type"], "udp");
        let rules = c["route"]["rules"].as_array().unwrap();
        assert!(!c.to_string().contains("process_"), "Android leaves skipped apps out of the VPN instead");
        assert!(rules.iter().any(|r| r["action"] == "hijack-dns"));
    }

    /// Android's sing-box can't see the phone's network, and would take it
    /// as having no IPv6.
    #[test]
    fn android_leaves_ipv6_of_skipped_sites_alone() {
        let mut p = params();
        p.ipv6 = true;
        p.bypass_domains = vec!["youtube.com".into()];
        let mut s = settings(&p);
        s.capture = Capture::Device;
        let c = config(&s);
        assert!(!c.to_string().contains("default_interface_address"));
        let rules = c["route"]["rules"].as_array().unwrap();
        assert!(rules.iter().any(|r| r["outbound"] == "direct" && r["rules"] == json!([{ "domain_suffix": ["youtube.com"] }])));
    }

    #[test]
    fn ipv6_only_for_users_with_their_own_address() {
        let mut p = params();
        let without = config(&settings(&p));
        assert_eq!(without["dns"]["strategy"], "ipv4_only");
        assert!(without["route"]["rules"].as_array().unwrap().iter().any(|r| r["ip_version"] == 6));
        p.ipv6 = true;
        let with = config(&settings(&p));
        assert_eq!(with["dns"]["strategy"], "prefer_ipv4");
        assert!(!with["route"]["rules"].as_array().unwrap().iter().any(|r| r["ip_version"] == 6));
    }

    /// Writes both variants for `sing-box check` (see scripts/check-singbox-config.sh).
    #[test]
    fn write_configs_for_sing_box_check() {
        let Ok(dir) = std::env::var("CAKEVPN_WRITE_CONFIGS") else { return };
        let p = params();
        let mut v6 = params();
        v6.ipv6 = true;
        let mut all = params();
        all.block_ads = true;
        all.bypass_domains = vec!["mybank.com".into(), "donutsmp.net".into()];
        all.bypass_apps = vec!["steam.exe".into(), "Discord".into()];
        let mut all_v6 = all.clone();
        all_v6.ipv6 = true;
        let ads = format!("{dir}/ads.srs");
        std::fs::write(&ads, ADS_RULE_SET).unwrap();
        for (name, params, capture) in [
            ("tun", &p, Capture::Tun),
            ("local", &p, Capture::LocalPort(11095)),
            ("tun-ipv6", &v6, Capture::Tun),
            ("tun-all-options", &all, Capture::Tun),
            ("tun-all-options-ipv6", &all_v6, Capture::Tun),
            ("local-all-options-ipv6", &all_v6, Capture::LocalPort(11095)),
            ("android", &all, Capture::Device),
        ] {
            let skip = format!("{dir}/skip-addresses.json");
            std::fs::write(&skip, crate::skip::rule_set(&["40.223.14.113".parse().unwrap()]).to_string()).unwrap();
            let c = config(&Settings {
                params,
                capture,
                api_port: 9095,
                api_secret: "s",
                ads_rule_set: Some(Path::new(&ads)),
                skip_rule_set: Some(Path::new(&skip)),
                device_port: 11096,
                device_secret: "pw",
            });
            std::fs::write(format!("{dir}/{name}.json"), serde_json::to_string_pretty(&c).unwrap()).unwrap();
        }
    }
}
