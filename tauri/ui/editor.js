// .md Companion — mode édition : éditeur Toast UI (visuel ou Markdown), nouveaux documents, enregistrement.
// Chargé avant app.js, dont il utilise l'état et les fonctions (docs, active, invoke, updateChrome…).
//
// Garanties pour ne pas abîmer un document :
//  - tant qu'il n'est pas modifié, un document n'est jamais réécrit (currentMarkdown rend la source d'origine) ;
//  - avant d'ouvrir un document dans l'éditeur visuel, on vérifie que l'aller-retour Markdown → visuel → Markdown
//    donne le même rendu ; sinon il s'ouvre en mode Markdown, qui ne touche qu'à ce que l'on tape ;
//  - passer en visuel puis revenir en Markdown sans rien modifier rend le texte d'origine.

const PREVIEW_DELAY = 400;
const DRAFT_DELAY = 1500;   // copie de secours du texte non enregistré, après une pause de frappe
const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'avif'];
let untitledCount = 0;

/** Source actuelle d'un document : celle de l'éditeur seulement s'il a été modifié. */
function currentMarkdown(doc) {
  return doc.dirty && doc.editor ? doc.editor.getMarkdown() : doc.markdown;
}

// ---------------------------------------------------------------- Bascule lecture / édition

async function setEditMode(doc, editing) {
  if (!doc || !!doc.editing === editing) return;
  if (editing) {
    if (!doc.editor) {
      const safe = !doc.markdown.trim() || await withBusy(wysiwygIsSafe(doc.markdown));
      doc.wysiwygRisky = !safe;
      // L'éditeur suit la bascule Visuel / Markdown, sauf document que l'éditeur visuel abîmerait :
      // celui-ci s'ouvre en Markdown, sans changer la vue de lecture qu'on retrouvera en sortant.
      createEditor(doc, doc.view === 'markdown' || !safe ? 'markdown' : 'wysiwyg');
    } else if (doc.editor.isWysiwygMode() !== (doc.view !== 'markdown')) {
      // La bascule Visuel / Markdown a changé en lecture : l'éditeur existant la suit (s'il le peut).
      await switchEditorKind(doc, doc.view === 'markdown' ? 'markdown' : 'wysiwyg');
    }
    clearSearch(doc);
  } else if (doc.frameStale) {
    await refreshPreview(doc, true);
  }
  doc.editing = editing;
  updateChrome();
  if (editing) refitEditorToolbar();   // barre mesurée maintenant qu'elle est affichée
  if (searchText() && doc === active) runSearch();   // la recherche suit le passage lecture ↔ édition
  if (editing && document.activeElement !== $('search-input')) doc.editor.focus();
}

function toggleEditMode() {
  if (active) setEditMode(active, !active.editing);
}

/** Vue affichée : en lecture, rendu ou source ; en édition, type d'éditeur (visuel ou Markdown). */
function shownView(doc) {
  if (doc?.editing && doc.editor) return doc.editor.isWysiwygMode() ? 'visual' : 'markdown';
  return doc?.view === 'markdown' ? 'markdown' : 'visual';
}

/** Bascule Visuel / Markdown de l'onglet actif : vue de lecture (rendu ou source) ou type d'éditeur. */
async function setView(view) {
  const doc = active;
  if (!doc || shownView(doc) === view) return;
  if (doc.editing && !(await switchEditorKind(doc, view === 'markdown' ? 'markdown' : 'wysiwyg'))) return;
  clearSearch(doc);
  doc.view = view;
  updateChrome();
  if (searchText()) runSearch();
}

function toggleView() {
  if (active) setView(active.view === 'markdown' ? 'visual' : 'markdown');
}

/** Aller-retour dans un éditeur visuel caché : le rendu doit rester identique. */
async function wysiwygIsSafe(markdown) {
  const probe = document.createElement('div');
  probe.className = 'editor-probe';
  document.body.append(probe);
  let roundTrip;
  try {
    const editor = new toastui.Editor({ el: probe, height: '300px', initialEditType: 'wysiwyg', initialValue: markdown, usageStatistics: false });
    roundTrip = editor.getMarkdown();
    editor.destroy();
  } catch (error) {
    console.error(error);
    return false;
  } finally {
    probe.remove();
  }
  const render = (text) => invoke('render_markdown', { markdown: text, title: '', baseHref: '' }).then((r) => normalizeHtml(r.html));
  const [before, after] = await Promise.all([render(markdown), render(roundTrip)]);
  return before === after;
}

