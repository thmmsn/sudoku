// /<username>: loads the profile and shows the game full screen. A small icon
// opens the menu (new board, palette, brightness, a few switches, links to
// #utseende, #importer and #statistikk). No native dialogs: confirm() and alert() would
// light up a dark room.

import { h, icons, normalizeUsername } from './dom.js';
import { api, mirrorProfile, mirroredProfile, queueGame, flushQueue, local, localCurrent, setLocalCurrent } from './api.js';
import { BoardView } from './board-view.js';
import { renderImport, renderStats } from './pages.js';
import { lookDefaults, clampLook, applyLook, colorResets, renderLookPanel, LOOK_NUMBERS } from './look.js';
import { validatePuzzle, grade, puzzleId, solve, DIFFICULTIES, DIFFICULTY_LABELS } from './engine.js';
import { solvedPuzzles } from './stats.js';

/** Palettes. The colours live in style.css under [data-palette]. */
export const PALETTES = [
  ['natt', 'Svart'],
  ['rod', 'Rødt nattlys'],
  ['rav', 'Rav'],
  ['bla', 'Blå'],
  ['lys', 'Lys'],
];

export const DEFAULT_SETTINGS = {
  palette: 'natt',
  brightness: 1,
  highlightSame: true,
  autoRemoveNotes: true,
  ...lookDefaults(), // sizes, lines, weights, colours (look.js)
};

export function withDefaults(saved = {}) {
  const out = { ...DEFAULT_SETTINGS };
  for (const [k, def] of Object.entries(DEFAULT_SETTINGS)) {
    if (typeof saved[k] === typeof def) out[k] = saved[k];
  }
  if (!PALETTES.some(([id]) => id === out.palette)) out.palette = DEFAULT_SETTINGS.palette;
  out.brightness = Math.min(1, Math.max(0.2, out.brightness));
  return { ...out, ...clampLook(saved) };
}

export function applySettings(s) {
  const root = document.documentElement;
  root.setAttribute('data-palette', s.palette);
  root.style.setProperty('--brightness', s.brightness);
  const vars = applyLook(s);
  // boot.js applies this before paint
  local.set('look', { palette: s.palette, brightness: s.brightness, style: root.getAttribute('data-style'), mark: root.getAttribute('data-mark'), vars });
}

function emptyProfile(name) {
  const now = new Date().toISOString();
  return { version: 1, name, createdAt: now, updatedAt: now, settings: {}, current: null, games: [], puzzles: [] };
}

