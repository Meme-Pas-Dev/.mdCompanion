// .md Companion — disposition des menus (ruban en haut ou barre verticale), vue source en lecture seule
// et fenêtre Paramètres. Chargé avant app.js, dont il utilise l'état et les fonctions.

// ---------------------------------------------------------------- Disposition

/** Menus en haut (ruban + menu ☰) ou sur le côté (barre verticale, compacte ou étendue). */
function applyLayout() {
  const side = settings.layout === 'side';
  document.body.classList.toggle('layout-side', side);
  $('rail').hidden = !side;
  $('rail').classList.toggle('expanded', !!settings.railExpanded);
  document.body.classList.toggle('rail-expanded', side && !!settings.railExpanded);
  const toggle = $('rail-toggle');
  toggle.querySelector('[data-icon]').innerHTML = icon(settings.railExpanded ? 'chevronsLeft' : 'chevronsRight');
  toggle.querySelector('.rl').textContent = settings.railExpanded ? 'Réduire la barre' : 'Étendre la barre';
  toggle.title = `${settings.railExpanded ? 'Réduire' : 'Étendre'} la barre (Ctrl+Maj+B)`;
  // Les onglets ont leur propre rangée sous le bandeau, quelle que soit la disposition.
  document.querySelector('main').before($('tabs'));
  // Flèche des commandes masquées : en fin de rangée de commandes, hors de la zone qui peut être
  // coupée ; sur le côté (pas de rangée de commandes), juste avant la recherche.
  if (side) $('search').before($('btn-overflow'));
  else document.querySelector('.ribbon-cmds').after($('btn-overflow'));
}

function toggleRail() {
  if (settings.layout !== 'side') return;
  settings.railExpanded = !settings.railExpanded;
  applyLayout();
  saveSettings();
}

/** États de la barre verticale : mode actif, plan, commandes indisponibles sans document. */
function updateRail() {
  const editing = !!active?.editing;
  setPressed($('rail-read'), !!active && !editing);
  setPressed($('rail-edit'), editing);
  setPressed($('rail-outline'), !!active && settings.showOutline);
  $('rail-save').classList.toggle('accent', !!active?.dirty);
  for (const id of ['rail-save', 'rail-read', 'rail-edit', 'rail-outline', 'rail-print', 'rail-export']) {
    setDisabled($(id), !active);
  }
}

/** Récents, Exporter et Plus : menus flottants à droite de la barre. */
function setupRailFlyouts() {
  const flyouts = {
    'rail-recent': () => recentItems(),
    'rail-export': () => exportItems(),
    'rail-more': () => burgerItems(),
  };
  for (const [id, items] of Object.entries(flyouts)) {
    $(id).setAttribute('aria-haspopup', 'menu');
    $(id).setAttribute('aria-expanded', 'false');
    $(id).addEventListener('click', async (e) => {
      e.stopPropagation();
      if ($(id).classList.contains('disabled')) return;
      if (id === 'rail-recent') await checkRecent();
      openMenuFrom($(id), items(), e, true);
    });
  }
}

// ---------------------------------------------------------------- Commandes masquées faute de place

/** Boutons du bandeau masqués par la largeur (classes fit-*) ou coupés à gauche faute de place. */
function hiddenRibbonCommands() {
  const cmds = document.querySelector('.ribbon-cmds');
  const limit = cmds.getBoundingClientRect().right;
  const side = settings.layout === 'side';
  return [...document.querySelectorAll('.ribbon button[data-action], #btn-menu, #btn-export')].filter((el) => {
    if (el.closest('.caption, .search, .tabs, [hidden]')) return false;   // [hidden] : masqué volontairement
    const inCmds = cmds.contains(el);
    if (inCmds && side) return false;   // sur le côté, ces commandes sont dans la barre verticale
    return getComputedStyle(el).display === 'none' || !!el.closest('.fit-hidden')
      || (inCmds && el.getBoundingClientRect().right > limit + 1);
  });
}

/** Ordre dans lequel les commandes de gauche passent dans la flèche quand la place manque. */
const FIT_PRIORITY = ['#btn-outline', '[data-action="new"]', '#btn-save', '[data-action="open"]'];

