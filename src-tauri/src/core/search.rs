//! Full-text search and link scanning over vaults. Files are read on demand, without an
//! index: a few worker threads keep that quick enough even on a network drive.

use super::text;
use super::vault;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::SystemTime;

const WORKERS: usize = 8;
const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_HITS: usize = 1000;
const MAX_HITS_PER_FILE: usize = 50;
/// Characters of context shown around a hit.
const CONTEXT: usize = 60;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SearchOptions {
    pub case_sensitive: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Hit {
    /// 1-based line number.
    pub line: usize,
    /// Which match of the file this is (0-based), to find it again once the file is open.
    pub occurrence: usize,
    pub before: String,
    pub matched: String,
    pub after: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileHits {
    pub path: String,
    pub hits: Vec<Hit>,
    /// Matches in the file, which can be more than the hits listed.
    pub total: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchResult {
    pub files: Vec<FileHits>,
    /// True if the limit was reached and there may be more.
    pub truncated: bool,
}

fn all_files(roots: &[String], extra: &[String]) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    roots
        .iter()
        .flat_map(|r| vault::list_files(Path::new(r)))
        .chain(extra.iter().map(PathBuf::from))
        .filter(|p| seen.insert(p.clone()))
        .collect()
}

fn read_text(path: &Path) -> Option<String> {
    if std::fs::metadata(path).ok()?.len() > MAX_FILE_BYTES {
        return None;
    }
    Some(text::decode(&std::fs::read(path).ok()?).ok()?.text)
}

/// Run `work` for every item on a few threads, keeping the order of the results.
fn parallel<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> Option<R> + Sync) -> Vec<R> {
    let next = AtomicUsize::new(0);
    let results = Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for _ in 0..WORKERS.min(items.len()) {
            scope.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some(item) = items.get(i) else { break };
                if let Some(r) = work(item) {
                    results
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push((i, r));
                }
            });
        }
    });
    let mut results = results.into_inner().unwrap_or_else(|e| e.into_inner());
    results.sort_by_key(|(i, _)| *i);
    results.into_iter().map(|(_, r)| r).collect()
}

fn find_in(content: &str, pattern: &Regex) -> (Vec<Hit>, usize) {
    let mut hits = Vec::new();
    let mut total = 0;
    for (index, line) in content.lines().enumerate() {
        for m in pattern.find_iter(line) {
            if hits.len() < MAX_HITS_PER_FILE {
                let head: Vec<char> = line[..m.start()].chars().rev().take(CONTEXT).collect();
                hits.push(Hit {
                    line: index + 1,
                    occurrence: total,
                    before: head
                        .iter()
                        .rev()
                        .collect::<String>()
                        .trim_start()
                        .to_string(),
                    matched: m.as_str().to_string(),
                    after: line[m.end()..].chars().take(CONTEXT).collect(),
                });
            }
            total += 1;
        }
    }
    (hits, total)
}

pub fn search(
    roots: &[String],
    extra: &[String],
    query: &str,
    options: &SearchOptions,
) -> Result<SearchResult, String> {
    if query.trim().is_empty() {
        return Ok(SearchResult {
            files: Vec::new(),
            truncated: false,
        });
    }
    let pattern = RegexBuilder::new(&regex::escape(query))
        .case_insensitive(!options.case_sensitive)
        .build()
        .map_err(|e| e.to_string())?;

    let files: Vec<PathBuf> = all_files(roots, extra)
        .into_iter()
        .filter(|p| !p.extension().is_some_and(|e| e.eq_ignore_ascii_case("svg")))
        .collect();
    let found = AtomicUsize::new(0);
    let files = parallel(&files, |path| {
        if found.load(Ordering::Relaxed) >= MAX_HITS {
            return None;
        }
        let (hits, total) = find_in(&read_text(path)?, &pattern);
        found.fetch_add(hits.len(), Ordering::Relaxed);
        (total > 0).then(|| FileHits {
            path: path.to_string_lossy().to_string(),
            hits,
            total,
        })
    });
    Ok(SearchResult {
        truncated: found.into_inner() >= MAX_HITS,
        files,
    })
}

// --- Links -------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Link {
    /// `wiki` for `[[target]]`, `md` for `[text](target)`.
    pub kind: &'static str,
    pub target: String,
    pub line: usize,
    /// The line the link is on, for showing as context.
    pub context: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileLinks {
    pub path: String,
    pub links: Vec<Link>,
}

type LinkCacheEntry = (Option<SystemTime>, u64, Vec<Link>);
/// Links per file, reused while the file's time and size stay the same.
#[derive(Default)]
pub struct LinkCache(Mutex<HashMap<PathBuf, LinkCacheEntry>>);

static WIKI: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[\[([^\[\]\n]+)\]\]").expect("valid pattern"));
static MARKDOWN: LazyLock<Regex> = LazyLock::new(|| {
    // The target is `<...>` or text without spaces, with one level of balanced parentheses.
    Regex::new(r#"(!?)\[[^\]\n]*\]\(\s*(<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)"#)
        .expect("valid pattern")
});
static INLINE_CODE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"`[^`\n]*`").expect("valid pattern"));