/** Les différences d'espacement du HTML ne changent pas l'affichage. */
function normalizeHtml(html) {
  return html.replace(/\s+/g, ' ').replace(/> </g, '><').trim();
}

// ---------------------------------------------------------------- Éditeur

function createEditor(doc, mode) {
  doc.editorEl = document.createElement('div');
  doc.editorEl.className = 'editor-pane';
  doc.editorEl.hidden = true;
  doc.editorEl.innerHTML = `
    <div class="editor-bar"><span class="editor-note"></span></div>
    <div class="editor-frame">
      <div class="editor-host"></div>
      <label class="preview-toggle" title="Afficher l’aperçu à droite de la saisie">
        <input type="checkbox"> Afficher l’aperçu
      </label>
    </div>`;
  // La case est posée par-dessus le bout de la barre de mise en forme, dans une place que la barre
  // lui réserve (marge droite, voir app.css) : l'éditeur range ses propres boutons dans « ⋯ » sans la couper.
  doc.previewToggle = doc.editorEl.querySelector('.preview-toggle');
  doc.previewToggle.querySelector('input').addEventListener('change', (e) => {
    settings.markdownPreview = e.target.checked;
    applyPreviewSetting();
    saveSettings();
  });
  $('views').append(doc.editorEl);

  doc.loading = true;
  doc.editor = new toastui.Editor({
    el: doc.editorEl.querySelector('.editor-host'),
    height: '100%',
    initialEditType: mode,
    previewStyle: 'vertical',
    hideModeSwitch: true,
    initialValue: doc.markdown,
    language: 'fr-FR',
    theme: isDark() ? 'dark' : 'light',
    autofocus: false,
    usageStatistics: false,
    hooks: {
      // Une image collée n'a pas de fichier : on invite à glisser le fichier image à la place.
      addImageBlobHook: () => showStatusMessage('Pour insérer une image, glissez son fichier dans la fenêtre.'),
    },
    customHTMLRenderer: {
      // Aperçu du mode Markdown : les images relatives se résolvent depuis le dossier du document.
      image(node, context) {
        context.skipChildren();
        return { type: 'openTag', tagName: 'img', selfClose: true, attributes: { src: editorImageUrl(doc, node.destination), alt: context.getChildrenText(node) } };
      },
    },
  });
  doc.editor.on('change', () => onEditorChange(doc));
  // Raccourcis de l'application prioritaires sur ceux de Toast UI (Ctrl+S barrait la sélection, Ctrl+O créait
  // une liste numérotée, Ctrl+Maj+C du code, Ctrl+Maj+B du gras…) : traités avant l'éditeur, en phase de capture,
  // qui ne les voit plus. Les raccourcis propres à l'éditeur (Ctrl+B, Ctrl+I, Ctrl+Z…) passent normalement.
  doc.editorEl.addEventListener('keydown', (e) => {
    handleKey(e);
    if (e.defaultPrevented) e.stopPropagation();
  }, true);
  // Zone de texte interne de Toast UI (copier-coller), invisible : hors de l'arbre d'accessibilité et du parcours au clavier.
  for (const t of doc.editorEl.querySelectorAll('.toastui-editor-pseudo-clipboard')) { t.setAttribute('aria-hidden', 'true'); t.tabIndex = -1; }
  doc.editorEl.querySelector('.toastui-editor-md-container')?.setAttribute('aria-label', 'Texte Markdown');
  addScrollSyncTooltip(doc);
  applyPreviewSetting();
  doc.markdownBeforeVisual = doc.markdown;   // retour en Markdown sans modification : texte d'origine
  doc.changedInKind = false;
  setTimeout(() => { doc.loading = false; });
  updateEditorBar(doc);
}

/** L'interrupteur « Scroll » n'a pas d'infobulle : on utilise celle des autres boutons de la barre. */
function addScrollSyncTooltip(doc) {
  const ui = doc.editorEl.querySelector('.toastui-editor-defaultUI');
  const tooltip = ui?.querySelector('.toastui-editor-tooltip');
  if (!tooltip) return;
  ui.addEventListener('mouseover', (e) => {
    const item = e.target.closest('.scroll-sync');
    if (!item || item.contains(e.relatedTarget)) return;
    const a = item.getBoundingClientRect();
    const p = ui.getBoundingClientRect();
    tooltip.querySelector('.text').textContent = 'L’aperçu défile avec la saisie';
    Object.assign(tooltip.style, { display: 'block', left: `${a.left - p.left + 6}px`, top: `${a.bottom - p.top + 6}px` });
  });
  ui.addEventListener('mouseout', (e) => {
    const item = e.target.closest('.scroll-sync');
    if (item && !item.contains(e.relatedTarget)) tooltip.style.display = 'none';
  });
}

