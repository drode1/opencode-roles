#![forbid(unsafe_code)]

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct Model<'a> {
    provider: &'a str,
    id: &'a str,
    variant: Option<&'a str>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct ModelSelectionError;

impl<'a> Model<'a> {
    fn parse(value: &'a str, separator: char) -> Option<Self> {
        let (provider, id) = value.split_once('/')?;
        let (id, variant) = id
            .split_once(separator)
            .map_or((id, None), |(id, variant)| (id, Some(variant)));
        // `provider/model@tag` is ambiguous in a chain, but an id that is itself a role (`omp/@slow`) is not.
        let tagged = id.contains('@') && !id.starts_with('@');
        if provider.is_empty() || id.is_empty() || (separator == ':' && tagged) {
            return None;
        }
        Some(Self {
            provider: if provider == "openai-codex" {
                "openai"
            } else {
                provider
            },
            id,
            variant,
        })
    }

    fn same_id(self, other: Self) -> bool {
        self.provider == other.provider && self.id == other.id
    }

    fn resolve(self, catalog: &'a str) -> Option<Self> {
        let mut variants = catalog.lines().find_map(|line| {
            let mut fields = line.split('\t');
            (fields.next()? == self.provider && fields.next()? == self.id).then_some(fields)
        })?;
        let variant = match self.variant {
            None | Some("auto") => None,
            Some("off") => variants.find(|value| {
                ["off", "none", "no thinking"]
                    .iter()
                    .any(|label| value.eq_ignore_ascii_case(label))
            }),
            Some(effort) => Some(variants.find(|value| value.eq_ignore_ascii_case(effort))?),
        };
        Some(Self { variant, ..self })
    }
}

/// Limits of an account or a plan: another model can help at once.
const LIMIT_ERRORS: [&str; 7] = [
    "provider.rate-limit",
    "provider.quota",
    "provider.free-limit",
    "provider.go-limit",
    "provider.chatgpt-limit",
    "provider.chatgpt-workspace-limit",
    "provider.model-budget-limit",
];

/// Failures that OpenCode retries by itself first.
const TRANSIENT_ERRORS: [&str; 4] = [
    "provider.transport",
    "provider.internal",
    "provider.timeout",
    "provider.no-route",
];

