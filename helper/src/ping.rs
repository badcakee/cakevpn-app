//! Pings: one ICMP echo to the router (it sits on the local network, so the
//! ping never goes through the tunnel and shows how good the Wi-Fi itself
//! is), and timed connections to the locations from outside the tunnel.

use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::time::Duration;

/// The round trip in milliseconds; `Ok(None)` when no answer came back in
/// time, `Err` when this system does not let us send pings at all.
pub fn ping(target: Ipv4Addr, timeout: Duration, seq: u16) -> Result<Option<f64>, ()> {
    imp::ping(None, target, timeout, seq)
}

/// Whether a network card's name says it is a tunnel (CakeVPN's or another).
fn tunnel_like(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.starts_with("utun") || n.starts_with("tun") || n.contains("cakevpn") || n.contains("wintun")
}

/// The computer's network cards. Listing them must never take the helper
/// down: netdev 0.36 panicked on cards without a hardware address (Wintun
/// and some virtual ones), which ended the whole service on Windows every
/// 90 seconds. Such a panic is noted in the crash log and counts as no cards.
fn interfaces() -> Vec<netdev::Interface> {
    std::panic::catch_unwind(netdev::get_interfaces).unwrap_or_default()
}

/// The router of the network card that reaches the internet, skipping the
/// tunnel's own interface.
pub fn gateway() -> Option<Ipv4Addr> {
    if let Ok(Ok(iface)) = std::panic::catch_unwind(netdev::get_default_interface) {
        if !tunnel_like(&iface.name) && !tunnel_like(iface.friendly_name.as_deref().unwrap_or("")) {
            if let Some(ip) = iface.gateway.as_ref().and_then(|g| g.ipv4.first()) {
                return Some(*ip);
            }
        }
    }
    interfaces()
        .into_iter()
        // On Windows the name is a GUID; the friendly name says "CakeVPN".
        .filter(|i| i.is_up() && !tunnel_like(&i.name) && !tunnel_like(i.friendly_name.as_deref().unwrap_or("")))
        .find_map(|i| i.gateway.and_then(|g| g.ipv4.first().copied()))
}

#[cfg(unix)]
mod imp {
    use socket2::{Domain, Protocol, SockAddr, Socket, Type};
    use std::mem::MaybeUninit;
    use std::net::{Ipv4Addr, SocketAddrV4};
    use std::time::{Duration, Instant};

    fn checksum(data: &[u8]) -> u16 {
        let mut sum = 0u32;
        for chunk in data.chunks(2) {
            let word = u16::from_be_bytes([chunk[0], *chunk.get(1).unwrap_or(&0)]);
            sum = sum.wrapping_add(word as u32);
        }
        while sum >> 16 != 0 {
            sum = (sum & 0xffff) + (sum >> 16);
        }
        !(sum as u16)
    }