/**
 * Masque des commandes entières (jamais une icône à moitié coupée) jusqu'à ce que la rangée de gauche
 * tienne, puis retire les séparateurs devenus inutiles.
 */
function fitRibbon() {
  const cmds = document.querySelector('.ribbon-cmds');
  const ribbon = document.querySelector('.ribbon');
  for (const el of cmds.querySelectorAll('.fit-hidden')) el.classList.remove('fit-hidden');
  if (settings.layout === 'side') return;
  // La rangée de gauche ne rétrécit pas : la recherche cède d'abord sa place, puis des commandes entières.
  const overflowing = () => ribbon.scrollWidth > ribbon.clientWidth + 1;
  for (const selector of FIT_PRIORITY) {
    if (!overflowing()) break;
    cmds.querySelector(selector)?.classList.add('fit-hidden');
  }
  let previousWasSep = true;   // pas de séparateur en tête, ni deux à la suite
  const shown = [...cmds.children].filter((el) => getComputedStyle(el).display !== 'none');
  for (const el of shown) {
    const isSep = el.classList.contains('sep');
    if (isSep && previousWasSep) el.classList.add('fit-hidden');
    else previousWasSep = isSep;
  }
  const last = [...cmds.children].filter((el) => getComputedStyle(el).display !== 'none').at(-1);
  if (last?.classList.contains('sep')) last.classList.add('fit-hidden');
}

/** Ajuste la rangée de gauche et affiche la flèche des autres commandes seulement s'il en manque. */
function updateOverflow() {
  fitRibbon();
  const wasHidden = $('btn-overflow').hidden;
  $('btn-overflow').hidden = hiddenRibbonCommands().length === 0;
  if (wasHidden && !$('btn-overflow').hidden) fitRibbon();   // la flèche prend elle-même de la place
}

function overflowItems() {
  const items = hiddenRibbonCommands().map((el) => {
    // Exporter est un menu : il garde ses choix en sous-menu dans la flèche.
    if (el.id === 'btn-export') return { label: 'Exporter', icon: 'export', submenu: exportItems() };
    const title = el.title || el.textContent.trim();
    const [, label, key] = /^(.*?)(?:\s*\(([^)]*)\))?$/.exec(title);
    const iconName = el.dataset.icon ?? el.querySelector('[data-icon]')?.dataset.icon;
    // « (via l'impression, Ctrl+Maj+E) » : seul le raccourci va dans la colonne de droite.
    const checked = el.hasAttribute('aria-pressed') ? el.classList.contains('on') : undefined;
    return {
      label: el.getAttribute('aria-label') ?? label, key: key?.split(',').pop().trim(), icon: iconName, checked,
      disabled: el.getAttribute('aria-disabled') === 'true', run: () => el.click(),
    };
  });
  return items;
}

function setupOverflow() {
  $('btn-overflow').setAttribute('aria-haspopup', 'menu');
  $('btn-overflow').setAttribute('aria-expanded', 'false');
  $('btn-overflow').addEventListener('click', (e) => openMenuFrom($('btn-overflow'), overflowItems(), e));
  new ResizeObserver(updateOverflow).observe(document.querySelector('.ribbon'));
}

// ---------------------------------------------------------------- Vue source (Markdown en lecture)

let sourceShown = { doc: null, text: null };

/** Affiche la source du document actif, symboles Markdown en couleur (seulement si elle a changé). */
function renderSource(doc) {
  const text = currentMarkdown(doc);
  if (sourceShown.doc === doc && sourceShown.text === text) return;
  sourceShown = { doc, text };
  $('source-view').innerHTML = highlightMarkdown(text);
  $('source-view').scrollTop = 0;
}

