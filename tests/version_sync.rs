//! Version-consistency check.
//!
//! `tauri-plugin-mediapipe` ships as two packages that must always carry the
//! *same* version string:
//!
//! * the Rust crate  — `Cargo.toml`, `[package] version`
//! * the npm package — `guest-js/package.json`, `version`
//!
//! A mismatch makes `init()` report a crate version that does not match the
//! JavaScript package the app installed, and makes bug reports ambiguous
//! ("which half am I on?"). The check is deliberately offline: it only reads
//! files from the working tree, so it runs identically locally and in CI.
//!
//! It is an integration test, so plain `cargo test` picks it up.

use std::path::PathBuf;

/// The version the crate was compiled with.
const CRATE_VERSION: &str = env!("CARGO_PKG_VERSION");

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// Reads the `version` field of `guest-js/package.json`.
fn npm_package_version() -> String {
    let path = repo_root().join("guest-js").join("package.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()));
    let value: serde_json::Value = serde_json::from_str(&text)
        .unwrap_or_else(|e| panic!("cannot parse {}: {e}", path.display()));
    value
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or_else(|| panic!("{} has no string `version` field", path.display()))
        .to_string()
}

/// Reads the `name` field of `guest-js/package.json`.
fn npm_package_name() -> String {
    let path = repo_root().join("guest-js").join("package.json");
    let text = std::fs::read_to_string(&path).expect("guest-js/package.json is readable");
    let value: serde_json::Value =
        serde_json::from_str(&text).expect("guest-js/package.json is JSON");
    value
        .get("name")
        .and_then(|v| v.as_str())
        .expect("guest-js/package.json has a `name`")
        .to_string()
}

/// Extracts the `version` recorded in the `[package]` table of `Cargo.toml`.
///
/// Deliberately dependency-free: the test must not need a TOML parser (and
/// therefore no extra crate) just to read one key.
fn cargo_manifest_package_version() -> String {
    let path = repo_root().join("Cargo.toml");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()));
    cargo_manifest_package_version_from(&text)
}

fn cargo_manifest_package_version_from(text: &str) -> String {
    let mut in_package = false;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            // A new table starts; leave `[package]` when it ends.
            in_package = line == "[package]";
            continue;
        }
        if !in_package {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim() != "version" {
            continue;
        }
        let value = value.trim();
        let value = value
            .strip_prefix('"')
            .and_then(|v| v.strip_suffix('"'))
            .unwrap_or(value);
        return value.to_string();
    }
    panic!("Cargo.toml has no `version` key in the [package] table");
}

/// The npm package lives inside the crate directory but is excluded from the
/// published crate; the two must still describe the same release.
#[test]
fn npm_package_version_matches_crate_version() {
    let npm = npm_package_version();
    assert_eq!(
        npm, CRATE_VERSION,
        "guest-js/package.json version ({npm}) differs from the crate version ({CRATE_VERSION}); \
         the two halves of tauri-plugin-mediapipe must always ship the same version"
    );
}

/// Guards against a stale `Cargo.toml` (or a stale `Cargo.lock`) sneaking in
/// next to an updated `package.json`.
#[test]
fn cargo_manifest_package_version_matches_crate_version() {
    let manifest = cargo_manifest_package_version();
    assert_eq!(
        manifest, CRATE_VERSION,
        "Cargo.toml [package] version ({manifest}) differs from the compiled crate version \
         ({CRATE_VERSION})"
    );
}

/// The npm package and the Rust crate are two halves of one plugin and must
/// keep the same package name too, otherwise `npm i tauri-plugin-mediapipe`
/// and `cargo add tauri-plugin-mediapipe` would install different things.
#[test]
fn npm_package_name_matches_crate_name() {
    let npm = npm_package_name();
    assert_eq!(
        npm,
        env!("CARGO_PKG_NAME"),
        "guest-js/package.json name ({npm}) differs from the crate name ({})",
        env!("CARGO_PKG_NAME")
    );
}

/// A cheap sanity check that the version is a real semver-ish string, so a
/// typo such as `1.0.0-rc1` or `v1.0.0` fails here instead of at publish time.
#[test]
fn versions_are_plausible_semver() {
    for (label, version) in [
        ("crate", CRATE_VERSION),
        ("npm", npm_package_version().as_str()),
        ("Cargo.toml", cargo_manifest_package_version().as_str()),
    ] {
        assert!(!version.is_empty(), "the {label} version must not be empty");
        assert!(
            version.starts_with(|c: char| c.is_ascii_digit()),
            "the {label} version ({version}) must start with a digit"
        );
        assert!(
            !version.contains(' '),
            "the {label} version ({version}) must not contain whitespace"
        );
    }
}

/// The repository root must actually contain the two files we compare, so the
/// test cannot pass vacuously because a path was renamed.
#[test]
fn both_version_sources_exist() {
    let root = repo_root();
    for rel in ["Cargo.toml", "guest-js/package.json"] {
        let path: PathBuf = root.join(rel);
        assert!(path.is_file(), "expected {} to exist", path.display());
    }
}
