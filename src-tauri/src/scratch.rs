//! The assistant's working files, in the book under `.foreword/tmp/`, which
//! git ignores (src/services/agent/scratch.ts): made as an assistant starts.
use std::{fs, path::Path};

use crate::{error::CmdResult, workspace::resolve};

/// Where they go, in the book.
pub const DIR: &str = ".foreword/tmp";

/// The folder with its `.gitignore`, if it isn't there. A book it can't be
/// made in (read-only) still has its assistant.
pub fn ensure(root: &Path) {
    if let Err(e) = make(root) {
        crate::logs::push("scratch", format!("couldn't make {DIR}: {e}"));
    }
}

fn make(root: &Path) -> CmdResult<()> {
    let dir = resolve(root, DIR)?;
    fs::create_dir_all(&dir)?;
    let ignore = dir.join(".gitignore");
    if !ignore.exists() {
        // Everything in the folder, this file too: none of it is the book's.
        fs::write(
            &ignore,
            "# The assistant's working files (Foreword); not part of the book. Safe to delete.\n*\n",
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_an_ignored_folder_once() {
        let root = std::env::temp_dir().join(format!("foreword-scratch-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        fs::write(root.join("main.typ"), "").unwrap();
        ensure(&root);
        fs::write(root.join(DIR).join("notes.typ"), "").unwrap();
        fs::write(root.join(DIR).join(".gitignore"), "*\n# kept\n").unwrap();
        ensure(&root);
        assert_eq!(
            fs::read_to_string(root.join(DIR).join(".gitignore")).unwrap(),
            "*\n# kept\n"
        );
        assert_eq!(crate::workspace::list_files(&root), ["main.typ"]);
        fs::remove_dir_all(&root).unwrap();
    }
}