    /// `from`: the address (and network card) to send from, to stay outside
    /// the tunnel (see `keep_on_interface`).
    pub fn ping(from: Option<(Ipv4Addr, Option<u32>)>, target: Ipv4Addr, timeout: Duration, seq: u16) -> Result<Option<f64>, ()> {
        // Datagram ICMP needs no raw-socket rights; raw is the fallback for root on Linux.
        let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::ICMPV4))
            .or_else(|_| Socket::new(Domain::IPV4, Type::RAW, Some(Protocol::ICMPV4)))
            .map_err(|_| ())?;
        if let Some((local, index)) = from {
            socket.bind(&SockAddr::from(SocketAddrV4::new(local, 0))).map_err(|_| ())?;
            #[cfg(target_os = "macos")]
            if let Some(index) = index.and_then(std::num::NonZeroU32::new) {
                let _ = socket.bind_device_by_index_v4(Some(index));
            }
            #[cfg(not(target_os = "macos"))]
            let _ = index;
        }
        if socket.send_to(&echo_request(seq), &SockAddr::from(SocketAddrV4::new(target, 0))).is_err() {
            return Err(());
        }
        Ok(wait_for_reply(&socket, timeout, target, seq))
    }

    fn echo_request(seq: u16) -> [u8; 16] {
        let mut packet = [0u8; 16];
        packet[0] = 8; // echo request
        packet[4..6].copy_from_slice(&0xcafeu16.to_be_bytes());
        packet[6..8].copy_from_slice(&seq.to_be_bytes());
        packet[8..16].copy_from_slice(b"cakevpn!");
        let sum = checksum(&packet);
        packet[2..4].copy_from_slice(&sum.to_be_bytes());
        packet
    }

    /// Only an answer from `target` counts: a raw socket (and a Mac's
    /// datagram one) also gets the answers to pings sent at the same time to
    /// other locations.
    fn wait_for_reply(socket: &Socket, timeout: Duration, target: Ipv4Addr, seq: u16) -> Option<f64> {
        let start = Instant::now();
        let mut buf = [MaybeUninit::<u8>::uninit(); 1500];
        loop {
            let left = timeout.checked_sub(start.elapsed())?;
            socket.set_read_timeout(Some(left.max(Duration::from_millis(1)))).ok()?;
            let (n, sender) = socket.recv_from(&mut buf).ok()?;
            if sender.as_socket_ipv4().map(|a| *a.ip()) != Some(target) {
                continue;
            }
            let data: Vec<u8> = buf[..n].iter().map(|b| unsafe { b.assume_init() }).collect();
            // Some systems hand back the IP header too.
            let icmp = if !data.is_empty() && data[0] >> 4 == 4 {
                &data[((data[0] & 0x0f) as usize * 4).min(data.len())..]
            } else {
                &data[..]
            };
            if icmp.len() >= 8 && icmp[0] == 0 && icmp[6..8] == seq.to_be_bytes() {
                return Some(start.elapsed().as_secs_f64() * 1000.0);
            }
        }
    }

    #[cfg(test)]
    mod tests {
        #[test]
        fn checksum_of_known_packet() {
            // echo request, id 1, seq 1, no payload
            let p = [8u8, 0, 0, 0, 0, 1, 0, 1];
            assert_eq!(super::checksum(&p), 0xf7fd);
        }
    }
}

#[cfg(windows)]
mod imp {
    use std::net::Ipv4Addr;
    use std::time::Duration;
    use windows_sys::Win32::Foundation::{GetLastError, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        IcmpCloseHandle, IcmpCreateFile, IcmpSendEcho, IcmpSendEcho2Ex, ICMP_ECHO_REPLY,
    };

    /// `from`: the address to send from, to stay outside the tunnel.
    pub fn ping(from: Option<(Ipv4Addr, Option<u32>)>, target: Ipv4Addr, timeout: Duration, _seq: u16) -> Result<Option<f64>, ()> {
        unsafe {
            let handle = IcmpCreateFile();
            if handle == INVALID_HANDLE_VALUE {
                let _ = GetLastError();
                return Err(());
            }
            let payload = *b"cakevpn!";
            // One answer with the data sent back, the 8 bytes of an ICMP
            // error, and room for the status block IcmpSendEcho2Ex keeps there.
            let mut reply = vec![0u8; std::mem::size_of::<ICMP_ECHO_REPLY>() + payload.len() + 8 + 32];
            let addr = u32::from_ne_bytes(target.octets());
            let wait = timeout.as_millis() as u32;
            let n = match from {
                Some((local, _)) => IcmpSendEcho2Ex(
                    handle,
                    std::ptr::null_mut(),
                    None,
                    std::ptr::null(),
                    u32::from_ne_bytes(local.octets()),
                    addr,
                    payload.as_ptr() as *const _,
                    payload.len() as u16,
                    std::ptr::null(),
                    reply.as_mut_ptr() as *mut _,
                    reply.len() as u32,
                    wait,
                ),
                None => IcmpSendEcho(
                    handle,
                    addr,
                    payload.as_ptr() as *const _,
                    payload.len() as u16,
                    std::ptr::null(),
                    reply.as_mut_ptr() as *mut _,
                    reply.len() as u32,
                    wait,
                ),
            };
            IcmpCloseHandle(handle);
            if n == 0 {
                return Ok(None);
            }
            let echo = std::ptr::read_unaligned(reply.as_ptr() as *const ICMP_ECHO_REPLY);
            if echo.Status != 0 || echo.Address != addr {
                return Ok(None);
            }
            // Windows rounds to whole milliseconds; a LAN answer often shows as 0.
            Ok(Some(echo.RoundTripTime as f64))
        }
    }
}

