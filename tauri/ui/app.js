// .md Companion — interface (onglets, plan, recherche, thèmes, menus, raccourcis).
// Chaque document s'affiche dans un iframe isolé (sandbox sans scripts) ; l'appli y accède
// pour la recherche, le zoom, le plan et l'interception des liens. Le mode édition est dans editor.js.

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const appWindow = window.__TAURI__.window.getCurrentWindow();
const dialog = window.__TAURI__.dialog;
const opener = window.__TAURI__.opener;

const IS_WINDOWS = navigator.userAgent.includes('Windows');
const IS_MAC = navigator.userAgent.includes('Mac');
const MARKDOWN_EXTENSIONS = ['md', 'markdown', 'mdown', 'mkd', 'mkdn', 'mdwn'];
const MIN_ZOOM = 0.3, MAX_ZOOM = 3;
const MIN_OUTLINE = 140, MAX_OUTLINE = 600, DEFAULT_OUTLINE = 230;
const MAX_RECENT = 10;
/** Couleurs d'accent proposées dans les Paramètres : teinte du thème clair et du thème sombre
    (contraste ≥ 4,5:1 sur la page dans les deux thèmes). */
const ACCENTS = [
  { id: 'encre', label: 'Bleu encre', light: '#2b3f63', dark: '#a8badb' },
  { id: 'sapin', label: 'Vert sapin', light: '#2f5d4e', dark: '#8cc3ad' },
  { id: 'canard', label: 'Bleu canard', light: '#1d5a60', dark: '#86c4c8' },
  { id: 'olive', label: 'Olive', light: '#575d1f', dark: '#c2c98a' },
  { id: 'prune', label: 'Prune', light: '#5e3557', dark: '#d6abcf' },
  { id: 'bordeaux', label: 'Bordeaux', light: '#7b2d35', dark: '#dc9aa1' },
  { id: 'sienne', label: 'Terre de Sienne', light: '#8f4420', dark: '#e6a07a' },
  { id: 'graphite', label: 'Graphite', light: '#2b2926', dark: '#e8e3da' },
];

const $ = (id) => document.getElementById(id);

const settings = {
  theme: 'system',
  accent: 'encre',
  restoreSession: true,
  autoReload: true,
  zoom: 1,
  showOutline: false,
  outlineWidth: DEFAULT_OUTLINE,
  matchCase: false,
  markdownPreview: false,   // mode Markdown : aperçu à droite de la saisie
  layout: 'top',            // menus en haut (ruban) ou sur le côté ('side')
  railExpanded: false,      // barre verticale avec libellés
  defaultView: 'visual',    // affichage d'un document à l'ouverture : 'visual' ou 'markdown' (source)
  recentFiles: [],
  openFiles: [],
  activeIndex: -1,
};

/** Documents ouverts, dans l'ordre des onglets. */
const docs = [];
let active = null;
let statusMessage = null;
let statusTimer = null;
const reloadTimers = new Map();

// ---------------------------------------------------------------- Réglages

async function loadSettings() {
  const saved = await invoke('load_settings');
  if (saved && typeof saved === 'object') Object.assign(settings, saved);
  delete settings.showPreview;   // ancien réglage (2.1.1–2.1.2), coché par défaut ; remplacé par markdownPreview
}

let saveTimer = null;
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSettings, 300);
}

/**
 * Écrit les réglages tout de suite. Appelé aussi à la fermeture : sinon l'écriture différée de saveSettings
 * n'a jamais lieu (cas d'un document enregistré depuis la question « Enregistrer les modifications ? »,
 * qui n'apparaissait alors pas dans les récents au lancement suivant).
 */
async function flushSettings() {
  clearTimeout(saveTimer);
  const saved = docs.filter((d) => d.path);   // les nouveaux documents non enregistrés ne sont pas rouverts
  settings.openFiles = saved.map((d) => d.path);
  settings.activeIndex = saved.indexOf(active);
  await invoke('save_settings', { settings }).catch(console.error);
}

function addRecent(path) {
  settings.recentFiles = [path, ...settings.recentFiles.filter((p) => !samePath(p, path))].slice(0, MAX_RECENT);
  missingRecent.delete(path);
}

/** Fichiers récents introuvables sur disque (vérifiés en arrière-plan par checkRecent). */
let missingRecent = new Set();

function removeRecent(predicate) {
  settings.recentFiles = settings.recentFiles.filter((p) => !predicate(p));
  renderRecent();
  saveSettings();
}

/** Effacer toute la liste : on demande d'abord, rien ne permet de la retrouver ensuite. */
async function clearRecent() {
  const choice = await askChoice({
    title: 'Effacer la liste des récents ?',
    message: 'Les fichiers eux-mêmes ne sont pas touchés : seule la liste est vidée.',
    buttons: [{ id: 'clear', label: 'Effacer la liste' }, { id: 'cancel', label: 'Annuler', primary: true }],
  });
  if (choice === 'clear') removeRecent(() => true);
}

async function checkRecent() {
  const exists = await invoke('paths_exist', { paths: settings.recentFiles }).catch(() => null);
  if (!exists) return;
  const missing = new Set(settings.recentFiles.filter((_, i) => !exists[i]));
  if ([...missing].join('\n') === [...missingRecent].join('\n')) return;
  missingRecent = missing;
  renderRecent(false);
}

// ---------------------------------------------------------------- Chemins

