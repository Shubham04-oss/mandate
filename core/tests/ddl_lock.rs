//! The live tests share one database, so DDL in them must hold the lock `common::app_store` holds
//! while it re-applies grants; unlocked, the two fail each other at random (ORY-121).
use std::path::{Path, PathBuf};

/// How a SQL literal holding DDL must open.
const LOCK: &str = "begin; select pg_advisory_xact_lock(4242);";
const VERBS: [&str; 3] = ["create", "drop", "alter"];
const OBJECTS: [&str; 13] = [
    "trigger",
    "function",
    "procedure",
    "table",
    "index",
    "view",
    "sequence",
    "type",
    "schema",
    "role",
    "policy",
    "rule",
    "extension",
];
const MODIFIERS: [&str; 6] = ["or", "replace", "constraint", "unique", "temp", "temporary"];
const PRIVILEGES: [&str; 7] = [
    "all", "select", "insert", "update", "delete", "usage", "execute",
];

fn words(line: &str) -> Vec<String> {
    line.to_lowercase()
        .split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .filter(|w| !w.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Whether a line holds a DDL statement: `create|drop|alter [or replace …] <object>`, or a
/// `grant|revoke <privilege>`.
fn is_ddl(line: &str) -> bool {
    let w = words(line);
    w.iter().enumerate().any(|(i, verb)| {
        let next = w[i + 1..].iter().find(|x| !MODIFIERS.contains(&x.as_str()));
        let object = |kinds: &[&str]| next.is_some_and(|x| kinds.contains(&x.as_str()));
        (VERBS.contains(&verb.as_str()) && object(&OBJECTS))
            || (matches!(verb.as_str(), "grant" | "revoke") && object(&PRIVILEGES))
    })
}

/// Lines holding DDL whose string literal (the line and the `\`-continued lines before it) does
/// not open with `LOCK`, and how many DDL lines there were.
fn unlocked(src: &str) -> (Vec<usize>, usize) {
    let lines: Vec<&str> = src.lines().collect();
    let mut bad = Vec::new();
    let mut seen = 0;
    for (i, line) in lines.iter().enumerate() {
        if line.trim_start().starts_with("//") || !is_ddl(line) {
            continue;
        }
        seen += 1;
        let mut start = i;
        while start > 0 && lines[start - 1].trim_end().ends_with('\\') {
            start -= 1;
        }
        if !lines[start].contains(LOCK) {
            bad.push(i + 1);
        }
    }
    (bad, seen)
}

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

#[test]
fn the_scanner_tells_locked_ddl_from_unlocked() {
    let locked = "sqlx::raw_sql(\n    \"begin; select pg_advisory_xact_lock(4242); \\\n     \
                  create or replace trigger t before insert on outbox \\\n     \
                  for each row execute function f(); commit;\",\n)";
    assert_eq!(unlocked(locked), (vec![], 1));
    let bare = "sqlx::query(\n    \"drop trigger {t} on conversations\"\n)";
    assert_eq!(unlocked(bare), (vec![2], 1));
    // A session lock taken in an earlier query does not count: it is not part of the literal.
    let session = "q(\"select pg_advisory_lock(4242)\");\nsqlx::raw_sql(\n    \
                   \"create or replace function f() returns trigger as $$ $$; \\\n     \
                   create trigger t before insert on outbox;\",\n)";
    assert_eq!(unlocked(session), (vec![3, 4], 2));
    let grants = "    \"grant select, insert on outbox to app\"";
    assert_eq!(unlocked(grants), (vec![1], 1));
    // Prose, Rust and event names are not DDL.
    for not in [
        "// create the trigger first",
        "out.truncate(n);",
        "(\"grant.created.v1\".to_owned(), json!({ \"grant\": id })),",
        "\"auth.revoke\",",
        "assert!(granted(&s, &t).await, \"the gate sees the new grant\");",
    ] {
        assert_eq!(unlocked(not), (vec![], 0), "{not}");
    }
}

#[test]
fn every_ddl_in_the_live_tests_holds_the_grants_lock() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let mut files = Vec::new();
    rust_files(&dir, &mut files);
    let mut bad = Vec::new();
    let mut seen = 0;
    for file in files.iter().filter(|f| !f.ends_with("ddl_lock.rs")) {
        let (lines, n) = unlocked(&std::fs::read_to_string(file).unwrap());
        seen += n;
        let name = file.strip_prefix(&dir).unwrap().display();
        bad.extend(lines.into_iter().map(|l| format!("{name}:{l}")));
    }
    // The live tests do create triggers, so finding none means the scanner broke.
    assert!(seen > 0, "no DDL found under {}", dir.display());
    assert!(
        bad.is_empty(),
        "DDL outside a literal opening with `{LOCK}`: {bad:?}"
    );
}
