// MVP, delete with PM-41067
#[napi]
pub mod autotype_mvp {
    use napi::bindgen_prelude::{AsyncTask, Env, Result, Task};

    #[napi]
    pub fn get_foreground_window_title() -> Result<String> {
        Ok(autotype::mvp::get_foreground_window_title()?)
    }

    #[napi]
    pub fn type_input(input: Vec<u16>, keyboard_shortcut: Vec<String>) -> Result<()> {
        Ok(autotype::mvp::type_input(&input, &keyboard_shortcut)?)
    }

    #[napi]
    pub fn cancel_pending_input() {
        #[cfg(target_os = "macos")]
        autotype::mvp::cancel_pending_input();
    }

    // macOS input blocks for up to the 1.5s modifier-release wait plus ~7ms per character,
    // so it runs on the libuv threadpool and resolves a Promise instead of freezing the JS
    // thread. A compute error rejects that Promise with the anyhow context preserved by the
    // `From<anyhow::Error>` conversion used above.
    pub struct TypeInputTask {
        #[cfg(target_os = "macos")]
        input: Vec<u16>,
        #[cfg(target_os = "macos")]
        keyboard_shortcut: Vec<String>,
        #[cfg(target_os = "macos")]
        target: Option<anyhow::Result<autotype::mvp::PreparedTarget>>,
    }

    impl Task for TypeInputTask {
        type Output = ();
        type JsValue = ();

        fn compute(&mut self) -> Result<()> {
            #[cfg(target_os = "macos")]
            {
                let target = self.target.take().ok_or_else(|| {
                    napi::Error::from_reason("Autotype task was already executed")
                })??;
                Ok(autotype::mvp::type_input_prepared(
                    &self.input,
                    &self.keyboard_shortcut,
                    target,
                )?)
            }
            #[cfg(not(target_os = "macos"))]
            Err(napi::Error::from_reason(
                "Asynchronous autotype is only available on macOS",
            ))
        }

        fn resolve(&mut self, _env: Env, _output: ()) -> Result<()> {
            Ok(())
        }
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub fn type_input_async(
        input: Vec<u16>,
        keyboard_shortcut: Vec<String>,
    ) -> AsyncTask<TypeInputTask> {
        #[cfg(target_os = "macos")]
        let task = TypeInputTask {
            input,
            keyboard_shortcut,
            target: Some(autotype::mvp::prepare_type_input()),
        };
        #[cfg(not(target_os = "macos"))]
        let task = {
            let _ = (input, keyboard_shortcut);
            TypeInputTask {}
        };
        AsyncTask::new(task)
    }
}
