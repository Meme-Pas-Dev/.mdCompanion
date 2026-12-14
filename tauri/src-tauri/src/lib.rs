//! .md Companion : lecteur et éditeur de documents Markdown (Tauri 2).
//!
//! Le backend lit, rend et enregistre les fichiers, surveille leurs modifications, conserve les réglages
//! et sert les ressources locales (images…) des documents via le protocole `mdfile`.

mod render;
mod textfile;

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::http::{header::CONTENT_TYPE, Response, StatusCode};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_window_state::StateFlags;

/// Document prêt à afficher, avec sa source (pour le mode édition).
#[derive(Serialize)]
struct Document {
    path: String,
    name: String,
    markdown: String,
    html: String,
    headings: Vec<render::Heading>,
    words: usize,
    /// Forme du fichier (encodage, BOM, fins de ligne), reprise à l'enregistrement.
    format: textfile::Format,
    /// Nom de l'encodage pour la barre d'état.
    encoding: &'static str,
    /// Des octets illisibles ont été remplacés : prévenir avant d'enregistrer.
    lossy: bool,
}

/// Rendu d'un texte en cours d'édition.
#[derive(Serialize)]
struct Preview {
    html: String,
    headings: Vec<render::Heading>,
    words: usize,
}

/// Une surveillance par fichier ouvert : le front reçoit `file-changed` à chaque modification.
#[derive(Default)]
struct Watchers(Mutex<HashMap<String, RecommendedWatcher>>);

/// Fichiers passés en ligne de commande au premier lancement.
struct InitialFiles(Mutex<Vec<String>>);

#[tauri::command]
fn open_document(path: String, base_href: String) -> Result<Document, String> {
    let name = file_name(&path);
    let bytes = fs::read(&path).map_err(|e| format!("Impossible d’ouvrir « {name} ».\n{}", textfile::explain(&e)))?;
    let decoded = textfile::decode(&bytes);
    let markdown = decoded.text;
    let rendered = render::render(&markdown, &name, &base_href, true);
    Ok(Document {
        words: render::word_count(&markdown),
        html: rendered.html,
        headings: rendered.headings,
        encoding: decoded.format.label(),
        format: decoded.format,
        lossy: decoded.lossy,
        markdown,
        name,
        path,
    })
}

/// Rend un texte Markdown qui n'est pas (encore) enregistré : aperçu et contrôle de l'éditeur visuel.
#[tauri::command]
fn render_markdown(markdown: String, title: String, base_href: String) -> Preview {
    let rendered = render::render(&markdown, &title, &base_href, true);
    Preview { words: render::word_count(&markdown), html: rendered.html, headings: rendered.headings }
}

/// Résultat d'un enregistrement : la forme écrite et son nom pour la barre d'état.
#[derive(Serialize)]
struct Saved {
    format: textfile::Format,
    encoding: &'static str,
}

/// Erreur d'enregistrement : `code` permet à l'interface de proposer la bonne issue.
#[derive(Serialize)]
struct SaveError {
    /// « unmappable » (caractère impossible dans l'encodage du fichier) ou « io ».
    code: &'static str,
    message: String,
}

/// Enregistre le document dans la forme de son fichier d'origine (UTF-8 sans BOM, LF pour un nouveau).
#[tauri::command]
fn save_document(path: String, markdown: String, format: Option<textfile::Format>) -> Result<Saved, SaveError> {
    let format = format.unwrap_or_default();
    let name = file_name(&path);
    let bytes = textfile::encode(&markdown, &format).map_err(|_| SaveError {
        code: "unmappable",
        message: format!(
            "« {name} » est enregistré en {}, qui ne connaît pas certains caractères du texte (emoji, symboles…).",
            format.label()
        ),
    })?;
    textfile::write_atomic(Path::new(&path), &bytes).map_err(|e| SaveError {
        code: "io",
        message: format!("Impossible d’enregistrer « {name} ».\n{}", textfile::explain(&e)),
    })?;
    Ok(Saved { encoding: format.label(), format })
}

#[tauri::command]
fn export_html(markdown: String, title: String, destination: String) -> Result<(), String> {
    // Sans <base> : les liens relatifs restent valides si la page est enregistrée à côté du document.
    let page = render::render(&markdown, &title, "", false).html;
    textfile::write_atomic(Path::new(&destination), page.as_bytes())
        .map_err(|e| format!("Impossible d’exporter « {} ».\n{}", file_name(&destination), textfile::explain(&e)))
}

