// MVP, delete with PM-41067
#[napi]
pub mod autotype_mvp {
    use napi::bindgen_prelude::{AsyncTask, Env, Result, Task};

    #[napi]
    pub fn get_foreground_window_title() -> Result<String> {
        Ok(autotype::mvp::get_foreground_window_title()?)
    }

    #[napi]
    pub fn cancel_pending_input() {
        autotype::mvp::cancel_pending_input();
    }

    // `type_input` blocks for up to the 1.5s modifier-release wait plus ~7ms per character,
    // so it runs on the libuv threadpool and resolves a Promise instead of freezing the JS
    // thread. A compute error rejects that Promise with the anyhow context preserved by the
    // `From<anyhow::Error>` conversion used above.
    pub struct TypeInputTask {
        input: Vec<u16>,
        keyboard_shortcut: Vec<String>,
        target: Option<anyhow::Result<autotype::mvp::PreparedTarget>>,
    }

    impl Task for TypeInputTask {
        type Output = ();
        type JsValue = ();

        fn compute(&mut self) -> Result<()> {
            let target = self
                .target
                .take()
                .ok_or_else(|| napi::Error::from_reason("Autotype task was already executed"))??;
            Ok(autotype::mvp::type_input_prepared(
                &self.input,
                &self.keyboard_shortcut,
                target,
            )?)
        }

        fn resolve(&mut self, _env: Env, _output: ()) -> Result<()> {
            Ok(())
        }
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub fn type_input(input: Vec<u16>, keyboard_shortcut: Vec<String>) -> AsyncTask<TypeInputTask> {
        AsyncTask::new(TypeInputTask {
            input,
            keyboard_shortcut,
            target: Some(autotype::mvp::prepare_type_input()),
        })
    }
}
