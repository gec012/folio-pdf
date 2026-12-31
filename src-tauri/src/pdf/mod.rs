use std::{fs, fs::File, io::Read, path::Path};

use serde::Serialize;
use sha2::{Digest, Sha256};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfInfo {
    file_name: String,
    size_bytes: u64,
    sha256: String,
}

pub fn find_pdf_arg<I, S>(args: I) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().skip(1).find_map(|raw| {
        let arg = raw.as_ref();
        if arg.starts_with('-') {
            return None;
        }
        let is_pdf = Path::new(arg)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
        if is_pdf {
            Some(arg.to_string())
        } else {
            None
        }
    })
}

#[tauri::command]
pub fn get_initial_pdf_path() -> Option<String> {
    find_pdf_arg(std::env::args())
}

#[tauri::command]
pub fn inspect_pdf(path: String) -> Result<PdfInfo, String> {
    let file_path = Path::new(&path);
    let file_name = file_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "La ruta del PDF no contiene un nombre de archivo válido".to_string())?
        .to_string();

    let mut file = File::open(file_path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "El archivo PDF no existe o fue movido.".to_string()
        } else {
            format!("No se pudo abrir el archivo PDF: {error}")
        }
    })?;

    let mut header = [0; 5];
    file.read_exact(&mut header).map_err(|error| {
        if error.kind() == std::io::ErrorKind::UnexpectedEof {
            "El archivo PDF está vacío o dañado.".to_string()
        } else {
            format!("No se pudo leer el encabezado del PDF: {error}")
        }
    })?;
    if &header != b"%PDF-" {
        return Err("El archivo seleccionado no es un PDF".to_string());
    }

    let size_bytes = file
        .metadata()
        .map_err(|error| format!("No se pudieron leer los datos del PDF: {error}"))?
        .len();

    let mut hasher = Sha256::new();
    hasher.update(header);

    let mut buffer = [0; 8192];
    loop {
        let bytes_read = file
            .read(&mut buffer)
            .map_err(|error| format!("No se pudo leer el contenido del PDF: {error}"))?;
        if bytes_read == 0 {
            break;
        }
        hasher.update(&buffer[..bytes_read]);
    }

    Ok(PdfInfo {
        file_name,
        size_bytes,
        sha256: format!("{:x}", hasher.finalize()),
    })
}

#[tauri::command]
pub fn read_pdf(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = fs::read(&path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "El archivo PDF no existe o fue movido.".to_string()
        } else {
            format!("No se pudo leer el archivo PDF: {error}")
        }
    })?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn write_temp_file(prefix: &str, bytes: &[u8]) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time went backwards")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "pdf-reader-mvp-{prefix}-{}-{nanos}.pdf",
            std::process::id()
        ));
        fs::write(&path, bytes).expect("failed to write temp test file");
        path
    }

    #[test]
    fn inspect_pdf_succeeds_for_valid_pdf() {
        let content = b"%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n";
        let path = write_temp_file("valid", content);

        let info = inspect_pdf(path.to_string_lossy().into_owned()).expect("expected Ok");
        assert_eq!(info.file_name, path.file_name().unwrap().to_string_lossy());
        assert_eq!(info.size_bytes, content.len() as u64);
        assert_eq!(info.sha256.len(), 64);
        assert!(info.sha256.chars().all(|c| c.is_ascii_hexdigit()));

        let _ = fs::remove_file(path);
    }

    #[test]
    fn inspect_pdf_reports_missing_file() {
        let path = std::env::temp_dir().join("pdf-reader-mvp-does-not-exist-987654321.pdf");
        let _ = fs::remove_file(&path);

        let err = match inspect_pdf(path.to_string_lossy().into_owned()) {
            Ok(_) => panic!("expected Err"),
            Err(err) => err,
        };
        assert_eq!(err, "El archivo PDF no existe o fue movido.");
    }

    #[test]
    fn inspect_pdf_reports_empty_and_truncated_files() {
        for (name, bytes) in [("empty", b"".as_slice()), ("truncated", b"%P".as_slice())] {
            let path = write_temp_file(name, bytes);
            let err = match inspect_pdf(path.to_string_lossy().into_owned()) {
                Ok(_) => panic!("expected Err for {name}"),
                Err(err) => err,
            };
            assert_eq!(err, "El archivo PDF está vacío o dañado.");
            let _ = fs::remove_file(path);
        }
    }

    #[test]
    fn inspect_pdf_rejects_non_pdf_header() {
        let path = write_temp_file("nonpdf", b"hello world");
        let err = match inspect_pdf(path.to_string_lossy().into_owned()) {
            Ok(_) => panic!("expected Err"),
            Err(err) => err,
        };
        assert_eq!(err, "El archivo seleccionado no es un PDF");
        let _ = fs::remove_file(path);
    }

    #[test]
    fn read_pdf_handles_missing_and_valid_files() {
        let missing = std::env::temp_dir().join("pdf-reader-mvp-missing-read-987654321.pdf");
        let _ = fs::remove_file(&missing);
        let err = match read_pdf(missing.to_string_lossy().into_owned()) {
            Ok(_) => panic!("expected Err"),
            Err(err) => err,
        };
        assert_eq!(err, "El archivo PDF no existe o fue movido.");

        let path = write_temp_file("read-valid", b"%PDF-1.7\n%%EOF");
        let response = read_pdf(path.to_string_lossy().into_owned());
        assert!(response.is_ok());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn find_pdf_arg_extracts_first_pdf_argument() {
        assert_eq!(find_pdf_arg::<Vec<&str>, &str>(vec![]), None);
        assert_eq!(find_pdf_arg(vec!["app.exe"]), None);
        assert_eq!(find_pdf_arg(vec!["app.exe", "--devtools", "notes.txt"]), None);
        assert_eq!(
            find_pdf_arg(vec!["app.exe", "--flag", "C:\\docs\\libro.pdf", "otro.pdf"]),
            Some("C:\\docs\\libro.pdf".to_string())
        );
        assert_eq!(
            find_pdf_arg(vec!["app.exe", "MANUAL.PDF"]),
            Some("MANUAL.PDF".to_string())
        );
    }
}