function samePath(a, b) {
  if (!a || !b) return false;
  return IS_WINDOWS ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function fileName(path) {
  return path.split(/[\\/]/).pop();
}

/** Dossier d'un chemin, abrégé par le milieu (« C:\…\Documents\Projets ») au-delà de max caractères. */
function shortDir(path, max) {
  const dir = path.slice(0, Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')));
  if (dir.length <= max) return dir;
  const sep = dir.includes('\\') ? '\\' : '/';
  const parts = dir.split(sep);
  let tail = parts.pop();
  while (parts.length > 1 && parts[0].length + tail.length + parts.at(-1).length + 4 <= max) tail = parts.pop() + sep + tail;
  return `${parts[0]}${sep}…${sep}${tail}`;
}

/** Les deux derniers dossiers d'un chemin, pour le titre du bandeau : « Documents · Notes ». */
function parentFolders(path) {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.slice(-3, -1).join(' · ');
}

function isMarkdown(path) {
  return MARKDOWN_EXTENSIONS.includes((path.split('.').pop() || '').toLowerCase());
}

/** Préfixe des URL du protocole mdfile (les ressources locales des documents). */
const MDFILE_ROOT = IS_WINDOWS ? 'http://mdfile.localhost/' : 'mdfile://localhost/';

/** URL de base d'un document : ses images et liens relatifs se résolvent depuis son dossier. */
function baseHref(path) {
  const dir = path.replace(/\\/g, '/').replace(/[^/]*$/, '');
  return MDFILE_ROOT + dir.replace(/^\//, '').split('/').map(encodeURIComponent).join('/');
}

/** URL mdfile → chemin local (null si l'URL n'est pas locale). */
function pathFromUrl(url) {
  if (!url.startsWith(MDFILE_ROOT)) return null;
  const rest = decodeURIComponent(new URL(url).pathname);
  return IS_WINDOWS ? rest.replace(/^\//, '').replace(/\//g, '\\') : rest;
}

// ---------------------------------------------------------------- Documents

async function openDocument(path, activate = true, silent = false) {
  const existing = docs.find((d) => samePath(d.path, path));
  if (existing) {
    if (activate) setActive(existing);
    return;
  }
  let data;
  try {
    data = await withBusy(invoke('open_document', { path, baseHref: baseHref(path) }));
  } catch (error) {
    settings.recentFiles = settings.recentFiles.filter((p) => !samePath(p, path));
    renderRecent();
    // Session restaurée : un fichier déplacé ou supprimé entre-temps est simplement ignoré.
    if (!silent) await inform('Ouverture impossible', `${error}\nIl a été retiré de la liste des récents.`);
    return;
  }

  const doc = {
    path, name: data.name, markdown: data.markdown, headings: data.headings, words: data.words,
    encoding: data.encoding, format: data.format, lossy: data.lossy,
  };
  attachDocument(doc, data.html, activate);
}

/** Ajoute un document (lu sur disque ou nouveau) : vue de lecture, onglet, surveillance du fichier. */
function attachDocument(doc, html, activate = true) {
  doc.view = settings.defaultView === 'markdown' ? 'markdown' : 'visual';
  doc.frame = document.createElement('iframe');
  // Pas de scripts dans le document ; allow-same-origin permet à l'appli d'y accéder, allow-modals d'imprimer.
  doc.frame.setAttribute('sandbox', 'allow-same-origin allow-modals');
  doc.frame.title = `Document : ${doc.name}`;
  doc.frame.hidden = true;
  doc.frame.addEventListener('load', () => setupFrame(doc));
  doc.frame.srcdoc = html;
  $('views').append(doc.frame);

  doc.tab = buildTab(doc);
  $('tab-list').append(doc.tab);
  docs.push(doc);

  if (doc.path) {
    invoke('watch_file', { path: doc.path }).catch(console.error);
    addRecent(doc.path);
  }
  if (activate || !active) setActive(doc);
  else updateChrome();
  saveSettings();
}

/** Recharge un document depuis le disque en conservant la position de lecture. */
async function reloadDocument(doc) {
  if (!doc.path) return;
  try {
    const data = await invoke('open_document', { path: doc.path, baseHref: baseHref(doc.path) });
    doc.scrollRestore = doc.frame.contentWindow?.scrollY ?? 0;
    Object.assign(doc, {
      markdown: data.markdown, headings: data.headings, words: data.words,
      encoding: data.encoding, format: data.format, lossy: data.lossy, externalConflict: false,
    });
    deleteDraft(doc);
    doc.frame.srcdoc = data.html;
    doc.frameStale = false;
    if (doc.editor) {
      doc.loading = true;
      doc.editor.setMarkdown(data.markdown, false);
      doc.markdownBeforeVisual = data.markdown;
      doc.changedInKind = false;
      setTimeout(() => { doc.loading = false; });
    }
    doc.dirty = false;
    updateChrome();
  } catch (error) {
    showStatusMessage(String(error));
  }
}

/** Ferme un onglet (après confirmation s'il est modifié) ; renvoie false si l'utilisateur a annulé. */
async function closeDocument(doc) {
  if (!(await confirmClose(doc))) return false;
  const index = docs.indexOf(doc);
  if (index < 0) return true;
  deleteDraft(doc);
  docs.splice(index, 1);
  doc.tab.remove();
  doc.frame.remove();
  doc.editor?.destroy();
  doc.editorEl?.remove();
  if (doc.path) invoke('unwatch_file', { path: doc.path }).catch(console.error);
  if (active === doc) {
    active = null;
    if (docs.length) setActive(docs[Math.min(index, docs.length - 1)]);
  }
  updateChrome();
  saveSettings();
  if (document.activeElement === document.body) (active?.tab ?? $('empty').querySelector('button'))?.focus();
  return true;
}

async function closeAll(except = null) {
  for (const doc of [...docs]) {
    if (doc !== except && !(await closeDocument(doc))) return;
  }
}

function setActive(doc) {
  if (active && active !== doc) clearSearch(active);
  active = doc;
  updateChrome();
  if (doc?.editing) refitEditorToolbar();
  if (searchText()) runSearch();
  saveSettings();
}

/**
 * Onglet : rôle « tab » pour les lecteurs d'écran ; au clavier, seul l'onglet actif reçoit Tab,
 * les flèches passent d'un onglet à l'autre, Suppr ferme, Maj+F10 ouvre le menu.
 */
function buildTab(doc) {
  const tab = document.createElement('div');
  tab.className = 'tab';
  tab.setAttribute('role', 'tab');
  tab.setAttribute('aria-keyshortcuts', 'Delete Control+W');
  tab.title = doc.path ?? 'Nouveau document, pas encore enregistré';
  tab.innerHTML = `${icon('file')}<span class="tab-name"></span><span class="tab-dirty" aria-hidden="true"></span>`
    // Croix pour la souris seulement : un bouton dans un role="tab" serait un contrôle imbriqué (WCAG 4.1.2) ;
    // au clavier l'onglet se ferme avec Suppr ou Ctrl+W (aria-keyshortcuts).
    + `<span class="tab-close" aria-hidden="true" title="Fermer (Ctrl+W)">${icon('close')}</span>`;
  tab.querySelector('.tab-name').textContent = doc.name;
  tab.addEventListener('mousedown', (e) => { if (e.button === 0 && !e.target.closest('.tab-close')) setActive(doc); });
  tab.addEventListener('auxclick', (e) => { if (e.button === 1) closeDocument(doc); });
  tab.querySelector('.tab-close').addEventListener('click', () => closeDocument(doc));
  const openTabMenu = (x, y) => showMenu([
    { label: 'Fermer', key: 'Ctrl+W', run: () => closeDocument(doc) },
    { label: 'Fermer les autres onglets', disabled: docs.length < 2, run: () => closeAll(doc) },
    '-',
    { label: 'Recharger', disabled: !doc.path, run: () => reloadWithConfirm(doc) },
    { label: 'Copier le chemin', disabled: !doc.path, run: () => copyText(doc.path) },
    { label: revealLabel(), disabled: !doc.path, run: () => opener.revealItemInDir(doc.path) },
  ], x, y, { trigger: tab });
  tab.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (e.button === 2) openTabMenu(e.clientX, e.clientY);
  });
  tab.addEventListener('keydown', (e) => {
    const index = docs.indexOf(doc);
    const go = (target) => {
      e.preventDefault();
      if (!target) return;
      setActive(target);
      target.tab.focus();
    };
    if (e.key === 'ArrowRight') return go(docs[(index + 1) % docs.length]);
    if (e.key === 'ArrowLeft') return go(docs[(index - 1 + docs.length) % docs.length]);
    if (e.key === 'Home') return go(docs[0]);
    if (e.key === 'End') return go(docs.at(-1));
    if (e.key === 'Delete') { e.preventDefault(); return closeDocument(doc); }
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      e.preventDefault();
      const rect = tab.getBoundingClientRect();
      openTabMenu(rect.left, rect.bottom + 2);
    }
  });
  return tab;
}

/** Prépare un document affiché : thème, zoom, liens, raccourcis, recherche. */
function setupFrame(doc) {
  const frameDoc = doc.frame.contentDocument;
  if (!frameDoc) return;
  applyThemeTo(frameDoc);
  frameDoc.documentElement.style.zoom = settings.zoom;

  frameDoc.addEventListener('click', (e) => {
    const link = e.target.closest('a[href]');
    if (!link) return;
    const href = link.getAttribute('href');
    if (href.startsWith('#')) {
      e.preventDefault();
      frameDoc.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView();
      return;
    }
    e.preventDefault();
    followLink(link.href);
  });
  frameDoc.addEventListener('keydown', handleKey);
  frameDoc.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    setZoom(e.deltaY < 0 ? 0.1 : -0.1);
  }, { passive: false });
  frameDoc.addEventListener('mousedown', () => closeMenus());
  frameDoc.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const rect = doc.frame.getBoundingClientRect();
    showMenu(readingMenuItems(doc, e.target), rect.left + e.clientX, rect.top + e.clientY);
  });
  doc.frame.contentWindow.addEventListener('scroll', () => {
    if (doc !== active || doc.outlineFrame) return;
    doc.outlineFrame = requestAnimationFrame(() => { doc.outlineFrame = 0; markCurrentHeading(); });
  }, { passive: true });

  if (doc.scrollRestore) {
    doc.frame.contentWindow.scrollTo(0, doc.scrollRestore);
    doc.scrollRestore = 0;
  }
  if (doc === active) {
    renderOutline();
    updateStatus();
    if (searchText()) runSearch();
  }
}