function editorImageUrl(doc, url) {
  if (!doc.path || /^([a-z]+:|\/\/|#)/i.test(url)) return url;
  return new URL(url, baseHref(doc.path)).href;
}

function onEditorChange(doc) {
  if (doc.loading) return;
  doc.changedInKind = true;
  doc.frameStale = true;
  if (!doc.dirty) {
    doc.dirty = true;
    updateChrome();
  }
  clearTimeout(doc.previewTimer);
  doc.previewTimer = setTimeout(() => refreshPreview(doc, false), PREVIEW_DELAY);
  clearTimeout(doc.draftTimer);
  doc.draftTimer = setTimeout(() => saveDraft(doc), DRAFT_DELAY);
  // Le texte a changé : les occurrences repérées dans l'éditeur ne sont plus à jour.
  if (doc === active && searchText()) {
    clearTimeout(doc.searchTimer);
    doc.searchTimer = setTimeout(() => { if (doc === active && doc.editing) runSearch(); }, PREVIEW_DELAY);
  }
}

/** Plan et nombre de mots à jour pendant l'édition ; intoFrame : met aussi à jour la vue de lecture. */
async function refreshPreview(doc, intoFrame) {
  const data = await invoke('render_markdown', { markdown: currentMarkdown(doc), title: doc.name, baseHref: doc.path ? baseHref(doc.path) : '' });
  doc.headings = data.headings;
  doc.words = data.words;
  if (intoFrame) {
    doc.scrollRestore = doc.frame.contentWindow?.scrollY ?? 0;
    await loadFrame(doc, data.html);
    doc.frameStale = false;
  }
  if (doc === active) {
    renderOutline();
    updateStatus();
  }
}

function loadFrame(doc, html) {
  return new Promise((resolve) => {
    doc.frame.addEventListener('load', resolve, { once: true });
    doc.frame.srcdoc = html;
    setTimeout(resolve, 1500);
  });
}

/**
 * Visuel ↔ Markdown. Sans modification entre-temps, le retour en Markdown rend le texte d'avant.
 * Renvoie false si l'utilisateur renonce à passer en visuel.
 */
async function switchEditorKind(doc, kind) {
  const editor = doc.editor;
  if (editor.isWysiwygMode() === (kind === 'wysiwyg')) return true;
  let restore = null;
  if (kind === 'wysiwyg') {
    if (doc.wysiwygRisky) {
      const choice = await askChoice({
        title: 'Éditeur visuel',
        message: 'Ce document contient des éléments que l’éditeur visuel ne gère pas (HTML, alertes, notes de bas de page…).\n'
          + 'Les modifier en mode visuel peut changer leur affichage.',
        buttons: [{ id: 'wysiwyg', label: 'Passer en visuel quand même' }, { id: 'markdown', label: 'Rester en Markdown', primary: true }],
      });
      if (choice !== 'wysiwyg') return false;
    }
    doc.markdownBeforeVisual = editor.getMarkdown();
  } else if (!doc.changedInKind) {
    restore = doc.markdownBeforeVisual;
  }
  doc.loading = true;
  editor.changeMode(kind, true);
  if (restore != null) editor.setMarkdown(restore, false);
  doc.changedInKind = false;
  setTimeout(() => { doc.loading = false; });
  updateEditorBar(doc);
  editor.focus();
  return true;
}

/** Barre au-dessus de l'éditeur : avertissement éventuel et, en Markdown, la case de l'aperçu. */
function updateEditorBar(doc) {
  if (!doc.editorEl) return;
  const visual = doc.editor.isWysiwygMode();
  doc.previewToggle.hidden = visual;
  doc.editorEl.classList.toggle('kind-md', !visual);
  refitEditorToolbar();
  const note = doc.editorEl.querySelector('.editor-note');
  note.classList.toggle('warn', doc.wysiwygRisky && !visual);
  note.textContent = doc.wysiwygRisky && !visual
    ? 'Ce document contient des éléments que l’éditeur visuel ne gère pas : il s’ouvre en Markdown pour préserver sa mise en forme.'
    : doc.path ? '' : 'Nouveau document : Ctrl+S pour l’enregistrer.';
  doc.editorEl.querySelector('.editor-bar').hidden = !note.textContent;
}

/**
 * L'éditeur ne range ses boutons dans son menu « ⋯ » qu'au redimensionnement de la fenêtre :
 * on le lui demande aussi quand le contenu de la barre change (mode, case de l'aperçu, onglet affiché).
 */
function refitEditorToolbar() {
  requestAnimationFrame(() => {
    // Place réservée au bout de la barre pour la case de l'aperçu, à sa largeur réelle. Variable CSS posée
    // sur notre conteneur : l'éditeur réécrit le style de sa propre barre à chaque mise à jour.
    for (const doc of docs) {
      if (doc.editorEl?.offsetParent && !doc.previewToggle.hidden) {
        doc.editorEl.style.setProperty('--preview-toggle-width', `${doc.previewToggle.offsetWidth}px`);
      }
    }
    window.dispatchEvent(new Event('resize'));
  });
}

/** Mode Markdown : aperçu à droite, ou saisie sur toute la largeur (réglage commun à tous les onglets). */
function applyPreviewSetting() {
  for (const doc of docs) {
    if (!doc.editorEl) continue;
    doc.editorEl.classList.toggle('no-preview', !settings.markdownPreview);
    doc.editorEl.querySelector('.preview-toggle input').checked = settings.markdownPreview;
  }
  refitEditorToolbar();
}

function applyEditorTheme() {
  for (const doc of docs) {
    doc.editorEl?.querySelector('.toastui-editor-defaultUI')?.classList.toggle('toastui-editor-dark', isDark());
  }
}

/** Plan en mode édition : défile jusqu'au n-ième titre de l'éditeur visuel ou de la saisie Markdown. */
function scrollEditorToHeading(doc, index) {
  if (doc.editor.isWysiwygMode()) {
    doc.editorEl.querySelectorAll('.toastui-editor-ww-container .toastui-editor-contents :is(h1, h2, h3, h4, h5, h6)')[index]?.scrollIntoView();
    return;
  }
  // Saisie Markdown : les titres sont repérés dans le texte (hors blocs de code), comme le fait le rendu.
  const lines = doc.editor.getMarkdown().split('\n');
  let fence = false;
  let found = -1;
  for (const [i, line] of lines.entries()) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    else if (!fence && /^ {0,3}#{1,6}(\s|$)/.test(line) && ++found === index) {
      doc.editor.setSelection([i + 1, 1], [i + 1, 1]);
      const row = doc.editorEl.querySelectorAll('.toastui-editor-md-container .ProseMirror > div')[i];
      row?.scrollIntoView({ block: 'start' });
      doc.editor.focus();
      return;
    }
  }
}

// ---------------------------------------------------------------- Nouveau, enregistrer

async function newDocument() {
  untitledCount += 1;
  const name = untitledCount > 1 ? `Sans titre ${untitledCount}` : 'Sans titre';
  const doc = { path: null, name, markdown: '', headings: [], words: 0, encoding: 'UTF-8', format: null };
  const { html } = await invoke('render_markdown', { markdown: '', title: name, baseHref: '' });
  attachDocument(doc, html, true);
  await setEditMode(doc, true);
}

/** Enregistre (ou « Enregistrer sous ») ; renvoie false si l'utilisateur a annulé ou en cas d'erreur. */
async function saveDocument(doc = active, saveAs = false) {
  if (!doc) return false;
  let path = doc.path;
  if (path && !saveAs && doc.externalConflict) {
    // « Garder ma version » plus tôt : enregistrer remplacerait la version de l'autre programme.
    setActive(doc);
    const choice = await askChoice({
      title: 'Remplacer l’autre version ?',
      message: `« ${doc.name} » a été modifié par un autre programme pendant que vous le modifiiez.\n`
        + 'Enregistrer remplace sa version par la vôtre. « Enregistrer sous » garde les deux.',
      buttons: [
        { id: 'replace', label: 'Remplacer' },
        { id: 'saveas', label: 'Enregistrer sous…' },
        { id: 'cancel', label: 'Annuler', primary: true },
      ],
    });
    if (choice === 'cancel') return false;
    if (choice === 'saveas') saveAs = true;
  }
  if (doc.lossy && !saveAs) {
    setActive(doc);
    const choice = await askChoice({
      title: 'Caractères illisibles',
      message: `Certains caractères de « ${doc.name} » n’ont pas pu être lus et s’affichent « � ».\n`
        + 'Enregistrer les remplacera définitivement dans le fichier.',
      buttons: [
        { id: 'save', label: 'Enregistrer quand même' },
        { id: 'saveas', label: 'Enregistrer sous…' },
        { id: 'cancel', label: 'Annuler', primary: true },
      ],
    });
    if (choice === 'cancel') return false;
    if (choice === 'saveas') saveAs = true;
  }
  if (!path || saveAs) {
    path = await dialog.save({
      title: saveAs ? 'Enregistrer sous' : 'Enregistrer le document',
      defaultPath: doc.path ?? `${doc.name}.md`,
      filters: [{ name: 'Document Markdown', extensions: ['md'] }],
    });
    if (!path) return false;
  }
  let markdown = currentMarkdown(doc);
  // L'éditeur retire le saut de ligne final : on le remet si le fichier en avait un (ou s'il est nouveau).
  if (doc.dirty && (/\n$/.test(doc.markdown) || !doc.markdown) && markdown && !markdown.endsWith('\n')) markdown += '\n';
  let format = doc.format ?? null;
  let saved;
  for (;;) {
    doc.ignoreChangesUntil = Date.now() + 2000;   // notre propre écriture n'est pas une modification extérieure
    try {
      saved = await invoke('save_document', { path, markdown, format });
      break;
    } catch (error) {
      if (error?.code === 'unmappable') {
        const choice = await askChoice({
          title: 'Changer l’encodage ?',
          message: `${error.message}\nL’enregistrer en UTF-8, l’encodage universel, conserve tout le texte.`,
          buttons: [{ id: 'utf8', label: 'Enregistrer en UTF-8', primary: true }, { id: 'cancel', label: 'Annuler' }],
        });
        if (choice !== 'utf8') return false;
        format = { encoding: 'utf8', bom: false, crlf: !!format?.crlf };
        continue;
      }
      const choice = await askChoice({
        title: 'Enregistrement impossible',
        message: `${error?.message ?? error}\nVos modifications sont toujours là : vous pouvez les enregistrer ailleurs.`,
        buttons: [{ id: 'saveas', label: 'Enregistrer sous…', primary: true }, { id: 'cancel', label: 'Fermer' }],
      });
      return choice === 'saveas' ? saveDocument(doc, true) : false;
    }
  }
  if (!doc.path || !samePath(doc.path, path)) {
    if (doc.path) invoke('unwatch_file', { path: doc.path }).catch(console.error);
    doc.path = path;
    doc.name = fileName(path);
    doc.tab.title = path;
    doc.tab.querySelector('.tab-name').textContent = doc.name;
    invoke('watch_file', { path }).catch(console.error);
  }
  addRecent(path);
  doc.markdown = markdown;
  doc.dirty = false;
  doc.lossy = false;
  doc.externalConflict = false;
  doc.format = saved.format;
  doc.encoding = saved.encoding;
  deleteDraft(doc);
  await refreshPreview(doc, true);
  updateEditorBar(doc);
  updateChrome();
  saveSettings();
  showStatusMessage(`Enregistré : ${path}`);
  return true;
}

/** Avant de fermer un document modifié ; renvoie true si on peut le fermer. */
async function confirmClose(doc) {
  if (!doc.dirty) return true;
  setActive(doc);
  const choice = await askChoice({
    title: 'Enregistrer les modifications ?',
    message: `« ${doc.name} » a été modifié.`,
    buttons: [
      { id: 'save', label: 'Enregistrer', primary: true },
      { id: 'discard', label: 'Ne pas enregistrer' },
      { id: 'cancel', label: 'Annuler' },
    ],
  });
  if (choice === 'save') return saveDocument(doc);
  return choice === 'discard';
}

/**
 * Fermeture de la fenêtre avec plusieurs documents modifiés : une seule question pour tous.
 * Renvoie true si l'on peut fermer.
 */
async function confirmCloseAll() {
  const dirty = docs.filter((d) => d.dirty);
  if (dirty.length < 2) return dirty.length ? confirmClose(dirty[0]) : true;
  const choice = await askChoice({
    title: 'Enregistrer les modifications ?',
    message: `${dirty.length} documents ont été modifiés :\n${dirty.map((d) => `•\u00a0${d.name}`).join('\n')}`,
    buttons: [
      { id: 'save', label: 'Tout enregistrer', primary: true },
      { id: 'discard', label: 'Ne rien enregistrer' },
      { id: 'cancel', label: 'Annuler' },
    ],
  });
  if (choice === 'cancel') return false;
  if (choice === 'save') {
    for (const doc of dirty) if (!(await saveDocument(doc))) return false;
  }
  return true;
}

/** Recharger depuis le disque fait perdre les modifications : on demande d'abord. */
async function reloadWithConfirm(doc = active) {
  if (!doc?.path) return;
  if (doc.dirty) {
    const choice = await askChoice({
      title: 'Recharger le document ?',
      message: `Les modifications non enregistrées de « ${doc.name} » seront perdues.`,
      buttons: [{ id: 'reload', label: 'Recharger' }, { id: 'cancel', label: 'Annuler', primary: true }],
    });
    if (choice !== 'reload') return;
  }
  reloadDocument(doc);
}

/** Fichier modifié par un autre programme pendant qu'on l'édite. */
async function handleExternalChange(doc) {
  if (!doc.dirty) {
    await reloadDocument(doc);
    showStatusMessage(`« ${doc.name} » a été mis à jour : il a été modifié par un autre programme.`);
    return;
  }
  const choice = await askChoice({
    title: 'Fichier modifié',
    message: `« ${doc.name} » a été modifié par un autre programme.\nLe recharger fait perdre vos modifications.`,
    buttons: [{ id: 'reload', label: 'Recharger' }, { id: 'keep', label: 'Garder ma version', primary: true }],
  });
  if (choice === 'reload') reloadDocument(doc);
  else {
    doc.externalConflict = true;   // le prochain enregistrement demandera confirmation
    updateStatus();
  }
}

// ---------------------------------------------------------------- Brouillons de récupération

function saveDraft(doc) {
  if (!doc.dirty || !docs.includes(doc)) return;
  doc.draftId ??= crypto.randomUUID();
  const draft = { id: doc.draftId, path: doc.path, name: doc.name, markdown: currentMarkdown(doc), format: doc.format ?? null, savedAt: Date.now() };
  invoke('save_draft', { id: doc.draftId, draft }).catch(console.error);
}

function deleteDraft(doc) {
  clearTimeout(doc.draftTimer);
  if (doc.draftId) invoke('delete_draft', { id: doc.draftId }).catch(console.error);
}

/** Au lancement : brouillons laissés par une fermeture imprévue (plantage, coupure de courant). */
async function offerDraftRecovery() {
  const drafts = (await invoke('list_drafts').catch(() => [])).filter((d) => d?.id && typeof d.markdown === 'string');
  if (!drafts.length) return;
  const names = drafts.map((d) => `•\u00a0${d.name}`).join('\n');
  const choice = await askChoice({
    title: 'Récupérer vos modifications ?',
    message: `.md Companion s’est fermé sans que ces modifications soient enregistrées :\n${names}`,
    buttons: [
      { id: 'recover', label: 'Récupérer', primary: true },
      { id: 'discard', label: 'Supprimer' },
      { id: 'later', label: 'Plus tard' },
    ],
  });
  if (choice === 'later') return;
  for (const draft of drafts) {
    invoke('delete_draft', { id: draft.id }).catch(console.error);
    if (choice === 'recover') await recoverDraft(draft);
  }
}

async function recoverDraft(draft) {
  let doc = draft.path ? docs.find((d) => samePath(d.path, draft.path)) : null;
  if (!doc && draft.path) {
    await openDocument(draft.path, true, true);
    doc = docs.find((d) => samePath(d.path, draft.path));
  }
  if (!doc) {
    await newDocument();
    doc = active;
    doc.name = `${draft.name} (récupéré)`;
    doc.tab.querySelector('.tab-name').textContent = doc.name;
  }
  if (doc.markdown === draft.markdown) return;
  if (draft.format && doc.path) doc.format = draft.format;
  setActive(doc);
  await setEditMode(doc, true);
  doc.loading = true;
  doc.editor.setMarkdown(draft.markdown, false);
  setTimeout(() => {
    doc.loading = false;
    onEditorChange(doc);
  });
}

// ---------------------------------------------------------------- Images glissées

function isImage(path) {
  return IMAGE_EXTENSIONS.includes((path.split('.').pop() || '').toLowerCase());
}

function insertImages(doc, paths) {
  if (!doc.path) return showStatusMessage('Enregistrez d’abord le document pour y insérer des images.');
  for (const path of paths) {
    const url = relativeUrl(doc.path, path);
    if (!url) {
      showStatusMessage('L’image doit être sur le même disque que le document.');
      continue;
    }
    doc.editor.exec('addImage', { imageUrl: url, altText: fileName(path).replace(/\.[^.]+$/, '') });
  }
}

/** Chemin de l'image relatif au dossier du document, encodé pour une URL Markdown. */
function relativeUrl(documentPath, target) {
  const from = documentPath.replace(/\\/g, '/').split('/').slice(0, -1);
  const to = target.replace(/\\/g, '/').split('/');
  const same = (a, b) => (IS_WINDOWS ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!same(from[0], to[0])) return null;
  let i = 0;
  while (i < from.length && i < to.length - 1 && same(from[i], to[i])) i++;
  return [...Array(from.length - i).fill('..'), ...to.slice(i).map(encodeURIComponent)].join('/');
}

// ---------------------------------------------------------------- Boîte de dialogue

/** Questions en file : une seule boîte à la fois (une deuxième attend que la première soit répondue). */
let choiceQueue = Promise.resolve();

/** Question avec boutons ; Échap choisit le dernier bouton (toujours le choix sans risque). */
function askChoice(options) {
  const asked = choiceQueue.then(() => showChoice(options));
  choiceQueue = asked.catch(() => {});
  return asked;
}

function showChoice({ title, message, buttons }) {
  return new Promise((resolve) => {
    const overlay = $('modal');
    $('modal-title').textContent = title;
    $('modal-message').textContent = message;
    const row = $('modal-buttons');
    row.replaceChildren();
    const finish = (id) => {
      document.removeEventListener('keydown', onKey, true);
      closeModal(overlay);
      resolve(id);
    };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      finish(buttons.at(-1).id);
    };
    for (const button of buttons) {
      const el = document.createElement('button');
      el.className = 'modal-btn' + (button.primary ? ' default' : '');
      el.textContent = button.label;
      el.addEventListener('click', () => finish(button.id));
      row.append(el);
    }
    document.addEventListener('keydown', onKey, true);
    closeMenus();
    openModal(overlay, row.querySelector('.default') ?? row.firstChild);
  });
}

