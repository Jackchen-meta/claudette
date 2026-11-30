use std::io::ErrorKind;

use anyhow::{Context, bail};
use cliclack::ThemeState;
use console::style;
use toml_edit::{DocumentMut, Item, Value};
use viahost::camoufox::Step;

use crate::config::{config_file, settings};
use crate::text::text;

const HOST: &str = "host";
const BROWSER: &str = "browser";
const SPINNER_TEMPLATE: &str = "{msg}";
const BAR_CHARS: &str = "█▉▊▋▌▍▎▏░";
const BAR: &str = "│";
const BAR_END: &str = "└";

struct Look;

impl cliclack::Theme for Look {
    fn format_header(&self, state: &ThemeState, prompt: &str) -> String {
        let (title, about) = prompt.split_once('\n').unwrap_or((prompt, ""));
        let mut header = format!("{}  {title}\n", self.state_symbol(state));
        if matches!(state, ThemeState::Active | ThemeState::Error(_)) && !about.is_empty() {
            let bar = self.bar_color(state).apply_to(BAR);
            for line in about.lines() {
                header += &format!("{bar}  {}\n", style(line).dim());
            }
            header += &format!("{bar}\n");
        }
        header
    }

    fn format_footer_with_message(&self, state: &ThemeState, message: &str) -> String {
        let footer = match state {
            ThemeState::Active => format!("{BAR_END}  {message}"),
            ThemeState::Cancel => format!("{BAR_END}  {}", text!("Nothing was saved.", "没有保存任何更改。")),
            ThemeState::Submit => BAR.to_owned(),
            ThemeState::Error(err) => format!("{BAR_END}  {err}"),
        };
        format!("{}\n", self.bar_color(state).apply_to(footer))
    }

    fn progress_chars(&self) -> String {
        BAR_CHARS.to_owned()
    }
}

fn check_host(host: &str) -> Result<(), String> {
    if host.is_empty() {
        return Err(text!("Enter the machine's ssh name.", "请输入远程机器的 ssh 名称。").into());
    }
    if host.starts_with('-') {
        return Err(text!("An ssh name can't start with -.", "ssh 名称不能以 - 开头。").into());
    }
    if host.contains(char::is_whitespace) {
        return Err(text!("An ssh name has no spaces.", "ssh 名称不能包含空格。").into());
    }
    Ok(())
}

fn stopped<T>(result: std::io::Result<T>) -> anyhow::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(e) if e.kind() == ErrorKind::Interrupted => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn ask_host(current: Option<&str>) -> anyhow::Result<Option<String>> {
    let prompt = text!(
        "Remote machine\nThe machine claude runs on, by the name ssh knows it: an alias from\n~/.ssh/config, user@host, or ssh://user@host:port.",
        "远程机器\nclaude 运行的机器，填写 ssh 认得的名称：~/.ssh/config 中的别名、\nuser@host，或 ssh://user@host:port。",
    );
    let has_default = current.is_some();
    let mut input = cliclack::input(prompt).required(false).validate(move |host: &String| match host.trim() {
        "" if has_default => Ok(()),
        host => check_host(host),
    });
    input = match current {
        Some(host) => input.default_input(host),
        None => input.placeholder(text!("like mini or you@server", "例如 mini 或 you@server")),
    };
    Ok(stopped(input.interact::<String>())?.map(|host| host.trim().to_owned()))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Links {
    Managed,
    Installed,
    None,
}

impl Links {
    fn value(self) -> &'static str {
        match self {
            Links::Managed => "managed",
            Links::Installed => "installed",
            Links::None => "none",
        }
    }

    fn of(value: &str) -> Option<Links> {
        [Links::Managed, Links::Installed, Links::None].into_iter().find(|links| links.value() == value)
    }
}