/** Menu clic droit de la lecture : celui de l'application, pas celui du moteur web. */
function readingMenuItems(doc, target) {
  const frameDoc = doc.frame.contentDocument;
  const selection = frameDoc.getSelection()?.toString().trim() ?? '';
  const link = target.closest?.('a[href]');
  const short = selection.length > 24 ? `${selection.slice(0, 24)}…` : selection;
  return [
    { label: 'Copier', icon: 'copy', key: 'Ctrl+C', disabled: !selection, run: () => copyText(selection) },
    { label: 'Tout sélectionner', key: 'Ctrl+A', run: () => frameDoc.getSelection().selectAllChildren(frameDoc.body) },
    ...(link ? [{ label: 'Copier l’adresse du lien', run: () => copyText(link.href) }] : []),
    '-',
    {
      label: selection ? `Rechercher « ${short} »` : 'Rechercher…', icon: 'search', key: 'Ctrl+F',
      run: () => {
        if (selection) $('search-input').value = selection.split('\n')[0];
        focusSearch();
        runSearch();
      },
    },
    { label: 'Modifier', icon: 'pencil', key: 'Ctrl+E', run: () => setEditMode(doc, true) },
    { label: 'Imprimer…', icon: 'print', key: 'Ctrl+P', run: printActive },
  ];
}

/** Liens : .md → nouvel onglet, web → navigateur, autres fichiers locaux → dossier. */
async function followLink(url) {
  const local = pathFromUrl(url);
  if (local) {
    const clean = local.replace(/#.*$/, '');
    if (isMarkdown(clean)) openDocument(clean);
    else opener.revealItemInDir(clean).catch(() => {});
    return;
  }
  if (/^(https?|mailto):/i.test(url)) opener.openUrl(url);
}

// ---------------------------------------------------------------- Affichage

function updateChrome() {
  const has = docs.length > 0;
  $('tabs').hidden = !has;
  $('empty').hidden = has;
  const showSource = !!active && !active.editing && active.view === 'markdown';
  $('source-view').hidden = !showSource;
  if (showSource) renderSource(active);
  for (const doc of docs) {
    doc.frame.hidden = doc !== active || !!doc.editing || showSource;
    if (doc.editorEl) doc.editorEl.hidden = doc !== active || !doc.editing;
    doc.tab.classList.toggle('active', doc === active);
    doc.tab.classList.toggle('dirty', !!doc.dirty);
    doc.tab.setAttribute('aria-selected', String(doc === active));
    doc.tab.tabIndex = doc === active ? 0 : -1;
    doc.tab.setAttribute('aria-label', doc.dirty ? `${doc.name}, modifié` : doc.name);
  }
  active?.tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  document.title = active ? `${active.dirty ? '• ' : ''}${active.name} — .md Companion` : '.md Companion';
  appWindow.setTitle(document.title).catch(() => {});   // barre des tâches
  const editing = !!active?.editing;
  // Modifier / Terminer : l'action principale, toujours libellée.
  const edit = $('btn-edit');
  edit.hidden = !active;
  edit.querySelector('[data-icon]').innerHTML = icon(editing ? 'check' : 'pencil');
  edit.querySelector('.lbl').textContent = editing ? 'Terminer' : 'Modifier';
  edit.title = `${editing ? 'Terminer : revenir en lecture' : 'Modifier le document'} (Ctrl+E)`;
  // Enregistrer garde sa place ; grisé s'il n'y a rien à enregistrer, en couleur d'accent sinon.
  const canSave = !!active && (active.dirty || !active.path);
  setDisabled($('btn-save'), !canSave);
  $('btn-save').classList.toggle('accent', !!active?.dirty);
  $('btn-save').title = active?.dirty ? 'Enregistrer les modifications (Ctrl+S)' : 'Enregistrer (Ctrl+S) — aucune modification';
  // Nom du document au centre du bandeau, dossier au-dessus.
  $('doc-title').hidden = !active;
  $('doc-title').classList.toggle('dirty', !!active?.dirty);
  $('doc-name').textContent = active?.name ?? '';
  $('doc-dir').textContent = active ? (active.path ? parentFolders(active.path) : 'Pas encore enregistré') : '';
  $('doc-title').title = active?.path ?? '';
  // Sans document, les commandes qui portent sur un document sont grisées.
  for (const el of document.querySelectorAll('.ribbon [data-action="print"], #btn-export, #btn-outline')) {
    setDisabled(el, !active);
  }
  // En lecture, un seul bouton « Source » (à bascule) ; en édition, Visuel / Source choisit l'éditeur.
  const view = shownView(active);
  $('view-switch').hidden = !active;
  $('view-switch').classList.toggle('single', !editing);
  $('view-visual').hidden = !editing;
  setPressed($('view-visual'), view === 'visual');
  setPressed($('view-markdown'), view === 'markdown');
  $('view-markdown').title = editing ? 'Source : éditer le texte Markdown (Ctrl+Maj+M)'
    : view === 'markdown' ? 'Revenir au visuel (Ctrl+Maj+M)' : 'Afficher la source Markdown (Ctrl+Maj+M)';
  updateRail();
  updateOverflow();
  $('search').hidden = !active;
  $('search').title = active ? `Rechercher dans ${active.name}` : '';
  applyOutlineLayout();
  renderOutline();
  renderRecent();
  updateStatus();
  updateSearchUi();
}

function updateStatus() {
  const zoom = `${Math.round(settings.zoom * 100)}\u00a0%`;
  $('zoom-label').textContent = zoom;
  $('status-zoom').hidden = !active;
  const where = active ? active.path ?? 'Nouveau document, pas encore enregistré' : 'Aucun document ouvert';
  const state = active?.externalConflict ? ' — modifié aussi par un autre programme'
    : active?.dirty ? ' — modifié (Ctrl+S pour enregistrer)' : '';
  $('status-path').textContent = statusMessage ?? `${where}${state}`;
  $('status-icon').hidden = !active && !statusMessage;
  if (!active) {
    $('status-words').textContent = $('status-encoding').textContent = '';
    return;
  }
  const words = active.words;
  const reading = words < 200 ? 'moins d’une minute de lecture' : `${Math.ceil(words / 230)}\u00a0min de lecture`;
  $('status-words').textContent = `${words.toLocaleString('fr-FR')}\u00a0${words > 1 ? 'mots' : 'mot'} · ${reading}`;
  // L'encodage n'est signalé que s'il sort de l'ordinaire (UTF-8 sans BOM).
  $('status-encoding').textContent = active.encoding === 'UTF-8' ? '' : active.encoding;
  $('status-encoding').title = active.encoding === 'UTF-8' ? '' : 'Encodage du fichier, conservé à l’enregistrement';
}

function showStatusMessage(message) {
  statusMessage = message;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { statusMessage = null; updateStatus(); }, 4000);
  updateStatus();
  announce(message);
}

/** Annonce aux lecteurs d'écran (région « live », invisible à l'écran). */
function announce(text) {
  const region = $('live');
  region.textContent = '';
  requestAnimationFrame(() => { region.textContent = text; });
}

/** Bouton bascule : état visible (classe on) et annoncé (aria-pressed). */
function setPressed(el, on) {
  el.classList.toggle('on', on);
  el.setAttribute('aria-pressed', String(on));
}

