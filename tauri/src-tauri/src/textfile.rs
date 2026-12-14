//! Lecture et écriture fidèles des fichiers texte.
//!
//! Un document modifié est réenregistré comme il a été lu : même encodage (UTF-8, UTF-16, Windows-1252),
//! même marque d'ordre des octets (BOM), mêmes fins de ligne (CRLF ou LF). L'écriture passe par un fichier
//! temporaire renommé ensuite : une coupure pendant l'enregistrement ne laisse jamais un fichier tronqué.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Encoding {
    Utf8,
    Utf16le,
    Utf16be,
    /// Ancien encodage des fichiers Windows (« ANSI »), proche de Latin-1.
    Windows1252,
}

/// Forme d'un fichier sur disque, à reproduire à l'enregistrement.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub struct Format {
    pub encoding: Encoding,
    pub bom: bool,
    pub crlf: bool,
}

impl Default for Format {
    /// Nouveau document : UTF-8 sans BOM, fins de ligne LF.
    fn default() -> Self {
        Format { encoding: Encoding::Utf8, bom: false, crlf: false }
    }
}

impl Format {
    /// Nom affiché dans la barre d'état.
    pub fn label(&self) -> &'static str {
        match (self.encoding, self.bom) {
            (Encoding::Utf8, false) => "UTF-8",
            (Encoding::Utf8, true) => "UTF-8 avec BOM",
            (Encoding::Utf16le, _) => "UTF-16 LE",
            (Encoding::Utf16be, _) => "UTF-16 BE",
            (Encoding::Windows1252, _) => "Windows-1252",
        }
    }
}

pub struct Decoded {
    pub text: String,
    pub format: Format,
    /// Des octets illisibles ont été remplacés par « � » : les enregistrer les perdrait définitivement.
    pub lossy: bool,
}

/// Décode un fichier : BOM UTF-8 / UTF-16, sinon UTF-8 s'il est valide, sinon Windows-1252.
pub fn decode(bytes: &[u8]) -> Decoded {
    let (text, encoding, bom, lossy) = match bytes {
        [0xEF, 0xBB, 0xBF, rest @ ..] => {
            let (text, lossy) = utf8(rest);
            (text, Encoding::Utf8, true, lossy)
        }
        [0xFF, 0xFE, rest @ ..] => {
            let (text, lossy) = utf16(rest, u16::from_le_bytes);
            (text, Encoding::Utf16le, true, lossy)
        }
        [0xFE, 0xFF, rest @ ..] => {
            let (text, lossy) = utf16(rest, u16::from_be_bytes);
            (text, Encoding::Utf16be, true, lossy)
        }
        _ => match std::str::from_utf8(bytes) {
            Ok(text) => (text.to_owned(), Encoding::Utf8, false, false),
            Err(_) => {
                let (text, _) = encoding_rs::WINDOWS_1252.decode_without_bom_handling(bytes);
                (text.into_owned(), Encoding::Windows1252, false, false)
            }
        },
    };
    let crlf = uses_crlf(&text);
    Decoded { text, format: Format { encoding, bom, crlf }, lossy }
}

/// Le texte ne peut pas être écrit dans l'encodage demandé (caractère absent de Windows-1252).
#[derive(Debug, PartialEq, Eq)]
pub struct Unmappable;

/// Encode le texte dans la forme du fichier d'origine.
pub fn encode(text: &str, format: &Format) -> Result<Vec<u8>, Unmappable> {
    let text = with_line_endings(text, format.crlf);
    let mut out = Vec::with_capacity(text.len() + 3);
    match format.encoding {
        Encoding::Utf8 => {
            if format.bom {
                out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            }
            out.extend_from_slice(text.as_bytes());
        }
        Encoding::Utf16le | Encoding::Utf16be => {
            let le = format.encoding == Encoding::Utf16le;
            if format.bom {
                out.extend_from_slice(if le { &[0xFF, 0xFE] } else { &[0xFE, 0xFF] });
            }
            for unit in text.encode_utf16() {
                out.extend_from_slice(&if le { unit.to_le_bytes() } else { unit.to_be_bytes() });
            }
        }
        Encoding::Windows1252 => {
            let (bytes, _, had_errors) = encoding_rs::WINDOWS_1252.encode(&text);
            if had_errors {
                return Err(Unmappable);
            }
            out.extend_from_slice(&bytes);
        }
    }
    Ok(out)
}

/// Majorité des fins de ligne : CRLF (Windows) ou LF.
fn uses_crlf(text: &str) -> bool {
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count() - crlf;
    crlf > lf
}

fn with_line_endings(text: &str, crlf: bool) -> String {
    let lf = text.replace("\r\n", "\n");
    if crlf { lf.replace('\n', "\r\n") } else { lf }
}

fn utf8(bytes: &[u8]) -> (String, bool) {
    match std::str::from_utf8(bytes) {
        Ok(text) => (text.to_owned(), false),
        Err(_) => (String::from_utf8_lossy(bytes).into_owned(), true),
    }
}

