//! Deterministic ids, byte-for-byte compatible with the analyser's
//! `getDeterministicId` (`@node-rs/xxhash` Xxh3, 64-bit, seed 0, lowercase
//! hex without zero padding).
//!
//! Variable ids, render instance ids and dependency ids are gated against the
//! golden dumps, so this hash is part of the native contract. Inputs are
//! concatenated without a separator, exactly like the analyser.

/// One deterministic id from one or more string inputs.
pub(crate) fn id(parts: &[&str]) -> String {
    let joined = parts.concat();
    let digest = xxhash_rust::xxh3::xxh3_64(joined.as_bytes());
    format!("{digest:x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_analyser_vectors() {
        assert_eq!(id(&[""]), "2d06800538d394c2");
        assert_eq!(id(&["abc"]), "78af5f94892f3950");
        assert_eq!(id(&["hello"]), "9555e8555c62dcfd");
        assert_eq!(id(&["/foo.ts"]), "6dd57eb3f101efb5");
        assert_eq!(id(&["a", "b"]), "a873719c24d5735c");
        assert_eq!(id(&["/components/x.tsx", "Foo"]), "d982070d378ce39c");
    }
}
