"""Filter SDP and trickled ICE from older peers at both Cloud signaling boundaries."""


def turn_servers(servers: list[dict]) -> list[dict]:
    result = []
    for server in servers:
        urls = server.get("urls", [])
        if isinstance(urls, str):
            urls = [urls]
        urls = [u for u in urls if isinstance(u, str) and u.startswith(("turn:", "turns:"))]
        if urls:
            result.append({**server, "urls": urls})
    return result


def _relay(candidate: str) -> bool:
    fields = candidate.split()
    return len(fields) >= 8 and fields[0].startswith("candidate:") and fields[6:8] == ["typ", "relay"]


def relay_signal(data: dict) -> dict | None:
    """Drop direct candidates. Never accept a peer-supplied relay configuration."""
    kind = data.get("type")
    if kind == "config":
        return None
    if kind == "ice":
        candidate = data.get("candidate")
        if not isinstance(candidate, str) or any(c in candidate for c in "\r\n"):
            return None
        if candidate and not _relay(candidate):
            return None
    if kind in ("offer", "answer"):
        sdp = data.get("sdp")
        if not isinstance(sdp, str):
            return None
        lines = [line for line in sdp.splitlines(keepends=True)
                 if not line.lower().lstrip().startswith("a=candidate:") or _relay(line[2:])]
        return {**data, "sdp": "".join(lines)}
    return data
