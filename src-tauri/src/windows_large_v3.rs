use std::{io::{BufRead, BufReader, Write}, os::windows::process::CommandExt, path::PathBuf, process::{Child, Command, Stdio}, sync::Mutex, thread};
use child_tree_windows::{Job, SPAWN_FLAGS};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Default)]
pub struct LargeV3State {
    selected: Mutex<Option<PathBuf>>,
    running: Mutex<Option<Running>>,
}
struct Running {
    job: Job,
    child: Child,
}

#[tauri::command]
pub fn large_v3_select_file(state: State<'_, LargeV3State>) -> Result<Option<String>, String> {
    let path = rfd::FileDialog::new().pick_file();
    let Some(path) = path else { return Ok(None); };
    let name = path.file_name().and_then(|n| n.to_str()).ok_or("Invalid file name")?.to_owned();
    *state.selected.lock().map_err(|_| "Selection unavailable")? = Some(path);
    Ok(Some(name))
}

#[tauri::command]
pub fn large_v3_start(app: AppHandle, state: State<'_, LargeV3State>, action: String,
                      language: Option<String>, translate: Option<bool>, trim: Option<Value>) -> Result<(), String> {
    if action != "download" && action != "transcribe" { return Err("Unsupported operation".into()); }
    let source = if action == "transcribe" {
        Some(state.selected.lock().map_err(|_| "Selection unavailable")?.clone().ok_or("Choose a file first")?)
    } else { None };
    let model_dir = app.path().app_data_dir().map_err(|_| "App data directory unavailable")?.join("faster-whisper-large-v3");
    let worker = app.path().resource_dir().map_err(|_| "App resources unavailable")?
        .join("large-v3").join("large-v3-worker.exe");
    if !worker.is_file() { return Err("The bundled Large V3 worker is missing".into()); }
    let mut slot = state.running.lock().map_err(|_| "Worker state unavailable")?;
    if slot.is_some() { return Err("Another Large V3 operation is already running".into()); }
    let job = Job::new_kill_on_close().map_err(|_| "Could not create worker job")?;
    let mut command = Command::new(worker);
    command.creation_flags(SPAWN_FLAGS | 0x08000000) // CREATE_NO_WINDOW
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).env_clear();
    for key in ["SystemRoot", "WINDIR", "PATH", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"] {
        if let Some(value) = std::env::var_os(key) { command.env(key, value); }
    }
    command.env("HF_HUB_OFFLINE", "1").env("TRANSFORMERS_OFFLINE", "1").env("HF_HUB_DISABLE_TELEMETRY", "1");
    let mut child = command.spawn().map_err(|_| "Could not start the bundled Large V3 worker")?;
    if job.adopt(&child).is_err() {
        let _ = child.kill(); let _ = child.wait();
        return Err("Could not secure the Large V3 worker process".into());
    }
    let request = json!({"action": action, "modelDir": model_dir, "source": source,
                         "language": language, "translate": translate.unwrap_or(false), "trim": trim});
    let mut input = child.stdin.take().ok_or("Worker input unavailable")?;
    if serde_json::to_writer(&mut input, &request).is_err() || input.write_all(b"\n").is_err() {
        let _ = job.terminate(1); let _ = child.wait();
        return Err("Could not start Large V3 operation".into());
    }
    drop(input);
    let stdout = child.stdout.take().ok_or("Worker output unavailable")?;
    *slot = Some(Running {job, child});
    drop(slot);
    thread::spawn(move || {
        let mut saw_done = false;
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break; };
            if let Ok(value) = serde_json::from_str::<Value>(&line) {
                if value.get("type").and_then(Value::as_str) == Some("done") { saw_done = true; }
                let _ = app.emit("large-v3-event", value);
            }
        }
        let state = app.state::<LargeV3State>();
        let status = state.running.lock().ok().and_then(|mut slot| slot.take()).and_then(|mut run| run.child.wait().ok());
        let _ = app.emit("large-v3-event", json!({"type":"exit", "success": status.map(|s| s.success()).unwrap_or(false) && saw_done}));
    });
    Ok(())
}

#[tauri::command]
pub fn large_v3_stop(state: State<'_, LargeV3State>) -> Result<(), String> {
    if let Some(run) = state.running.lock().map_err(|_| "Worker state unavailable")?.as_ref() {
        run.job.terminate(1).map_err(|_| "Could not stop the Large V3 worker")?;
    }
    Ok(())
}
