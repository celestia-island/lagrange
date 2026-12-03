// The live-demo identity hashes (SPEC §2.1) — the Node half of a contract
// the Rust engine computes too. The manifest names examples by these keys
// and the client registry is keyed by them, so both sides must derive the
// same 16 hex characters from the same bytes:
//
//   tsxKey  = sha256("tsx"  + 0x1F + tsxSource)[..16]
//   rustKey = sha256("rust" + 0x1F + rustSource)[..16]
//   demoId  = sha256("demo" + 0x1F + (tsx ?? "") + 0x1E + (rust ?? ""))[..16]
//
// `tsxSource` / `rustSource` are the fence bodies after Rust's `trim_end()`
// (see `liveFenceSource`). The unit tests pin SPEC §6's five known-answer
// vectors, which python's `hashlib` produced independently.
import { createHash } from "node:crypto";

const KEY_LENGTH = 16;

function shortHash(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex").slice(0, KEY_LENGTH);
}

/** Registry + manifest key of one TSX example. */
export function tsxKey(tsxSource: string): string {
  return shortHash(`tsx\x1f${tsxSource}`);
}

/** Manifest key of one Rust example. */
export function rustKey(rustSource: string): string {
  return shortHash(`rust\x1f${rustSource}`);
}

/** DOM identity of one example card (`data-live`). The two sources keep
 *  fixed positions, so which fence comes first in the markdown does not
 *  matter; a missing side is the empty string. */
export function demoId(tsxSource: string | null, rustSource: string | null): string {
  return shortHash(`demo\x1f${tsxSource ?? ""}\x1e${rustSource ?? ""}`);
}
