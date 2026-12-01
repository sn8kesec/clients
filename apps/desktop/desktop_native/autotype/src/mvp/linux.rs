// MVP, delete with PM-41067

pub fn get_foreground_window_title() -> anyhow::Result<String> {
    todo!("Bitwarden does not yet support Linux autotype");
}

pub fn type_input(_input: &[u16], _keyboard_shortcut: &[String]) -> anyhow::Result<()> {
    todo!("Bitwarden does not yet support Linux autotype");
}

pub struct PreparedTarget;

pub fn prepare_type_input() -> anyhow::Result<PreparedTarget> {
    anyhow::bail!("Bitwarden does not yet support Linux autotype")
}

pub fn type_input_prepared(
    _input: &[u16],
    _keyboard_shortcut: &[String],
    _target: PreparedTarget,
) -> anyhow::Result<()> {
    anyhow::bail!("Bitwarden does not yet support Linux autotype")
}
