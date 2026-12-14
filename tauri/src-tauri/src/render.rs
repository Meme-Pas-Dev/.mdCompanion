//! Markdown → page HTML autonome (styles inclus), titres pour le plan.

use comrak::nodes::{AstNode, NodeValue};
use comrak::{format_html, parse_document, Anchorizer, Arena, Options};
use serde::Serialize;

const MARKDOWN_CSS: &str = include_str!("../../ui/markdown.css");
const FONTS_CSS: &str = include_str!("../../ui/fonts.css");

/// Origine des fichiers de l'interface (protocole de Tauri), pour les polices des documents.
#[cfg(windows)]
const APP_ORIGIN: &str = "http://tauri.localhost/";
#[cfg(not(windows))]
const APP_ORIGIN: &str = "tauri://localhost/";

const EXTENSIONS: [&str; 6] = ["md", "markdown", "mdown", "mkd", "mkdn", "mdwn"];

/// Titre du document, pour le panneau Plan.
#[derive(Serialize, Clone)]
pub struct Heading {
    pub level: u8,
    pub text: String,
    pub id: String,
}

pub struct Rendered {
    pub html: String,
    pub headings: Vec<Heading>,
}

pub fn is_markdown(path: &str) -> bool {
    std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| EXTENSIONS.iter().any(|x| x.eq_ignore_ascii_case(e)))
}

fn options() -> Options<'static> {
    let mut options = Options::default();
    let ext = &mut options.extension;
    ext.strikethrough = true;
    ext.table = true;
    ext.autolink = true;
    ext.tasklist = true;
    ext.footnotes = true;
    ext.description_lists = true;
    ext.alerts = true;
    ext.shortcodes = true;
    ext.header_ids = Some(String::new());
    ext.front_matter_delimiter = Some("---".into());
    // Le HTML brut est conservé : les scripts restent bloqués par la page (voir build_page).
    options.render.unsafe_ = true;
    // Classes contains-task-list / task-list-item, utilisées par markdown.css.
    options.render.tasklist_classes = true;
    options
}

/// Rend le Markdown en page complète. `base_href` sert aux images et liens relatifs.
/// `app_fonts` : polices intégrées chargées depuis l'application (affichage dans la fenêtre) ;
/// sans elles (export HTML), la page retombe sur les polices du système.
pub fn render(markdown: &str, title: &str, base_href: &str, app_fonts: bool) -> Rendered {
    let options = options();
    let arena = Arena::new();
    let root = parse_document(&arena, markdown, &options);

    // Mêmes identifiants que ceux produits par header_ids (même algorithme, même ordre).
    let mut anchorizer = Anchorizer::new();
    let headings = root
        .descendants()
        .filter_map(|node| match node.data.borrow().value {
            NodeValue::Heading(ref h) => Some(h.level),
            _ => None,
        }.map(|level| (node, level)))
        .filter_map(|(node, level)| {
            let text = collect_text(node);
            let id = anchorizer.anchorize(text.clone());
            (!text.trim().is_empty()).then(|| Heading { level, text: text.trim().to_string(), id })
        })
        .collect();

    let mut body = Vec::new();
    format_html(root, &options, &mut body).expect("écriture en mémoire");
    let body = String::from_utf8_lossy(&body);

    Rendered { html: build_page(&body, title, base_href, app_fonts), headings }
}

fn collect_text<'a>(node: &'a AstNode<'a>) -> String {
    let mut text = String::new();
    for child in node.descendants() {
        match &child.data.borrow().value {
            NodeValue::Text(t) => text.push_str(t),
            NodeValue::Code(c) => text.push_str(&c.literal),
            NodeValue::SoftBreak | NodeValue::LineBreak => text.push(' '),
            _ => {}
        }
    }
    text
}

fn build_page(body: &str, title: &str, base_href: &str, app_fonts: bool) -> String {
    let base = if base_href.is_empty() { String::new() } else { format!("<base href=\"{}\">", escape(base_href)) };
    // Adresses absolues : les adresses relatives seraient lues par rapport au <base> du document.
    let fonts = if app_fonts { FONTS_CSS.replace("url(fonts/", &format!("url({APP_ORIGIN}fonts/")) } else { String::new() };
    format!(
        "<!DOCTYPE html>\n<html lang=\"fr\">\n<head>\n<meta charset=\"utf-8\">\n\
         <meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src * data: blob:; media-src *; style-src 'unsafe-inline' *; font-src * data:\">\n\
         {base}\n<title>{title}</title>\n<style>\n{fonts}{css}\n</style>\n</head>\n<body>\n<article class=\"markdown-body\">\n{body}\n</article>\n</body>\n</html>\n",
        title = escape(title),
        css = MARKDOWN_CSS,
    )
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// Nombre de mots (suites contenant au moins une lettre ou un chiffre).
pub fn word_count(markdown: &str) -> usize {
    markdown.split_whitespace().filter(|w| w.chars().any(char::is_alphanumeric)).count()
}