// ---------------------------------------------------------------- Brouillons de récupération
//
// Pendant l'édition, le texte non enregistré est copié dans le dossier de données de l'application
// (jamais à côté du fichier de l'utilisateur). Après un plantage ou une coupure, l'interface propose
// de le récupérer au lancement suivant.

fn drafts_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_local_data_dir().ok().map(|dir| dir.join("drafts"))
}

/// Identifiant fourni par l'interface : lettres, chiffres et tirets seulement.
fn draft_file(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("Identifiant de brouillon invalide".into());
    }
    drafts_dir(app).map(|dir| dir.join(format!("{id}.json"))).ok_or("Dossier de données introuvable".into())
}

#[tauri::command]
fn save_draft(app: AppHandle, id: String, draft: serde_json::Value) -> Result<(), String> {
    let file = draft_file(&app, &id)?;
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    textfile::write_atomic(&file, draft.to_string().as_bytes()).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_draft(app: AppHandle, id: String) {
    if let Ok(file) = draft_file(&app, &id) {
        let _ = fs::remove_file(file);
    }
}

#[tauri::command]
fn list_drafts(app: AppHandle) -> Vec<serde_json::Value> {
    let Some(dir) = drafts_dir(&app) else { return Vec::new() };
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| fs::read_to_string(e.path()).ok())
        .filter_map(|text| serde_json::from_str(&text).ok())
        .collect()
}

#[tauri::command]
fn is_markdown(path: String) -> bool {
    render::is_markdown(&path)
}

/// Pour chaque chemin, indique si le fichier existe encore (liste des récents).
#[tauri::command]
fn paths_exist(paths: Vec<String>) -> Vec<bool> {
    paths.iter().map(|p| std::path::Path::new(p).is_file()).collect()
}

#[tauri::command]
fn watch_file(app: AppHandle, watchers: State<Watchers>, path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    let dir = target.parent().ok_or("Chemin invalide")?.to_path_buf();
    let key = normalize(&target);
    let emitted = path.clone();
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let Ok(event) = result else { return };
        let relevant = matches!(event.kind, EventKind::Modify(_) | EventKind::Create(_));
        if relevant && event.paths.iter().any(|p| normalize(p) == key) {
            let _ = app.emit("file-changed", emitted.clone());
        }
    })
    .map_err(|e| e.to_string())?;
    watcher.watch(&dir, RecursiveMode::NonRecursive).map_err(|e| e.to_string())?;
    watchers.0.lock().unwrap().insert(normalize(&target), watcher);
    Ok(())
}

#[tauri::command]
fn unwatch_file(watchers: State<Watchers>, path: String) {
    watchers.0.lock().unwrap().remove(&normalize(Path::new(&path)));
}

#[tauri::command]
fn load_settings(app: AppHandle) -> serde_json::Value {
    settings_path(&app)
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(serde_json::Value::Null)
}

#[tauri::command]
fn save_settings(app: AppHandle, settings: serde_json::Value) -> Result<(), String> {
    let path = settings_path(&app).ok_or("Dossier de données introuvable")?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    textfile::write_atomic(&path, text.as_bytes()).map_err(|e| e.to_string())
}

#[tauri::command]
fn take_initial_files(files: State<InitialFiles>) -> Vec<String> {
    std::mem::take(&mut *files.0.lock().unwrap())
}

/// « Ouvrir avec… » : boîte de dialogue de Windows pour choisir une application.
#[tauri::command]
fn open_with(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // OpenAs_RunDLL lit le chemin brut, sans guillemets.
        std::process::Command::new("rundll32.exe")
            .raw_arg(format!("shell32.dll,OpenAs_RunDLL {path}"))
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err("Non disponible sur ce système".into())
    }
}