fn known(errors: &[&'static str], error: &str) -> Option<&'static str> {
    errors.iter().copied().find(|known| *known == error)
}

fn can_fallback(error: &str) -> bool {
    known(&LIMIT_ERRORS, error)
        .or_else(|| known(&TRANSIENT_ERRORS, error))
        .is_some()
}

fn select<'a>(
    input: &'a str,
    current: Option<Model<'a>>,
    blocked: &[Model<'_>],
    catalog_ids: bool,
) -> Option<Model<'a>> {
    let (chain, catalog) = input.split_once("\n\n")?;
    let models = || {
        chain.lines().filter_map(|line| {
            if catalog_ids && line.contains('#') {
                Model::parse(line.strip_suffix('#').unwrap_or(line), '#')
            } else {
                Model::parse(line, ':')
            }
        })
    };
    let start = if let Some(current) = current {
        let exact = models().position(|candidate| candidate.resolve(catalog) == Some(current));
        exact.or_else(|| models().position(|candidate| candidate.same_id(current)))? + 1
    } else {
        0
    };
    models().skip(start).find_map(|candidate| {
        if blocked.iter().any(|entry| candidate.same_id(*entry)) {
            return None;
        }
        let model = candidate.resolve(catalog)?;
        (Some(model) != current).then_some(model)
    })
}

fn choose<'a>(args: &'a str, input: &'a str) -> Result<Option<Model<'a>>, ModelSelectionError> {
    let mut args = args.lines();
    let mode = args.next();
    let current = match mode {
        Some("first" | "first-catalog") => None,
        Some("next" | "next-default") => {
            let current = Model::parse(args.next().ok_or(ModelSelectionError)?, '#')
                .ok_or(ModelSelectionError)?;
            if !args.next().is_some_and(can_fallback) {
                return Ok(None);
            }
            Some(current)
        }
        _ => return Err(ModelSelectionError),
    };
    if mode == Some("next-default")
        && !input
            .lines()
            .next()
            .and_then(|line| Model::parse(line, ':'))
            .zip(current)
            .is_some_and(|(first, current)| first.same_id(current))
    {
        return Ok(None);
    }
    let blocked: Vec<_> = args.filter_map(|value| Model::parse(value, '#')).collect();
    Ok(select(
        input,
        current,
        &blocked,
        mode == Some("first-catalog"),
    ))
}

/// Selects one model and returns the host-facing provider/id/variant reference.
pub fn choose_reference(args: &str, input: &str) -> Result<Option<String>, ModelSelectionError> {
    choose(args, input).map(|model| {
        model.map(|model| {
            let mut reference = format!("{}/{}", model.provider, model.id);
            if let Some(variant) = model.variant {
                reference.push('#');
                reference.push_str(variant);
            }
            reference
        })
    })
}

/// Classifies errors that are safe to send to the model fallback policy.
pub fn classify_fallback(
    error_type: &str,
    status: Option<u16>,
    message: &str,
    response_body: &str,
    retry: bool,
) -> Option<&'static str> {
    let status = status.unwrap_or_default();
    if (400..500).contains(&status) && status != 408 && status != 429 {
        return None;
    }

    let text = format!("{error_type}\n{message}\n{response_body}").to_ascii_lowercase();
    let permanent = [
        "provider.auth",
        "provider.budget-limit",
        "provider.content-filter",
        "provider.unsupported-operation",
        "permission.rejected",
        "denied",
        "authentication",
        "unauthorized",
        "forbidden",
    ];
    let spaced = text.replace(['-', '_'], " ");
    if permanent.iter().any(|needle| text.contains(needle))
        || ["not found", "invalid request", "invalid api key"]
            .iter()
            .any(|needle| spaced.contains(needle))
        || response_statuses(&text).any(|status| matches!(status, 400 | 401 | 403 | 404 | 422))
    {
        return None;
    }

    if let Some(limit) = known(&LIMIT_ERRORS, error_type) {
        return Some(limit);
    }
    if [
        ["insufficient", "quota"],
        ["quota", "exceeded"],
        ["quota", "exhausted"],
        ["usage", "limit"],
    ]
    .iter()
    .any(|words| contains_pair(&text, words))
        || text.contains("out of usage")
    {
        return Some("provider.quota");
    }
    if status == 429
        || response_statuses(&text).any(|status| status == 429)
        || text.contains("too many requests")
        || [
            ["rate", "limit"],
            ["resource", "exhausted"],
            ["capacity", "limit"],
        ]
        .iter()
        .any(|words| contains_pair(&text, words))
    {
        return Some("provider.rate-limit");
    }
    if retry {
        return None;
    }
    known(&TRANSIENT_ERRORS, error_type)
}

/// Status numbers in the JSON of an error: `"status": 400`, `"status_code":429` and `"statusCode" : 401`.
fn response_statuses(text: &str) -> impl Iterator<Item = u16> + '_ {
    text.match_indices("\"status").filter_map(|(index, name)| {
        let rest = &text[index + name.len()..];
        let rest = rest.strip_prefix('_').unwrap_or(rest);
        let rest = rest.strip_prefix("code").unwrap_or(rest);
        let value = rest
            .strip_prefix('"')?
            .trim_start()
            .strip_prefix(':')?
            .trim_start();
        let word = |ch: char| ch.is_ascii_alphanumeric() || ch == '_';
        value
            .split(|ch| !word(ch))
            .next()
            .and_then(|digits| digits.parse().ok())
    })
}

/// Finds two words written together or with one separator: providers send `rate_limit_error`,
/// `RateLimitError` and `rate limit` for the same limit.
fn contains_pair(text: &str, [first, second]: &[&str; 2]) -> bool {
    text.match_indices(first).any(|(index, _)| {
        let rest = &text[index + first.len()..];
        rest.strip_prefix(['-', '_', ' '])
            .unwrap_or(rest)
            .starts_with(second)
    })
}