/// The address this computer has on the router's network. Nothing is sent:
/// asking where a packet to the router would leave from is enough.
fn address_toward(gateway: Ipv4Addr) -> Option<Ipv4Addr> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect((gateway, 9)).ok()?;
    match socket.local_addr().ok()? {
        std::net::SocketAddr::V4(local) if !local.ip().is_unspecified() => Some(*local.ip()),
        _ => None,
    }
}

/// The tunnel's own addresses (see singbox.rs).
fn in_tunnel_range(ip: Ipv4Addr) -> bool {
    let [a, b, c, d] = ip.octets();
    (a, b, c) == (172, 19, 0) && d < 4
}

/// The address to measure from: this computer's address on the router's
/// network, when it really is one of a network card that isn't a tunnel.
///
/// The router is looked up when connecting and then every 30 seconds. After
/// a move to another network the old router is no longer on any card, so
/// the way to it leads into the tunnel and the "outside" address was the
/// tunnel's own: every location then showed the same few milliseconds,
/// answered inside this computer. Such an address is never used.
fn outside_address(gateway: Ipv4Addr) -> Option<(Ipv4Addr, Option<u32>)> {
    let local = address_toward(gateway)?;
    if local.is_loopback() || local.is_link_local() || in_tunnel_range(local) {
        return None;
    }
    let card = interfaces().into_iter().find(|i| i.ipv4.iter().any(|n| n.addr() == local));
    match card {
        Some(card) if tunnel_like(&card.name) || tunnel_like(card.friendly_name.as_deref().unwrap_or("")) => None,
        Some(card) => Some((local, Some(card.index))),
        // The card can't be listed right now; the address is still the router's side.
        None => Some((local, None)),
    }
}

/// Ties a socket to the network card `index`, so what it sends leaves there
/// and not through the tunnel. If this fails, the check against `NOWHERE`
/// notices that the probes went into the tunnel.
#[cfg(target_os = "macos")]
fn keep_on_interface(socket: &tokio::net::TcpSocket, index: u32) {
    use std::os::fd::AsRawFd;
    let index = index as libc::c_uint;
    unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            libc::IPPROTO_IP,
            libc::IP_BOUND_IF,
            &index as *const libc::c_uint as *const libc::c_void,
            std::mem::size_of::<libc::c_uint>() as libc::socklen_t,
        );
    }
}