/** Commande indisponible : grisée et annoncée comme telle, mais toujours atteignable au clavier. */
function setDisabled(el, disabled) {
  el.classList.toggle('disabled', disabled);
  if (disabled) el.setAttribute('aria-disabled', 'true');
  else el.removeAttribute('aria-disabled');
}

function renderRecent(check = true) {
  const list = $('recent-list');
  list.replaceChildren();
  for (const path of settings.recentFiles) {
    const missing = missingRecent.has(path);
    const item = document.createElement('li');
    item.className = 'recent-item' + (missing ? ' missing' : '');
    item.title = missing ? `Introuvable : ${path}` : path;
    item.tabIndex = 0;
    item.innerHTML = `<span class="ri-icon">${icon(missing ? 'fileOff' : 'file')}</span>`
      + '<span class="ri-text"><span class="ri-name"></span><span class="ri-dir"></span></span>'
      + `<button class="ri-remove" title="Retirer de la liste">${icon('close')}</button>`;
    item.querySelector('.ri-name').textContent = fileName(path);
    item.querySelector('.ri-dir').textContent = (missing ? 'Introuvable · ' : '') + shortDir(path, 72);
    item.setAttribute('role', 'button');
    item.setAttribute('aria-label', missing ? `${fileName(path)}, introuvable` : `Ouvrir ${fileName(path)}`);
    item.addEventListener('click', () => openDocument(path));
    item.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDocument(path); } });
    item.querySelector('.ri-remove').setAttribute('aria-label', `Retirer ${fileName(path)} de la liste`);
    item.querySelector('.ri-remove').addEventListener('click', (e) => {
      e.stopPropagation();
      removeRecent((p) => p === path);
    });
    list.append(item);
  }
  $('recent').hidden = settings.recentFiles.length === 0;
  if (check) checkRecent();
}

// ---------------------------------------------------------------- Plan

function applyOutlineLayout() {
  const visible = docs.length > 0 && settings.showOutline;
  $('outline').hidden = $('splitter').hidden = !visible;
  $('outline').style.width = `${clamp(settings.outlineWidth, MIN_OUTLINE, MAX_OUTLINE)}px`;
  setPressed($('btn-outline'), visible);
}

function renderOutline() {
  const list = $('outline-list');
  list.replaceChildren();
  const headings = active?.headings ?? [];
  const top = headings.length ? Math.min(...headings.map((h) => h.level)) : 1;
  for (const [index, heading] of headings.entries()) {
    const item = document.createElement('li');
    const link = document.createElement('button');
    link.className = 'outline-link' + (heading.level === top ? ' top' : '');
    link.textContent = heading.text;
    link.title = heading.text;
    link.style.paddingLeft = `${10 + (heading.level - top) * 14}px`;
    link.addEventListener('click', () => {
      if (active?.editing) scrollEditorToHeading(active, index);
      else if (active?.view === 'markdown') scrollSourceToHeading(index);
      else active?.frame.contentDocument?.getElementById(heading.id)?.scrollIntoView();
    });
    item.append(link);
    list.append(item);
  }
  $('outline-empty').hidden = headings.length > 0;
  markCurrentHeading();
}

/** Plan : met en évidence la section en cours de lecture (vue Visuel). */
function markCurrentHeading() {
  const list = $('outline-list');
  const links = list.querySelectorAll('.outline-link');
  const frameDoc = active && !active.editing && active.view !== 'markdown' ? active.frame.contentDocument : null;
  let current = -1;
  if (frameDoc && links.length) {
    // Dernier titre passé au-dessus de 96 px : les titres sont dans l'ordre du document,
    // une recherche dichotomique suffit (rapide même avec des centaines de titres).
    const top = (i) => frameDoc.getElementById(active.headings[i].id)?.getBoundingClientRect().top ?? Infinity;
    let lo = 0, hi = active.headings.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (top(mid) <= 96) { current = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (current < 0) current = 0;
  }
  const key = `${links.length}:${current}`;
  if (list.dataset.current === key) return;
  list.dataset.current = key;
  for (const [i, link] of links.entries()) {
    link.classList.toggle('current', i === current);
    if (i === current) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}

function toggleOutline() {
  settings.showOutline = !settings.showOutline;
  applyOutlineLayout();
  renderOutline();
  updateRail();
  saveSettings();
}

function setupSplitter() {
  const splitter = $('splitter');
  splitter.addEventListener('pointerdown', (e) => {
    splitter.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
  });
  splitter.addEventListener('pointermove', (e) => {
    if (!document.body.classList.contains('resizing')) return;
    settings.outlineWidth = clamp(e.clientX - $('outline').getBoundingClientRect().left, MIN_OUTLINE, MAX_OUTLINE);
    applyOutlineLayout();
  });
  splitter.addEventListener('pointerup', (e) => {
    splitter.releasePointerCapture(e.pointerId);
    document.body.classList.remove('resizing');
    saveSettings();
  });
  splitter.addEventListener('dblclick', () => {
    settings.outlineWidth = DEFAULT_OUTLINE;
    applyOutlineLayout();
    saveSettings();
  });
}

// ---------------------------------------------------------------- Recherche

const search = { hits: [], index: -1 };

function searchText() {
  return $('search-input').value;
}

function clearSearch(doc = active) {
  for (const root of [doc?.frame.contentDocument?.body, $('source-view')]) {
    if (!root) continue;
    for (const mark of root.querySelectorAll('mark.mdc-hit')) mark.replaceWith(root.ownerDocument.createTextNode(mark.textContent));
    root.normalize();
  }
  clearEditorHighlights();
  search.hits = [];
  search.index = -1;
}

function clearEditorHighlights() {
  if (typeof CSS === 'undefined' || !CSS.highlights) return;
  CSS.highlights.delete('mdc-hit');
  CSS.highlights.delete('mdc-active');
}

/** Zone où chercher : le document rendu, sa source en vue Markdown, ou le texte de l'éditeur en édition. */
function searchRoot() {
  if (!active) return null;
  if (active.editing) {
    const kind = active.editor?.isWysiwygMode() ? 'ww' : 'md';
    return active.editorEl?.querySelector(`.toastui-editor-${kind}-container .ProseMirror`) ?? null;
  }
  return active.view === 'markdown' ? $('source-view') : active.frame.contentDocument?.body;
}

/**
 * Recherche dans l'éditeur : on ne touche pas au DOM de l'éditeur (il le réécrirait ou y verrait une
 * modification). Les occurrences sont repérées par des Range et surlignées avec l'API CSS Custom Highlight.
 */
function runEditorSearch(text, root) {
  const needle = settings.matchCase ? text : text.toLocaleLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const value = node.nodeValue;
    const haystack = settings.matchCase ? value : value.toLocaleLowerCase();
    let at = haystack.indexOf(needle);
    while (at >= 0) {
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + text.length);
      search.hits.push(range);
      at = haystack.indexOf(needle, at + text.length);
    }
  }
  if (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined') {
    CSS.highlights.set('mdc-hit', new Highlight(...search.hits));
  }
  if (search.hits.length) selectHit(0);
}

/** Surligne toutes les occurrences dans le document actif et sélectionne la première. */
function runSearch() {
  clearSearch();
  const text = searchText();
  const root = searchRoot();
  if (text && root && active.editing) {
    runEditorSearch(text, root);
    return updateSearchUi();
  }
  const frameDoc = root?.ownerDocument;
  if (text && root) {
    const needle = settings.matchCase ? text : text.toLocaleLowerCase();
    const walker = frameDoc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement.closest('style, script') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const value = node.nodeValue;
      const haystack = settings.matchCase ? value : value.toLocaleLowerCase();
      let at = haystack.indexOf(needle);
      if (at < 0) continue;
      const fragment = frameDoc.createDocumentFragment();
      let last = 0;
      while (at >= 0) {
        fragment.append(value.slice(last, at));
        const mark = frameDoc.createElement('mark');
        mark.className = 'mdc-hit';
        mark.textContent = value.slice(at, at + text.length);
        fragment.append(mark);
        search.hits.push(mark);
        last = at + text.length;
        at = haystack.indexOf(needle, last);
      }
      fragment.append(value.slice(last));
      node.replaceWith(fragment);
    }
    if (search.hits.length) selectHit(0);
  }
  updateSearchUi();
}