fn utf16(bytes: &[u8], read: fn([u8; 2]) -> u16) -> (String, bool) {
    let units: Vec<u16> = bytes.chunks_exact(2).map(|c| read([c[0], c[1]])).collect();
    match String::from_utf16(&units) {
        Ok(text) => (text, bytes.len() % 2 != 0),
        Err(_) => (String::from_utf16_lossy(&units), true),
    }
}

/// Écrit un fichier sans risque de le tronquer : fichier temporaire dans le même dossier, vidé sur disque,
/// puis renommé par-dessus l'original (dont il reprend les droits). Un lien symbolique est suivi.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let target: PathBuf = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let dir = target.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let temp = dir.join(format!(".{name}.{}.mdc-tmp", std::process::id()));

    let result = (|| {
        let mut file = fs::File::create(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        if let Ok(meta) = fs::metadata(&target) {
            let _ = fs::set_permissions(&temp, meta.permissions());
        }
        match fs::rename(&temp, &target) {
            Ok(()) => Ok(()),
            // Fichier verrouillé par un autre programme (fréquent sous Windows) : le contenu complet est déjà
            // sur disque, on le recopie dans le fichier d'origine.
            Err(_) if target.exists() => fs::copy(&temp, &target).map(|_| ()),
            Err(e) => Err(e),
        }
    })();
    let _ = fs::remove_file(&temp);
    result
}

/// Message d'erreur compréhensible pour une erreur du système de fichiers.
pub fn explain(error: &io::Error) -> String {
    use io::ErrorKind::*;
    match error.kind() {
        NotFound => "Le fichier est introuvable : il a peut-être été déplacé, renommé ou supprimé.".into(),
        PermissionDenied => "Accès refusé : le fichier est protégé, en lecture seule ou utilisé par un autre programme.".into(),
        StorageFull => "Le disque est plein.".into(),
        ReadOnlyFilesystem => "Ce disque est en lecture seule.".into(),
        IsADirectory => "C’est un dossier, pas un fichier.".into(),
        InvalidFilename => "Ce nom de fichier n’est pas accepté par le système.".into(),
        _ => format!("Erreur du système : {error}."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn round_trip(bytes: &[u8]) -> Vec<u8> {
        let decoded = decode(bytes);
        encode(&decoded.text, &decoded.format).unwrap()
    }

    #[test]
    fn utf8_plain_and_bom() {
        assert_eq!(round_trip(b"# Titre\n\xC3\xA9t\xC3\xA9\n"), b"# Titre\n\xC3\xA9t\xC3\xA9\n");
        let with_bom = b"\xEF\xBB\xBF# Titre\r\n";
        assert_eq!(decode(with_bom).format, Format { encoding: Encoding::Utf8, bom: true, crlf: true });
        assert_eq!(round_trip(with_bom), with_bom);
    }

    #[test]
    fn windows_1252_keeps_accents() {
        let latin = b"Caf\xE9 cr\xE8me\r\n\xC0 bient\xF4t\r\n";
        let decoded = decode(latin);
        assert_eq!(decoded.format.encoding, Encoding::Windows1252);
        assert_eq!(decoded.text, "Café crème\r\nÀ bientôt\r\n");
        assert!(!decoded.lossy);
        assert_eq!(round_trip(latin), latin);
    }

    #[test]
    fn windows_1252_refuses_unmappable() {
        let format = Format { encoding: Encoding::Windows1252, bom: false, crlf: false };
        assert_eq!(encode("Ω", &format), Err(Unmappable));
        assert_eq!(encode("€", &format).unwrap(), vec![0x80]);
    }

    #[test]
    fn utf16_both_orders() {
        let le = [0xFF, 0xFE, b'a', 0, 0xE9, 0, b'\r', 0, b'\n', 0];
        assert_eq!(decode(&le).text, "aé\r\n");
        assert_eq!(round_trip(&le), le);
        let be = [0xFE, 0xFF, 0, b'a', 0, 0xE9];
        assert_eq!(round_trip(&be), be);
    }

    #[test]
    fn edited_text_takes_original_line_endings() {
        let format = Format { encoding: Encoding::Utf8, bom: false, crlf: true };
        // L'éditeur rend toujours des LF : l'enregistrement rétablit les CRLF du fichier.
        assert_eq!(encode("a\nb\r\nc\n", &format).unwrap(), b"a\r\nb\r\nc\r\n");
        assert_eq!(encode("a\r\nb\n", &Format::default()).unwrap(), b"a\nb\n");
    }

    #[test]
    fn invalid_utf8_after_bom_is_lossy() {
        assert!(decode(b"\xEF\xBB\xBFcaf\xE9").lossy);
    }

    #[test]
    fn atomic_write_replaces_content() {
        let dir = std::env::temp_dir().join(format!("mdc-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("note.md");
        fs::write(&file, "ancien contenu bien plus long").unwrap();
        write_atomic(&file, b"nouveau").unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"nouveau");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);   // pas de fichier temporaire laissé
        fs::remove_dir_all(&dir).unwrap();
    }
}