/// Returns the cooldown used for a classified fallback error.
pub fn fallback_cooldown_ms(error: &str, retry_after_ms: u64) -> u64 {
    if retry_after_ms > 0 {
        return retry_after_ms;
    }
    match error {
        "provider.rate-limit" => 30_000,
        "provider.internal" => 20_000,
        _ if known(&LIMIT_ERRORS, error).is_some() => 30 * 60_000,
        _ => 5 * 60_000,
    }
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::choose;
    use std::{cell::RefCell, fmt::Write};

    #[derive(Default)]
    struct Buffers {
        input: Vec<u8>,
        output: String,
    }

    thread_local! {
        static BUFFERS: RefCell<Buffers> = RefCell::new(Buffers::default());
    }

    #[no_mangle]
    pub extern "C" fn reserve(length: usize) -> *mut u8 {
        BUFFERS.with_borrow_mut(|buffers| {
            buffers.input.resize(length, 0);
            buffers.input.as_mut_ptr()
        })
    }

    #[no_mangle]
    pub extern "C" fn run() -> i32 {
        BUFFERS.with_borrow_mut(|Buffers { input, output }| {
            output.clear();
            let Ok(input) = std::str::from_utf8(input) else {
                return -1;
            };
            let Some((args, models)) = input.split_once("\n\n") else {
                return -1;
            };
            match choose(args, models) {
                Ok(Some(model)) => {
                    write!(output, "{}/{}", model.provider, model.id).unwrap();
                    if let Some(variant) = model.variant {
                        write!(output, "#{variant}").unwrap();
                    }
                    output.len() as i32
                }
                Ok(None) => 0,
                Err(()) => -1,
            }
        })
    }

    #[no_mangle]
    pub extern "C" fn output() -> *const u8 {
        BUFFERS.with_borrow(|buffers| buffers.output.as_ptr())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHAIN: &str = "openai-codex/sol:high\ncursor/grok:high\nopenai-codex/luna:xhigh\nopencode-go/flash:max\n\nopenai\tsol\thigh\nopenai\tluna\txhigh\nopencode-go\tflash\tmax";

    #[test]
    fn selects_a_literal_colon_in_a_catalog_model_id() {
        let input =
            "openrouter/org/model:free\n\nopenrouter\torg/model\tfree\nopenrouter\torg/model:free";
        let explicit =
            "openrouter/org/model:free#\n\nopenrouter\torg/model\tfree\nopenrouter\torg/model:free";
        assert_eq!(
            choose("first-catalog", explicit),
            Ok(Model::parse("openrouter/org/model:free", '#'))
        );
        assert_eq!(
            choose("first-catalog", input),
            Ok(Model::parse("openrouter/org/model#free", '#'))
        );
        assert_eq!(
            choose("first", input),
            Ok(Model::parse("openrouter/org/model#free", '#'))
        );
    }

    #[test]
    fn selects_an_explicit_catalog_model_id_containing_an_at_sign() {
        let input = "other/model@release#\n\nother\tmodel@release";
        assert!(choose("first-catalog", input)
            .unwrap()
            .is_some_and(|model| model.id == "model@release"));
        let legacy = "other/model@release\n\nother\tmodel@release";
        assert_eq!(choose("first", legacy), Ok(None));
    }

    #[test]
    fn selects_a_provider_role_id_starting_with_an_at_sign() {
        let input = "omp/@slow\nopenai-codex/sol:high\n\nomp\t@slow\thigh\nopenai\tsol\thigh";
        assert_eq!(choose("first", input), Ok(Model::parse("omp/@slow", '#')));
        let effort = "omp/@slow:high\n\nomp\t@slow\thigh";
        assert_eq!(
            choose("first", effort),
            Ok(Model::parse("omp/@slow#high", '#'))
        );
        assert_eq!(
            choose("next\nomp/@slow\nprovider.rate-limit", input),
            Ok(Model::parse("openai/sol#high", '#'))
        );
    }

    #[test]
    fn next_skips_unavailable_without_wrapping() {
        assert_eq!(
            select(CHAIN, None, &[], false),
            Model::parse("openai/sol#high", '#')
        );
        assert_eq!(
            select(CHAIN, Model::parse("openai/sol", '#'), &[], false),
            Model::parse("openai/luna#xhigh", '#')
        );
        assert_eq!(
            select(
                CHAIN,
                Model::parse("opencode-go/flash#max", '#'),
                &[],
                false
            ),
            None
        );
        assert_eq!(
            select(CHAIN, Model::parse("openai/manual", '#'), &[], false),
            None
        );
    }

    #[test]
    fn uses_exact_variant_from_catalog() {
        let input = "cursor/grok:max\ncursor/grok:high\ncursor/other:off\n\ncursor\tgrok\tHigh\tHigh 500k\ncursor\tother\tNo Thinking";
        assert_eq!(
            select(input, None, &[], false),
            Model::parse("cursor/grok#High", '#')
        );
        assert_eq!(
            select(input, Model::parse("cursor/grok#High", '#'), &[], false),
            Model::parse("cursor/other#No Thinking", '#')
        );
    }

    #[test]
    fn cooldown_blocks_all_efforts_of_a_model() {
        let blocked = [Model::parse("openai/luna#low", '#').unwrap()];
        assert_eq!(
            select(CHAIN, Model::parse("openai/sol#high", '#'), &blocked, false),
            Model::parse("opencode-go/flash#max", '#'),
        );
    }

    #[test]
    fn limits_are_recognised_in_every_spelling() {
        for name in [
            "rate_limit_error",
            "rate_limit_exceeded",
            "RateLimitError",
            "rate limit",
        ] {
            assert_eq!(
                classify_fallback("provider.unknown", None, name, "", false),
                Some("provider.rate-limit"),
                "{name}"
            );
        }
        for name in ["quota-exceeded", "insufficient_quota", "usage limit"] {
            assert_eq!(
                classify_fallback("provider.unknown", None, name, "", false),
                Some("provider.quota"),
                "{name}"
            );
        }
    }

    #[test]
    fn reads_the_status_out_of_a_json_error() {
        for (body, expected) in [
            (r#"{"status":429}"#, Some("provider.rate-limit")),
            (r#"{"Status_Code" : 429}"#, Some("provider.rate-limit")),
            (r#"{"statusCode":4290}"#, Some("provider.timeout")),
            (r#"{"status":"429"}"#, Some("provider.timeout")),
            ("{\"status\":\n  400}", None),
            (r#"{"error":{"status_code":422}}"#, None),
            (r#"{"status":500}"#, Some("provider.timeout")),
        ] {
            assert_eq!(
                classify_fallback("provider.timeout", None, "", body, false),
                expected,
                "{body}"
            );
        }
        assert_eq!(
            classify_fallback("provider.timeout", None, "", "", true),
            None
        );
    }

    #[test]
    fn a_refusal_wins_over_a_limit_in_the_same_error() {
        for refusal in [
            "model_not_found",
            "Not Found",
            "invalid_request_error",
            "invalid api_key",
            "Authentication failed",
        ] {
            let body = format!("rate limit, {refusal}");
            assert_eq!(
                classify_fallback("provider.rate-limit", None, "", &body, false),
                None,
                "{refusal}"
            );
        }
        assert_eq!(
            classify_fallback("provider.rate-limit", Some(400), "", "", false),
            None
        );
    }

    #[test]
    fn a_missing_delay_depends_on_the_kind_of_error() {
        for (error, delay) in [
            ("provider.rate-limit", 30_000),
            ("provider.internal", 20_000),
            ("provider.go-limit", 30 * 60_000),
            ("provider.no-route", 5 * 60_000),
        ] {
            assert_eq!(fallback_cooldown_ms(error, 0), delay, "{error}");
            assert_eq!(fallback_cooldown_ms(error, 7), 7, "{error}");
        }
    }

    #[test]
    fn fallback_does_not_bypass_denials() {
        assert!(can_fallback("provider.rate-limit"));
        assert!(can_fallback("provider.timeout"));
        for error in [
            "provider.auth",
            "provider.content-filter",
            "provider.budget-limit",
            "permission.rejected",
            "tool.execution",
            "unknown",
        ] {
            assert!(!can_fallback(error));
        }
    }

    #[test]
    fn automatic_default_fallback_does_not_replace_manual_model() {
        let first = "next-default\nopenai/sol#high\nprovider.rate-limit";
        let manual = "next-default\nopenai/luna#xhigh\nprovider.rate-limit";
        assert_eq!(
            choose(first, CHAIN),
            Ok(Model::parse("openai/luna#xhigh", '#'))
        );
        assert_eq!(choose(manual, CHAIN), Ok(None));
        assert_eq!(
            choose("next\nopenai/sol#high\nprovider.auth", CHAIN),
            Ok(None)
        );
    }

    #[test]
    fn role_chain_selects_primary_then_falls_back_in_order() {
        let role_chain =
            "openai-codex/primary:high\nopenai-codex/backup:medium\n\nopenai\tprimary\thigh\nopenai\tbackup\tmedium";

        assert_eq!(
            choose("first", role_chain),
            Ok(Model::parse("openai/primary#high", '#'))
        );
        assert_eq!(
            choose("next\nopenai/primary#high\nprovider.rate-limit", role_chain),
            Ok(Model::parse("openai/backup#medium", '#'))
        );
    }
}