function selectHit(index) {
  search.hits[search.index]?.classList?.remove('mdc-active');
  search.index = (index + search.hits.length) % search.hits.length;
  const hit = search.hits[search.index];
  if (hit instanceof Range) {   // recherche dans l'éditeur
    if (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined') {
      const current = new Highlight(hit);
      current.priority = 1;
      CSS.highlights.set('mdc-active', current);
    }
    hit.startContainer.parentElement?.scrollIntoView({ block: 'center' });
  } else {
    hit.classList.add('mdc-active');
    hit.scrollIntoView({ block: 'center' });
  }
  updateSearchUi();
}

function findNext(backwards = false) {
  if (search.hits.length) selectHit(search.index + (backwards ? -1 : 1));
}

function updateSearchUi() {
  const hasText = searchText().length > 0;
  const none = hasText && search.hits.length === 0;
  $('search').classList.toggle('has-text', hasText);
  $('search').classList.toggle('no-hit', none);
  $('search-count').textContent = !hasText ? '' : none ? 'Aucun résultat' : `${search.index + 1}/${search.hits.length}`;
  setPressed($('btn-case'), settings.matchCase);
  // Annonce du nombre de résultats une fois la saisie terminée.
  clearTimeout(search.announceTimer);
  if (hasText) {
    const n = search.hits.length;
    search.announceTimer = setTimeout(() => announce(n ? `${n} résultat${n > 1 ? 's' : ''}` : 'Aucun résultat'), 700);
  }
}

function focusSearch() {
  $('search-input').focus();
  $('search-input').select();
}

function toggleMatchCase() {
  settings.matchCase = !settings.matchCase;
  runSearch();
  saveSettings();
}

// ---------------------------------------------------------------- Zoom et thème

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function setZoom(delta) {
  settings.zoom = delta === null ? 1 : clamp(Math.round((settings.zoom + delta) * 100) / 100, MIN_ZOOM, MAX_ZOOM);
  for (const doc of docs) {
    const root = doc.frame.contentDocument?.documentElement;
    if (root) root.style.zoom = settings.zoom;
  }
  $('source-view').style.zoom = settings.zoom;
  updateStatus();
  saveSettings();
}

