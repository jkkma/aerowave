//! The parts of Aerowave that are pure logic: parsing what radio servers
//! send back, deciding when an alarm is due, and what a ringing one holds
//! on to between its snoozes.
//!
//! They live in their own crate for one practical reason - the app crate
//! links Tauri, `WebView2` and the Win32 GUI stack, and a test binary built
//! from it will not load. Nothing here depends on any of that, so
//! `cargo test` can actually run these.

pub mod backup;
pub mod clock;
pub mod directory;
pub mod emergency_tone;
pub mod hls;
pub mod icy;
pub mod local_media;
pub mod network;
pub mod one_shot;
pub mod persistence;
pub mod power;
pub mod radio_clock;
pub mod ring;
pub mod schedule;
pub mod settings;
pub mod sleep;
pub mod source_resolution;
pub mod stream_tags;
pub mod track_art;
pub mod window_action;

#[cfg(test)]
mod media_test_support;
