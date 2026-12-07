use serde::Deserialize;
use xxhash_rust::xxh3::Xxh3;

#[derive(Deserialize)]
struct V { label: String, inputs: Vec<Inp>, id: String, id2: String }
#[derive(Deserialize)]
struct Inp { kind: String, value: String, #[serde(default)] b64: Option<String> }

fn main() {
    let vs: Vec<V> = serde_json::from_str(&std::fs::read_to_string("/tmp/oxc-spike/out/ids.json").unwrap()).unwrap();
    let mut ok = 0; let mut bad = 0;
    for v in &vs {
        let mut h = Xxh3::with_seed(0);
        for i in &v.inputs {
            if i.kind == "buffer" {
                // decode base64 to exact bytes
                h.update(&base64_decode(i.b64.as_ref().unwrap()));
            } else {
                h.update(i.value.as_bytes());
            }
        }
        let got = format!("{:x}", h.digest());
        let pass = got == v.id && v.id == v.id2;
        if pass { ok += 1; } else { bad += 1; println!("MISMATCH {:<20} js={} rust={}", v.label, v.id, got); }
    }
    println!("matched {ok}/{} (mismatches {bad})", vs.len());
}

fn base64_decode(s: &str) -> Vec<u8> {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new(); let mut buf = 0u32; let mut bits = 0;
    for c in s.bytes().filter(|c| *c != b'=') {
        let v = T.iter().position(|x| *x == c).unwrap() as u32;
        buf = (buf << 6) | v; bits += 6;
        if bits >= 8 { bits -= 8; out.push((buf >> bits) as u8); }
    }
    out
}
