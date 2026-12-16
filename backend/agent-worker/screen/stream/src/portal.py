"""Wayland helper. The compositor owns the chooser and the revocable PipeWire fd."""

import secrets
import struct
import sys
import time

import gi

gi.require_version("Gst", "1.0")
from gi.repository import Gio, GLib, Gst  # noqa: E402

V = GLib.Variant
DEST = "org.freedesktop.portal.Desktop"
PATH = "/org/freedesktop/portal/desktop"
CAST = "org.freedesktop.portal.ScreenCast"
REMOTE = "org.freedesktop.portal.RemoteDesktop"
SESSION = "org.freedesktop.portal.Session"
REQUEST = "org.freedesktop.portal.Request"
control = sys.argv[1] == "control"
iface = REMOTE if control else CAST
bus = Gio.bus_get_sync(Gio.BusType.SESSION)
sender = bus.get_unique_name()[1:].replace(".", "_")
context = GLib.MainContext.default()
alive = True


def token():
    return "screen" + secrets.token_hex(12)


def request(interface, name, signature, *args, **options):
    handle = token()
    options["handle_token"] = V("s", handle)
    result = []
    path = f"{PATH}/request/{sender}/{handle}"
    sub = bus.signal_subscribe(
        DEST, REQUEST, "Response", path, None, 0, lambda *a: result.append(a[5].unpack())
    )
    try:
        reply = bus.call_sync(
            DEST,
            PATH,
            interface,
            name,
            V(signature, (*args, options)),
            GLib.VariantType.new("(o)"),
            0,
            5000,
            None,
        )
        if reply.unpack()[0] != path:
            raise PermissionError("unexpected portal handle")
        deadline = time.monotonic() + 45
        while alive and not result and time.monotonic() < deadline:
            context.iteration(False)
            time.sleep(0.01)
        if not alive or not result or result[0][0] != 0:
            raise PermissionError(name)
        return result[0][1]
    finally:
        bus.signal_unsubscribe(sub)


def notify(method, signature, *args):
    bus.call_sync(
        DEST, PATH, REMOTE, method, V(signature, (session, {}, *args)), None, 0, 500, None
    )


mask = 0


def commands(fd, flags):
    global mask, alive
    if flags & (GLib.IO_HUP | GLib.IO_ERR):
        alive = False
        return False
    try:
        line = sys.stdin.buffer.raw.readline()
        if not line:
            alive = False
            return False
        if not control:
            return True
        typ, a, b, c = map(int, line.split())
        if typ == 1:
            notify("NotifyKeyboardKeysym", "(oa{sv}iu)", a, b)
        elif typ == 2:
            notify(
                "NotifyPointerMotionAbsolute",
                "(oa{sv}udd)",
                node,
                min(logical[0] - 1, b * logical[0] / width),
                min(logical[1] - 1, c * logical[1] / height),
            )
            for bit, key in [(1, 272), (2, 274), (4, 273)]:
                if (mask ^ a) & bit:
                    notify("NotifyPointerButton", "(oa{sv}iu)", key, int(bool(a & bit)))
            for bit, axis, step in [(8, 0, -1), (16, 0, 1), (32, 1, -1), (64, 1, 1)]:
                if (a & ~mask) & bit:
                    notify("NotifyPointerAxisDiscrete", "(oa{sv}ui)", axis, step)
            mask = a
    except Exception:
        alive = False
    return alive


def closed(*args):
    global alive
    alive = False


if sys.argv[1] == "probe":
    Gst.init(None)
    for name in ("pipewiresrc", "videoconvert", "appsink"):
        if Gst.ElementFactory.find(name) is None:
            sys.exit(1)
    bus.call_sync(
        DEST,
        PATH,
        "org.freedesktop.DBus.Properties",
        "Get",
        V("(ss)", (CAST, "AvailableSourceTypes")),
        None,
        0,
        1500,
        None,
    )
    sys.exit(0)

# Watch for parent exit even while the user is in the chooser.
GLib.unix_fd_add_full(GLib.PRIORITY_DEFAULT, 0, GLib.IO_HUP | GLib.IO_ERR, commands)
session = request(iface, "CreateSession", "(a{sv})", session_handle_token=V("s", token()))[
    "session_handle"
]
bus.signal_subscribe(DEST, SESSION, "Closed", session, None, 0, closed)
pipeline = None
try:
    if control:
        request(REMOTE, "SelectDevices", "(oa{sv})", session, types=V("u", 3))
    request(
        CAST,
        "SelectSources",
        "(oa{sv})",
        session,
        types=V("u", 1),
        multiple=V("b", False),
        cursor_mode=V("u", 2),
    )
    response = request(iface, "Start", "(osa{sv})", session, "")
    if control and response.get("devices", 0) & 3 != 3:
        raise PermissionError("keyboard and pointer required")
    [(node, properties)] = response["streams"]
    reply, fds = bus.call_with_unix_fd_list_sync(
        DEST,
        PATH,
        CAST,
        "OpenPipeWireRemote",
        V("(oa{sv})", (session, {})),
        None,
        0,
        5000,
        None,
        None,
    )
    fd = fds.get(reply.unpack()[0])
    Gst.init(None)
    pipeline = Gst.parse_launch(
        f"pipewiresrc fd={fd} path={int(node)} do-timestamp=true ! "
        "videoconvert ! video/x-raw,format=BGRA ! appsink name=frame sync=false drop=true max-buffers=1"
    )
    sink = pipeline.get_by_name("frame")
    pipeline.set_state(Gst.State.PLAYING)
    listening = False
    while alive:
        while context.pending() and alive:
            context.iteration(False)
        if not alive or pipeline.get_bus().pop_filtered(
            Gst.MessageType.ERROR | Gst.MessageType.EOS
        ):
            break
        sample = sink.emit("try-pull-sample", 50_000_000)
        if not sample:
            continue
        caps = sample.get_caps().get_structure(0)
        width, height = caps.get_value("width"), caps.get_value("height")
        logical = properties.get("size", (width, height))
        if not listening:
            GLib.unix_fd_add_full(GLib.PRIORITY_DEFAULT, 0, GLib.IO_IN, commands)
            listening = True
        buf = sample.get_buffer()
        ok, data = buf.map(Gst.MapFlags.READ)
        if not ok:
            break
        try:
            if not (2 <= width <= 8192 and 2 <= height <= 8192 and data.size == width * height * 4):
                raise ValueError("invalid buffer size")
            sys.stdout.buffer.write(struct.pack("<II", width, height))
            sys.stdout.buffer.write(data.data)
            sys.stdout.buffer.flush()
        finally:
            buf.unmap(data)
finally:
    if pipeline is not None:
        pipeline.set_state(Gst.State.NULL)
    bus.call_sync(DEST, session, SESSION, "Close", None, None, 0, 1000, None)