/// Liseré de la fenêtre aux couleurs du logo (bordure native de Windows 11).
#[tauri::command]
fn set_frame_color(window: tauri::WebviewWindow, dark: bool, color: Option<String>) {
    #[cfg(windows)]
    {
        #[link(name = "dwmapi")]
        extern "system" {
            fn DwmSetWindowAttribute(hwnd: isize, attribute: u32, value: *const core::ffi::c_void, size: u32) -> i32;
        }
        const DWMWA_BORDER_COLOR: u32 = 34;
        // Couleur d'accent choisie (« #rrggbb »), sinon Bleu encre.
        let hex = color.as_deref().and_then(|c| c.strip_prefix('#')).filter(|c| c.len() == 6)
            .and_then(|c| u32::from_str_radix(c, 16).ok());
        let (r, g, b): (u32, u32, u32) = match hex {
            Some(v) => (v >> 16, (v >> 8) & 0xFF, v & 0xFF),
            None if dark => (0xA8, 0xBA, 0xDB),
            None => (0x2B, 0x3F, 0x63),
        };
        let color: u32 = r | (g << 8) | (b << 16);
        if let Ok(hwnd) = window.hwnd() {
            unsafe {
                DwmSetWindowAttribute(hwnd.0 as isize, DWMWA_BORDER_COLOR, &color as *const u32 as *const _, 4);
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (window, dark, color);
}

/// Affiche la fenêtre une fois l'interface dessinée, directement à sa taille et sa position mémorisées.
#[tauri::command]
fn show_window(window: tauri::WebviewWindow) {
    let _ = window.show();
    let _ = window.set_focus();
}

fn settings_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_local_data_dir().ok().map(|dir| dir.join("settings.json"))
}

fn file_name(path: &str) -> String {
    Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Clé de comparaison de chemins (insensible à la casse et aux séparateurs sous Windows).
fn normalize(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows) { text.to_lowercase() } else { text }
}

/// Arguments de ligne de commande → chemins absolus de fichiers existants.
fn files_from_args(args: impl IntoIterator<Item = String>, cwd: &Path) -> Vec<String> {
    args.into_iter()
        .filter(|a| !a.starts_with('-'))
        .map(|a| cwd.join(a))
        .filter(|p| p.is_file())
        .filter_map(|p| std::path::absolute(p).ok())
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
}

/// Ressources locales des documents : mdfile://localhost/<chemin> (http://mdfile.localhost/<chemin> sous Windows).
fn serve_local_file(request: &tauri::http::Request<Vec<u8>>) -> Response<Vec<u8>> {
    let raw = request.uri().path();
    let decoded = percent_encoding::percent_decode_str(raw).decode_utf8_lossy().into_owned();
    // Sous Windows le chemin arrive sous la forme « /C:/dossier/image.png ».
    let path = if cfg!(windows) { decoded.trim_start_matches('/').to_string() } else { decoded };
    match fs::read(&path) {
        Ok(bytes) => Response::builder()
            .header(CONTENT_TYPE, mime_type(&path))
            .header("Access-Control-Allow-Origin", "*")
            .body(bytes)
            .unwrap(),
        Err(_) => Response::builder().status(StatusCode::NOT_FOUND).body(Vec::new()).unwrap(),
    }
}

fn mime_type(path: &str) -> &'static str {
    let ext = Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "css" => "text/css",
        "txt" => "text/plain; charset=utf-8",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        _ => "application/octet-stream",
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let cwd = std::env::current_dir().unwrap_or_default();
    let initial = files_from_args(std::env::args().skip(1), &cwd);

    tauri::Builder::default()
        // Une seule fenêtre : une seconde instance transmet ses fichiers à la première.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let files = files_from_args(argv.into_iter().skip(1), Path::new(&cwd));
            let _ = app.emit("open-files", files);
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        // Taille, position, état agrandi et plein écran : enregistrés à la fermeture, rétablis au lancement.
        // La fenêtre est créée cachée (voir tauri.*.conf.json) : l'état est rétabli sans être vu,
        // puis l'interface l'affiche une fois prête (show_window). Le module ne doit donc pas la montrer.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::all() & !StateFlags::VISIBLE)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Watchers::default())
        .manage(InitialFiles(Mutex::new(initial)))
        .register_uri_scheme_protocol("mdfile", |_ctx, request| serve_local_file(&request))
        .invoke_handler(tauri::generate_handler![
            open_document,
            render_markdown,
            save_document,
            export_html,
            is_markdown,
            paths_exist,
            watch_file,
            unwatch_file,
            load_settings,
            save_settings,
            take_initial_files,
            open_with,
            set_frame_color,
            show_window,
            save_draft,
            delete_draft,
            list_drafts,
        ])
        .setup(|app| {
            // Filet de sécurité : si l'interface ne se signale pas (erreur de chargement),
            // la fenêtre est affichée quand même.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(4));
                if let Some(window) = handle.get_webview_window("main") {
                    if !window.is_visible().unwrap_or(true) {
                        let _ = window.show();
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("erreur au démarrage de .md Companion")
        .run(|app, event| {
            // macOS : fichiers ouverts depuis le Finder pendant que l'appli tourne.
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let tauri::RunEvent::Opened { urls } = event {
                let files: Vec<String> = urls
                    .into_iter()
                    .filter_map(|u| u.to_file_path().ok())
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                let _ = app.emit("open-files", files);
            }
            #[cfg(not(any(target_os = "macos", target_os = "ios")))]
            let _ = (app, event);
        });
}