fn ask_links(current: Option<Links>, downloaded: bool) -> anyhow::Result<Option<Links>> {
    let prompt = text!(
        "Where should the remote machine's links open?\nWhen a program on the remote machine opens a link, such as a sign-in page,\nclaudette can open it on this computer. The managed browser is a separate\nbrowser built on Firefox that goes online through the remote machine and shows\nwebsites a made-up everyday computer of its own for each remote machine, so\nthey can't easily connect it to you. The installed browser is your default\nbrowser, opened in a new profile that also goes online through the remote\nmachine, but websites may still recognize you.",
        "远程机器上的链接在哪里打开？\n远程机器上的程序打开链接（例如登录页面）时，claudette 可以在本机打开。\n托管浏览器是一个基于 Firefox 的单独浏览器，经由远程机器联网，并为每台远程\n机器向网站呈现一台虚构的普通电脑，网站很难把它和你联系起来。已安装的浏览器\n就是你的默认浏览器，用一个新配置文件打开，同样经由远程机器联网，但网站仍可\n能认出你。",
    );
    let size = if downloaded { "" } else { text!(if cfg!(target_os = "macos") { "downloads about 160 MB" } else { "downloads about 540 MB" }, if cfg!(target_os = "macos") { "会下载约 160 MB" } else { "会下载约 540 MB" }) };
    let mut select = cliclack::select(prompt)
        .item(Links::Managed, text!("Managed browser (recommended)", "托管浏览器（推荐）"), size)
        .item(Links::Installed, text!("Installed browser (not recommended)", "已安装的浏览器（不推荐）"), text!("websites may still recognize you", "网站仍可能认出你"))
        .item(Links::None, text!("Don't open them here", "不在本机打开"), text!("the remote machine shows them as usual", "远程机器照常显示"))
        .initial_value(current.unwrap_or(Links::Managed));
    stopped(select.interact())
}

fn bar_template() -> String {
    let left = text!("{eta} left", "剩余 {eta}");
    format!("{{msg}}  {{wide_bar:.cyan/dim}}  {{percent:>3}}%  {{decimal_bytes}}/{{decimal_total_bytes}}  {left}")
}

async fn download(dir: &std::path::Path) -> anyhow::Result<Option<String>> {
    let bar = cliclack::progress_bar(0).with_template(SPINNER_TEMPLATE);
    bar.start(text!("Downloading the managed browser", "正在下载托管浏览器"));
    let mut progress = |step: Step| match step {
        Step::Downloading { done, total } => {
            if let Some(total) = total.filter(|&total| bar.length() != Some(total)) {
                bar.set_length(total);
                drop(bar.clone().with_template(&bar_template()));
                bar.start(text!("Downloading the managed browser", "正在下载托管浏览器"));
            }
            bar.set_position(done);
        }
        Step::Checking => {
            drop(bar.clone().with_template(SPINNER_TEMPLATE));
            bar.start(text!("Checking and unpacking the download", "正在检查并解压下载的文件"));
        }
    };
    match viahost::camoufox::download(dir, &mut progress).await {
        Ok(found) => {
            let version = found.version().unwrap_or_default();
            bar.stop(text!(format!("The managed browser (Camoufox {version}) is ready"), format!("托管浏览器（Camoufox {version}）已就绪")));
            Ok(Some(version))
        }
        Err(e) => {
            bar.error(e);
            cliclack::outro_cancel(text!("Nothing was saved.", "没有保存任何更改。"))?;
            Ok(None)
        }
    }
}

async fn ask(doc: &mut DocumentMut, asked: &[&str]) -> anyhow::Result<Option<()>> {
    if asked.contains(&HOST) {
        let Some(host) = ask_host(doc.get(HOST).and_then(|item| item.as_str()))? else { return Ok(None) };
        set(doc, HOST, Value::from(host));
    }
    if asked.contains(&BROWSER) {
        let dir = crate::run::browser_store().dir;
        let downloaded = viahost::camoufox::find(&dir).is_some();
        let current = doc.get(BROWSER).and_then(|item| item.as_str()).and_then(Links::of);
        let Some(links) = ask_links(current, downloaded)? else { return Ok(None) };
        if links == Links::Managed && !downloaded && download(&dir).await?.is_none() {
            return Ok(None);
        }
        set(doc, BROWSER, Value::from(links.value()));
    }
    Ok(Some(()))
}

