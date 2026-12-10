"""Check the artwork WebKitGTK publishes on a private MPRIS session bus."""

import base64
import io
import json
import subprocess
import sys
import time
import wave
from urllib.parse import urlsplit

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("GdkX11", "3.0")
gi.require_version("GdkPixbuf", "2.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import GdkPixbuf, GdkX11, Gio, GLib, Gtk, WebKit2


TITLE = "Aerowave artwork fixture"
PLAYER = "org.mpris.MediaPlayer2.Player"
DOCUMENT_URL = "tauri://localhost/"


def fixture_page(artwork_url):
    audio = io.BytesIO()
    with wave.open(audio, "wb") as wav:
        wav.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        wav.writeframes((b"\x40\x00" * 10 + b"\xc0\xff" * 10) * (400 * 15))
    wav_url = "data:audio/wav;base64," + base64.b64encode(audio.getvalue()).decode()
    relay = urlsplit(artwork_url)
    assert relay.scheme == "http" and relay.hostname == "127.0.0.1" and relay.port
    return f"""<!DOCTYPE html>
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; script-src 'nonce-fixture'; img-src http://{relay.netloc}; media-src data:">
<title>{TITLE}</title>
<button id="play" type="button" autofocus>Play fixture audio</button>
<audio id="sound" title="{TITLE}" src="{wav_url}" loop></audio>
<script nonce="fixture">
  const audio = document.getElementById("sound");
  const playButton = document.getElementById("play");
  let play = "waiting for gesture", playError = null, metadataError = null, trustedGesture = null;
  function report(event) {{
    const session = navigator.mediaSession;
    const button = playButton.getBoundingClientRect();
    window.webkit.messageHandlers.fixture.postMessage(JSON.stringify({{
      event, documentURL: location.href, visibility: document.visibilityState,
      mediaSession: !!session, playbackState: session?.playbackState,
      metadataTitle: session?.metadata?.title, metadataError,
      buttonPoint: [button.left + button.width / 2, button.top + button.height / 2],
      trustedGesture, userActivation: navigator.userActivation?.isActive,
      play, playError, mediaError: audio.error && {{ code: audio.error.code, message: audio.error.message }},
      readyState: audio.readyState, networkState: audio.networkState, duration: audio.duration,
      currentTime: audio.currentTime, paused: audio.paused, muted: audio.muted
    }}));
  }}
  try {{
    navigator.mediaSession.metadata = new MediaMetadata({{
      title: {json.dumps(TITLE)},
      artwork: [{{ src: {json.dumps(artwork_url)}, type: "image/png" }}]
    }});
  }} catch (error) {{
    metadataError = String(error);
  }}
  report("script");
  for (const event of ["loadedmetadata", "canplay", "playing", "waiting", "stalled", "error"]) {{
    audio.addEventListener(event, () => report(event));
  }}
  playButton.addEventListener("click", event => {{
    trustedGesture = event.isTrusted;
    if (!trustedGesture) {{
      report("untrusted gesture");
      return;
    }}
    play = "pending";
    report("gesture");
    audio.play().then(() => {{
      play = "resolved";
      report("play");
    }}, error => {{
      play = "rejected";
      playError = String(error);
      report("play");
    }});
  }});
  setInterval(() => report("sample"), 500);
</script>""".encode()


def player_metadata(bus):
    names = bus.call_sync(
        "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
        "ListNames", None, None, Gio.DBusCallFlags.NONE, 1000, None,
    ).unpack()[0]
    players = {}
    for name in names:
        if not name.startswith("org.mpris.MediaPlayer2."):
            continue
        try:
            players[name] = bus.call_sync(
                name, "/org/mpris/MediaPlayer2", "org.freedesktop.DBus.Properties", "Get",
                GLib.Variant("(ss)", (PLAYER, "Metadata")),
                None, Gio.DBusCallFlags.NONE, 1000, None,
            ).unpack()[0]
        except GLib.Error:
            # A name can appear before its service starts handling calls.
            continue
    return players


def click_play(window, point):
    xid = str(GdkX11.X11Window.get_xid(window.get_window()))
    scale = window.get_scale_factor()
    x, y = (str(round(position * scale)) for position in point)
    result = subprocess.run(
        ["xdotool", "windowfocus", "--sync", xid, "mousemove", "--window", xid, x, y, "click", "1"],
        capture_output=True, text=True, timeout=5,
    )
    if result.returncode:
        raise RuntimeError(f"Could not send the native play click: {result.stderr.strip()}")


def verify(artwork_url):
    GLib.set_application_name(TITLE)
    application = Gtk.Application(application_id="com.aerowave.radio.MediaArtworkCheck")
    assert application.register(None)
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    web_context = WebKit2.WebContext.get_default()
    web_context.get_security_manager().register_uri_scheme_as_secure("tauri")
    page = fixture_page(artwork_url)
    page_requests = []
    load_events = []
    load_errors = []
    playback = {}

    def page_request(request, _data=None):
        page_requests.append(request.get_uri())
        stream = Gio.MemoryInputStream.new_from_bytes(GLib.Bytes.new(page))
        request.finish(stream, len(page), "text/html")

    def report(_manager, result):
        playback.update(json.loads(result.get_js_value().to_string()))

    def load_failed(_view, stage, uri, error):
        load_errors.append(f"{stage.value_nick} {uri}: {error.message}")
        return False

    web_context.register_uri_scheme("tauri", page_request)
    view = WebKit2.WebView.new_with_context(web_context)
    messages = view.get_user_content_manager()
    messages.connect("script-message-received::fixture", report)
    assert messages.register_script_message_handler("fixture")
    view.connect("load-changed", lambda _view, stage: load_events.append(stage.value_nick))
    view.connect("load-failed", load_failed)
    view.get_settings().set_enable_write_console_messages_to_stdout(True)
    window = Gtk.ApplicationWindow(application=application)
    window.set_decorated(False)
    window.set_default_size(360, 160)
    window.add(view)
    window.show_all()
    view.load_uri(DOCUMENT_URL)

    outcome = []
    deadline = time.monotonic() + 35
    click_sent_at = None

    def diagnostics(players):
        return (
            f"WebKitGTK {WebKit2.get_major_version()}.{WebKit2.get_minor_version()}."
            f"{WebKit2.get_micro_version()} MPRIS players={players!r}, "
            f"document requests={page_requests!r}, load events={load_events!r}, "
            f"load errors={load_errors!r}, playback={json.dumps(playback, sort_keys=True)}"
        )

    def check():
        nonlocal click_sent_at
        try:
            players = player_metadata(bus)
            observed = next(
                (entry for entry in players.values() if entry.get("xesam:title") == TITLE), {}
            ).get("mpris:artUrl")
            loaded = DOCUMENT_URL in page_requests and "finished" in load_events
            ready = (
                loaded and playback.get("documentURL") == DOCUMENT_URL
                and playback.get("buttonPoint")
            )
            assert not load_errors, diagnostics(players)
            if ready and click_sent_at is None:
                click_play(window, playback["buttonPoint"])
                click_sent_at = time.monotonic()
                return GLib.SOURCE_CONTINUE
            trusted = playback.get("trustedGesture")
            if trusted is False or (click_sent_at is not None and time.monotonic() - click_sent_at > 5):
                assert trusted is True, f"WebKit did not receive a trusted play click. {diagnostics(players)}"
            assert playback.get("play") != "rejected", f"Playback rejected after the click. {diagnostics(players)}"
            playing = (
                trusted is True and playback.get("mediaSession") is True
                and playback.get("play") == "resolved"
                and playback.get("readyState", 0) >= 3
                and playback.get("currentTime", 0) > 0
            )
            if not (loaded and playing and observed) and time.monotonic() < deadline:
                return GLib.SOURCE_CONTINUE
            assert loaded and playing and observed == artwork_url, diagnostics(players)
            assert len(players) == 1, f"Expected a single MPRIS player, got {list(players)}"
            assert "http" in Gio.Vfs.get_default().get_supported_uri_schemes()
            icon = Gio.FileIcon.new(Gio.File.new_for_uri(observed))
            image_stream, _ = icon.load(256, None)
            image = GdkPixbuf.Pixbuf.new_from_stream(image_stream, None)
            assert (image.get_width(), image.get_height()) == (1, 1)
            assert tuple(image.get_pixels()[:3]) == (22, 135, 182)
        except Exception as error:
            outcome.append(error)
        Gtk.main_quit()
        return GLib.SOURCE_REMOVE

    GLib.timeout_add(100, check)
    Gtk.main()
    if outcome:
        raise outcome[0]
    print("WebKitGTK published one MPRIS player and Gio opened its artwork.")


if __name__ == "__main__":
    with subprocess.Popen(
        [sys.argv[1], "--serve-media-artwork"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    ) as fixture:
        assert fixture.stdout is not None
        verify(fixture.stdout.readline().strip())
    assert fixture.returncode == 0