function isDark() {
  return settings.theme === 'dark' || (settings.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
}

function currentAccent() {
  return ACCENTS.find((a) => a.id === settings.accent) ?? ACCENTS[0];
}

function applyThemeTo(targetDocument) {
  const root = targetDocument.documentElement;
  if (settings.theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = settings.theme;
  const accent = currentAccent();
  root.style.setProperty('--accent-light', accent.light);
  root.style.setProperty('--accent-dark', accent.dark);
}

function applyTheme() {
  applyThemeTo(document);
  for (const doc of docs) if (doc.frame.contentDocument) applyThemeTo(doc.frame.contentDocument);
  appWindow.setTheme(settings.theme === 'system' ? null : settings.theme).catch(() => {});
  if (IS_WINDOWS) invoke('set_frame_color', { dark: isDark(), color: isDark() ? currentAccent().dark : currentAccent().light });
  applyEditorTheme();
}

// ---------------------------------------------------------------- Actions

async function showOpenDialog() {
  const selection = await dialog.open({
    multiple: true,
    title: 'Ouvrir des documents Markdown',
    filters: [
      { name: 'Documents Markdown', extensions: MARKDOWN_EXTENSIONS },
      { name: 'Tous les fichiers', extensions: ['*'] },
    ],
  });
  const paths = Array.isArray(selection) ? selection : selection ? [selection] : [];
  openFiles(paths);
}

/** Ouvre les fichiers l'un après l'autre, pour que les onglets gardent leur ordre. */
async function openFiles(paths, activeIndex = paths.length - 1, { silent = false } = {}) {
  for (const [i, path] of paths.entries()) {
    await openDocument(path, i === activeIndex, silent);
  }
}

/** Imprime la vue de lecture (on y revient si l'on était en édition). */
async function printActive() {
  if (!active) return;
  if (active.editing) await setEditMode(active, false);
  // En vue source, on imprime quand même le document mis en forme (affiché le temps de l'impression).
  active.frame.hidden = false;
  active.frame.contentWindow.print();
  updateChrome();
}

async function exportHtml() {
  if (!active) return;
  const destination = await dialog.save({
    title: 'Exporter en HTML',
    defaultPath: (active.path ?? active.name).replace(/\.[^.\\/]+$/, '') + '.html',
    filters: [{ name: 'Page web', extensions: ['html'] }],
  });
  if (!destination) return;
  try {
    await invoke('export_html', { markdown: currentMarkdown(active), title: active.name, destination });
    showStatusMessage(`HTML exporté : ${destination}`);
  } catch (error) {
    await inform('Export impossible', String(error));
  }
}

async function copyText(text) {
  await navigator.clipboard.writeText(text);
  showStatusMessage('Copié dans le presse-papiers.');
}

function revealLabel() {
  return IS_MAC ? 'Afficher dans le Finder' : IS_WINDOWS ? 'Afficher dans l’Explorateur' : 'Afficher dans le dossier';
}

/** Notation des raccourcis selon le système : ⌘ ⇧ ⌥ sur macOS, Ctrl Maj Alt ailleurs. */
function keyLabel(keys) {
  return IS_MAC ? keys.replace(/Ctrl/g, '⌘').replace(/Maj/g, '⇧').replace(/Alt/g, '⌥') : keys;
}

/** Raccourci pour quitter, selon les usages du système. */
const QUIT_KEY = IS_MAC ? 'Cmd+Q' : IS_WINDOWS ? 'Alt+F4' : 'Ctrl+Q';

const SHORTCUTS = [
  ['Ctrl+N', 'Nouveau document'],
  ['Ctrl+O', 'Ouvrir'],
  ['Ctrl+S', 'Enregistrer'],
  ['Ctrl+Maj+S', 'Enregistrer sous'],
  ['Ctrl+E', 'Modifier / Terminer'],
  ['Ctrl+Maj+M', 'Basculer entre Visuel et Source'],
  ['Ctrl+Maj+B', 'Étendre / réduire la barre de gauche'],
  ['Ctrl+W', 'Fermer l’onglet (ou Ctrl+F4, clic molette) ; sans onglet, fermer la fenêtre'],
  ['Ctrl+Maj+W', 'Fermer tous les onglets'],
  ['Ctrl+Tab', 'Onglet suivant (ou Ctrl+Pg suiv. ; Ctrl+Maj+Tab ou Ctrl+Pg préc. : précédent)'],
  ['F5', 'Recharger (ou Ctrl+R)'],
  ['Ctrl+P', 'Imprimer'],
  ['Ctrl+Maj+E', 'Exporter en PDF (via l’impression)'],
  ['Ctrl+Maj+C', 'Copier le chemin'],
  ['Ctrl+Maj+O', 'Afficher / masquer le plan'],
  ['Ctrl+F', 'Rechercher (Entrée / Maj+Entrée, F3 / Maj+F3)'],
  ['Alt+C', 'Respecter la casse'],
  [['Ctrl', '+'], 'Zoom avant (ou Ctrl+molette)'],
  [['Ctrl', '−'], 'Zoom arrière'],
  ['Ctrl+0', 'Taille réelle'],
  [['Ctrl', ','], 'Paramètres'],
  ['F1', 'Raccourcis clavier'],
  ...(IS_WINDOWS ? [] : [[QUIT_KEY, 'Quitter']]),
];

/** Raccourcis en deux colonnes (la boîte native du système ignore les tabulations). */
function showShortcuts() {
  closeMenus();
  const table = $('shortcuts-table');
  table.replaceChildren();
  for (const [keys, label] of SHORTCUTS) {
    const row = table.insertRow();
    const cell = row.insertCell();
    // Touches séparées par « + » (ou liste, quand la touche est elle-même « + »).
    for (const [i, key] of (Array.isArray(keys) ? keys : keys.split('+')).entries()) {
      if (i) cell.append('+');
      cell.append(Object.assign(document.createElement('kbd'), { textContent: keyLabel(key) }));
    }
    row.insertCell().textContent = label;
  }
  openModal($('shortcuts'), $('shortcuts').querySelector('.modal-btn'));
}

function closeShortcuts() {
  closeModal($('shortcuts'));
}

async function showAbout() {
  const version = await window.__TAURI__.app.getVersion();
  inform('À propos', `.md Companion — version ${version}\nLecteur et éditeur de documents Markdown.\n\nRendu Markdown : comrak\nÉditeur : Toast UI Editor (licence MIT)\nApplication : Tauri`);
}

const ACTIONS = {
  new: newDocument,
  open: showOpenDialog,
  save: () => saveDocument(active),
  'mode-read': () => setEditMode(active, false),
  'mode-edit': () => setEditMode(active, true),
  'mode-toggle': () => toggleEditMode(),
  'view-visual': () => setView('visual'),
  // En lecture, « Source » est une bascule : un second clic revient au document mis en forme.
  'view-markdown': () => setView(!active?.editing && shownView(active) === 'markdown' ? 'visual' : 'markdown'),
  'rail-toggle': toggleRail,
  settings: showSettings,
  shortcuts: showShortcuts,
  about: showAbout,
  reload: () => reloadWithConfirm(active),
  print: printActive,
  pdf: printActive,
  outline: toggleOutline,
  'find-next': () => findNext(false),
  'find-prev': () => findNext(true),
  'zoom-in': () => setZoom(0.1),
  'zoom-out': () => setZoom(-0.1),
  'zoom-reset': () => setZoom(null),
  minimize: () => appWindow.minimize(),
  maximize: () => appWindow.toggleMaximize(),
  close: () => appWindow.close(),
};

// ---------------------------------------------------------------- Menus

function recentItems() {
  return settings.recentFiles.length
    ? [
        ...settings.recentFiles.map((path) => {
          const missing = missingRecent.has(path);
          return {
            label: fileName(path), detail: (missing ? 'Introuvable · ' : '') + shortDir(path, 40),
            icon: missing ? 'fileOff' : 'file', missing, title: path, run: () => openDocument(path),
          };
        }),
        '-',
        { label: 'Retirer les fichiers introuvables', disabled: missingRecent.size === 0, run: () => removeRecent((p) => missingRecent.has(p)) },
        { label: 'Effacer la liste…', run: clearRecent },
      ]
    : [{ label: '(aucun)', disabled: true }];
}

function exportItems() {
  return [
    { label: 'En PDF (via l’impression)…', key: 'Ctrl+Maj+E', disabled: !active, run: printActive },
    { label: 'En HTML…', disabled: !active, run: exportHtml },
  ];
}

function burgerItems() {
  const hasPath = !!active?.path;
  return [
    { label: 'Nouveau document', icon: 'filePlus', key: 'Ctrl+N', run: newDocument },
    { label: 'Ouvrir…', icon: 'open', key: 'Ctrl+O', run: showOpenDialog },
    { label: 'Récents', icon: 'history', submenu: recentItems() },
    { label: 'Enregistrer', icon: 'save', key: 'Ctrl+S', disabled: !active, run: () => saveDocument(active) },
    { label: 'Enregistrer sous…', key: 'Ctrl+Maj+S', disabled: !active, run: () => saveDocument(active, true) },
    { label: 'Recharger', icon: 'refresh', key: 'F5', disabled: !hasPath, run: ACTIONS.reload },
    '-',
    {
      label: active?.editing ? 'Terminer' : 'Modifier', icon: active?.editing ? 'check' : 'pencil',
      key: 'Ctrl+E', disabled: !active, run: toggleEditMode,
    },
    {
      label: shownView(active) === 'markdown' ? 'Afficher le visuel' : 'Afficher la source', icon: shownView(active) === 'markdown' ? 'eye' : 'markdown',
      key: 'Ctrl+Maj+M', disabled: !active, run: toggleView,
    },
    '-',
    { label: 'Rechercher…', icon: 'search', key: 'Ctrl+F', disabled: !active, run: focusSearch },
    { label: 'Plan du document', icon: 'outline', key: 'Ctrl+Maj+O', checked: settings.showOutline, disabled: !active, run: toggleOutline },
    { label: 'Zoom', icon: 'zoomIn', disabled: !active, submenu: [
      { label: 'Zoom avant', key: 'Ctrl++', run: () => setZoom(0.1) },
      { label: 'Zoom arrière', key: 'Ctrl+−', run: () => setZoom(-0.1) },
      { label: 'Taille réelle', key: 'Ctrl+0', run: () => setZoom(null) },
    ] },
    '-',
    { label: 'Imprimer…', icon: 'print', key: 'Ctrl+P', disabled: !active, run: printActive },
    { label: 'Exporter', icon: 'export', submenu: exportItems() },
    ...(IS_WINDOWS ? [{ label: 'Ouvrir avec…', icon: 'openWith', disabled: !hasPath, run: () => invoke('open_with', { path: active.path }) }] : []),
    { label: revealLabel(), icon: 'folder', disabled: !hasPath, run: () => opener.revealItemInDir(active.path) },
    { label: 'Copier le chemin', icon: 'copy', key: 'Ctrl+Maj+C', disabled: !hasPath, run: () => copyText(active.path) },
    '-',
    { label: 'Fermer l’onglet', icon: 'close', key: 'Ctrl+W', disabled: !active, run: () => active && closeDocument(active) },
    { label: 'Fermer tous les onglets', key: 'Ctrl+Maj+W', run: () => closeAll() },
    '-',
    { label: 'Paramètres…', icon: 'settings', key: 'Ctrl+,', run: showSettings },
    { label: 'Raccourcis clavier', icon: 'keyboard', key: 'F1', run: showShortcuts },
    { label: 'À propos', icon: 'info', run: showAbout },
    '-',
    { label: 'Quitter', key: QUIT_KEY, run: () => appWindow.close() },
  ];
}

/**
 * Menus (☰, Exporter, flèche, onglet, clic droit) : utilisables à la souris et au clavier.
 * Flèches haut/bas, Début/Fin, lettre initiale ; flèche droite ouvre un sous-menu, gauche le referme ;
 * Entrée choisit ; Échap ferme et rend le focus au bouton qui avait ouvert le menu.
 */
const menuState = { trigger: null };

function buildMenu(container, items, isSubmenu) {
  container.replaceChildren();
  container.setAttribute('role', 'menu');
  container.tabIndex = -1;
  for (const item of items) {
    if (item === '-') {
      container.append(Object.assign(document.createElement('div'), { className: 'menu-sep', role: 'separator' }));
      continue;
    }
    const row = document.createElement('button');
    row.className = 'menu-item' + (item.disabled ? ' disabled' : '') + (item.detail ? ' two-line' : '') + (item.missing ? ' missing' : '');
    row.tabIndex = -1;
    row.setAttribute('role', item.checked !== undefined ? 'menuitemcheckbox' : 'menuitem');
    if (item.checked !== undefined) row.setAttribute('aria-checked', String(!!item.checked));
    if (item.disabled) row.setAttribute('aria-disabled', 'true');
    if (item.title) row.title = item.title;
    const leading = item.checked ? icon('check') : item.icon ? icon(item.icon) : '';
    row.innerHTML = `<span class="mi-icon">${leading}</span><span class="mi-label"></span>`
      + (item.key ? `<span class="mi-key">${keyLabel(item.key)}</span>` : '')
      + (item.submenu ? `<span class="mi-arrow">${icon('chevronRight')}</span>` : '');
    const label = row.querySelector('.mi-label');
    if (item.detail) {
      label.innerHTML = '<span class="mi-name"></span><span class="mi-detail"></span>';
      label.firstChild.textContent = item.label;
      label.lastChild.textContent = item.detail;
    } else {
      label.textContent = item.label;
    }
    row.addEventListener('mouseenter', () => row.focus({ preventScroll: true }));
    if (item.submenu) {
      row.setAttribute('aria-haspopup', 'menu');
      row.setAttribute('aria-expanded', 'false');
      row.addEventListener('mouseenter', () => openSubmenu(row, item.submenu, false));
      row.addEventListener('click', (e) => openSubmenu(row, item.submenu, e.detail === 0));
    } else {
      if (!isSubmenu) row.addEventListener('mouseenter', closeSubmenu);
      row.addEventListener('click', () => {
        if (item.disabled) return;
        closeMenus(true);
        item.run();
      });
    }
    container.append(row);
  }
}

function closeSubmenu() {
  $('submenu').hidden = true;
  for (const row of $('menu').querySelectorAll('.menu-item.open')) {
    row.classList.remove('open');
    row.setAttribute('aria-expanded', 'false');
  }
}

/**
 * Ouvre un menu. options.trigger : bouton qui l'a ouvert (focus rendu à la fermeture).
 * Ouvert au clavier, le menu sélectionne sa première ligne ; à la souris, il attend les flèches.
 */
function showMenu(items, x, y, { trigger = null, keyboard = false } = {}) {
  closeMenus();
  const menu = $('menu');
  buildMenu(menu, items, false);
  menu.hidden = false;
  placeMenu(menu, x, y);
  menuState.trigger = trigger ?? (document.activeElement !== document.body ? document.activeElement : null);
  if (trigger?.hasAttribute('aria-haspopup')) trigger.setAttribute('aria-expanded', 'true');
  if (keyboard) focusMenuItem(menu, 0);
  else menu.focus({ preventScroll: true });
}

function openSubmenu(row, items, focusFirst) {
  if (row.classList.contains('open') && !$('submenu').hidden) {
    if (focusFirst) focusMenuItem($('submenu'), 0);
    return;
  }
  closeSubmenu();
  row.classList.add('open');
  row.setAttribute('aria-expanded', 'true');
  const submenu = $('submenu');
  buildMenu(submenu, items, true);
  submenu.hidden = false;
  submenu.parentRow = row;
  const rect = row.getBoundingClientRect();
  placeMenu(submenu, rect.right + 2, rect.top - 4);
  if (focusFirst) focusMenuItem(submenu, 0);
}

function menuRows(menu) {
  return [...menu.querySelectorAll('.menu-item')];
}

function focusMenuItem(menu, index) {
  const rows = menuRows(menu);
  if (rows.length) rows[(index + rows.length) % rows.length].focus({ preventScroll: true });
}

function onMenuKey(e) {
  const menu = e.currentTarget;
  const rows = menuRows(menu);
  const current = rows.indexOf(document.activeElement);
  const isSub = menu.id === 'submenu';
  const handled = () => { e.preventDefault(); e.stopPropagation(); };
  switch (e.key) {
    case 'ArrowDown': handled(); return focusMenuItem(menu, current + 1);
    case 'ArrowUp': handled(); return focusMenuItem(menu, current < 0 ? -1 : current - 1);
    case 'Home': handled(); return focusMenuItem(menu, 0);
    case 'End': handled(); return focusMenuItem(menu, -1);
    case 'ArrowRight':
      if (rows[current]?.hasAttribute('aria-haspopup')) { handled(); rows[current].click(); }
      return;
    case 'ArrowLeft':
      if (isSub) { handled(); const parent = menu.parentRow; closeSubmenu(); parent?.focus(); }
      return;
    case 'Escape':
      handled();
      if (isSub) { const parent = menu.parentRow; closeSubmenu(); parent?.focus(); } else closeMenus(true);
      return;
    case 'Tab':
      handled();
      return closeMenus(true);
    default:
      // Première lettre : ligne suivante qui commence par cette lettre.
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const letter = e.key.toLocaleLowerCase();
        const start = current + 1;
        const match = [...rows.slice(start), ...rows.slice(0, start)]
          .find((r) => r.querySelector('.mi-name, .mi-label').textContent.trim().toLocaleLowerCase().startsWith(letter));
        if (match) { handled(); match.focus(); }
      }
  }
}

function placeMenu(menu, x, y) {
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - height - 4))}px`;
}

/** Ferme les menus ; restoreFocus : rend le focus au bouton qui les avait ouverts. */
function closeMenus(restoreFocus = false) {
  const wasOpen = !$('menu').hidden;
  $('menu').hidden = true;
  closeSubmenu();
  const trigger = menuState.trigger;
  menuState.trigger = null;
  if (trigger?.hasAttribute('aria-haspopup')) trigger.setAttribute('aria-expanded', 'false');
  if (wasOpen && restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true });
}

/** Ouvre le menu d'un bouton juste en dessous de lui (ou à sa droite pour la barre verticale). */
function openMenuFrom(button, items, e, beside = false) {
  e.stopPropagation();
  if (!$('menu').hidden && menuState.trigger === button) return closeMenus(true);
  const rect = button.getBoundingClientRect();
  showMenu(items, beside ? rect.right + 6 : rect.left, beside ? rect.top : rect.bottom + 4, { trigger: button, keyboard: e.detail === 0 });
}

// ---------------------------------------------------------------- Clavier

function handleKey(e) {
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const run = (fn) => { e.preventDefault(); fn(); };

  // Une fenêtre modale est ouverte : les raccourcis de l'application attendent qu'elle soit fermée.
  if (modalOpen()) {
    if (key === 'Escape' && !$('shortcuts').hidden) run(closeShortcuts);
    return;
  }
  if (key === 'Escape') {
    if (!$('menu').hidden) return run(() => closeMenus(true));
    if (document.activeElement === $('search-input')) {
      return run(() => { $('search-input').value = ''; runSearch(); $('search-input').blur(); });
    }
    return;
  }
  if (mod && e.shiftKey) {
    if (key === 's') return run(() => saveDocument(active, true));
    if (key === 'm') return run(toggleView);
    if (key === 'b') return run(toggleRail);
    if (key === 'w') return run(() => closeAll());
    if (key === 'e') return run(printActive);
    if (key === 'c') return run(() => active?.path && copyText(active.path));
    if (key === 'o') return run(toggleOutline);
    if (key === 'Tab') return run(() => cycleTab(-1));
  }
  if (mod && !e.shiftKey) {
    if (key === 'n') return run(newDocument);
    if (key === 's') return run(() => saveDocument(active));
    if (key === 'e') return run(toggleEditMode);
    if (key === 'o') return run(showOpenDialog);
    // Sans onglet ouvert, Ctrl+W ferme la fenêtre (usage des applications à onglets).
    if (key === 'w' || key === 'F4') return run(() => (active ? closeDocument(active) : appWindow.close()));
    if (key === 'p') return run(printActive);
    if (key === 'f') return run(focusSearch);
    if (key === '+' || key === '=') return run(() => setZoom(0.1));
    if (key === '-') return run(() => setZoom(-0.1));
    if (key === '0') return run(() => setZoom(null));
    if (key === 'Tab' || key === 'PageDown') return run(() => cycleTab(1));
    if (key === 'PageUp') return run(() => cycleTab(-1));
    if (key === 'r') return run(ACTIONS.reload);
    if (key === ',') return run(showSettings);
    if (key === 'q' && !IS_WINDOWS) return run(() => appWindow.close());
  }
  if (e.altKey && key === 'c') return run(toggleMatchCase);
  if (key === 'F5') return run(ACTIONS.reload);
  if (key === 'F3') return run(() => findNext(e.shiftKey));
  if (key === 'F1') return run(showShortcuts);
}

function cycleTab(direction) {
  if (docs.length < 2) return;
  setActive(docs[(docs.indexOf(active) + direction + docs.length) % docs.length]);
}

// ---------------------------------------------------------------- Démarrage

async function updateMaximizeButton() {
  const maximized = await appWindow.isMaximized();
  const button = $('btn-maximize');
  button.innerHTML = icon(maximized ? 'restore' : 'maximize');
  button.title = maximized ? 'Restaurer' : 'Agrandir';
}

/** Flèches de la rangée d'onglets : visibles seulement s'il reste des onglets coupés de ce côté. */
function updateTabScroll() {
  const list = $('tab-list');
  const max = list.scrollWidth - list.clientWidth;
  $('tab-scroll-left').hidden = !(list.scrollLeft > 1);
  $('tab-scroll-right').hidden = !(max > 1 && list.scrollLeft < max - 1);
}

function setupTabScroll() {
  const list = $('tab-list');
  const step = (dir) => list.scrollBy({ left: dir * Math.max(120, list.clientWidth * 0.7), behavior: 'smooth' });
  $('tab-scroll-left').addEventListener('click', () => step(-1));
  $('tab-scroll-right').addEventListener('click', () => step(1));
  list.addEventListener('scroll', updateTabScroll, { passive: true });
  // La molette fait défiler les onglets horizontalement.
  list.addEventListener('wheel', (e) => {
    if (e.deltaX || !e.deltaY) return;
    list.scrollLeft += e.deltaY;
    e.preventDefault();
  }, { passive: false });
  const observer = new ResizeObserver(updateTabScroll);   // fenêtre redimensionnée, flèches apparues/disparues
  observer.observe(list);
  new MutationObserver(() => { observer.disconnect(); observer.observe(list); updateTabScroll(); })
    .observe(list, { childList: true, subtree: true, characterData: true });
  updateTabScroll();
}

function wireUi() {
  document.body.classList.add(IS_WINDOWS ? 'windows' : IS_MAC ? 'macos' : 'linux');
  if (IS_MAC) $('search-hint').textContent = '⌘F';
  renderIcons();
  // Boutons à icône seule : nom accessible tiré de l'info-bulle, sans le raccourci entre parenthèses.
  for (const el of document.querySelectorAll('button[title]:not([aria-label])')) {
    if (!el.textContent.trim()) el.setAttribute('aria-label', el.title.replace(/\s*\([^)]*\)$/, ''));
  }

  for (const el of document.querySelectorAll('[data-action]')) {
    el.addEventListener('click', () => {
      if (el.getAttribute('aria-disabled') !== 'true') ACTIONS[el.dataset.action]?.();
    });
  }
  $('btn-menu').addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!$('menu').hidden && menuState.trigger === $('btn-menu')) return closeMenus(true);
    await checkRecent();   // signale les fichiers récents disparus depuis
    openMenuFrom($('btn-menu'), burgerItems(), e);
  });
  // Exporter (bandeau du haut) : même menu que dans la barre verticale et le menu ☰ (PDF, HTML).
  $('btn-export').addEventListener('click', (e) => {
    if ($('btn-export').classList.contains('disabled')) return;
    openMenuFrom($('btn-export'), exportItems(), e);
  });
  for (const menu of [$('menu'), $('submenu')]) menu.addEventListener('keydown', onMenuKey);
  setupTabScroll();
  $('recent-clear').addEventListener('click', clearRecent);
  setupRailFlyouts();
  setupSettings();
  for (const el of $('shortcuts').querySelectorAll('[data-close]')) el.addEventListener('click', closeShortcuts);
  $('shortcuts').addEventListener('mousedown', (e) => { if (e.target === $('shortcuts')) closeShortcuts(); });
  setupOverflow();
  document.addEventListener('mousedown', (e) => { if (!e.target.closest('.menu, #btn-menu, #btn-export, #btn-overflow, .rail-flyout')) closeMenus(); });
  document.addEventListener('keydown', handleKey);
  // Menu contextuel natif (copier, coller…) seulement dans les champs de saisie, l'éditeur et la vue Markdown
  // en lecture (la vue Visuel est un iframe : son menu natif n'est pas concerné par ce filtre).
  document.addEventListener('contextmenu', (e) => { if (!e.target.closest('input, .editor-pane, #source-view')) e.preventDefault(); });
  // Un lien cliqué dans l'aperçu de l'éditeur ne doit pas remplacer l'interface.
  document.addEventListener('click', (e) => { if (e.target.closest('.editor-pane a[href]')) e.preventDefault(); });
  window.addEventListener('blur', () => closeMenus());

  const input = $('search-input');
  input.addEventListener('input', runSearch);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); findNext(e.shiftKey); }
  });
  $('btn-case').addEventListener('click', toggleMatchCase);
  setupSplitter();

  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  if (IS_WINDOWS) {
    updateMaximizeButton();
    appWindow.onResized(updateMaximizeButton);
  }
}

async function start() {
  wireUi();
  await loadSettings();
  applyLayout();
  applyTheme();
  updateChrome();

  listen('open-files', (event) => openFiles(event.payload));
  listen('file-changed', (event) => {
    if (!settings.autoReload) return;
    const doc = docs.find((d) => samePath(d.path, event.payload));
    if (!doc || Date.now() < (doc.ignoreChangesUntil ?? 0)) return;
    // Les éditeurs écrivent souvent en plusieurs fois : on attend que ça se calme.
    clearTimeout(reloadTimers.get(doc));
    reloadTimers.set(doc, setTimeout(() => handleExternalChange(doc), 300));
  });
  appWindow.onDragDropEvent((event) => {
    if (event.payload.type !== 'drop') return;
    const paths = event.payload.paths;
    // En édition, une image glissée est insérée dans le document.
    if (active?.editing && paths.some(isImage)) insertImages(active, paths.filter(isImage));
    openFiles(paths.filter(isMarkdown));
  });
  // Fermeture de la fenêtre : proposer d'enregistrer les documents modifiés.
  appWindow.onCloseRequested(async (event) => {
    if (!(await confirmCloseAll())) return event.preventDefault();
    for (const doc of docs) deleteDraft(doc);   // fermeture voulue : plus rien à récupérer
    await flushSettings();   // récents et session à jour avant que la fenêtre soit détruite
  });

  try {
    if (settings.restoreSession && settings.openFiles.length) {
      await openFiles([...settings.openFiles], settings.activeIndex, { silent: true });
    }
    await openFiles(await invoke('take_initial_files'));
    await documentPainted(active);
  } finally {
    // La fenêtre, créée cachée à sa taille mémorisée, n'apparaît qu'une fois tout dessiné :
    // ni effet d'agrandissement, ni écran d'accueil ou fond blanc entrevu.
    requestAnimationFrame(() => requestAnimationFrame(() => invoke('show_window')));
  }
  // Modifications non enregistrées laissées par un plantage : proposées une fois la fenêtre affichée.
  setTimeout(offerDraftRecovery, 400);
}

/** Attend que le document actif soit chargé dans son iframe (au plus 1,5 s). */
function documentPainted(doc) {
  if (!doc || doc.frame.contentDocument?.readyState === 'complete' && doc.frame.contentDocument.body?.childElementCount) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    doc.frame.addEventListener('load', resolve, { once: true });
    setTimeout(resolve, 1500);
  });
}

start();
