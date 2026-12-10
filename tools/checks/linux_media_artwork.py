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
gi.require_version("GdkPixbuf", "2.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import GdkPixbuf, Gio, GLib, Gtk, WebKit2


TITLE = "Aerowave artwork fixture"
PLAYER = "org.mpris.MediaPlayer2.Player"


def fixture_page(artwork_url):
    audio = io.BytesIO()
    with wave.open(audio, "wb") as wav:
        wav.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        wav.writeframes((b"\x40\x00" * 10 + b"\xc0\xff" * 10) * 400)
    wav_url = "data:audio/wav;base64," + base64.b64encode(audio.getvalue()).decode()
    relay = urlsplit(artwork_url)
    assert relay.scheme == "http" and relay.hostname == "127.0.0.1" and relay.port
    return f"""<!DOCTYPE html>
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; script-src 'nonce-fixture'; img-src http://{relay.netloc}; media-src data:">
<audio id="sound" src="{wav_url}" loop></audio>
<script nonce="fixture">
  navigator.mediaSession.metadata = new MediaMetadata({{
    title: {json.dumps(TITLE)},
    artwork: [{{ src: {json.dumps(artwork_url)}, type: "image/png" }}]
  }});
  document.getElementById("sound").play();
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


def verify(artwork_url):
    application = Gtk.Application(application_id="com.aerowave.radio.MediaArtworkCheck")
    assert application.register(None)
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    web_context = WebKit2.WebContext.get_default()
    web_context.get_security_manager().register_uri_scheme_as_secure("tauri")
    page = fixture_page(artwork_url)

    def page_request(request, _data=None):
        stream = Gio.MemoryInputStream.new_from_bytes(GLib.Bytes.new(page))
        request.finish(stream, len(page), "text/html")

    web_context.register_uri_scheme("tauri", page_request)
    view = WebKit2.WebView.new_with_context(web_context)
    view.get_settings().set_media_playback_requires_user_gesture(False)
    window = Gtk.ApplicationWindow(application=application)
    window.add(view)
    window.show_all()
    view.load_uri("tauri://localhost/")

    outcome = []
    deadline = time.monotonic() + 35

    def check():
        try:
            players = player_metadata(bus)
            observed = next(
                (entry for entry in players.values() if entry.get("xesam:title") == TITLE), {}
            ).get("mpris:artUrl")
            if not observed and time.monotonic() < deadline:
                return GLib.SOURCE_CONTINUE
            assert observed == artwork_url, f"WebKitGTK MPRIS players: {players!r}"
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
