//! Pure memfs helpers (allocation bound, subtree key scan, set of mirrored
//! paths, write-through batching), kept `web_sys`-free so they compile (and are
//! unit-tested) on every target — see [`crate::registry`] for the same trick.

use std::collections::{BTreeMap, VecDeque};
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

/// What the OPFS flusher has to do for a queued path (see `opfs::work_for`).
#[derive(Clone, Copy)]
pub enum Work {
    /// Write a file. May overlap with other file writes.
    File,
    /// Gone from the memfs and never mirrored: no OPFS call at all.
    Nothing,
    /// Everything else (removals, directories, accounts.toml): may not overlap
    /// with anything. E.g. browsers reject a recursive remove while a file
    /// below it is open, or let it overtake a create issued earlier.
    Alone,
}

/// Takes the next paths to reconcile together off `queue`: up to `max` files,
/// or one [`Work::Alone`]. Second result: the [`Work::Nothing`] paths passed on
/// the way. They must not end the batch: backup import queues one per blob (the
/// temp file it renamed), so the blobs would still be written one by one.
///
/// The queue holds no path twice, so neither does a batch.
pub fn next_batch(
    queue: &mut VecDeque<PathBuf>,
    max: usize,
    work: impl Fn(&Path) -> Work,
) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let (mut batch, mut nothing) = (Vec::<PathBuf>::new(), Vec::new());
    while let Some(path) = queue.pop_front() {
        match work(&path) {
            // not mirrored YET does not count when this batch is about to
            Work::Nothing if !batch.iter().any(|p| p.starts_with(&path)) => nothing.push(path),
            Work::File if batch.len() < max => batch.push(path),
            Work::Alone if batch.is_empty() => {
                batch.push(path);
                break;
            }
            _ => {
                queue.push_front(path);
                break;
            }
        }
    }
    (batch, nothing)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_file_writes_share_a_batch() {
        // the first letter of the file name says what the path needs
        let work = |p: &Path| match p.file_name().unwrap().to_str().unwrap().as_bytes()[0] {
            b'f' => Work::File,
            b'n' => Work::Nothing,
            _ => Work::Alone,
        };
        let run = |paths: &[&str]| {
            let mut queue: VecDeque<PathBuf> = paths.iter().map(PathBuf::from).collect();
            let mut out = Vec::new();
            while !queue.is_empty() {
                let (batch, nothing) = next_batch(&mut queue, 2, work);
                let join = |v: Vec<PathBuf>| {
                    let v: Vec<_> = v.iter().map(|p| p.to_str().unwrap()).collect();
                    v.join(" ")
                };
                out.push((join(batch), join(nothing)));
            }
            out
        };
        let s = |a: &str, b: &str| (a.to_string(), b.to_string());
        // capped, order kept
        assert_eq!(
            run(&["/f1", "/f2", "/f3"]),
            [s("/f1 /f2", ""), s("/f3", "")]
        );
        // temp files of an import do not split or fill the batch
        assert_eq!(
            run(&["/n1", "/f1", "/n2", "/f2", "/n3", "/f3"]),
            [s("/f1 /f2", "/n1 /n2 /n3"), s("/f3", "")]
        );
        // a barrier waits for what is before it and holds back what is after
        assert_eq!(
            run(&["/f1", "/a1", "/a2", "/f2", "/f3"]),
            [s("/f1", ""), s("/a1", ""), s("/a2", ""), s("/f2 /f3", "")]
        );
        // a removed directory whose first file is only just being written
        assert_eq!(
            run(&["/n/f1", "/n", "/f2"]),
            [s("/n/f1", ""), s("/f2", "/n")]
        );
    }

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
