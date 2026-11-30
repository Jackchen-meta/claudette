use std::sync::LazyLock;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    En,
    Zh,
}

pub static LANG: LazyLock<Lang> = LazyLock::new(|| {
    let locale = ["LC_ALL", "LC_MESSAGES", "LANG"].into_iter().filter_map(|name| std::env::var(name).ok()).find(|value| !value.is_empty()).unwrap_or_default();
    if locale.starts_with("zh") { Lang::Zh } else { Lang::En }
});

macro_rules! text {
    ($en:expr, $zh:expr $(,)?) => {
        match *$crate::text::LANG {
            $crate::text::Lang::En => $en,
            $crate::text::Lang::Zh => $zh,
        }
    };
}

pub(crate) use text;

pub fn width(text: &str) -> usize {
    text.chars().map(|c| if c >= '\u{1100}' { 2 } else { 1 }).sum()
}
