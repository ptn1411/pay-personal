use crate::banks::find_bank;
use crate::types::BankAccountRecord;
use crate::vietqr::normalize_account_number;
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

fn fold(s: &str) -> String {
    s.nfd()
        .map(|c| match c {
            'đ' | 'Đ' => 'd',
            _ => c.to_ascii_lowercase(),
        })
        .filter(char::is_ascii_alphanumeric)
        .collect()
}

fn mask(s: &str) -> Option<(&str, &str)> {
    let (start, rest) = s.split_once(['x', 'X', '*'])?;
    let end = rest.trim_start_matches(['x', 'X', '*']);
    start
        .bytes()
        .chain(end.bytes())
        .all(|c| c.is_ascii_digit())
        .then_some((start, end))
}

pub fn parse_aliases(raw: &Value) -> Result<Vec<(String, String)>, String> {
    const ERROR: &str = "Mỗi bí danh cần có chữ, từ 2 đến 60 ký tự, tối đa 20 bí danh và không được là số tài khoản bị che.";
    let parts: Vec<&str> = match raw {
        Value::String(s) => vec![s],
        Value::Array(a) => a
            .iter()
            .map(|v| v.as_str().ok_or(ERROR))
            .collect::<Result<_, _>>()?,
        _ => return Err(ERROR.into()),
    };
    let mut out = Vec::new();
    for part in parts
        .into_iter()
        .flat_map(|s| s.split([',', ';', '\n', '\r']))
    {
        let alias = part.split_whitespace().collect::<Vec<_>>().join(" ");
        if alias.is_empty() {
            continue;
        }
        let key = fold(&alias);
        if key.len() < 2
            || !key.bytes().any(|c| c.is_ascii_alphabetic())
            || alias.chars().count() > 60
            || mask(&normalize_account_number(Some(&alias))).is_some()
        {
            return Err(ERROR.into());
        }
        if !out.iter().any(|(k, _)| k == &key) {
            if out.len() == 20 {
                return Err(ERROR.into());
            }
            out.push((key, alias));
        }
    }
    Ok(out)
}

fn bank_code(code: &str) -> String {
    find_bank(Some(code))
        .map(|b| b.code.to_string())
        .unwrap_or_else(|| code.trim().to_uppercase())
}

pub fn match_account<'a>(
    code: &str,
    raw: Option<&str>,
    saved: &'a [BankAccountRecord],
) -> Option<&'a BankAccountRecord> {
    let code = bank_code(code);
    if code == "CASH" || saved.is_empty() {
        return None;
    }
    let unknown = code.is_empty() || code == "OTHER";
    let number = normalize_account_number(raw);
    if number.is_empty() {
        return None;
    }
    let candidates: Vec<_> = saved
        .iter()
        .filter(|a| unknown || a.bank_code == code || bank_code(&a.bank_code) == code)
        .collect();
    let unique =
        |hits: Vec<&'a BankAccountRecord>| if hits.len() == 1 { Some(hits[0]) } else { None };
    let exact: Vec<_> = candidates
        .iter()
        .copied()
        .filter(|a| a.account_number == number)
        .collect();
    if !exact.is_empty() {
        return if unknown { None } else { unique(exact) };
    }
    if let Some((prefix, suffix)) = mask(&number) {
        let visible = prefix.len() + suffix.len();
        if unknown || visible < 3 {
            return None;
        }
        return unique(
            candidates
                .into_iter()
                .filter(|a| {
                    let n = &a.account_number;
                    n.len() > visible && n.starts_with(prefix) && n.ends_with(suffix)
                })
                .collect(),
        );
    }
    if number.bytes().all(|c| c.is_ascii_digit()) {
        if unknown || !(3..=6).contains(&number.len()) {
            return None;
        }
        return unique(
            candidates
                .into_iter()
                .filter(|a| a.account_number.ends_with(&number))
                .collect(),
        );
    }
    let key = fold(&number);
    if key.len() < 2 || !key.bytes().any(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    unique(
        candidates
            .into_iter()
            .filter(|a| a.aliases.iter().any(|alias| fold(alias) == key))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn account(code: &str, number: &str, aliases: &[&str]) -> BankAccountRecord {
        serde_json::from_value(json!({
            "id": 1, "bank_code":code, "bank_name":code, "bank_bin":"",
            "account_number":number, "account_holder":"Test", "default_prefix":"DH",
            "is_default":true, "created_at":"", "aliases":aliases
        }))
        .unwrap()
    }

    #[test]
    fn validates_and_deduplicates() {
        assert_eq!(
            parse_aliases(&json!("Quỹ   chung; quy-chung,Đi chợ,di cho")).unwrap(),
            vec![
                ("quychung".into(), "Quỹ chung".into()),
                ("dicho".into(), "Đi chợ".into())
            ]
        );
        for bad in [
            json!("123"),
            json!("x123"),
            json!("***456"),
            json!("x"),
            json!("a".repeat(61)),
            json!([false]),
        ] {
            assert!(parse_aliases(&bad).is_err());
        }
    }

    #[test]
    fn refuses_ambiguous_and_cross_bank_matches() {
        let saved = [
            account("VCB", "0012345678", &["Quỹ chung", "Đi chợ"]),
            account("VCB", "0099945678", &["Đi chợ"]),
            account("ACB", "1111222233", &["Quỹ chung"]),
        ];
        for raw in ["di cho", "xxxx5678", "5678", ""] {
            assert!(match_account("VCB", Some(raw), &saved).is_none());
        }
        for code in ["CASH", "OTHER", "TPB", "XYZ"] {
            assert!(match_account(code, Some("Quy chung"), &saved).is_none());
        }
        assert_eq!(
            match_account("Vietcombank", Some("quy-chung"), &saved),
            Some(&saved[0])
        );
        assert_eq!(
            match_account("VCB", Some("009***78"), &saved),
            Some(&saved[1])
        );
        assert_eq!(match_account("ACB", Some("2233"), &saved), Some(&saved[2]));
        assert_eq!(
            match_account("OTHER", Some("di cho"), &saved[..1]),
            Some(&saved[0])
        );
    }
}
