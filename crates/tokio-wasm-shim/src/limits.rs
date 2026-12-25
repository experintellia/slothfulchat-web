//! Pure memfs helpers (allocation bound, subtree key scan, set of mirrored
//! paths), kept `web_sys`-free so they compile (and are unit-tested) on every
//! target — see [`crate::registry`] for the same trick.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

/// Largest single file the memfs will hold.
///
/// Every memfs file is a `Vec<u8>` in wasm linear memory — a 4 GiB address
/// space that also has to fit the sqlite pool, core itself, and the *clone*
/// `fs::snapshot` makes of each file for the OPFS write-through (so a file
/// costs ~2x its length at peak). Lengths reaching the allocation sites are
/// untrusted: a backup's tar header declares entry sizes as a `u64`, and a
/// tiny crafted or corrupt archive can declare a near-4 GiB sparse file, whose
/// `Vec::resize` aborts the whole worker instead of failing the import.
///
/// 1 GiB is far above anything legitimate — the largest budget the app itself
/// commits to is the 300 MiB chat-export media budget, and a backup bigger
/// than that cannot be imported anyway (the browser materializes the whole
/// selected file before staging it, see `runtime.ts`'s `MAX_STAGED_FILE_BYTES`).
pub const MAX_FILE_LEN: u64 = 1 << 30;

/// Converts an untrusted file length into an allocation size, refusing
/// anything above [`MAX_FILE_LEN`] (and anything that would not fit a 32-bit
/// `usize` at all) with an `io::Error` the caller can propagate.
pub fn checked_len(size: u64) -> io::Result<usize> {
    match usize::try_from(size) {
        Ok(len) if size <= MAX_FILE_LEN => Ok(len),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "memfs: file length exceeds the 1 GiB limit",
        )),
    }
}

/// Keys of `map` at or below `prefix` (component-wise, like `Path::starts_with`).
///
/// A range scan instead of a filter over every key: `PathBuf` orders by
/// components, so a subtree is one contiguous run starting at `prefix`. The
/// full scan made every memfs rename/remove O(all files), and a backup import
/// renames each blob once — quadratic in file count.
pub fn subtree_keys<V>(map: &BTreeMap<PathBuf, V>, prefix: &PathBuf) -> Vec<PathBuf> {
    map.range::<PathBuf, _>(prefix..)
        .take_while(|(k, _)| k.starts_with(prefix))
        .map(|(k, _)| k.clone())
        .collect()
}

/// Paths that may exist in the OPFS mirror (see `opfs::MIRRORED`), closed under
/// parents: adding a path adds its ancestors, forgetting one forgets its
/// subtree. So a directory is contained whenever anything below it is.
///
/// ponytail: one owned path per mirrored file, next to the memfs that already
/// holds the same path plus the content.
#[derive(Default)]
pub struct MirrorSet(BTreeMap<PathBuf, ()>);

impl MirrorSet {
    pub fn add(&mut self, path: &Path) {
        for p in path.ancestors() {
            if self.0.insert(p.to_path_buf(), ()).is_some() {
                break; // its ancestors are in already
            }
        }
    }

    pub fn contains(&self, path: &Path) -> bool {
        self.0.contains_key(path)
    }

    pub fn forget(&mut self, path: &Path) {
        for key in subtree_keys(&self.0, &path.to_path_buf()) {
            self.0.remove(&key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_lengths_error_instead_of_allocating() {
        assert_eq!(checked_len(0).unwrap(), 0);
        assert_eq!(checked_len(MAX_FILE_LEN).unwrap(), MAX_FILE_LEN as usize);
        // what M-04 describes: a tiny archive declaring a huge sparse entry
        assert!(checked_len(MAX_FILE_LEN + 1).is_err());
        assert!(checked_len(u32::MAX as u64).is_err());
        assert!(checked_len(u64::MAX).is_err());
    }

    #[test]
    fn subtree_keys_matches_the_full_scan() {
        // "/a/b.txt" and "/a/b c" sort between "/a/b" and "/a/b/x" as STRINGS;
        // the range scan relies on component order keeping the subtree together
        let paths = [
            "/", "/a", "/a/b", "/a/b c", "/a/b.txt", "/a/b/x", "/a/b/x/y", "/a/ba", "/a/c", "/ab",
            "/b",
        ];
        let map: BTreeMap<PathBuf, ()> = paths.iter().map(|p| (PathBuf::from(p), ())).collect();
        for prefix in paths.iter().chain(&["/a/missing", "/a/b/"]) {
            let prefix = PathBuf::from(prefix);
            let scan: Vec<PathBuf> = map
                .keys()
                .filter(|k| k.starts_with(&prefix))
                .cloned()
                .collect();
            assert_eq!(subtree_keys(&map, &prefix), scan, "{prefix:?}");
        }
    }

    #[test]
    fn mirror_set_never_hides_an_existing_entry() {
        let p = Path::new;
        let mut set = MirrorSet::default();
        // import temp file, gone before the flusher saw it: nothing to remove
        assert!(!set.contains(p("/a/tmp/x")));
        // mirrored: the file AND every directory OPFS created for it count
        set.add(p("/a/tmp/x"));
        set.add(p("/a/tmp/y"));
        set.add(p("/a/blob"));
        for path in ["/a", "/a/tmp", "/a/tmp/x", "/a/tmp/y", "/a/blob"] {
            assert!(set.contains(p(path)), "{path}");
        }
        assert!(!set.contains(p("/a/tm")));
        // removing one file leaves its siblings and its parent removable
        set.forget(p("/a/tmp/x"));
        assert!(!set.contains(p("/a/tmp/x")));
        assert!(set.contains(p("/a/tmp")) && set.contains(p("/a/tmp/y")));
        // removing a directory takes the subtree, re-creating adds it back
        set.forget(p("/a/tmp"));
        assert!(!set.contains(p("/a/tmp")) && !set.contains(p("/a/tmp/y")));
        assert!(set.contains(p("/a/blob")));
        set.add(p("/a/tmp/x"));
        assert!(set.contains(p("/a/tmp")) && set.contains(p("/a/tmp/x")));
        assert!(!set.contains(p("/a/tmp/y")));
    }
}