/** Message simple (erreur, information) dans la même boîte que les questions. */
function inform(title, message) {
  return askChoice({ title, message, buttons: [{ id: 'ok', label: 'OK', primary: true }] });
}

// ---------------------------------------------------------------- Fenêtres modales

/**
 * Ouvre une fenêtre modale : le reste de l'interface devient inerte (ni clic, ni Tab, ni lecteur d'écran),
 * les raccourcis de l'application sont suspendus, et le focus revient à son point de départ à la fermeture.
 */
const openModals = [];

function openModal(overlay, focusTarget) {
  if (!openModals.some((m) => m.overlay === overlay)) {
    openModals.push({ overlay, returnFocus: document.activeElement });
  }
  if (!overlay.trapsFocus) {
    // Tab et Maj+Tab tournent à l'intérieur de la fenêtre.
    overlay.trapsFocus = true;
    overlay.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const focusable = [...overlay.querySelectorAll('button, input, select, textarea, [tabindex]:not([tabindex="-1"])')]
        .filter((el) => !el.disabled && el.offsetParent !== null && !(el.type === 'radio' && !el.checked));
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable.at(-1);
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
  }
  for (const el of document.body.children) {
    if (el !== overlay && !el.matches('script, .live-region')) el.inert = true;
  }
  overlay.inert = false;
  overlay.hidden = false;
  focusTarget?.focus();
}

function closeModal(overlay) {
  const index = openModals.findIndex((m) => m.overlay === overlay);
  overlay.hidden = true;
  if (index < 0) return;
  const [{ returnFocus }] = openModals.splice(index, 1);
  const top = openModals.at(-1);
  for (const el of document.body.children) {
    if (!el.matches('script, .live-region')) el.inert = top ? el !== top.overlay : false;
  }
  if (!top && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
}

function modalOpen() {
  return openModals.length > 0;
}

/** Curseur d'attente si une opération dure (vérification de l'éditeur visuel, gros fichier). */
async function withBusy(promise) {
  const timer = setTimeout(() => document.body.classList.add('busy'), 300);
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    document.body.classList.remove('busy');
  }
}
