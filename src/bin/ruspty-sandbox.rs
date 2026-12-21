//! Run a command under the same ptrace sandbox that `Pty` installs, without a PTY or a cgroup.
//!
//! ```text
//! ruspty-sandbox --rules <json> [--selective-tracing] [--apparmor-profile <name>] -- <command> [args...]
//! ```
//!
//! `<json>` is the `rules` array of `SandboxOptions`, e.g.
//! `[{"operation":"Modify","prefixes":["/repo/.git/"],"message":"..."}]`.
//!
//! This exists for supervisors that start processes themselves and already place the process in
//! a cgroup they own, and may not let it create a child cgroup. So unlike `Pty`, this never joins
//! or creates one: killing the supervisor's cgroup kills both the tracer and the tracee. stdin,
//! stdout and stderr are inherited, the command's exit status becomes this process's exit status,
//! and a rule violation prints the rule's message to stderr and exits with 254.

#[cfg(target_os = "linux")]
#[allow(dead_code)]
#[path = "../sandbox.rs"]
mod sandbox;

#[cfg(target_os = "linux")]
fn main() {
  use std::os::unix::process::CommandExt;

  let args: Vec<String> = std::env::args().skip(1).collect();
  let (options, apparmor_profile, command) = match parse_args(&args) {
    Ok(parsed) => parsed,
    Err(err) => {
      eprintln!("ruspty-sandbox: {err:#}");
      eprintln!(
        "usage: ruspty-sandbox --rules <json> [--selective-tracing] [--apparmor-profile <name>] -- <command> [args...]"
      );
      unsafe { libc::_exit(2) };
    }
  };

  // In the tracer, this never returns: it exits with the tracee's status.
  if let Err(err) = sandbox::prepare_sandbox(Some(options), apparmor_profile.as_deref()) {
    eprintln!("ruspty-sandbox: {err:#}");
    unsafe { libc::_exit(1) };
  }

  let err = std::process::Command::new(&command[0])
    .args(&command[1..])
    .exec();
  eprintln!("ruspty-sandbox: {}: {err}", command[0]);
  unsafe {
    libc::_exit(if err.kind() == std::io::ErrorKind::NotFound {
      127
    } else {
      126
    })
  };
}

#[cfg(not(target_os = "linux"))]
fn main() {
  eprintln!("ruspty-sandbox is only supported on Linux");
  std::process::exit(1);
}

#[cfg(target_os = "linux")]
fn parse_args(args: &[String]) -> anyhow::Result<(sandbox::Options, Option<String>, Vec<String>)> {
  use anyhow::{bail, Context};

  let mut selective_tracing = false;
  let mut rules = None;
  let mut apparmor_profile = None;
  let mut iter = args.iter();
  while let Some(arg) = iter.next() {
    match arg.as_str() {
      "--selective-tracing" => selective_tracing = true,
      "--rules" => {
        let json = iter.next().context("--rules needs a value")?;
        rules = Some(parse_rules(json).context("invalid --rules")?);
      }
      "--apparmor-profile" => {
        apparmor_profile = Some(
          iter
            .next()
            .context("--apparmor-profile needs a value")?
            .clone(),
        );
      }
      "--" => {
        let command: Vec<String> = iter.cloned().collect();
        if command.is_empty() {
          bail!("missing command after --");
        }
        let rules = rules.context("--rules is required")?;
        return Ok((
          sandbox::Options {
            rules,
            selective_tracing,
          },
          apparmor_profile,
          command,
        ));
      }
      other => bail!("unexpected argument {other:?}"),
    }
  }
  bail!("missing -- before the command")
}

#[cfg(target_os = "linux")]
fn parse_rules(json: &str) -> anyhow::Result<Vec<sandbox::Rule>> {
  use anyhow::{bail, Context};
  use serde_json::Value;

  fn strings(value: &Value, field: &str) -> anyhow::Result<Vec<String>> {
    value
      .as_array()
      .with_context(|| format!("{field} must be an array"))?
      .iter()
      .map(|item| {
        item
          .as_str()
          .map(str::to_owned)
          .with_context(|| format!("{field} must contain only strings"))
      })
      .collect()
  }

  let value: Value = serde_json::from_str(json)?;
  let mut rules = Vec::new();
  for rule in value.as_array().context("rules must be an array")? {
    let operation = match rule.get("operation").and_then(Value::as_str) {
      Some("Modify") => sandbox::Operation::Modify,
      Some("Delete") => sandbox::Operation::Delete,
      other => bail!("operation must be \"Modify\" or \"Delete\", got {other:?}"),
    };
    let prefixes = strings(
      rule.get("prefixes").context("missing prefixes")?,
      "prefixes",
    )?;
    let exclude_prefixes = match rule.get("excludePrefixes") {
      None | Some(Value::Null) => None,
      Some(value) => Some(strings(value, "excludePrefixes")?),
    };
    let message = rule
      .get("message")
      .and_then(Value::as_str)
      .context("missing message")?
      .to_owned();
    rules.push(sandbox::Rule {
      operation,
      prefixes,
      exclude_prefixes,
      message,
    });
  }
  Ok(rules)
}