pub async fn setup(prefix: &str, unanswered: bool) -> anyhow::Result<i32> {
    let path = config_file();
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e).with_context(|| format!("cannot read {}", path.display())),
    };
    let mut doc: DocumentMut = text.parse().with_context(|| format!("{} is not valid TOML", path.display()))?;
    let s = settings()?;
    let asked: Vec<&str> = [HOST, BROWSER].into_iter().filter(|key| !unanswered || (!doc.contains_key(key) && s.var(key).is_none())).collect();
    let dir = crate::run::browser_store().dir;
    let chosen = doc.get(BROWSER).and_then(|item| item.as_str()).map(str::to_owned).or_else(|| s.var(BROWSER).map(|(_, value)| value));
    let refresh = unanswered && !asked.contains(&BROWSER) && chosen.as_deref() == Some(Links::Managed.value()) && viahost::camoufox::find(&dir).is_none();
    if asked.is_empty() && !refresh {
        return Ok(0);
    }
    if std::fs::OpenOptions::new().read(true).write(true).open("/dev/tty").is_err() {
        if unanswered {
            if !asked.is_empty() {
                println!(
                    "{}",
                    text!(
                        format!("Not set yet: {}. Run `claudette {prefix}setup` in a terminal to choose.", asked.join(", ")),
                        format!("尚未设置：{}。请在终端中运行 `claudette {prefix}setup` 来选择。", asked.join("、")),
                    )
                );
            }
            if refresh {
                println!(
                    "{}",
                    text!(
                        format!("This version of claudette uses a newer managed browser. Run `claudette {prefix}setup` in a terminal to download it."),
                        format!("此版本的 claudette 使用更新的托管浏览器。请在终端中运行 `claudette {prefix}setup` 来下载。"),
                    )
                );
            }
            return Ok(0);
        }
        bail!(text!(
            format!("`{prefix}setup` needs a terminal. Without one, set {} in {}.", asked.join(" and "), path.display()),
            format!("`{prefix}setup` 需要在终端中运行。没有终端时，请在 {} 中设置 {}。", path.display(), asked.join(" 和 ")),
        ));
    }
    cliclack::set_theme(Look);
    cliclack::intro(text!(" claudette setup ", " claudette 设置 "))?;
    if refresh && download(&dir).await?.is_none() {
        return Ok(1);
    }
    if ask(&mut doc, &asked).await?.is_none() {
        return Ok(1);
    }
    save(&path, &doc.to_string())?;
    let path = match path.strip_prefix(crate::config::home()) {
        Ok(rest) => format!("~/{}", rest.display()),
        Err(_) => path.display().to_string(),
    };
    cliclack::outro(match unanswered {
        true => text!(format!("Saved to {path}."), format!("已保存到 {path}。")),
        false => text!(
            format!("Saved to {path}. Run `claudette {prefix}doctor` to check the connection."),
            format!("已保存到 {path}。运行 `claudette {prefix}doctor` 检查连接。"),
        ),
    })?;
    Ok(0)
}

fn set(doc: &mut DocumentMut, key: &str, answer: Value) {
    let old = doc.get(key).and_then(|item| item.as_value());
    if old.is_some_and(|old| old.as_str() == answer.as_str() && old.as_bool() == answer.as_bool()) {
        return;
    }
    let mut new = answer;
    if let Some(old) = old {
        *new.decor_mut() = old.decor().clone();
    }
    doc[key] = Item::Value(new);
}

fn save(path: &std::path::Path, text: &str) -> anyhow::Result<()> {
    let dir = path.parent().expect("the config file is in a folder");
    std::fs::create_dir_all(dir).with_context(|| format!("cannot create {}", dir.display()))?;
    let partial = dir.join(format!(".config.toml.{}", std::process::id()));
    std::fs::write(&partial, text).with_context(|| format!("cannot write {}", partial.display()))?;
    std::fs::rename(&partial, path).with_context(|| format!("cannot save {}", path.display()))
}
