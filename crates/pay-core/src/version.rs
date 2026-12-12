use crate::types::{SystemVersionSource, SystemVersionStatus};
use regex_lite::Regex;
use serde_json::Value;
use std::sync::OnceLock;
use url::Url;

pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const DEFAULT_UPSTREAM_REPO: &str = "ptn1411/pay-personal";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSemver {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
    pub prerelease: Option<String>,
}

pub fn normalize_upstream_repo(raw: Option<&str>) -> String {
    static REPO_RE: OnceLock<Regex> = OnceLock::new();
    let re = REPO_RE
        .get_or_init(|| Regex::new(r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$").unwrap());
    let clean = raw.unwrap_or("").trim();
    if clean.is_empty() || clean.contains("..") || !re.is_match(clean) {
        DEFAULT_UPSTREAM_REPO.to_string()
    } else {
        clean.to_string()
    }
}

pub fn parse_semver(raw: &str) -> Option<ParsedSemver> {
    static SEMVER_RE: OnceLock<Regex> = OnceLock::new();
    let re = SEMVER_RE.get_or_init(|| {
        Regex::new(r"^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$")
            .unwrap()
    });
    let trimmed = raw.trim();
    let caps = re.captures(trimmed)?;
    let major: u32 = caps.get(1)?.as_str().parse().ok()?;
    let minor: u32 = caps.get(2)?.as_str().parse().ok()?;
    let patch: u32 = caps.get(3)?.as_str().parse().ok()?;
    let prerelease = caps
        .get(4)
        .map(|m| m.as_str().trim().to_string())
        .filter(|s| !s.is_empty());
    Some(ParsedSemver {
        major,
        minor,
        patch,
        prerelease,
    })
}

pub fn is_newer_semver(current_version: &str, candidate_version: &str) -> bool {
    let Some(cur) = parse_semver(current_version) else {
        return false;
    };
    let Some(cand) = parse_semver(candidate_version) else {
        return false;
    };
    // Never nudge stable installs onto pre-releases unless current itself is a pre-release
    if cand.prerelease.is_some() && cur.prerelease.is_none() {
        return false;
    }
    if cand.major != cur.major {
        return cand.major > cur.major;
    }
    if cand.minor != cur.minor {
        return cand.minor > cur.minor;
    }
    if cand.patch != cur.patch {
        return cand.patch > cur.patch;
    }
    if cur.prerelease.is_some() && cand.prerelease.is_none() {
        return true;
    }
    false
}

pub fn normalize_version_label(raw: Option<&str>) -> Option<String> {
    let parsed = parse_semver(raw?)?;
    let base = format!("{}.{}.{}", parsed.major, parsed.minor, parsed.patch);
    Some(match parsed.prerelease {
        Some(pre) => format!("{base}-{pre}"),
        None => base,
    })
}

pub fn sanitize_release_url(raw_url: Option<&str>, repo: &str) -> String {
    let default_url = format!("https://github.com/{repo}/releases");
    let Some(raw) = raw_url.map(str::trim).filter(|s| !s.is_empty()) else {
        return default_url;
    };
    let Ok(parsed) = Url::parse(raw) else {
        return default_url;
    };
    if parsed.scheme() != "https" {
        return default_url;
    }
    let Some(host) = parsed.host_str() else {
        return default_url;
    };
    if !host.eq_ignore_ascii_case("github.com") {
        return default_url;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return default_url;
    }
    let expected_prefix = format!("/{}/releases", repo.to_lowercase());
    let lower_path = parsed.path().to_lowercase();
    if lower_path == expected_prefix || lower_path.starts_with(&format!("{expected_prefix}/")) {
        parsed.to_string()
    } else {
        default_url
    }
}

pub fn sanitize_release_notes(raw_body: Option<&str>) -> Option<String> {
    let trimmed = raw_body?.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() > 2000 {
        let head: String = trimmed.chars().take(1997).collect();
        Some(format!("{head}..."))
    } else {
        Some(trimmed.to_string())
    }
}

pub fn parse_github_release_status(
    release_json: &Value,
    repo: &str,
    checked_at: &str,
) -> Option<SystemVersionStatus> {
    let obj = release_json.as_object()?;
    let is_draft = obj.get("draft").and_then(|v| v.as_bool()).unwrap_or(false);
    let is_pre = obj
        .get("prerelease")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if is_draft || is_pre {
        return None;
    }
    let parsed_ver = normalize_version_label(obj.get("tag_name").and_then(|v| v.as_str()))?;
    let release_name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("v{parsed_ver}"));
    Some(SystemVersionStatus {
        current_version: APP_VERSION.to_string(),
        latest_version: parsed_ver.clone(),
        update_available: is_newer_semver(APP_VERSION, &parsed_ver),
        upstream_repo: repo.to_string(),
        release_url: sanitize_release_url(obj.get("html_url").and_then(|v| v.as_str()), repo),
        release_name: Some(release_name),
        release_notes: sanitize_release_notes(obj.get("body").and_then(|v| v.as_str())),
        published_at: obj
            .get("published_at")
            .and_then(|v| v.as_str())
            .map(ToString::to_string),
        checked_at: checked_at.to_string(),
        cached: false,
        source: SystemVersionSource::GithubRelease,
        check_error: None,
    })
}

pub fn parse_github_package_json_status(
    pkg_json: &Value,
    repo: &str,
    checked_at: &str,
) -> Option<SystemVersionStatus> {
    let obj = pkg_json.as_object()?;
    let pkg_ver = normalize_version_label(obj.get("version").and_then(|v| v.as_str()))?;
    Some(SystemVersionStatus {
        current_version: APP_VERSION.to_string(),
        latest_version: pkg_ver.clone(),
        update_available: is_newer_semver(APP_VERSION, &pkg_ver),
        upstream_repo: repo.to_string(),
        release_url: format!("https://github.com/{repo}/releases"),
        release_name: Some(format!("Pay Personal v{pkg_ver}")),
        release_notes: None,
        published_at: None,
        checked_at: checked_at.to_string(),
        cached: false,
        source: SystemVersionSource::GithubPackageJson,
        check_error: None,
    })
}

pub fn fallback_version_status(repo: &str, checked_at: &str, error: &str) -> SystemVersionStatus {
    SystemVersionStatus {
        current_version: APP_VERSION.to_string(),
        latest_version: APP_VERSION.to_string(),
        update_available: false,
        upstream_repo: repo.to_string(),
        release_url: format!("https://github.com/{repo}/releases"),
        release_name: None,
        release_notes: None,
        published_at: None,
        checked_at: checked_at.to_string(),
        cached: false,
        source: SystemVersionSource::Fallback,
        check_error: Some(error.to_string()),
    }
}