function highlightMarkdown(text) {
  const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let inFence = false;
  return text.split(/\r?\n/).map((line) => {
    const fence = /^\s*(```|~~~)/.test(line);
    if (fence || inFence) {
      if (fence) inFence = !inFence;
      return `<div class="sl code">${escape(line) || '&#8203;'}</div>`;
    }
    let html = escape(line);
    let cls = 'sl';
    const heading = /^(#{1,6})(\s|$)/.exec(line);
    if (heading) {
      cls += ' head';
      html = `<b>${heading[1]}</b>${html.slice(heading[1].length)}`;
    } else {
      html = html
        .replace(/^(\s*)((?:&gt;\s?)+)/, '$1<b>$2</b>')
        .replace(/^(\s*)([-*+]|\d+[.)])(\s+)(\[[ xX]\])?/, (_, sp, mark, gap, box) => `${sp}<b>${mark}</b>${gap}${box ? `<b>${box}</b>` : ''}`);
    }
    html = html
      .replace(/(!?\[)([^\]]*)\]\(([^)]*)\)/g, '<b>$1</b>$2<b>](</b><i>$3</i><b>)</b>')
      .replace(/(\*\*|__|~~)/g, '<b>$1</b>')
      .replace(/(`+)/g, '<b>$1</b>');
    return `<div class="${cls}">${html || '&#8203;'}</div>`;
  }).join('');
}

/** Plan en vue source : défile jusqu'au n-ième titre. */
function scrollSourceToHeading(index) {
  $('source-view').querySelectorAll('.sl.head')[index]?.scrollIntoView();
}

// ---------------------------------------------------------------- Paramètres

/** Apparence modifiée dans la fenêtre : appliquée tout de suite, rétablie si on annule. */
let appearanceBefore = null;

function buildSwatches() {
  const host = $('swatches');
  if (host.childElementCount) return;
  for (const accent of ACCENTS) {
    const label = document.createElement('label');
    label.className = 'swatch';
    label.title = accent.label;
    label.style.setProperty('--sw-light', accent.light);
    label.style.setProperty('--sw-dark', accent.dark);
    label.innerHTML = `<input type="radio" name="accent" value="${accent.id}" aria-label="${accent.label}">${icon('check')}`;
    host.append(label);
  }
  const dialog = $('settings');
  dialog.addEventListener('change', (e) => {
    if (e.target.name !== 'theme' && e.target.name !== 'accent') return;
    settings[e.target.name] = e.target.value;
    applyTheme();
    $('accent-name').textContent = currentAccent().label;
  });
}

function showSettings() {
  closeMenus();
  const dialog = $('settings');
  buildSwatches();
  appearanceBefore = { theme: settings.theme, accent: settings.accent };
  for (const radio of dialog.querySelectorAll('input[name="theme"]')) radio.checked = radio.value === settings.theme;
  for (const radio of dialog.querySelectorAll('input[name="accent"]')) radio.checked = radio.value === currentAccent().id;
  $('accent-name').textContent = currentAccent().label;
  for (const radio of dialog.querySelectorAll('input[name="layout"]')) radio.checked = radio.value === settings.layout;
  $('set-restore').checked = settings.restoreSession;
  $('set-reload').checked = settings.autoReload;
  $('set-view').value = settings.defaultView;
  $('set-preview').checked = settings.markdownPreview;
  openModal(dialog, dialog.querySelector('input[name="theme"]:checked'));
}

function closeSettings(save) {
  const dialog = $('settings');
  if (dialog.hidden) return;
  if (save) {
    settings.layout = dialog.querySelector('input[name="layout"]:checked')?.value ?? 'top';
    settings.restoreSession = $('set-restore').checked;
    settings.autoReload = $('set-reload').checked;
    settings.defaultView = $('set-view').value;
    settings.markdownPreview = $('set-preview').checked;
    applyLayout();
    applyPreviewSetting();
    updateChrome();
    saveSettings();
  } else if (appearanceBefore) {
    Object.assign(settings, appearanceBefore);
    applyTheme();
  }
  appearanceBefore = null;
  closeModal(dialog);
}

function setupSettings() {
  const dialog = $('settings');
  for (const button of dialog.querySelectorAll('[data-settings]')) {
    button.addEventListener('click', () => closeSettings(button.dataset.settings === 'save'));
  }
  dialog.addEventListener('mousedown', (e) => { if (e.target === dialog) closeSettings(false); });
  document.addEventListener('keydown', (e) => {
    if (dialog.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSettings(false); }
    if (e.key === 'Enter' && e.target.tagName !== 'BUTTON' && e.target.tagName !== 'SELECT') {
      e.preventDefault(); e.stopPropagation(); closeSettings(true);
    }
  }, true);
}
