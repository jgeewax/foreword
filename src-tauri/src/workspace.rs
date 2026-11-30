//! Workspace file service: path containment, listing, UTF-8 read, atomic
//! conflict-checked writes, and a filesystem watcher.
use std::{
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
};

use notify::{EventKind, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{Manager, ipc::Channel};

use crate::{
    Win,
    error::{CmdError, CmdResult},
};

const MAX_TEXT_BYTES: u64 = 16 * 1024 * 1024;

pub fn hash_bytes(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Resolve a workspace-relative path. Rejects absolute paths, `..`, and paths
/// whose nearest existing ancestor resolves (through symlinks) outside `root`.
/// `root` must already be canonical.
pub fn resolve(root: &Path, rel: &str) -> CmdResult<PathBuf> {
    let rel_path = Path::new(rel);
    if rel.is_empty() || rel_path.is_absolute() {
        return Err(CmdError::Invalid(format!(
            "not a workspace-relative path: {rel:?}"
        )));
    }
    let mut out = root.to_path_buf();
    for c in rel_path.components() {
        match c {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            _ => {
                return Err(CmdError::Invalid(format!(
                    "path escapes the workspace: {rel:?}"
                )));
            }
        }
    }
    let mut probe = out.as_path();
    loop {
        if fs::symlink_metadata(probe).is_ok() {
            let canonical = probe.canonicalize()?;
            if !canonical.starts_with(root) {
                return Err(CmdError::Invalid(format!(
                    "path resolves outside the workspace: {rel:?}"
                )));
            }
            break;
        }
        match probe.parent() {
            Some(parent) => probe = parent,
            None => break,
        }
    }
    Ok(out)
}

fn to_rel(root: &Path, path: &Path) -> Option<String> {
    path.strip_prefix(root)
        .ok()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
}

fn is_internal(rel: &str) -> bool {
    rel == ".git"
        || rel.starts_with(".git/")
        || rel.starts_with("node_modules/")
        || rel.starts_with(".foreword/tmp/")
        || rel.ends_with(".DS_Store")
        || rel.ends_with(".foreword.tmp")
        || rel.rsplit('/').next() == Some(CHAPTER_PREVIEW)
}

/// The preview's main file, beside the book's (CHAPTER_PREVIEW_NAME in
/// src/app/chapter-preview.ts): the book after a guard against references that
/// go nowhere, or one chapter alone.
pub const CHAPTER_PREVIEW: &str = ".foreword-chapter.typ";
const CHAPTER_PREVIEW_STUB: &str = "// Foreword's preview. Foreword gives Tinymist this file's text (the book, or\n// one chapter of it); this file only has to be here. Safe to delete.\n";

/// Make the chapter preview's file at `rel` (a stub, if it isn't there), and
/// keep it out of git: in the info/exclude of the repository the book is in,
/// which is the author's own and never committed.
fn ensure_chapter_preview(root: &Path, rel: &str) -> CmdResult<()> {
    let file = resolve(root, rel)?;
    if file.file_name().and_then(|n| n.to_str()) != Some(CHAPTER_PREVIEW) {
        return Err(CmdError::Invalid(format!(
            "not the chapter preview's file: {rel:?}"
        )));
    }
    if !file.exists() {
        fs::write(&file, CHAPTER_PREVIEW_STUB)?;
    }
    let Some(git) = root
        .ancestors()
        .map(|d| d.join(".git"))
        .find(|g| g.is_dir())
    else {
        return Ok(());
    };
    let exclude = git.join("info").join("exclude");
    let text = fs::read_to_string(&exclude).unwrap_or_default();
    if !text.lines().any(|l| l.trim() == CHAPTER_PREVIEW) {
        fs::create_dir_all(git.join("info"))?;
        let sep = if text.is_empty() || text.ends_with('\n') {
            ""
        } else {
            "\n"
        };
        fs::write(
            &exclude,
            format!("{text}{sep}# Foreword's chapter preview\n{CHAPTER_PREVIEW}\n"),
        )?;
    }
    Ok(())
}

/// The chapter preview's file (see `ensure_chapter_preview`), before Tinymist
/// is given it as the preview's main file.
#[tauri::command]
pub async fn preview_chapter_file(state: Win, path: String) -> CmdResult<()> {
    ensure_chapter_preview(&state.root()?, &path)
}

/// Files under `root`, honouring .gitignore, sorted by path.
pub fn list_files(root: &Path) -> Vec<String> {
    let walker = ignore::WalkBuilder::new(root)
        .hidden(false)
        .git_global(false)
        .require_git(false)
        .filter_entry(|e| !matches!(e.file_name().to_str(), Some(".git" | "node_modules")))
        .build();
    let mut files: Vec<String> = walker
        .flatten()
        .filter(|e| e.file_type().is_some_and(|t| t.is_file()))
        .filter_map(|e| to_rel(root, e.path()))
        .filter(|r| !is_internal(r))
        .collect();
    files.sort();
    files
}

#[derive(Serialize)]
pub struct FileContent {
    pub text: String,
    pub hash: String,
}

pub fn read_text(path: &Path) -> CmdResult<FileContent> {
    let meta = fs::metadata(path)?;
    if meta.len() > MAX_TEXT_BYTES {
        return Err(CmdError::Invalid(format!(
            "file is larger than {} MB",
            MAX_TEXT_BYTES / 1024 / 1024
        )));
    }
    let bytes = fs::read(path)?;
    let hash = hash_bytes(&bytes);
    let text = String::from_utf8(bytes).map_err(|_| {
        CmdError::Invalid("not UTF-8 text; binary files can't be opened in the editor".into())
    })?;
    Ok(FileContent { text, hash })
}

/// Atomically replace `path` with `text`, but only if the file on disk still
/// has `expected_hash` (`None` = the file must not exist yet). Returns the new hash.
pub fn write_text(path: &Path, text: &str, expected_hash: Option<&str>) -> CmdResult<String> {
    check_unchanged(path, expected_hash)?;
    let dir = path
        .parent()
        .ok_or_else(|| CmdError::Invalid("no parent directory".into()))?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = dir.join(format!(
        ".{name}.{}.foreword.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let result = (|| -> CmdResult<()> {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        if let Ok(meta) = fs::metadata(path) {
            fs::set_permissions(&tmp, meta.permissions())?;
        }
        // Checked again just before the swap: another program's write while the
        // copy was written (an assistant at work) isn't replaced unseen.
        check_unchanged(path, expected_hash)?;
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(hash_bytes(text.as_bytes()))
}

/// The file on disk still has `expected_hash` (`None`: it must not exist yet).
fn check_unchanged(path: &Path, expected_hash: Option<&str>) -> CmdResult<()> {
    let current = match fs::read(path) {
        Ok(bytes) => Some(hash_bytes(&bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    match (expected_hash, current.as_deref()) {
        (Some(exp), Some(cur)) if exp != cur => Err(CmdError::Conflict(
            "the file changed on disk since it was opened".into(),
        )),
        (Some(_), None) => Err(CmdError::Conflict("the file was deleted on disk".into())),
        (None, Some(_)) => Err(CmdError::Conflict(
            "a file with this name already exists".into(),
        )),
        _ => Ok(()),
    }
}

// ---- commands -------------------------------------------------------------

#[derive(Deserialize, Default)]
struct StudioSettings {
    #[serde(rename = "entryPoint")]
    entry_point: Option<String>,
    /// The Typst root ("src" for a book kept in src/), relative to the folder.
    root: Option<String>,
}

#[derive(Serialize)]
pub struct WorkspaceInfo {
    root: String,
    name: String,
    entry: Option<String>,
    files: Vec<String>,
}

/// What a book's settings file and folder were called before the app was
/// renamed (legacy): `.typst-studio.json` and `.typst-studio/`.
const LEGACY: &str = ".typst-studio";

/// A book from before the rename: its settings file and folder take the new
/// names, unless it has them already.
fn migrate_legacy(root: &Path) {
    for (old, new) in [
        (format!("{LEGACY}.json"), ".foreword.json"),
        (LEGACY.to_string(), ".foreword"),
    ] {
        let (old, new) = (root.join(old), root.join(new));
        if old.exists() && !new.exists() {
            let _ = fs::rename(&old, &new);
        }
    }
}

/// The main file: the configured one; else `main.typ` in the configured root;
/// else the shallowest `main.typ` (a book kept in src/ of a larger folder);
/// else the shallowest .typ file.
fn find_entry(root: &Path, files: &[String]) -> Option<String> {
    let settings = fs::read_to_string(root.join(".foreword.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<StudioSettings>(&s).ok())
        .unwrap_or_default();
    let typst_root = settings
        .root
        .map(|r| {
            r.trim()
                .trim_start_matches("./")
                .trim_end_matches('/')
                .to_string()
        })
        .filter(|r| !r.is_empty() && r != ".");
    let depth = |f: &&String| f.matches('/').count();
    settings
        .entry_point
        .filter(|e| files.contains(e))
        .or_else(|| {
            typst_root
                .map(|r| format!("{r}/main.typ"))
                .filter(|m| files.contains(m))
        })
        .or_else(|| {
            files
                .iter()
                .filter(|f| *f == "main.typ" || f.ends_with("/main.typ"))
                .min_by_key(depth)
                .cloned()
        })
        .or_else(|| {
            files
                .iter()
                .filter(|f| f.ends_with(".typ"))
                .min_by_key(depth)
                .cloned()
        })
}

/// Whether another window has this book open; if so, that window comes to the front.
fn open_elsewhere(app: &tauri::AppHandle, state: &Win, root: &Path) -> bool {
    for (label, other) in app.state::<crate::AppState>().all() {
        if label != state.label() && other.root.lock().unwrap().as_deref() == Some(root) {
            if let Some(w) = app.get_window(&label) {
                let _ = w.set_focus();
            }
            return true;
        }
    }
    false
}

/// Checked before a window lets go of its own book to open `path`.
#[tauri::command]
pub async fn workspace_elsewhere(
    app: tauri::AppHandle,
    state: Win,
    path: String,
) -> CmdResult<bool> {
    let root = PathBuf::from(&path).canonicalize()?;
    Ok(open_elsewhere(&app, &state, &root))
}

/// Open a folder as the workspace and start watching it. File-change batches
/// (workspace-relative paths) are delivered on `on_change`.
#[tauri::command]
pub async fn workspace_open(
    app: tauri::AppHandle,
    state: Win,
    path: String,
    on_change: Channel<Vec<String>>,
) -> CmdResult<WorkspaceInfo> {
    let root = PathBuf::from(&path).canonicalize()?;
    if !root.is_dir() {
        return Err(CmdError::Invalid(format!("not a folder: {path}")));
    }
    // One window per book: two would fight over its files, History and helpers.
    if open_elsewhere(&app, &state, &root) {
        return Err(CmdError::Invalid(
            "This book is open in another window.".into(),
        ));
    }
    migrate_legacy(&root);
    let files = list_files(&root);
    let entry = find_entry(&root, &files);

    let watch_root = root.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(event) = res else { return };
        if matches!(event.kind, EventKind::Access(_)) {
            return;
        }
        let paths: Vec<String> = event
            .paths
            .iter()
            .filter_map(|p| to_rel(&watch_root, p))
            .filter(|r| !r.is_empty() && !is_internal(r))
            .collect();
        if !paths.is_empty() {
            let _ = on_change.send(paths);
        }
    })
    .map_err(|e| CmdError::Io(e.to_string()))?;
    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| CmdError::Io(e.to_string()))?;

    *state.watcher.lock().unwrap() = Some(watcher);
    *state.root.lock().unwrap() = Some(root.clone());
    // The book it comes back with next time (windows.rs).
    if let Some(kept) = app.try_state::<crate::windows::Windows>() {
        kept.set_root(&app, state.label(), &root);
    }
    // The window's title is its book, so Window ▸ tells windows apart.
    if let (Some(w), Some(name)) = (app.get_window(state.label()), root.file_name()) {
        let _ = w.set_title(&name.to_string_lossy());
    }
    Ok(WorkspaceInfo {
        name: root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        root: root.to_string_lossy().into_owned(),
        entry,
        files,
    })
}

#[tauri::command]
pub async fn workspace_list(state: Win) -> CmdResult<Vec<String>> {
    Ok(list_files(&state.root()?))
}

#[tauri::command]
pub async fn fs_read(state: Win, path: String) -> CmdResult<FileContent> {
    read_text(&resolve(&state.root()?, &path)?)
}

/// Hash of the file on disk, or null if it doesn't exist.
#[tauri::command]
pub async fn fs_hash(state: Win, path: String) -> CmdResult<Option<String>> {
    match fs::read(resolve(&state.root()?, &path)?) {
        Ok(bytes) => Ok(Some(hash_bytes(&bytes))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

#[tauri::command]
pub async fn fs_write(
    state: Win,
    path: String,
    text: String,
    expected_hash: Option<String>,
) -> CmdResult<String> {
    write_text(
        &resolve(&state.root()?, &path)?,
        &text,
        expected_hash.as_deref(),
    )
}

/// Show a workspace file or folder in Finder.
#[tauri::command]
pub async fn reveal_in_finder(state: Win, path: String) -> CmdResult<()> {
    let root = state.root()?;
    let target = if path.is_empty() || path == "." {
        root
    } else {
        resolve(&root, &path)?
    };
    let status = std::process::Command::new("/usr/bin/open")
        .arg("-R")
        .arg(&target)
        .status()?;
    if !status.success() {
        return Err(CmdError::Io(format!(
            "couldn't reveal {}",
            target.display()
        )));
    }
    Ok(())
}

/// Extensions of the pictures the editor can't show as text (an SVG is text).
const PICTURES: [&str; 10] = [
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "heic", "avif",
];

fn is_picture(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| PICTURES.iter().any(|x| e.eq_ignore_ascii_case(x)))
}

/// Open a picture in the book in the default viewer (Preview, unless the
/// author chose another), as a PDF is. Pictures only, so nothing runs.
#[tauri::command]
pub async fn open_picture(state: Win, path: String) -> CmdResult<()> {
    let target = resolve(&state.root()?, &path)?;
    if !is_picture(&target) {
        return Err(CmdError::Invalid(format!("not a picture: {path}")));
    }
    if !target.is_file() {
        return Err(CmdError::NotFound(format!("{path} doesn't exist")));
    }
    let status = std::process::Command::new("/usr/bin/open")
        .arg(&target)
        .status()?;
    if !status.success() {
        return Err(CmdError::Io(format!("couldn't open {}", target.display())));
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct NewFile {
    path: String,
    text: String,
}

/// (path, bytes) pairs for [`create_project_bytes`].
pub fn new_file_parts(files: Vec<NewFile>) -> Vec<(String, Vec<u8>)> {
    files
        .into_iter()
        .map(|f| (f.path, f.text.into_bytes()))
        .collect()
}

/// New book from a template: write `files` into the folder `root`.
/// See [`create_project_bytes`].
pub fn create_project(root: &Path, existing: bool, files: &[NewFile]) -> CmdResult<PathBuf> {
    let bytes: Vec<(String, Vec<u8>)> = files
        .iter()
        .map(|f| (f.path.clone(), f.text.clone().into_bytes()))
        .collect();
    create_project_bytes(root, existing, &bytes)
}

/// Whether a new book folder can be called `name`.
fn usable_folder_name(name: &str) -> bool {
    !name.trim().is_empty()
        && name.len() <= 255
        && !name.starts_with('.')
        && !name.contains(['/', '\0', ':'])
}

/// Write `files` into the book folder `root` (an absolute path), made for
/// it. With `existing` (the author chose that very folder), a folder that's
/// already there is used as it is, as long as none of the files are in it
/// yet; without, an existing folder is refused. Never overwrites anything,
/// and on failure removes again just what it wrote.
pub fn create_project_bytes(
    root: &Path,
    existing: bool,
    files: &[(String, Vec<u8>)],
) -> CmdResult<PathBuf> {
    let parts_ok = root.is_absolute()
        && root
            .components()
            .all(|c| matches!(c, Component::RootDir | Component::Normal(_)));
    let (Some(parent), Some(name)) = (root.parent(), root.file_name().map(|n| n.to_string_lossy()))
    else {
        return Err(CmdError::Invalid(format!(
            "not a folder: {}",
            root.display()
        )));
    };
    if !parts_ok || !parent.is_dir() {
        return Err(CmdError::Invalid(format!(
            "not a folder: {}",
            root.display()
        )));
    }
    for (rel_path, _) in files {
        if rel_path.is_empty()
            || !Path::new(rel_path)
                .components()
                .all(|c| matches!(c, Component::Normal(_)))
        {
            return Err(CmdError::Invalid(format!(
                "bad template path: {rel_path:?}"
            )));
        }
    }
    let there = fs::symlink_metadata(root).is_ok();
    if there && !existing {
        return Err(CmdError::Conflict(format!(
            "{name} already exists in that folder"
        )));
    }
    let root = if there {
        if !root.is_dir() {
            return Err(CmdError::Conflict(format!(
                "{} isn't a folder",
                root.display()
            )));
        }
        let root = root.canonicalize()?;
        let clashes: Vec<&str> = files
            .iter()
            .map(|(p, _)| p.as_str())
            .filter(|p| fs::symlink_metadata(root.join(p)).is_ok())
            .collect();
        if let Some(first) = clashes.first() {
            let more = match clashes.len() {
                1 => String::new(),
                n => format!(" and {} more of the book's files", n - 1),
            };
            return Err(CmdError::Conflict(format!(
                "{name} already has {first}{more} in it; choose an empty folder"
            )));
        }
        root
    } else {
        if !usable_folder_name(&name) {
            return Err(CmdError::Invalid(format!(
                "not a usable folder name: {name:?}"
            )));
        }
        let root = parent.canonicalize()?.join(&*name);
        fs::create_dir(&root).map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => {
                CmdError::Conflict(format!("{name} already exists in that folder"))
            }
            _ => e.into(),
        })?;
        root
    };
    // What this wrote (folders and files, in order), to take out again on failure.
    let mut made: Vec<PathBuf> = vec![];
    let written = (|| -> CmdResult<()> {
        for (rel_path, contents) in files {
            let path = root.join(rel_path);
            let mut dir = root.clone();
            for part in Path::new(rel_path)
                .parent()
                .into_iter()
                .flat_map(|p| p.components())
            {
                dir.push(part);
                if !dir.is_dir() {
                    fs::create_dir(&dir)?;
                    made.push(dir.clone());
                }
            }
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)?;
            made.push(path);
            file.write_all(contents)?;
        }
        Ok(())
    })();
    if let Err(e) = written {
        if there {
            for path in made.iter().rev() {
                let _ = if path.is_dir() {
                    fs::remove_dir(path)
                } else {
                    fs::remove_file(path)
                };
            }
        } else {
            let _ = fs::remove_dir_all(&root);
        }
        return Err(e);
    }
    Ok(root)
}

/// What's in a folder the author chose for a new book: how many things
/// (hidden ones aside) and the names of the first few, sorted.
#[derive(Serialize)]
pub struct FolderPeek {
    count: usize,
    names: Vec<String>,
}

pub fn peek_folder(dir: &Path) -> CmdResult<FolderPeek> {
    let mut names: Vec<String> = fs::read_dir(dir)?
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.'))
        .collect();
    names.sort_by_key(|n| n.to_lowercase());
    let count = names.len();
    names.truncate(3);
    Ok(FolderPeek { count, names })
}

#[tauri::command]
pub async fn folder_peek(path: String) -> CmdResult<FolderPeek> {
    let dir = Path::new(&path);
    if !dir.is_absolute() || !dir.is_dir() {
        return Err(CmdError::Invalid(format!("not a folder: {path}")));
    }
    peek_folder(dir)
}

/// The sample books that come with the app: the repo's samples/ folder in a
/// dev build, the app's resources in a bundled one.
fn samples_dir(app: &tauri::AppHandle) -> CmdResult<PathBuf> {
    let dir = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../samples")
    } else {
        app.path()
            .resource_dir()
            .map_err(|e| CmdError::Unavailable(e.to_string()))?
            .join("samples")
    };
    if dir.is_dir() {
        Ok(dir)
    } else {
        Err(CmdError::Unavailable(
            "the sample books aren't there".into(),
        ))
    }
}

/// Every regular file under `dir` (no links, no .DS_Store), as (relative path, bytes).
fn read_tree(dir: &Path, prefix: &str, out: &mut Vec<(String, Vec<u8>)>) -> CmdResult<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        let kind = entry.file_type()?;
        if kind.is_dir() {
            read_tree(&entry.path(), &rel, out)?;
        } else if kind.is_file() && name != ".DS_Store" {
            out.push((rel, fs::read(entry.path())?));
        }
    }
    Ok(())
}

/// A copy of sample book `id` in `parent/name` (folders made as needed), to
/// change as the author likes; if that copy exists already, it's kept as it is.
pub fn copy_sample(samples: &Path, id: &str, parent: &Path, name: &str) -> CmdResult<PathBuf> {
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return Err(CmdError::Invalid(format!("not a sample: {id:?}")));
    }
    let src = samples.join(id);
    if !src.is_dir() {
        return Err(CmdError::NotFound(format!("no sample called {id}")));
    }
    fs::create_dir_all(parent)?;
    let existing = parent.join(name);
    if existing.is_dir() && !name.is_empty() && !name.contains(['/', '\0']) {
        return Ok(existing.canonicalize()?);
    }
    if !usable_folder_name(name) {
        return Err(CmdError::Invalid(format!(
            "not a usable folder name: {name:?}"
        )));
    }
    let mut files = vec![];
    read_tree(&src, "", &mut files)?;
    create_project_bytes(&parent.join(name), false, &files)
}

/// Open a sample book: a copy of it in `parent`, made the first time.
#[tauri::command]
pub async fn sample_create(
    app: tauri::AppHandle,
    id: String,
    parent: String,
    name: String,
) -> CmdResult<String> {
    if !Path::new(&parent).is_absolute() {
        return Err(CmdError::Invalid(format!("not a folder: {parent}")));
    }
    Ok(
        copy_sample(&samples_dir(&app)?, &id, Path::new(&parent), &name)?
            .to_string_lossy()
            .into_owned(),
    )
}

/// New book: `files` in the folder `root`; `existing` when the author chose
/// that folder (see [`create_project_bytes`]).
#[tauri::command]
pub async fn project_create(
    root: String,
    existing: bool,
    files: Vec<NewFile>,
) -> CmdResult<String> {
    Ok(create_project(Path::new(&root), existing, &files)?
        .to_string_lossy()
        .into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "foreword-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    fn file(path: &str, text: &str) -> NewFile {
        NewFile {
            path: path.into(),
            text: text.into(),
        }
    }

    #[test]
    fn pictures_open_in_the_viewer_but_nothing_that_runs() {
        for p in ["figures/a.png", "a.JPG", "b.jpeg", "c.webp", "d.tiff"] {
            assert!(is_picture(Path::new(p)), "{p}");
        }
        for p in ["a.svg", "main.typ", "run.command", "x.app", "png"] {
            assert!(!is_picture(Path::new(p)), "{p}");
        }
    }

    #[test]
    fn create_project_writes_files_into_a_new_folder_only() {
        let parent = temp_root();
        let root = create_project(
            &parent.join("My Novel"),
            false,
            &[
                file("main.typ", "= Hi"),
                file("chapters/01.typ", "x"),
                file(".foreword.json", "{}"),
            ],
        )
        .unwrap();
        assert_eq!(root, parent.join("My Novel"));
        assert_eq!(
            fs::read_to_string(root.join("chapters/01.typ")).unwrap(),
            "x"
        );
        assert!(root.join(".foreword.json").exists());
        // Never into an existing folder the author didn't choose.
        let again = create_project(&root, false, &[file("other.typ", "other")]);
        assert!(matches!(again, Err(CmdError::Conflict(_))));
        assert!(!root.join("other.typ").exists());
        // Nor anywhere its folder isn't.
        let nested = create_project(&parent.join("a/b"), false, &[]);
        assert!(matches!(nested, Err(CmdError::Invalid(_))));
    }

    #[test]
    fn create_project_rejects_escapes_and_cleans_up() {
        let parent = temp_root();
        for bad in ["../evil.typ", "/etc/x", "a/../../b"] {
            let r = create_project(
                &parent.join("Book"),
                false,
                &[file("ok.typ", ""), file(bad, "x")],
            );
            assert!(matches!(r, Err(CmdError::Invalid(_))), "{bad}");
            assert!(!parent.join("Book").exists(), "{bad} left a folder behind");
        }
        assert!(!parent.join("evil.typ").exists());
        for name in ["", ".hidden", "  "] {
            assert!(
                create_project(&parent.join(name), false, &[]).is_err(),
                "{name:?}"
            );
        }
        for root in ["relative/Book", "/", "/tmp/../Book"] {
            let r = create_project(Path::new(root), true, &[]);
            assert!(matches!(r, Err(CmdError::Invalid(_))), "{root}");
        }
    }

    #[test]
    fn create_project_uses_the_folder_the_author_chose() {
        let root = temp_root();
        fs::create_dir(root.join(".git")).unwrap();
        fs::write(root.join("README.md"), "mine").unwrap();
        let made = create_project(
            &root,
            true,
            &[file("main.typ", "= Hi"), file("chapters/01.typ", "x")],
        )
        .unwrap();
        // Right in it: no folder of its own inside, what was there kept.
        assert_eq!(made, root);
        assert_eq!(fs::read_to_string(root.join("main.typ")).unwrap(), "= Hi");
        assert_eq!(
            fs::read_to_string(root.join("chapters/01.typ")).unwrap(),
            "x"
        );
        assert_eq!(fs::read_to_string(root.join("README.md")).unwrap(), "mine");
        assert!(root.join(".git").is_dir());
        // The chosen folder needn't be there yet.
        let fresh = root.join("fresh");
        assert_eq!(
            create_project(&fresh, true, &[file("main.typ", "")]).unwrap(),
            fresh
        );
    }

    #[test]
    fn create_project_in_a_chosen_folder_replaces_nothing() {
        let root = temp_root();
        fs::write(root.join("README.md"), "mine").unwrap();
        fs::create_dir(root.join("chapters")).unwrap();
        fs::write(root.join("chapters/01.typ"), "my chapter").unwrap();
        // A clash is refused before anything is written.
        let r = create_project(
            &root,
            true,
            &[
                file("main.typ", "= Hi"),
                file("chapters/01.typ", "x"),
                file("README.md", ""),
            ],
        );
        let Err(CmdError::Conflict(message)) = r else {
            panic!("{r:?}")
        };
        assert!(message.contains("chapters/01.typ and 1 more"), "{message}");
        assert!(!root.join("main.typ").exists());
        assert_eq!(
            fs::read_to_string(root.join("chapters/01.typ")).unwrap(),
            "my chapter"
        );
        // A failure part way (a file where the first made a folder) takes out
        // just what it wrote: the author's folders and files stay.
        let r = create_project(
            &root,
            true,
            &[
                file("main.typ", "= Hi"),
                file("parts/one/a.typ", "a"),
                file("chapters/02.typ", "b"),
                file("parts", "x"),
            ],
        );
        assert!(r.is_err());
        let mut left: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(left, ["README.md", "chapters"]);
        assert_eq!(fs::read_dir(root.join("chapters")).unwrap().count(), 1);
    }

    #[test]
    fn peek_folder_counts_what_is_not_hidden() {
        let dir = temp_root();
        for name in ["b.typ", "A.md", ".DS_Store", "c", "d"] {
            fs::write(dir.join(name), "").unwrap();
        }
        fs::create_dir(dir.join(".git")).unwrap();
        let peek = peek_folder(&dir).unwrap();
        assert_eq!(peek.count, 4);
        assert_eq!(peek.names, ["A.md", "b.typ", "c"]);
        assert_eq!(peek_folder(&temp_root()).unwrap().count, 0);
    }

    #[test]
    fn resolve_accepts_nested_relative_paths() {
        let root = temp_root();
        assert_eq!(
            resolve(&root, "chapters/ch1.typ").unwrap(),
            root.join("chapters/ch1.typ")
        );
        assert_eq!(resolve(&root, "./main.typ").unwrap(), root.join("main.typ"));
    }

    #[test]
    fn resolve_rejects_escapes() {
        let root = temp_root();
        for bad in ["", "/etc/passwd", "../x", "a/../../x", "a/../b"] {
            assert!(
                matches!(resolve(&root, bad), Err(CmdError::Invalid(_))),
                "{bad} should be rejected"
            );
        }
    }

    #[test]
    fn resolve_rejects_symlink_out_of_workspace() {
        let root = temp_root();
        let outside = temp_root();
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        assert!(matches!(
            resolve(&root, "link/secret.txt"),
            Err(CmdError::Invalid(_))
        ));
    }

    #[test]
    fn write_is_conflict_checked_and_round_trips() {
        let root = temp_root();
        let p = root.join("a.typ");
        let h1 = write_text(&p, "one\r\nline two\n", None).unwrap();
        let read = read_text(&p).unwrap();
        assert_eq!(read.text, "one\r\nline two\n", "line endings preserved");
        assert_eq!(read.hash, h1);

        assert!(
            matches!(write_text(&p, "x", None), Err(CmdError::Conflict(_))),
            "won't clobber unknown file"
        );
        let h2 = write_text(&p, "two", Some(&h1)).unwrap();
        assert!(
            matches!(
                write_text(&p, "three", Some(&h1)),
                Err(CmdError::Conflict(_))
            ),
            "stale hash rejected"
        );
        assert_eq!(read_text(&p).unwrap().text, "two");
        write_text(&p, "three", Some(&h2)).unwrap();
        let leftovers: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "no temp files left behind");
    }

    #[test]
    fn samples_are_copied_once_with_their_pictures() {
        let samples = temp_root();
        fs::create_dir_all(samples.join("tale/illustrations")).unwrap();
        fs::write(samples.join("tale/main.typ"), "= Hello").unwrap();
        fs::write(
            samples.join("tale/illustrations/01.jpg"),
            [0xff, 0xd8, 0x00, 0x01],
        )
        .unwrap();
        fs::write(samples.join("tale/.DS_Store"), "x").unwrap();
        let parent = temp_root().join("Foreword Samples");
        let copy = copy_sample(&samples, "tale", &parent, "The Tale").unwrap();
        assert_eq!(
            fs::read(copy.join("illustrations/01.jpg")).unwrap(),
            [0xff, 0xd8, 0x00, 0x01]
        );
        assert!(!copy.join(".DS_Store").exists());
        // The second time, the author's copy is opened as it is.
        fs::write(copy.join("main.typ"), "= Changed").unwrap();
        assert_eq!(
            copy_sample(&samples, "tale", &parent, "The Tale").unwrap(),
            copy
        );
        assert_eq!(
            fs::read_to_string(copy.join("main.typ")).unwrap(),
            "= Changed"
        );
        assert!(copy_sample(&samples, "../tale", &parent, "X").is_err());
        assert!(copy_sample(&samples, "nope", &parent, "X").is_err());
    }

    #[test]
    fn the_chapter_preview_file_is_made_once_and_kept_out_of_git_and_the_list() {
        let root = temp_root();
        fs::create_dir_all(root.join(".git/info")).unwrap();
        fs::write(root.join(".git/info/exclude"), "# git's own\n*.log").unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/main.typ"), "x").unwrap();
        ensure_chapter_preview(&root, "src/.foreword-chapter.typ").unwrap();
        assert!(
            fs::read_to_string(root.join("src/.foreword-chapter.typ"))
                .unwrap()
                .starts_with("// Foreword's preview.")
        );
        // Not written over, and the exclude line added once.
        fs::write(root.join("src/.foreword-chapter.typ"), "kept").unwrap();
        ensure_chapter_preview(&root, "src/.foreword-chapter.typ").unwrap();
        assert_eq!(
            fs::read_to_string(root.join("src/.foreword-chapter.typ")).unwrap(),
            "kept"
        );
        assert_eq!(
            fs::read_to_string(root.join(".git/info/exclude")).unwrap(),
            "# git's own\n*.log\n# Foreword's chapter preview\n.foreword-chapter.typ\n"
        );
        assert_eq!(list_files(&root), vec!["src/main.typ".to_string()]);
        // Only that file, inside the book.
        assert!(ensure_chapter_preview(&root, "src/main.typ").is_err());
        assert!(ensure_chapter_preview(&root, "../.foreword-chapter.typ").is_err());
    }

    #[test]
    fn list_respects_gitignore_and_skips_git() {
        let root = temp_root();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git/HEAD"), "x").unwrap();
        fs::create_dir_all(root.join("dist")).unwrap();
        fs::write(root.join("dist/out.pdf"), "x").unwrap();
        fs::write(root.join(".gitignore"), "dist/\n").unwrap();
        fs::write(root.join("main.typ"), "x").unwrap();
        assert_eq!(
            list_files(&root),
            vec![".gitignore".to_string(), "main.typ".to_string()]
        );
    }

    #[test]
    fn a_book_from_before_the_rename_takes_the_new_names() {
        let root = temp_root();
        fs::create_dir_all(root.join(LEGACY)).unwrap();
        fs::write(root.join(LEGACY).join("review.json"), "{}").unwrap();
        fs::write(root.join(format!("{LEGACY}.json")), r#"{"entryPoint":"a.typ"}"#).unwrap();
        migrate_legacy(&root);
        assert!(root.join(".foreword/review.json").exists());
        assert!(root.join(".foreword.json").exists());
        assert!(!root.join(LEGACY).exists());
        // A book that has both keeps the new ones.
        fs::write(root.join(format!("{LEGACY}.json")), "{}").unwrap();
        migrate_legacy(&root);
        assert!(root.join(format!("{LEGACY}.json")).exists());
        assert!(fs::read_to_string(root.join(".foreword.json")).unwrap().contains("a.typ"));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn entry_point_prefers_settings_then_main() {
        let root = temp_root();
        let files = vec!["book.typ".to_string(), "main.typ".to_string()];
        assert_eq!(find_entry(&root, &files).as_deref(), Some("main.typ"));
        fs::write(
            root.join(".foreword.json"),
            r#"{"entryPoint":"book.typ"}"#,
        )
        .unwrap();
        assert_eq!(find_entry(&root, &files).as_deref(), Some("book.typ"));
    }

    #[test]
    fn entry_point_finds_a_book_in_a_subfolder() {
        let root = temp_root();
        // No configuration: the shallowest main.typ, not the first .typ file.
        let files = vec![
            "docs/notes.typ".to_string(),
            "src/chapters/a.typ".to_string(),
            "src/main.typ".to_string(),
            "templates/x/main.typ".to_string(),
        ];
        assert_eq!(find_entry(&root, &files).as_deref(), Some("src/main.typ"));
        // A configured root picks its main.typ.
        fs::write(
            root.join(".foreword.json"),
            r#"{"root":"templates/x/"}"#,
        )
        .unwrap();
        assert_eq!(
            find_entry(&root, &files).as_deref(),
            Some("templates/x/main.typ")
        );
        // Without any main.typ, the shallowest .typ file.
        let others = vec!["b/c/deep.typ".to_string(), "a/top.typ".to_string()];
        fs::write(root.join(".foreword.json"), "{}").unwrap();
        assert_eq!(find_entry(&root, &others).as_deref(), Some("a/top.typ"));
    }
}