/// Links in a document, leaving out code and anything that is not a link to a file.
pub fn links_in(content: &str) -> Vec<Link> {
    let mut links = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    for (index, line) in content.lines().enumerate() {
        let trimmed = line.trim_start();
        let marker = trimmed.chars().next().unwrap_or(' ');
        let run = trimmed.chars().take_while(|c| *c == marker).count();
        if (marker == '`' || marker == '~') && run >= 3 {
            match fence {
                None => fence = Some((marker, run)),
                Some((m, n)) if m == marker && run >= n => fence = None,
                Some(_) => {}
            }
            continue;
        }
        if fence.is_some() {
            continue;
        }
        let text = INLINE_CODE.replace_all(line, "");
        let mut push = |kind, target: &str| {
            links.push(Link {
                kind,
                target: target.trim().to_string(),
                line: index + 1,
                context: line.trim().chars().take(200).collect(),
            });
        };
        for c in WIKI.captures_iter(&text) {
            push("wiki", &c[1]);
        }
        for c in MARKDOWN.captures_iter(&text) {
            let target = c[2].trim_start_matches('<').trim_end_matches('>');
            let external =
                target.starts_with('#') || target.contains("://") || target.starts_with("mailto:");
            if c[1].is_empty() && !external {
                push("md", target);
            }
        }
    }
    links
}

pub fn scan_links(roots: &[String], cache: &LinkCache) -> Vec<FileLinks> {
    let files: Vec<PathBuf> = all_files(roots, &[])
        .into_iter()
        .filter(|p| vault::is_markdown(p))
        .collect();
    parallel(&files, |path| {
        let meta = std::fs::metadata(path).ok()?;
        let (modified, size) = (meta.modified().ok(), meta.len());
        let cached = {
            let map = cache.0.lock().unwrap_or_else(|e| e.into_inner());
            map.get(path)
                .filter(|(m, s, _)| m.is_some() && *m == modified && *s == size)
                .map(|(_, _, links)| links.clone())
        };
        let links = match cached {
            Some(links) => links,
            None => {
                let links = links_in(&read_text(path)?);
                let mut map = cache.0.lock().unwrap_or_else(|e| e.into_inner());
                map.insert(path.clone(), (modified, size, links.clone()));
                links
            }
        };
        (!links.is_empty()).then(|| FileLinks {
            path: path.to_string_lossy().to_string(),
            links,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::super::document::tests::TempDir;
    use super::*;

    #[test]
    fn finds_text_with_context_across_files() {
        let dir = TempDir::new("search");
        dir.file("a.md", "첫 줄\n오늘 회의록 정리, 다시 회의록\n");
        dir.file("sub/b.txt", "MEETING notes\nmeeting");
        dir.file("c.svg", "회의록");
        std::fs::write(dir.0.join("cp949.txt"), b"\xC8\xB8\xC0\xC7\xB7\xCF").unwrap();
        let roots = [dir.0.to_string_lossy().to_string()];

        let r = search(&roots, &[], "회의록", &SearchOptions::default()).unwrap();
        let names: Vec<_> = r
            .files
            .iter()
            .map(|f| {
                Path::new(&f.path)
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .to_string()
            })
            .collect();
        assert_eq!(names, ["a.md", "cp949.txt"]);
        assert_eq!(r.files[0].total, 2);
        assert_eq!(
            r.files[0].hits[1],
            Hit {
                line: 2,
                occurrence: 1,
                before: "오늘 회의록 정리, 다시 ".into(),
                matched: "회의록".into(),
                after: "".into()
            }
        );

        assert_eq!(
            search(&roots, &[], "meeting", &SearchOptions::default())
                .unwrap()
                .files[0]
                .total,
            2
        );
        let strict = SearchOptions {
            case_sensitive: true,
        };
        assert_eq!(
            search(&roots, &[], "meeting", &strict).unwrap().files[0].total,
            1
        );
        assert!(
            search(&roots, &[], "a.*b(", &SearchOptions::default())
                .unwrap()
                .files
                .is_empty(),
            "query is literal"
        );
        assert!(search(&roots, &[], "  ", &SearchOptions::default())
            .unwrap()
            .files
            .is_empty());
    }

    #[test]
    fn collects_links_but_not_code_images_or_urls() {
        let links = links_in(
            "[[note|별칭]] and [x](../a/b.md#h \"t\") `[[code]]`\n```\n[[fenced]]\n```\n![i](p.png) [u](https://x.y) [s](#top)\n[p](<my file.md>) [q](a(1).md)",
        );
        let got: Vec<_> = links
            .iter()
            .map(|l| (l.kind, l.target.as_str(), l.line))
            .collect();
        assert_eq!(
            got,
            [
                ("wiki", "note|별칭", 1),
                ("md", "../a/b.md#h", 1),
                ("md", "my file.md", 6),
                ("md", "a(1).md", 6)
            ]
        );
    }

    #[test]
    fn link_cache_notices_changes() {
        let dir = TempDir::new("links");
        let p = dir.file("a.md", "[[one]]");
        let roots = [dir.0.to_string_lossy().to_string()];
        let cache = LinkCache::default();
        assert_eq!(scan_links(&roots, &cache)[0].links[0].target, "one");
        std::fs::write(&p, "[[three]]").unwrap();
        assert_eq!(scan_links(&roots, &cache)[0].links[0].target, "three");
        std::fs::write(&p, "none").unwrap();
        assert!(scan_links(&roots, &cache).is_empty());
    }
}
