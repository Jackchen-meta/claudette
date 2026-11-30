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

    fn format_select_item(&self, state: &ThemeState, selected: bool, label: &str, hint: &str) -> String {
        if matches!(state, ThemeState::Cancel | ThemeState::Submit) && !selected {
            return String::new();
        }
        let bar = self.bar_color(state).apply_to(BAR);
        let mut item = format!("{bar}  {}\n", self.radio_item(state, selected, label, ""));
        if selected && matches!(state, ThemeState::Active | ThemeState::Error(_)) {
            for line in hint.lines() {
                item += &format!("{bar}    {}\n", style(line).dim());
            }
        }
        item
    }

    fn progress_chars(&self) -> String {
        BAR_CHARS.to_owned()
    }
}

fn check_host(host: &str) -> Result<(), String> {
    if host.is_empty() {
        return Err(text!("Enter the remote machine's address.", "请输入远程机器的地址。").into());
    }
    if host.starts_with('-') {
        return Err(text!("An address can't start with -.", "地址不能以 - 开头。").into());
    }
    if host.contains(char::is_whitespace) {
        return Err(text!("An address can't contain spaces.", "地址不能包含空格。").into());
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
        "Remote machine\nThe address of the machine claude runs on: a host name or IP address,\nuser@host, ssh://user@host:port, or a Host alias from ~/.ssh/config.",
        "远程机器\nclaude 运行的机器的地址：主机名或 IP 地址、user@host、\nssh://user@host:port，或 ~/.ssh/config 中的 Host 别名。",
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
        "Where should the remote machine's links open?\nWhen a program on the remote machine opens a link in a browser, such as a\nsign-in page, claudette can hand it over to this machine and open it in a\nbrowser proxied through the remote machine.",
        "远程机器上的链接在哪里打开？\n远程机器上的程序要用浏览器打开链接（例如登录页面）时，claudette 可以把它\n转交到本机，在经由远程机器代理的浏览器中打开。",
    );
    let size = match (downloaded, cfg!(target_os = "macos")) {
        (true, _) => "",
        (false, true) => text!("\nDownloads about 160 MB.", "\n会下载约 160 MB。"),
        (false, false) => text!("\nDownloads about 540 MB.", "\n会下载约 540 MB。"),
    };
    let managed = text!(
        "A separate browser that claudette manages. Websites see an everyday computer\nwith a fingerprint of its own, so they can't easily link the visit to you or\ntell it apart from other visitors at the remote machine's IP address.",
        "由 claudette 管理的单独浏览器。网站看到的是一台有自己指纹的普通电脑，\n很难把这次访问和你联系起来，也很难把它和远程机器 IP 上的其他访客区分开。",
    );
    let mut select = cliclack::select(prompt)
        .item(Links::Managed, text!("Managed browser (recommended)", "托管浏览器（推荐）"), format!("{managed}{size}"))
        .item(
            Links::Installed,
            text!("Installed browser", "已安装的浏览器"),
            text!(
                "Your default browser, in a separate profile. WARNING: websites see the\nremote machine's IP address, but can recognize you from your browser's\nfingerprint and the other details it gives away.",
                "你的默认浏览器，使用单独的配置文件。警告：网站看到的是远程机器的 IP 地址，\n但能从浏览器指纹和它透露的其他信息认出你。",
            ),
        )
        .item(Links::None, text!("Don't open them here", "不在本机打开"), "")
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
            cliclack::outro_cancel(text!("Nothing was saved.", "没有保存任何更改。"))?;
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
                        format!("claudette's managed browser isn't downloaded or is out of date. Run `claudette {prefix}setup` in a terminal to download it."),
                        format!("claudette 的托管浏览器尚未下载或已过时。请在终端中运行 `claudette {prefix}setup` 来下载。"),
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
    if refresh {
        if download(&dir).await?.is_none() {
            cliclack::outro_cancel("")?;
            return Ok(1);
        }
        if asked.is_empty() {
            cliclack::outro("")?;
            return Ok(0);
        }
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
            format!("Saved to {path}. Run `claudette {prefix}doctor` to check ssh and the remote machine."),
            format!("已保存到 {path}。运行 `claudette {prefix}doctor` 检查 ssh 和远程机器。"),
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
