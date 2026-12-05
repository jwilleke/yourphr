# Outbound requests: which addresses the server may reach

yourPHR fetches URLs it did not choose: a provider's FHIR and OAuth endpoints, the glossary, the NPI lookup. A provider, or someone who can influence a provider's answer, could point one of them at an address inside your own network (a router, a NAS, the cloud metadata service). So every outbound request is judged on the address it __actually connects to__, after DNS, on every redirect. The rules are the same as ngdpbase's ([#897](https://github.com/jwilleke/yourphr/issues/897), decided on [#817](https://github.com/jwilleke/yourphr/issues/817)).

## What is refused, and what you can open

| Tier | Addresses | Can you open it? |
| --- | --- | --- |
| Never | Loopback (`127.0.0.0/8`, `::1`), link-local (`169.254.0.0/16`, including the `169.254.169.254` metadata address, and `fe80::/10`), multicast, `0.0.0.0/8`, `240.0.0.0/4`, Teredo (`2001::/32`), `192.0.0.0/24`, `198.18.0.0/15`, `64:ff9b:1::/48`, IPv4-compatible IPv6 (`::/96`), IPv4-translated IPv6 (`::ffff:0:0:0/96`), `100::/64`, site-local `fec0::/10`, `2001:2::/48` | No. No setting reaches them. |
| Translation | NAT64 `64:ff9b::/96` and 6to4 `2002::/16` | They carry an IPv4 address; that address is judged by the rows above and below. IPv4-mapped addresses (`::ffff:a.b.c.d`) are judged the same way. |
| Denied by default | RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), carrier-grade NAT (`100.64.0.0/10`), IPv6 unique-local (`fc00::/7`) | Yes, one range at a time. |
| Everything else | Public addresses | Allowed. |

## Opening a LAN range

If your FHIR server is on your own network (for example `192.168.68.20`), open __just that range__ on Admin → Configuration, or in `<data>/config/app-custom-config.json`:

```json
{
  "yourphr.security.egress.allowed-ranges": ["192.168.68.0/24"]
}
```

- `yourphr.security.egress.allowed-ranges` opens a range. `yourphr.security.egress.denied-ranges` closes more than the defaults do. Both are lists of CIDR ranges, IPv4 or IPv6. From the environment: `YOURPHR_SECURITY_EGRESS_ALLOWED_RANGES=192.168.68.0/24,10.1.0.0/16`.
- The longest prefix wins, and a tie goes to deny. So allowing `192.168.68.0/24` while denying `192.168.68.5/32` keeps that one host closed.
- To refuse a whole transition prefix, deny it: `yourphr.security.egress.denied-ranges` entries are checked against the address as written as well as the IPv4 it carries, so `64:ff9b::/96` or `2002::/16` closes NAT64 or 6to4 completely. To open NAT64 or 6to4 for a LAN, allow the IPv4 range it reaches (`192.168.68.0/24`), not the prefix.
- The settings are read once when the server starts: restart after changing them.
- Nothing stops the server from starting over a mistake. An allowed range that reaches the "Never" rows is dropped and logged (`egress policy: …`); a malformed range is logged as an error and ignored.

## Upgrading from `SPIKE_TEST_ALLOW_INTERNAL`

That environment variable switched the whole guard off, loopback and cloud metadata included. It is gone ([#898](https://github.com/jwilleke/yourphr/issues/898)): setting it does nothing, and so does the `yourphr migrate --allow-internal` flag, which is now refused as an unknown flag. If you used it to reach a FHIR server on your LAN, open that one range as above instead. If you used it for a server on the same machine (loopback), there is no replacement by design: put the server behind a name that resolves to a private address and open that range.
