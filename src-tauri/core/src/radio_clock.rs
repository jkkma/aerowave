//! Playback time at ICY byte boundaries. Radio servers can deliver many
//! seconds in one burst, and a nominal bitrate need not describe VBR audio.

use num_traits::ToPrimitive;

const ADTS_FREQUENCIES: [u32; 13] = [
    96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

#[derive(Clone, Copy)]
struct Frame {
    length: usize,
    samples: u32,
    frequency: u32,
}

fn mp3(header: &[u8]) -> Option<Frame> {
    let version = (header[1] >> 3) & 3;
    if (header[1] >> 1) & 3 != 1 {
        return None;
    }
    let sample_index = ((header[2] >> 2) & 3) as usize;
    let base_frequency = *[44100, 48000, 32000].get(sample_index)?;
    let frequency = match version {
        3 => base_frequency,
        2 => base_frequency / 2,
        0 => base_frequency / 4,
        _ => return None,
    };
    let rate_index = (header[2] >> 4) as usize;
    let (rates, samples) = if version == 3 {
        (
            [
                0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
            ],
            1152,
        )
    } else {
        (
            [
                0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
            ],
            576,
        )
    };
    let length =
        samples / 8 * rates[rate_index] * 1000 / frequency + u32::from((header[2] >> 1) & 1);
    (length >= 4).then_some(Frame {
        length: length as usize,
        samples,
        frequency,
    })
}

/// Used by the relay diagnostic to check that stripped frames still align.
#[must_use]
pub fn mp3_frame_length(header: &[u8]) -> Option<usize> {
    if header.len() < 4 || header[0] != 0xff || header[1] & 0xe0 != 0xe0 {
        return None;
    }
    mp3(header).map(|frame| frame.length)
}

fn frame(header: &[u8]) -> Option<Frame> {
    if header[0] != 0xff || header[1] & 0xe0 != 0xe0 {
        return None;
    }
    if header[1] & 0xf6 != 0xf0 {
        return mp3(header);
    }
    let frequency = *ADTS_FREQUENCIES.get(usize::from((header[2] >> 2) & 15))?;
    let samples = 1024 * (u32::from(header[6] & 3) + 1);
    let length = (usize::from(header[3] & 3) << 11)
        | (usize::from(header[4]) << 3)
        | usize::from(header[5] >> 5);
    (length >= 7).then_some(Frame {
        length,
        samples,
        frequency,
    })
}

#[derive(Default)]
pub struct RadioClock {
    bytes: u64,
    pending: Vec<u8>,
    seconds: f64,
    synchronized: bool,
    identified: bool,
}

impl RadioClock {
    pub fn advance(&mut self, audio: &[u8]) {
        for chunk in audio.chunks(8192) {
            self.bytes += chunk.len() as u64;
            // Other radio containers do not need a frame sync scan for hours.
            if !self.identified && self.bytes > 256 * 1024 {
                self.pending.clear();
                continue;
            }
            self.pending.extend_from_slice(chunk);
            let mut pos = 0;
            while self.pending.len() - pos >= 7 {
                let Some(current) = frame(&self.pending[pos..]) else {
                    self.synchronized = false;
                    pos += 1;
                    continue;
                };
                let next = pos + current.length;
                if next > self.pending.len() {
                    break;
                }
                if !self.synchronized {
                    if self.pending.len() - next < 7 {
                        break;
                    }
                    // Sync bits also occur inside compressed data. Consecutive
                    // frames must agree on the codec and sample frequency.
                    let same_layer = (self.pending[pos + 1] & 6) == (self.pending[next + 1] & 6);
                    let same_format = same_layer
                        && frame(&self.pending[next..])
                            .is_some_and(|following| following.frequency == current.frequency);
                    if !same_format {
                        pos += 1;
                        continue;
                    }
                    self.synchronized = true;
                    self.identified = true;
                }
                self.seconds += f64::from(current.samples) / f64::from(current.frequency);
                pos = next;
            }
            self.pending.drain(..pos);
        }
    }

    #[must_use]
    pub fn byte_position(&self) -> u64 {
        self.bytes
    }

    #[must_use]
    pub fn seconds(&self, kbps: Option<u32>) -> Option<f64> {
        // Keep the measured clock through gaps and resume it on the next
        // confirmed frame. An estimate from byte zero can jump backward.
        if self.identified {
            return Some(self.seconds);
        }
        let rate = kbps.filter(|&rate| rate > 0)?;
        // Byte position stays exact while playback time is an estimate.
        Some(self.bytes.to_f64()? / (125.0 * f64::from(rate)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn variable_rate_audio_counts_samples_across_split_headers() {
        let mut mp3 = Vec::new();
        let mut adts = Vec::new();
        for i in 0..100 {
            let (bitrate, length) = [(0x90, 417), (0xb0, 626)][i % 2];
            let header = [255, 251, bitrate, 0];
            assert_eq!(mp3_frame_length(&header), Some(length));
            let mut packet = vec![0; length];
            packet[..4].copy_from_slice(&header);
            mp3.extend(packet);
            let size: u16 = if i % 2 == 0 { 210 } else { 480 };
            let [size_hi, size_lo] = (size << 5).to_be_bytes();
            let mut packet = vec![0; usize::from(size)];
            packet[..7].copy_from_slice(&[255, 241, 0x50, 0x80, size_hi, size_lo, 0]);
            adts.extend(packet);
        }
        for (data, samples) in [(mp3, 1152), (adts, 1024)] {
            let mut clock = RadioClock::default();
            for part in data.chunks(13) {
                clock.advance(part);
            }
            assert_eq!(clock.byte_position(), data.len() as u64);
            assert!(
                (clock.seconds(Some(64)).unwrap() - 100.0 * f64::from(samples) / 44100.0).abs()
                    < 0.00001
            );
        }
    }

    #[test]
    fn unrecognized_audio_uses_its_advertised_rate_if_available() {
        let mut clock = RadioClock::default();
        clock.advance(&vec![0; 16000]);
        assert_eq!(clock.seconds(Some(128)), Some(1.0));
        assert_eq!(clock.seconds(None), None);
    }

    #[test]
    fn icy_cue_times_keep_measured_progress_through_sync_loss_and_recovery() {
        use crate::icy::MetaStrip;

        const INTERVAL: usize = 16000;
        let mut frame = [0; 417];
        frame[..4].copy_from_slice(&[0xff, 0xfb, 0x90, 0x64]);
        for sync_gap in [true, false] {
            let mut audio = frame.repeat(if sync_gap { 1035 } else { 1075 });
            if sync_gap {
                audio.resize(27 * INTERVAL, 0);
                audio.extend_from_slice(&frame.repeat(39));
            }
            let mut wire = Vec::new();
            let (intervals, _) = audio.as_chunks::<INTERVAL>();
            for (boundary, run) in intervals.iter().enumerate() {
                wire.extend_from_slice(run);
                if boundary >= 25 {
                    wire.push(1);
                    wire.extend_from_slice(
                        [
                            b"StreamTitle=One;",
                            b"StreamTitle=Two;",
                            b"StreamTitle=End;",
                        ][boundary - 25],
                    );
                } else {
                    wire.push(0);
                }
            }

            let mut strip = MetaStrip::new(INTERVAL);
            let mut clock = RadioClock::default();
            let mut cues = Vec::new();
            for part in wire.chunks(8191) {
                let mut audio = Vec::new();
                let mut boundaries = Vec::new();
                strip.push_with_offsets(part, &mut audio, |offset, title| {
                    boundaries.push((offset, title));
                });
                let mut start = 0;
                for (offset, title) in boundaries {
                    clock.advance(&audio[start..offset]);
                    cues.push((
                        title,
                        clock.byte_position(),
                        clock.seconds(Some(320)).unwrap(),
                    ));
                    start = offset;
                }
                clock.advance(&audio[start..]);
            }

            let recovered_frames = if sync_gap { 1073.0 } else { 1074.0 };
            assert_eq!(cues.len(), 3);
            for ((title, bytes, seconds), (expected_title, boundary, frames)) in cues.iter().zip([
                ("One", 26, 997.0),
                ("Two", 27, 1035.0),
                ("End", 28, recovered_frames),
            ]) {
                assert_eq!(title, expected_title);
                assert_eq!(*bytes, (boundary * INTERVAL) as u64);
                assert!((seconds - frames * 1152.0 / 44100.0).abs() < 0.00001);
                assert!(*seconds > 15.0, "{title} is due too early at {seconds}");
            }
        }
    }
}