export async function renderProfile(app, rawName) {
  const name = normalizeUsername(rawName);
  if (!name) {
    location.replace('/');
    return;
  }
  document.title = `Sudoku ${name}`;
  local.set('lastProfile', name); // an installed app opens here next time

  let profile;
  let offline = false;
  try {
    profile = await api.profile(name);
  } catch (err) {
    if (err.status === 404) profile = emptyProfile(name);
    else {
      profile = mirroredProfile(name) || emptyProfile(name);
      offline = true;
    }
  }
  if (!offline) profile.games.push(...(await flushQueue(name)));

  let library = [];
  try {
    library = (await api.library()).puzzles;
  } catch {
    // Without the library only imported and generated puzzles are available.
  }

  // The browser's copy of the game in progress wins if it is newer than the
  // server's (the last save did not reach the server), and is sent on.
  const mine = localCurrent(name);
  if (mine?.puzzle && (mine.savedAt || 0) > (profile.current?.savedAt || 0)) {
    profile.current = mine;
    if (!offline) api.saveCurrent(name, mine).catch(() => {});
  }

  // Same for settings: the browser's copy wins if newer (a change right
  // before a reload may not have reached the server yet).
  const mirrored = mirroredProfile(name)?.settings;
  if (mirrored && (mirrored.savedAt || 0) > (profile.settings?.savedAt || 0)) {
    profile.settings = mirrored;
    if (!offline) api.saveSettings(name, mirrored).catch(() => {});
  }

  const ctx = { name, profile, library, offline, settings: withDefaults(profile.settings), message: '' };
  applySettings(ctx.settings);
  mirrorProfile(profile);

  // ---------------------------------------------------------------------------
  // Actions used by the views

  // Settings apply at once; the server gets them 600 ms after the last
  // change, so dragging a slider does not send a request per step.
  let settingsTimer = null;
  const saveSettings = () => {
    if (!settingsTimer) return;
    clearTimeout(settingsTimer);
    settingsTimer = null;
    mirrorProfile(profile);
    api.saveSettings(name, profile.settings, { keepalive: true }).catch(() => {}); // kept locally if offline
  };
  ctx.updateSettings = (patch, { now = false } = {}) => {
    ctx.settings = withDefaults({ ...ctx.settings, ...patch });
    profile.settings = { ...ctx.settings, savedAt: Date.now() }; // newest copy wins on load
    applySettings(ctx.settings);
    board?.render();
    if (board?.game) board.game.options.autoRemoveNotes = ctx.settings.autoRemoveNotes;
    clearTimeout(settingsTimer);
    settingsTimer = setTimeout(saveSettings, 600);
    if (now) saveSettings();
  };
  addEventListener('pagehide', saveSettings); // a change right before closing is not lost

  // The game in progress: written to the browser on every change, sent to
  // the server at most every 2 s (at once when the page is hidden or closed).
  let pushTimer = null;
  ctx.saveCurrent = (snapshot, { now = false } = {}) => {
    const current = { ...snapshot, savedAt: Date.now() };
    profile.current = current;
    setLocalCurrent(name, current);
    clearTimeout(pushTimer);
    const push = () => api.saveCurrent(name, current, { keepalive: now }).catch(() => {
      // offline: the browser copy wins next time, being newer
    });
    if (now) push();
    else pushTimer = setTimeout(push, 2000);
  };

  ctx.recordGame = async (game) => {
    const { puzzle, solution, status, seconds, mistakes, hints, difficulty, source, puzzleId: id, startedAt } = game;
    const body = { puzzle, solution, status, seconds, mistakes, hints, difficulty, source, puzzleId: id, startedAt };
    if (profile.current?.puzzle === puzzle) {
      profile.current = null;
      clearTimeout(pushTimer);
      setLocalCurrent(name, null);
    }
    try {
      profile.games.push(await api.recordGame(name, body));
    } catch {
      queueGame(name, body);
      profile.games.push({ ...body, finishedAt: new Date().toISOString() });
    }
    mirrorProfile(profile);
  };

  ctx.importPuzzles = async (text, collection) => {
    const result = await api.importPuzzles(name, text, collection);
    profile.puzzles.push(...result.added);
    mirrorProfile(profile);
    return result;
  };

  ctx.deletePuzzle = async (id) => {
    await api.deletePuzzle(name, id);
    profile.puzzles = profile.puzzles.filter((p) => p.id !== id);
    mirrorProfile(profile);
  };

  ctx.resetProfile = async () => {
    await api.deleteProfile(name);
    local.set(`profile:${name}`, null);
    local.set(`pending:${name}`, null);
    location.reload();
  };

  /** Starts a specific puzzle and switches to the game. */
  ctx.play = (entry) => {
    pendingStart = entry;
    if (location.hash && location.hash !== '#spill') location.hash = '#spill';
    else show();
  };

  // ---------------------------------------------------------------------------
  // Game

  let board = null;
  let pendingStart = null;
  let level = [profile.current?.difficulty, local.get('level')].find((d) => DIFFICULTIES.includes(d)) || 'easy';

  /** Imported puzzles are stored without their solution; the solver finds it. */
  const solutionOf = (p) => p.solution || solve(p.puzzle, 1).solution;
  ctx.solutionOf = solutionOf;

  const pick = (lvl) => {
    const solved = solvedPuzzles(profile.games);
    const pool = [
      ...library.map((p) => ({ puzzle: p.p, solution: p.s, difficulty: p.d, puzzleId: p.id, source: 'library' })),
      ...profile.puzzles.map((p) => ({ puzzle: p.puzzle, imported: p, difficulty: p.difficulty, puzzleId: p.id, source: 'import' })),
    ].filter((p) => p.difficulty === lvl && p.puzzle !== profile.current?.puzzle);
    const fresh = pool.filter((p) => !solved.has(p.puzzle));
    const list = fresh.length ? fresh : pool;
    if (!list.length) return null;
    const entry = list[Math.floor(Math.random() * list.length)];
    return entry.imported ? { ...entry, solution: solutionOf(entry.imported) } : entry;
  };

  const generate = (lvl) =>
    new Promise((resolve, reject) => {
      const worker = new Worker('/js/generator-worker.js', { type: 'module' });
      worker.onmessage = (e) => {
        worker.terminate();
        if (e.data.error) reject(new Error(e.data.error));
        else resolve({ ...e.data.result, puzzleId: puzzleId(e.data.result.puzzle), source: 'generated' });
      };
      worker.onerror = (e) => {
        worker.terminate();
        reject(e);
      };
      worker.postMessage({ id: 1, difficulty: lvl });
    });

  const start = (entry) => {
    board.load({
      puzzleId: entry.puzzleId,
      source: entry.source,
      difficulty: entry.difficulty,
      puzzle: entry.puzzle,
      solution: entry.solution,
      values: entry.puzzle,
      notes: new Array(81).fill(0),
      elapsed: 0,
      mistakes: 0,
      hints: 0,
      startedAt: new Date().toISOString(),
    });
    ctx.saveCurrent(board.snapshot());
  };

  /** A started puzzle that is left counts as not finished in the statistics. */
  const leaveCurrent = async () => {
    if (!board?.hasProgress()) return;
    const snap = board.snapshot();
    await ctx.recordGame({ ...snap, status: 'abandoned', seconds: snap.elapsed });
  };

  const newGame = async (lvl) => {
    level = lvl;
    local.set('level', lvl);
    await leaveCurrent();
    let entry = pick(lvl);
    if (!entry) {
      try {
        entry = await generate(lvl);
      } catch {
        return;
      }
    }
    start(entry);
  };

  let mounting = null; // resolves when the game is on screen
  const mountGame = () => (mounting = mountGameNow());
  const mountGameNow = async () => {
    board = new BoardView({
      get settings() {
        return ctx.settings;
      },
      onSave: (snap) => ctx.saveCurrent(snap),
      onFinish: (game) => ctx.recordGame(game),
      onNext: (lvl) => newGame(lvl),
      onMenu: () => openMenu(),
    });
    main.replaceChildren(h('main', { class: 'game-page' }, board.root));

    if (pendingStart) {
      const entry = pendingStart;
      pendingStart = null;
      if (profile.current && profile.current.puzzle !== entry.puzzle) {
        board.load(profile.current);
        await leaveCurrent();
      }
      start(entry);
    } else if (profile.current) board.load(profile.current);
    else await newGame(level);
  };

  // A shared link: /<name>?p=<81 chars>
  const shared = new URLSearchParams(location.search).get('p');
  if (shared) {
    history.replaceState(null, '', location.pathname + location.hash);
    const v = validatePuzzle(shared);
    if (v.ok) {
      const d = grade(v.puzzle).difficulty;
      pendingStart = { puzzle: v.puzzle, solution: v.solution, difficulty: DIFFICULTIES.includes(d) ? d : 'unknown', puzzleId: puzzleId(v.puzzle), source: 'link' };
    } else ctx.message = `Ugyldig brett i lenken: ${v.error}`;
  }

  // ---------------------------------------------------------------------------
  // Menu: a sheet from the bottom, closed by tapping outside it.

  const backdrop = h('div', { class: 'backdrop', hidden: true, onclick: () => closeMenu() });
  const sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-label': 'Meny', hidden: true });

  function openMenu() {
    board?.hold(true);
    // Picking a level only marks it. «nytt brett» starts a board on that level.
    const levels = h('div', { class: 'levels', role: 'group', 'aria-label': 'Nivå' },
      DIFFICULTIES.map((d, k) =>
        h('button', {
          type: 'button',
          'aria-label': DIFFICULTY_LABELS[d],
          'aria-pressed': String(d === level),
          onclick: (e) => {
            level = d;
            local.set('level', d);
            for (const b of levels.children) b.setAttribute('aria-pressed', String(b === e.currentTarget));
          },
        }, String(k + 1))));

    // The two things most often wanted: start this board over, or get a new
    // one on the chosen level. Below them, the level.
    const actions = h('div', { class: 'actions' },
      board?.game && !board.finished
        ? h('button', {
            type: 'button',
            class: 'btn quiet',
            title: 'Fjerner alle tallene og notatene dine. Kan angres.',
            onclick: () => {
              closeMenu();
              board.restartBoard();
            },
          }, 'start på nytt')
        : null,
      h('button', {
        type: 'button',
        class: 'btn',
        onclick: () => {
          closeMenu();
          newGame(level);
        },
      }, 'nytt brett'));
    const levelPicker = h('div', { class: 'level-picker' },
      h('p', { class: 'caption' }, 'nivå'),
      levels,
      h('div', { class: 'level-scale', 'aria-hidden': 'true' }, h('span', {}, 'lettest'), h('span', {}, 'vanskeligst')));

    const swatches = h('div', { class: 'swatches', role: 'group', 'aria-label': 'Farger' },
      PALETTES.map(([id, label]) =>
        h('button', {
          type: 'button',
          class: 'swatch',
          'data-palette': id,
          'aria-label': label,
          'aria-pressed': String(ctx.settings.palette === id),
          onclick: (e) => {
            ctx.updateSettings({ palette: id, ...colorResets() }); // a new palette starts from its own colours
            for (const b of swatches.children) b.setAttribute('aria-pressed', String(b === e.currentTarget));
          },
        }, '5')));

    const bright = h('input', { type: 'range', min: 0.2, max: 1, step: 0.05, value: ctx.settings.brightness, 'aria-label': 'Lysstyrke' });
    bright.addEventListener('input', () => ctx.updateSettings({ brightness: Number(bright.value) }));

    // How much the other digits dim while equal digits are marked: the
    // difference between marked and unmarked. Same setting as in utseende.
    const dimSpec = LOOK_NUMBERS.find((n) => n.key === 'uiDimOthers');
    const dim = h('input', { type: 'range', min: dimSpec.min, max: dimSpec.max, step: dimSpec.step, value: ctx.settings.uiDimOthers, 'aria-label': 'Forskjell mellom markerte og andre tall' });
    dim.addEventListener('input', () => ctx.updateSettings({ uiDimOthers: Number(dim.value) }));

    // On/off switches: the knob slides right and lights up when on.
    const toggle = (key, text) => {
      const input = h('input', { type: 'checkbox', role: 'switch' });
      input.checked = ctx.settings[key];
      input.addEventListener('change', () => ctx.updateSettings({ [key]: input.checked }));
      return h('label', { class: 'switch' }, h('span', {}, text), input, h('span', { class: 'track', 'aria-hidden': 'true' }));
    };

    const link = (href, text) => h('a', { href, onclick: () => closeMenu() }, text);

    // Hints, at the bottom of the menu. A hint that has nothing to do shows
    // a dash and leaves the menu open.
    const hints = h('div', { class: 'hints', role: 'group', 'aria-label': 'Hint' },
      h('span', {}, 'hint'),
      [['notes', 'notater'], ['eliminate', 'fjern'], ['digit', 'tall']].map(([kind, text]) =>
        h('button', {
          type: 'button',
          onclick: (e) => {
            const btn = e.currentTarget;
            if (board?.hint(kind)) return closeMenu();
            btn.textContent = '–';
            setTimeout(() => (btn.textContent = text), 1200);
          },
        }, text)));

    sheet.replaceChildren(
      actions,
      levelPicker,
      swatches,
      h('div', { class: 'bright' }, icons.sun(), bright),
      h('div', { class: 'bright' }, icons.contrast(), dim),
      toggle('highlightSame', 'marker like tall'),
      toggle('autoRemoveNotes', 'rydd notater'),
      h('nav', { class: 'links' },
        link('#utseende', 'utseende'),
        link('#importer', 'importer'),
        link('#statistikk', 'statistikk')),
      board?.game && !board.finished ? hints : null,
    );
    backdrop.hidden = false;
    sheet.hidden = false;
  }

  function closeMenu() {
    if (sheet.hidden) return;
    backdrop.hidden = true;
    sheet.hidden = true;
    board?.hold(false);
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeMenu();
      if (location.hash && location.hash !== '#spill') location.hash = '#spill'; // out of #importer, #statistikk and #utseende
    }
  });

  // ---------------------------------------------------------------------------
  // Appearance (#utseende): a panel over the lower part of the screen. The game
  // keeps its real size behind it, so every change shows on your own board.

  let tune = null;

  async function openLook() {
    if (!board) mountGame();
    await mounting;
    if (!board || location.hash !== '#utseende') return;
    const panel = renderLookPanel(ctx, {
      onClose: () => (location.hash = '#spill'),
      onReset: () => {
        closeLook();
        openLook(); // draw the controls again with the defaults
      },
    });
    if (tune) tune.replaceWith(panel);
    else app.append(panel);
    tune = panel;
    main.querySelector('.game-page')?.classList.add('tuning');
    board.hold(true);
    board.previewMark(true); // show a marked digit, so the marking settings are visible
  }

  function closeLook() {
    if (!tune) return;
    tune.remove();
    tune = null;
    main.querySelector('.game-page')?.classList.remove('tuning');
    board?.previewMark(false);
    board?.hold(false);
  }

  // ---------------------------------------------------------------------------
  // Shell

  const main = h('div', { class: 'shell' });
  app.replaceChildren(main, backdrop, sheet);

  function show() {
    closeMenu();
    const hash = location.hash.slice(1);
    const page = ['importer', 'statistikk', 'utseende'].includes(hash) ? hash : 'spill';
    if (page === 'utseende') return openLook();
    closeLook();
    if (page !== 'spill' && board) {
      board.destroy();
      board = null;
    }
    const notice = [];
    if (ctx.offline) notice.push(h('p', { class: 'notice' }, 'frakoblet'));
    if (ctx.message) {
      notice.push(h('p', { class: 'notice' }, ctx.message));
      ctx.message = '';
    }
    if (page === 'spill') {
      if (!board) mountGame();
      else if (pendingStart) {
        const entry = pendingStart;
        pendingStart = null;
        leaveCurrent().then(() => start(entry));
      }
      if (notice.length) {
        main.querySelector('.notice-wrap')?.remove();
        main.prepend(h('div', { class: 'notice-wrap' }, notice));
        setTimeout(() => main.querySelector('.notice-wrap')?.remove(), 4000);
      }
      return;
    }
    const content = page === 'importer' ? renderImport(ctx) : renderStats(ctx);
    main.replaceChildren(
      h('main', { class: 'page' },
        h('a', { class: 'back', href: '#spill', 'aria-label': 'Tilbake til brettet' }, icons.back()),
        notice,
        content));
  }

  window.addEventListener('hashchange', show);
  show();
}