#[cfg(windows)]
fn keep_on_interface(socket: &tokio::net::TcpSocket, index: u32) {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{setsockopt, IPPROTO_IP, IP_UNICAST_IF};
    // IP_UNICAST_IF takes the interface index in network byte order.
    let index = index.to_be();
    unsafe {
        setsockopt(socket.as_raw_socket() as usize, IPPROTO_IP, IP_UNICAST_IF, &index as *const u32 as *const u8, 4);
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn keep_on_interface(_socket: &tokio::net::TcpSocket, _index: u32) {}

/// Where probes leave from: nowhere in particular (the tunnel is down), or a
/// network card's address (and the card, when known) outside the tunnel.
#[derive(Clone, Copy)]
struct Origin {
    local: Option<Ipv4Addr>,
    index: Option<u32>,
}

/// One timed TCP connection to `target`, in microseconds; `None` when it
/// didn't connect within `PING_TIMEOUT_MS`.
async fn probe(from: Origin, target: std::net::SocketAddr) -> Option<u64> {
    use cakevpn_proto::PING_TIMEOUT_MS;
    let socket = tokio::net::TcpSocket::new_v4().ok()?;
    if let Some(local) = from.local {
        socket.bind(std::net::SocketAddr::new(local.into(), 0)).ok()?;
        if let Some(index) = from.index {
            keep_on_interface(&socket, index);
        }
    }
    let start = std::time::Instant::now();
    let stream = tokio::time::timeout(Duration::from_millis(PING_TIMEOUT_MS), socket.connect(target)).await.ok()?.ok()?;
    let elapsed = start.elapsed();
    drop(stream);
    Some(elapsed.as_micros() as u64)
}

/// A connection answered faster than this came from inside this computer:
/// no server on the internet is that close.
const TOO_FAST_US: u64 = 800;

/// A location's ping by TCP: the middle of `PING_PROBES` connections one
/// after another. With `guard` (the tunnel takes all traffic), `Err` when an
/// answer was too fast to have come from the location.
async fn tcp_ping(from: Origin, target: std::net::SocketAddr, guard: bool) -> Result<Option<u32>, ()> {
    use cakevpn_proto::{ping_from_probes, PING_PROBES};
    let mut probes = Vec::with_capacity(PING_PROBES);
    for _ in 0..PING_PROBES {
        let took = probe(from, target).await;
        if guard && took.is_some_and(|us| us < TOO_FAST_US) {
            return Err(());
        }
        probes.push(took);
    }
    Ok(ping_from_probes(&probes))
}

/// One ICMP echo, in microseconds; `Ok(None)` without an answer in time,
/// `Err` when this computer doesn't let us send it.
async fn echo(from: Origin, target: Ipv4Addr) -> Result<Option<u64>, ()> {
    use std::sync::atomic::{AtomicU16, Ordering};
    static SEQ: AtomicU16 = AtomicU16::new(1);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let bind = from.local.map(|local| (local, from.index));
    let timeout = Duration::from_millis(cakevpn_proto::PING_TIMEOUT_MS);
    match tokio::task::spawn_blocking(move || imp::ping(bind, target, timeout, seq)).await {
        Ok(Ok(ms)) => Ok(ms.map(|ms| (ms * 1000.0) as u64)),
        _ => Err(()),
    }
}

/// A location's ping by ICMP, the middle of `PING_PROBES` echoes.
async fn icmp_ping(from: Origin, target: Ipv4Addr) -> Result<Option<u32>, ()> {
    use cakevpn_proto::{ping_from_probes, PING_PROBES};
    let mut probes = Vec::with_capacity(PING_PROBES);
    for _ in 0..PING_PROBES {
        probes.push(echo(from, target).await?);
    }
    Ok(ping_from_probes(&probes))
}

/// A location's IPv4 address and port; `None` when it can't be looked up in time.
async fn address_of(host: &str, port: u16) -> Option<std::net::SocketAddr> {
    let wait = Duration::from_millis(cakevpn_proto::PING_TIMEOUT_MS);
    let found = tokio::time::timeout(wait, tokio::net::lookup_host((host, port))).await.ok()?.ok()?;
    found.into_iter().find(|a| a.is_ipv4())
}

/// Pings every location (id, host, port) from outside the tunnel, in
/// milliseconds; `None` for one that didn't answer.
///
/// When the tunnel takes all traffic (`through_tun`), the probes leave from
/// the router's network card. With the tunnel down (`router` None, not
/// `through_tun`), this is the app's own measurement.
///
/// The locations are timed by connecting to their port. Something on the
/// way can answer those connections itself, at once: sing-box inside the
/// tunnel, or an antivirus scanning secure-web traffic, AdGuard, or a
/// network that takes over port 443. Every location then showed the same
/// few milliseconds. That shows as a connection to `NOWHERE` on the same
/// port that goes through; the locations are then pinged with ICMP, which
/// those programs leave alone, if `NOWHERE` doesn't answer that either.
///
/// `Err` when nothing right can be measured now (no way out of the tunnel,
/// or the answers come from on the way): a wrong ping is worse than none,
/// and the app keeps showing the last good ones as old instead.
pub async fn locations_outside_tunnel(
    router: Option<Ipv4Addr>,
    targets: Vec<(String, String, u16)>,
    through_tun: bool,
) -> Result<HashMap<String, Option<u32>>, String> {
    let mut from = Origin { local: None, index: None };
    if let Some((local, index)) = router.and_then(outside_address) {
        from = Origin { local: Some(local), index };
    } else if through_tun {
        // The router known from before may be another network's: look again.
        let found = tokio::task::spawn_blocking(gateway).await.ok().flatten();
        match found.and_then(outside_address) {
            Some((local, index)) => from = Origin { local: Some(local), index },
            None => return Err("can't find the network outside the VPN right now".into()),
        }
    }

    let lookups: Vec<_> = targets
        .into_iter()
        .map(|(id, host, port)| tokio::spawn(async move { (id, address_of(&host, port).await) }))
        .collect();
    let mut located = Vec::new();
    for lookup in lookups {
        if let Ok(found) = lookup.await {
            located.push(found);
        }
    }

    let ports: std::collections::BTreeSet<u16> = located.iter().filter_map(|(_, a)| a.map(|a| a.port())).collect();
    let canaries: Vec<_> = ports
        .into_iter()
        .map(|port| tokio::spawn(probe(from, std::net::SocketAddr::from((cakevpn_proto::NOWHERE, port)))))
        .collect();
    let timed: Vec<_> = located
        .iter()
        .cloned()
        .map(|(id, addr)| {
            tokio::spawn(async move {
                let ms = match addr {
                    Some(addr) => tcp_ping(from, addr, through_tun).await,
                    None => Ok(None),
                };
                (id, ms)
            })
        })
        .collect();
    let mut pings = HashMap::new();
    let mut answered_on_the_way = false;
    for task in timed {
        if let Ok((id, ms)) = task.await {
            match ms {
                Ok(ms) => {
                    pings.insert(id, ms);
                }
                Err(()) => answered_on_the_way = true,
            }
        }
    }
    for canary in canaries {
        if canary.await.ok().flatten().is_some() {
            answered_on_the_way = true;
        }
    }
    if !answered_on_the_way {
        return Ok(pings);
    }
    pinged_with_icmp(from, located).await
}

/// The locations' pings by ICMP, for when their connections are answered on
/// the way (see `locations_outside_tunnel`).
async fn pinged_with_icmp(
    from: Origin,
    located: Vec<(String, Option<std::net::SocketAddr>)>,
) -> Result<HashMap<String, Option<u32>>, String> {
    let canary = tokio::spawn(echo(from, cakevpn_proto::NOWHERE));
    let timed: Vec<_> = located
        .into_iter()
        .map(|(id, addr)| {
            tokio::spawn(async move {
                let ms = match addr.map(|a| a.ip()) {
                    Some(std::net::IpAddr::V4(ip)) => icmp_ping(from, ip).await,
                    _ => Ok(None),
                };
                (id, ms)
            })
        })
        .collect();
    let mut pings = HashMap::new();
    for task in timed {
        if let Ok((id, ms)) = task.await {
            pings.insert(id, ms.map_err(|()| "pings can't be sent here".to_string())?);
        }
    }
    match canary.await {
        Ok(Ok(None)) => {}
        Ok(Ok(Some(_))) => return Err("the pings were answered on the way, not by the locations".into()),
        _ => return Err("pings can't be sent here".into()),
    }
    if !pings.is_empty() && pings.values().all(Option::is_none) {
        // ICMP is blocked here as well: nothing can be measured right now.
        return Err("the locations don't answer pings here".into());
    }
    Ok(pings)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tunnels_own_addresses_are_never_outside() {
        assert!(in_tunnel_range(Ipv4Addr::new(172, 19, 0, 1)));
        assert!(in_tunnel_range(Ipv4Addr::new(172, 19, 0, 2)));
        assert!(!in_tunnel_range(Ipv4Addr::new(172, 19, 0, 9)));
        assert!(!in_tunnel_range(Ipv4Addr::new(192, 168, 1, 23)));
    }

    #[tokio::test]
    async fn a_location_that_doesnt_answer_has_no_ping() {
        // Nothing listens on this port, so every probe fails at once.
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        let pings = locations_outside_tunnel(None, vec![("x".into(), "127.0.0.1".into(), port)], false).await.unwrap();
        assert_eq!(pings["x"], None);
    }

    #[tokio::test]
    async fn answers_from_inside_this_computer_are_refused_while_the_tunnel_is_up() {
        // A listener on this computer stands in for sing-box answering inside the tunnel.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let _ = listener.accept().await;
            }
        });
        let from = Origin { local: None, index: None };
        let target = std::net::SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        assert_eq!(tcp_ping(from, target, true).await, Err(()));
        // With the tunnel down the same answer is a real (if tiny) ping.
        assert_eq!(tcp_ping(from, target, false).await, Ok(Some(1)));
    }
}
