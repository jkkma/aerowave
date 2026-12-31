//! Vorbis comment and Ogg page encoders for synthetic media fixtures.

pub(crate) fn vorbis_comments(vendor: &[u8], fields: &[&str]) -> Vec<u8> {
    fn append_length(out: &mut Vec<u8>, length: usize) {
        out.extend_from_slice(
            &u32::try_from(length)
                .expect("fixture length fits u32")
                .to_le_bytes(),
        );
    }

    let mut out = Vec::new();
    append_length(&mut out, vendor.len());
    out.extend_from_slice(vendor);
    append_length(&mut out, fields.len());
    for field in fields {
        append_length(&mut out, field.len());
        out.extend_from_slice(field.as_bytes());
    }
    out
}

pub(crate) fn ogg_page(
    flags: u8,
    serial: u32,
    sequence: u32,
    laces: &[u8],
    payload: &[u8],
) -> Vec<u8> {
    let mut page = vec![0; 27];
    page[..4].copy_from_slice(b"OggS");
    page[5] = flags;
    page[14..18].copy_from_slice(&serial.to_le_bytes());
    page[18..22].copy_from_slice(&sequence.to_le_bytes());
    page[26] = u8::try_from(laces.len()).expect("fixture has at most 255 laces");
    page.extend_from_slice(laces);
    page.extend_from_slice(payload);
    page
}
