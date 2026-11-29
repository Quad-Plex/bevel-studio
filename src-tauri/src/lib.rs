use tauri::ipc::{InvokeBody, Request};
use tauri_plugin_dialog::DialogExt;

/// Ask where an exported STL should go, then write it there.
///
/// The web build saves through an `<a download>`, which the desktop web views do
/// not reliably turn into a file (WebKitGTK has no download handler wired up here
/// and WebView2 decides for itself), so the desktop build asks the system for a
/// path instead. The bytes arrive as the raw request body, so a large part is not
/// pushed through JSON; the suggested name travels percent-encoded in
/// `x-file-name`.
///
/// Returns the path written, or `None` when the dialog was cancelled.
#[tauri::command]
async fn save_stl(app: tauri::AppHandle, request: Request<'_>) -> Result<Option<String>, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("the STL must be sent as a raw body".into());
    };
    let suggested = request
        .headers()
        .get("x-file-name")
        .and_then(|value| value.to_str().ok())
        .map(percent_decode)
        .unwrap_or_default();

    let chosen = app
        .dialog()
        .file()
        .add_filter("STL mesh", &["stl"])
        .set_file_name(file_name(&suggested))
        .blocking_save_file();
    let Some(chosen) = chosen else {
        return Ok(None);
    };

    let mut path = chosen.into_path().map_err(|error| error.to_string())?;
    if path.extension().is_none() {
        path.set_extension("stl");
    }
    std::fs::write(&path, bytes)
        .map_err(|error| format!("could not write {}: {error}", path.display()))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// A file name that is safe to hand to a dialog: no directories, never empty.
fn file_name(suggested: &str) -> String {
    let cleaned: String = suggested
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | '\0') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned.trim().trim_start_matches('.');
    if cleaned.is_empty() {
        "model-beveled.stl".into()
    } else {
        cleaned.into()
    }
}

/// The inverse of JavaScript's `encodeURIComponent`; anything malformed is kept as it is.
fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let escape = text
                .get(i + 1..i + 3)
                .filter(|hex| hex.bytes().all(|b| b.is_ascii_hexdigit()))
                .and_then(|hex| u8::from_str_radix(hex, 16).ok());
            if let Some(value) = escape {
                out.push(value);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![save_stl])
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}

#[cfg(test)]
mod tests {
    use super::{file_name, percent_decode};

    #[test]
    fn decodes_what_encode_uri_component_wrote() {
        assert_eq!(
            percent_decode("hook-base-beveled.stl"),
            "hook-base-beveled.stl"
        );
        assert_eq!(
            percent_decode("my%20part%20%28v2%29.stl"),
            "my part (v2).stl"
        );
        assert_eq!(
            percent_decode("%C3%BCber%E2%80%93teil.stl"),
            "über–teil.stl"
        );
    }

    #[test]
    fn keeps_what_is_not_an_escape() {
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("50%.stl"), "50%.stl");
        assert_eq!(percent_decode("%zz"), "%zz");
        assert_eq!(percent_decode("%4"), "%4");
        assert_eq!(percent_decode("%+f"), "%+f");
        assert_eq!(percent_decode("%é1"), "%é1");
        assert_eq!(percent_decode(""), "");
    }

    #[test]
    fn never_suggests_a_directory_or_an_empty_name() {
        assert_eq!(file_name("part-beveled.stl"), "part-beveled.stl");
        assert_eq!(file_name("../../etc/passwd"), "_.._etc_passwd");
        assert!(!file_name("a/b\\c.stl").contains(['/', '\\']));
        assert_eq!(file_name(""), "model-beveled.stl");
        assert_eq!(file_name("   "), "model-beveled.stl");
        assert_eq!(file_name("..."), "model-beveled.stl");
    }
}
