// Contenu de la fenêtre : lecture en cours, accueil, bibliothèque, recherche.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {ContextMenu} from './menu.js';
import {DEVICE_NAME, BINARY, SERVICE} from './paths.js';

// Nom propre à chaque version : deux versions peuvent cohabiter dans le Shell.
const gtype = name => ({GTypeName: `Popspot_${import.meta.url.match(/releases\/(\w+)\//)[1]}_${name}`});

const VERTICAL = Clutter.Orientation.VERTICAL;
const {CENTER: MID, END} = Clutter.ActorAlign;

const TABS = [
    ['home', 'Accueil'],
    ['playlists', 'Playlists'],
    ['albums', 'Albums'],
    ['liked', 'Likés'],
    ['recent', 'Récents'],
    ['queue', 'File'],
];

// Données dont dépend chaque page.
const DEPENDS = {
    home: ['playlists', 'albums', 'recent', 'suggest', 'pins'],
    playlists: ['playlists', 'pins', 'recent'],
    albums: ['albums', 'pins'],
    liked: ['liked'],
    recent: ['recent'],
    queue: ['queue'],
};

const LIKED = {kind: 'liked', uri: 'liked', title: 'Titres likés'};
const SYNC_ITEMS = 9;

const fmt = ms => {
    const s = Math.floor(ms / 1000);
    const pad = n => String(n).padStart(2, '0');
    return s >= 3600
        ? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`
        : `${Math.floor(s / 60)}:${pad(s % 60)}`;
};

function fmtDate(iso) {
    const d = new Date(iso);
    const now = new Date();
    const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) -
        new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
    if (days <= 0)
        return 'aujourd\'hui';
    if (days === 1)
        return 'hier';
    return d.toLocaleDateString('fr-FR', {
        day: 'numeric', month: 'short', ...d.getFullYear() === now.getFullYear() ? {} : {year: 'numeric'},
    });
}

const plural = (n, word) => `${n.toLocaleString('fr-FR')} ${word}${n > 1 ? 's' : ''}`;

function label(text, styleClass, props = {}) {
    const l = new St.Label({text, style_class: styleClass, ...props});
    l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return l;
}

function iconButton(icon, name, onClick, styleClass = '') {
    const b = new St.Button({
        style_class: `popspot-icon-button ${styleClass}`,
        can_focus: true,
        y_align: MID,
        x_align: MID,
        accessible_name: name,
        child: typeof icon === 'string' ? new St.Icon({icon_name: icon}) : new St.Icon({gicon: icon}),
    });
    b.connect('clicked', onClick);
    return b;
}

// N'afficher pleinement les actions secondaires qu'au survol.
function revealOnHover(container, action, rest) {
    action.opacity = rest;
    const sync = () => action.ease({
        opacity: container.hover || action.has_key_focus() ? 255 : rest,
        duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
    });
    container.connect('notify::hover', sync);
    action.connect('key-focus-in', sync);
    action.connect('key-focus-out', sync);
}

// Trois barres animées : ce qui est en train de jouer.
const Equalizer = GObject.registerClass(gtype('Equalizer'),
class PopspotEqualizer extends St.BoxLayout {
    _init(size) {
        super._init({style_class: `popspot-eq ${size > 60 ? '' : 'small'}`, x_align: MID, y_align: MID,
            x_expand: true, y_expand: true});
        this._bars = [520, 380, 610].map(ms => {
            const bar = new St.Widget({style_class: 'popspot-eq-bar', y_align: END});
            bar.set_pivot_point(0.5, 1);
            bar._ms = ms;
            this.add_child(bar);
            return bar;
        });
        this.connect('notify::mapped', () => this._sync());
    }

    setPlaying(playing) {
        this._playing = playing;
        this._sync();
    }

    _sync() {
        // Aucune animation quand la fenêtre est fermée ou en pause.
        const run = this._playing && this.mapped;
        if (run === this._running)
            return;
        this._running = run;
        this._bars.forEach(bar => {
            bar.remove_all_transitions();
            bar.scale_y = run ? 0.3 : 0.45;
            if (run) {
                bar.ease({
                    scale_y: 1, duration: bar._ms, autoReverse: true, repeatCount: -1,
                    mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                });
            }
        });
    }
});

const Cover = GObject.registerClass(gtype('Cover'),
class PopspotCover extends St.Bin {
    _init(size, styleClass, covers, px = size > 60 ? 264 : 120) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        super._init({
            style_class: `popspot-cover ${styleClass}`,
            width: size * scale,
            height: size * scale,
            y_align: MID,
            x_align: MID,
            x_expand: false,
            y_expand: false,
        });
        this._covers = covers;
        this._size = size;
        this._px = px;
        this._icon = new St.Icon({
            icon_name: 'folder-music-symbolic', icon_size: Math.round(size * 0.4),
            x_expand: true, y_expand: true, x_align: MID, y_align: MID,
        });
        this.child = this._icon;
        this._url = null;
        this.connect('destroy', () => {
            this._gone = true;
            // L'icône n'a plus de parent quand l'égaliseur est affiché.
            if (this._eq)
                this._icon.destroy();
        });
    }

    setState(current, playing) {
        if (current && !this._eq) {
            this._eq = new Equalizer(this._size);
            this.child = this._eq;
        } else if (!current && this._eq) {
            this.child = this._icon;
            // Clutter réaffiche tout acteur rattaché à un parent.
            this._icon.visible = !this.style;
            this._eq.destroy();
            this._eq = null;
        }
        this._eq?.setPlaying(playing);
    }

    setLiked(gicon) {
        this.add_style_class_name('liked');
        this._icon.gicon = gicon;
        return this;
    }

    _apply(path) {
        this.style = path
            ? `background-image: url("file://${path}"); background-size: cover;` : null;
        this._icon.visible = !path;
    }

    async setUrl(url) {
        if (url === this._url)
            return null;
        this._url = url;
        // Déjà sur disque : afficher sans passer par un écran vide.
        let path = this._covers.peek(url, this._px);
        if (!path) {
            path = await this._covers.get(url, this._px);
            if (this._gone || this._url !== url)
                return null;
        }
        this._apply(path);
        return path;
    }
});

// Signale l'élément en cours : barres animées, titre coloré, bouton pause.
function showState(item, current, playing) {
    if (current)
        item.add_style_class_name('current');
    else
        item.remove_style_class_name('current');
    item.cover.setState(current, playing);
    if (item.play) {
        const pause = current && playing;
        item.play.child.icon_name = pause
            ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        item.play.accessible_name = pause ? 'Pause' : 'Lire';
    }
}

// Base commune : un clic ouvre, un clic droit affiche le menu.
function openButton(popup, page, data, props) {
    const b = new St.Button({
        can_focus: true,
        button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
        accessible_name: [data.title, data.subtitle].filter(Boolean).join(', '),
        ...props,
    });
    b.connect('clicked', (_b, button) => {
        if (button === Clutter.BUTTON_SECONDARY)
            popup.showMenu(data, page, null, b);
        else
            popup.activate(data, page, b);
    });
    // Touche Menu ou Maj+F10.
    b.connect('popup-menu', () => popup.showMenu(data, page, b, b));
    b.connect('key-focus-in', () => popup.scrollTo(b));
    b.connect('notify::hover', () => popup.prefetch(b.hover ? data : null));
    return b;
}

function coverFor(popup, data, size, extra = '') {
    const cover = new Cover(size, `${data.round ? 'round' : ''} ${extra}`, popup.covers);
    if (data.kind === 'liked')
        return cover.setLiked(popup.icons.on);
    cover.setUrl(size > 60 ? data.image : data.thumb || data.image).catch(() => {});
    return cover;
}

// Poignée d'une ligne de la file : la faire glisser pour la déplacer.
const DragHandle = GObject.registerClass(gtype('DragHandle'),
class PopspotDragHandle extends St.Bin {
    _init(row, popup) {
        super._init({
            style_class: 'popspot-handle', reactive: true, track_hover: true, y_align: MID,
            child: new St.Icon({icon_name: 'list-drag-handle-symbolic', icon_size: 16}),
            accessible_name: 'Glisser pour déplacer',
        });
        const pan = new Clutter.PanGesture();
        pan.set_begin_threshold(0);
        pan.connect('recognize', () => {
            this._grab = global.stage.grab(this);
            popup.dragBegin(row, pan.get_centroid_abs().y);
        });
        pan.connect('pan-update', () => popup.dragMove(pan.get_centroid_abs().y));
        const finish = done => {
            this._grab?.dismiss();
            this._grab = null;
            popup.dragEnd(done);
        };
        pan.connect('end', () => finish(true));
        pan.connect('cancel', () => finish(false));
        this.connect('destroy', () => this._grab && finish(false));
        this.add_action(pan);
    }
});

const Row = GObject.registerClass(gtype('Row'),
class PopspotRow extends St.BoxLayout {
    _init(data, popup, page) {
        super._init({
            style_class: 'popspot-row', track_hover: true, reactive: true, x_expand: true,
        });
        this.data = data;
        const content = new St.BoxLayout({style_class: 'popspot-row-content', x_expand: true});
        this.cover = coverFor(popup, data, 42);
        content.add_child(this.cover);
        const text = new St.BoxLayout({orientation: VERTICAL, x_expand: true, y_align: MID});
        text.add_child(label(data.title, 'popspot-row-title'));
        if (data.subtitle)
            text.add_child(label(data.subtitle, 'popspot-dim'));
        content.add_child(text);
        if (data.added && !data.added.startsWith('1970'))
            content.add_child(label(fmtDate(data.added), 'popspot-dim', {y_align: MID}));
        if (data.duration)
            content.add_child(label(fmt(data.duration), 'popspot-dim', {y_align: MID}));
        const main = openButton(popup, page, data, {
            child: content, x_expand: true, style_class: 'popspot-row-main', reactive: !data.disabled,
        });
        this.add_child(main);
        // Dans la file, au clavier : Suppr retire, Alt+flèches déplace.
        if (data.queued)
            main.connect('key-press-event', (_b, event) => popup.queueKey(this, event));
        let action = null;
        if (data.kind !== 'track') {
            action = this.play = iconButton('media-playback-start-symbolic', 'Lire', () => popup.toggle(data));
        } else if (data.queued) {
            action = iconButton('window-close-symbolic', 'Retirer de la file', () => popup.removeQueued(this));
            this.add_child(new DragHandle(this, popup));
        } else if (!data.disabled) {
            action = iconButton('list-add-symbolic', 'Ajouter à la file', () => popup.enqueue(data));
        }
        if (action) {
            this.add_child(action);
            revealOnHover(this, action, 90);
        }
        if (data.disabled)
            this.opacity = 110;
    }
});

// Tuile large de l'accueil : pochette à gauche, titre à droite.
const Tile = GObject.registerClass(gtype('Tile'),
class PopspotTile extends St.BoxLayout {
    _init(data, popup, page) {
        super._init({
            style_class: 'popspot-tile', track_hover: true, reactive: true, x_expand: true,
        });
        this.data = data;
        const content = new St.BoxLayout({style_class: 'popspot-tile-content', x_expand: true});
        this.cover = coverFor(popup, data, 48, 'flush');
        content.add_child(this.cover);
        content.add_child(label(data.title, 'popspot-row-title', {y_align: MID, x_expand: true}));
        this.add_child(openButton(popup, page, data, {
            child: content, x_expand: true, style_class: 'popspot-tile-main',
        }));
        const play = iconButton('media-playback-start-symbolic', 'Lire',
            () => popup.toggle(data), 'round-play small');
        this.play = play;
        this.add_child(play);
        revealOnHover(this, play, 0);
    }
});

const Card = GObject.registerClass(gtype('Card'),
class PopspotCard extends St.BoxLayout {
    _init(data, popup, page, size) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        super._init({
            style_class: 'popspot-card', orientation: VERTICAL,
            track_hover: true, reactive: true, width: size * scale,
        });
        this.data = data;
        const top = new St.Widget({layout_manager: new Clutter.BinLayout(), x_align: MID});
        this.cover = coverFor(popup, data, size, 'card');
        top.add_child(openButton(popup, page, data, {
            child: this.cover, style_class: 'popspot-card-main',
        }));
        const play = iconButton('media-playback-start-symbolic', `Lire ${data.title}`,
            () => popup.toggle(data), 'round-play');
        this.play = play;
        Object.assign(play, {x_expand: true, y_expand: true, x_align: END, y_align: END});
        top.add_child(play);
        revealOnHover(this, play, 0);
        this.add_child(top);
        this.add_child(label(data.title, 'popspot-card-title'));
        if (data.subtitle)
            this.add_child(label(data.subtitle, 'popspot-dim'));
    }
});

// Une page défilante. Son contenu est décrit par des blocs ; il n'est
// reconstruit que si cette description change.
class Page {
    constructor(popup, key) {
        this.key = key;
        this.popup = popup;
        this.items = [];
        this.next = null;
        // Titres déjà connus mais pas encore construits.
        this.rest = [];
        this._sig = null;
        this._idle = 0;
        this.box = new St.BoxLayout({style_class: 'popspot-list', orientation: VERTICAL, x_expand: true});
        this.actor = new St.ScrollView({
            style_class: 'popspot-scroll', visible: false,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.EXTERNAL,
            x_expand: true, y_expand: true, child: this.box,
        });
        this.actor.vadjustment.connect('notify::value', () => this._maybeMore());
        this.actor.connect('destroy', () => {
            this.gone = true;
            this._stop();
        });
    }

    get adj() {
        return this.actor.vadjustment;
    }

    _maybeMore() {
        const a = this.adj;
        if ((this.next || this.rest.length) && !this._idle && !this.loading && a.value + a.page_size > a.upper - 500)
            this.popup.loadMore(this);
    }

    _stop() {
        if (this._idle)
            GLib.source_remove(this._idle);
        this._idle = 0;
    }

    set(blocks, {force = false, keep = false} = {}) {
        const sig = JSON.stringify(blocks);
        if (sig === this._sig) {
            this._pending = null;
            return;
        }
        // Ne pas faire sauter la liste sous les yeux de l'utilisateur.
        if (!force && this._sig && this.actor.mapped && this.adj.value > 0) {
            this._pending = blocks;
            return;
        }
        this._pending = null;
        this._sig = sig;
        this._stop();
        this.box.destroy_all_children();
        this.items = [];
        this._list = false;
        const steps = blocks.flatMap(b => this._steps(b));
        if (keep) {
            // Remplacer sur place : tout construire, puis retrouver la position.
            const value = this.adj.value;
            this._run(steps, steps.length);
            this.adj.value = value;
        } else {
            this.adj.value = 0;
            this._run(steps);
        }
    }

    // Liste modifiable : les lignes déjà construites sont gardées et déplacées,
    // la position de défilement ne bouge pas.
    setList(head, rows) {
        const sig = JSON.stringify([head, rows]);
        if (sig === this._sig)
            return;
        this._pending = null;
        this._sig = sig;
        this._stop();
        if (!this._list) {
            this.box.destroy_all_children();
            this.items = [];
            this._list = true;
        }
        const pool = new Map();
        for (const row of this.items) {
            const key = JSON.stringify(row.data);
            pool.set(key, [...pool.get(key) ?? [], row]);
        }
        this._head?.destroy();
        this._head = this._steps(head)[0]();
        this._head.connect('destroy', () => (this._head = null));
        this.box.insert_child_at_index(this._head, 0);
        this.items = rows.map((data, i) => {
            const row = pool.get(JSON.stringify(data))?.shift() ?? new Row(data, this.popup, this);
            row.remove_transition('translation-y');
            row.translation_y = 0;
            if (!row.get_parent())
                this.box.insert_child_at_index(row, i + 1);
            else
                this.box.set_child_at_index(row, i + 1);
            return row;
        });
        [...pool.values()].flat().forEach(row => row.destroy());
        this.popup.markCurrent(this);
    }

    applyPending(keep = false) {
        if (this._pending) {
            const blocks = this._pending;
            this.set(blocks, {force: true, keep});
        }
    }

    append(rows) {
        this._run(this._steps({type: 'rows', items: rows}));
    }

    // Les premiers éléments tout de suite, le reste par petits lots pour
    // garder l'animation d'ouverture fluide.
    _run(steps, sync = SYNC_ITEMS) {
        steps.splice(0, sync).forEach(s => this.box.add_child(s()));
        this.popup.markCurrent(this);
        if (!steps.length)
            return;
        this._idle = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 12, () => {
            steps.splice(0, 4).forEach(s => this.box.add_child(s()));
            if (steps.length)
                return GLib.SOURCE_CONTINUE;
            this._idle = 0;
            this.popup.markCurrent(this);
            return GLib.SOURCE_REMOVE;
        });
    }

    _add(item) {
        this.items.push(item);
        return item;
    }

    _steps(b) {
        const p = this.popup;
        const line = (items, cols, style, make) => {
            const steps = [];
            for (let i = 0; i < items.length; i += cols) {
                steps.push(() => {
                    const box = new St.BoxLayout({style_class: style, x_expand: true});
                    items.slice(i, i + cols).forEach(d => box.add_child(this._add(make(d))));
                    return box;
                });
            }
            return steps;
        };
        switch (b.type) {
        case 'rows':
            return b.items.map(d => () => this._add(new Row(d, p, this)));
        case 'grid':
            return line(b.items, b.cols, 'popspot-grid',
                d => new Card(d, p, this, b.cols === 4 ? 97 : 133));
        case 'tiles': {
            const steps = line(b.items, 2, 'popspot-tiles', d => new Tile(d, p, this));
            return steps.map(s => () => {
                const box = s();
                box.layout_manager.homogeneous = true;
                // Garder la moitié de la largeur quand la tuile est seule.
                if (box.get_n_children() === 1)
                    box.add_child(new St.Widget({x_expand: true}));
                return box;
            });
        }
        case 'heading':
            return [() => {
                const box = new St.BoxLayout({style_class: 'popspot-heading', x_expand: true});
                box.add_child(label(b.text, 'popspot-heading-text', {x_expand: true, y_align: MID}));
                for (const {label: text, action} of b.actions ?? (b.action ? [b] : [])) {
                    const btn = new St.Button({
                        label: text, style_class: 'popspot-link', can_focus: true, y_align: MID,
                    });
                    btn.connect('clicked', () => p.action(action));
                    box.add_child(btn);
                }
                return box;
            }];
        case 'banner':
            return [() => p.banner(b, this)];
        case 'hint':
            return [() => label(b.text, 'popspot-hint')];
        case 'message':
            return [() => label(b.text, 'popspot-message', {x_align: MID, x_expand: true})];
        case 'notice':
            return [() => p.notice(b)];
        case 'skeleton':
            return Array.from({length: 6}, () => () => {
                const box = new St.BoxLayout({style_class: 'popspot-skeleton'});
                box.add_child(new St.Widget({style_class: 'popspot-bone', width: 42, height: 42}));
                box.add_child(new St.Widget({style_class: 'popspot-bone', width: 190, height: 14, y_align: MID}));
                return box;
            });
        }
        return [];
    }
}

export const Popup = GObject.registerClass(gtype('Popup'),
class PopspotPopup extends St.BoxLayout {
    _init({soloist, api, queue, covers, library, dir, openPrefs, onTint, authorize}) {
        super._init({style_class: 'popspot', orientation: VERTICAL});
        this.soloist = soloist;
        this.api = api;
        this.queue = queue;
        this.covers = covers;
        this._library = library;
        this._openPrefs = openPrefs;
        this._onTint = onTint;
        this._authorize = authorize;
        this.icons = this._icons = {
            on: Gio.icon_new_for_string(`${dir}/icons/heart-filled-symbolic.svg`),
            off: Gio.icon_new_for_string(`${dir}/icons/heart-outline-symbolic.svg`),
        };
        this._visible = false;
        this._liked = false;
        this._timers = {};
        this._pages = {};
        this._stack = [];
        this._tab = 'home';
        this._errors = {};

        this._buildHero();
        this._buildNav();
        // Par-dessus la page, pour que la fenêtre ne change pas de taille.
        this._toast = label('', 'popspot-toast', {
            visible: false, x_expand: true, y_expand: true, x_align: MID, y_align: END,
        });
        this._bin.add_child(this._toast);
        this._menu = new ContextMenu(this._bin);

        soloist.connectObject(
            'changed', (_o, what) => this._onPlayer(what),
            'error', (_o, msg) => this.toast(msg), this);
        queue.tailProvider = (known, last) => this._queueTail(known, last);
        queue.connectObject(
            'begin', () => (this._queueRow = this._contextRow),
            'changed', () => this._update('queue'),
            'applied', (_o, uris) => {
                this._started = this._queueRow ? {data: this._queueRow, uris: new Set(uris)} : null;
                this._syncContext();
            },
            'error', (_o, msg) => this.toast(`File non appliquée : ${msg}`), this);
        library.connectObject('updated', (_o, key) => this._onData(key), this);
        this.connect('destroy', () => {
            this._gone = true;
            Object.values(this._timers).forEach(id => id && GLib.source_remove(id));
            this._timers = {};
            soloist.disconnectObject(this);
            queue.tailProvider = null;
            queue.disconnectObject(this);
            library.disconnectObject(this);
        });
        this._onPlayer('all');
        this._openTab('home');
    }

    _timer(name, ms, fn) {
        this._clearTimer(name);
        this._timers[name] = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            if (fn() === true)
                return GLib.SOURCE_CONTINUE;
            this._timers[name] = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearTimer(name) {
        if (this._timers[name])
            GLib.source_remove(this._timers[name]);
        this._timers[name] = 0;
    }

    toast(text) {
        this._toast.text = text;
        this._bin.set_child_above_sibling(this._toast, null);
        this._toast.show();
        this._timer('toast', 3000, () => this._toast.hide());
    }

    /* ---------- lecture en cours ---------- */

    _buildHero() {
        const s = this.soloist;
        this._hero = new St.BoxLayout({style_class: 'popspot-hero', orientation: VERTICAL});
        this.add_child(this._hero);

        const top = new St.BoxLayout({style_class: 'popspot-hero-top'});
        this._cover = new Cover(84, 'large', this.covers, 300);
        top.add_child(this._cover);
        const text = new St.BoxLayout({orientation: VERTICAL, x_expand: true, y_align: MID});
        this._title = label('', 'popspot-title');
        this._artist = label('', 'popspot-artist');
        this._contextLabel = label('', '');
        this._context = new St.Button({
            style_class: 'popspot-context', can_focus: true, child: this._contextLabel,
            x_align: Clutter.ActorAlign.START,
        });
        this._context.connect('clicked', () => this._openContext());
        [this._title, this._artist, this._context].forEach(l => text.add_child(l));
        top.add_child(text);
        this._like = iconButton(this._icons.off, 'Ajouter aux titres likés', () => this._toggleLike());
        top.add_child(this._like);
        top.add_child(iconButton('view-more-symbolic', 'Options du titre', () => {
            const t = this.soloist.track;
            this.showMenu({kind: 'track', uri: t.uri, title: t.name, subtitle: t.artists.join(', '), image: t.cover}, null);
        }));
        this._hero.add_child(top);

        const progress = new St.BoxLayout({style_class: 'popspot-progress'});
        this._elapsed = label('0:00', 'popspot-time', {y_align: MID});
        this._total = label('0:00', 'popspot-time', {y_align: MID, x_align: Clutter.ActorAlign.END});
        this._seek = this._slider('Position', v => s.seek(v * (s.track?.duration ?? 0)), true);
        this._seek.connect('notify::value', () => {
            if (this._seek._dragged)
                this._elapsed.text = fmt(this._seek.value * (s.track?.duration ?? 0));
        });
        [this._elapsed, this._seek, this._total].forEach(c => progress.add_child(c));
        this._hero.add_child(progress);

        const controls = new St.BoxLayout({style_class: 'popspot-controls'});
        this._shuffle = iconButton('media-playlist-shuffle-symbolic', 'Aléatoire',
            () => s.setShuffle(!s.shuffle));
        this._repeat = iconButton('media-playlist-repeat-symbolic', 'Répéter',
            () => s.setRepeat({off: 'context', context: 'track', track: 'off'}[s.repeat] ?? 'off'));
        this._play = iconButton('media-playback-start-symbolic', 'Lecture',
            () => s.playPause(), 'play');
        [
            this._shuffle,
            iconButton('media-skip-backward-symbolic', 'Précédent', () => s.previous()),
            this._play,
            iconButton('media-skip-forward-symbolic', 'Suivant', () => s.next()),
            this._repeat,
        ].forEach(c => controls.add_child(c));

        const volume = new St.BoxLayout({style_class: 'popspot-volume', x_expand: true});
        volume.add_child(new St.Icon({
            icon_name: 'audio-volume-high-symbolic', icon_size: 14, y_align: MID,
        }));
        this._volume = this._slider('Volume', v => s.setVolume(v * 100), false);
        volume.add_child(this._volume);
        controls.add_child(volume);
        this._hero.add_child(controls);
    }

    // onDrop : n'appliquer qu'au relâchement (déplacement dans le titre).
    _slider(name, apply, onDrop) {
        const slider = new Slider(0);
        slider.accessible_name = name;
        slider.x_expand = true;
        slider.y_align = MID;
        slider.connect('drag-begin', () => (slider._dragged = true));
        slider.connect('drag-end', () => {
            slider._dragged = false;
            this._clearTimer(name);
            apply(slider.value);
        });
        slider.connect('notify::value', () => {
            if (slider._internal || (slider._dragged && onDrop))
                return;
            if (!this._timers[name])
                this._timer(name, 120, () => apply(slider.value));
        });
        return slider;
    }

    _setSlider(slider, name, value) {
        if (slider._dragged || this._timers[name])
            return;
        slider._internal = true;
        slider.value = Math.min(1, Math.max(0, value || 0));
        slider._internal = false;
    }

    _onPlayer(what) {
        const s = this.soloist;
        const all = what === 'all';
        if (all || what === 'track') {
            const t = s.track;
            this._hero.visible = !!t;
            if (!t)
                this._onTint(null);
            if (t) {
                this._title.text = t.name;
                this._artist.text = t.artists.join(', ') || t.album;
                this._total.text = fmt(t.duration);
                this._cover.setUrl(t.coverLarge).then(path => path && this._tint(path)).catch(() => {});
            }
            if (t?.uri !== this._likedUri) {
                this._likedUri = t?.uri;
                this._setLiked(false);
                this._syncContext();
                if (this._visible)
                    this._checkLiked();
                else
                    this._likedStale = true;
            }
            this._markCurrent();
        }
        if (all || what === 'context') {
            this._syncContext();
        }
        if (all || what === 'status') {
            this._play.child.icon_name = s.playing
                ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
            this._play.accessible_name = s.playing ? 'Pause' : 'Lecture';
            this._markCurrent();
            this._tick();
        }
        if (all || what === 'options') {
            this._toggleClass(this._shuffle, 'active', s.shuffle);
            this._toggleClass(this._repeat, 'active', s.repeat !== 'off');
            this._repeat.child.icon_name = s.repeat === 'track'
                ? 'media-playlist-repeat-song-symbolic' : 'media-playlist-repeat-symbolic';
        }
        if (all || what === 'volume')
            this._setSlider(this._volume, 'Volume', s.volume / 100);
        if (all || what === 'track' || what === 'position')
            this._updatePosition();

        if (all)
            this._syncNotice();
        if (what === 'queue' || all)
            this._update('queue');
        if ((all || what === 'context') && s.context)
            this._library.noteContext(s.context.uri);
    }

    // Ce qui tourne : 'liked', l'adresse d'une playlist ou d'un album, ou null.
    get _playingFrom() {
        const uri = this.soloist.context?.uri ?? '';
        if (/:collection$/.test(uri))
            return 'liked';
        // Lecture lancée en liste explicite : le lecteur ignore la playlist d'origine.
        const own = this._started;
        if (own?.uris.has(this.soloist.track?.uri) && (!/^spotify:playlist:/.test(uri) || uri === own.data.uri))
            return own.data.uri;
        return uri || null;
    }

    _syncContext() {
        const from = this._playingFrom;
        const row = from === 'liked' ? LIKED
            : this._started?.data.uri === from ? this._started.data : this._library.lookup(from);
        const name = row?.title ?? this.soloist.context?.name ?? '';
        this._contextRow = row;
        const kind = {playlist: 'Playlist', album: 'Album'}[row?.kind ?? this.soloist.context?.type];
        this._contextLabel.text = kind ? `${kind} · ${name}` : name;
        this._context.visible = !!name && name !== this.soloist.track?.name;
        this._context.reactive = !!row;
        this._markCurrent();
    }

    _openContext() {
        const row = this._contextRow;
        if (!row || this._page.row?.uri === row.uri)
            return;
        this._openDetail(row);
    }

    _toggleClass(actor, name, on) {
        if (on)
            actor.add_style_class_name(name);
        else
            actor.remove_style_class_name(name);
    }

    async _tint(path) {
        const [r, g, b] = await this.covers.color(path);
        if (this._gone)
            return;
        this._onTint([r, g, b]);
        const dark = [r, g, b].map(v => Math.round(v * 0.45)).join(',');
        this._hero.style = `background-gradient-direction: vertical;
            background-gradient-start: rgb(${r},${g},${b}); background-gradient-end: rgb(${dark});`;
    }

    _updatePosition() {
        const {track, position} = this.soloist;
        if (this._seek._dragged || !track)
            return;
        this._elapsed.text = fmt(position);
        this._setSlider(this._seek, 'Position', track.duration ? position / track.duration : 0);
    }

    _tick() {
        if (this._visible && this.soloist.playing) {
            this._timer('tick', 500, () => {
                this._updatePosition();
                return true;
            });
        } else {
            this._clearTimer('tick');
        }
    }

    _setLiked(liked) {
        this._liked = liked;
        this._like.child.gicon = liked ? this._icons.on : this._icons.off;
        this._like.accessible_name = liked ? 'Retirer des titres likés' : 'Ajouter aux titres likés';
        this._toggleClass(this._like, 'active', liked);
    }

    async _checkLiked() {
        this._likedStale = false;
        const uri = this._likedUri;
        if (!uri)
            return;
        try {
            if (!await this.api.connected())
                return;
            const liked = await this.api.isLiked(uri);
            if (!this._gone && uri === this._likedUri)
                this._setLiked(liked);
        } catch {
            // Le cœur reste vide ; un clic affichera l'erreur éventuelle.
        }
    }

    async _toggleLike() {
        const uri = this._likedUri;
        const liked = !this._liked;
        this._setLiked(liked);
        try {
            await this.api.setLiked(uri, liked);
            this._library.invalidate('liked');
            this._library.refresh('liked').catch(() => {});
        } catch (e) {
            if (this._gone)
                return;
            if (uri === this._likedUri)
                this._setLiked(!liked);
            this.toast(e.message);
        }
    }

    /* ---------- navigation ---------- */

    _buildNav() {
        this._entry = new St.Entry({
            style_class: 'popspot-search',
            hint_text: 'Rechercher un titre, un artiste, un album…',
            can_focus: true,
            x_expand: true,
            primary_icon: new St.Icon({icon_name: 'edit-find-symbolic', icon_size: 16}),
        });
        this._clearIcon = new St.Icon({icon_name: 'edit-clear-symbolic', icon_size: 16});
        this._entry.connect('secondary-icon-clicked', () => (this._entry.text = ''));
        this._entry.clutter_text.connect('text-changed', () => this._onQuery());
        this.add_child(this._entry);

        this._tabs = new St.BoxLayout({style_class: 'popspot-tabs'});
        this._tabButtons = {};
        for (const [id, name] of TABS) {
            const b = new St.Button({
                style_class: 'popspot-tab', can_focus: true, x_expand: id !== 'home',
                accessible_name: name,
                ...id === 'home'
                    ? {child: new St.Icon({icon_name: 'go-home-symbolic', icon_size: 16})}
                    : {label: name},
            });
            b.connect('clicked', () => this._openTab(id));
            this._tabButtons[id] = b;
            this._tabs.add_child(b);
        }
        this.add_child(this._tabs);

        this._notice = new St.Bin({x_expand: true, visible: false});
        this.add_child(this._notice);
        this._bin = new St.Widget({layout_manager: new Clutter.BinLayout(), x_expand: true});
        this.add_child(this._bin);
        this._fit();
    }

    // Hauteur de la liste : ce que l'écran permet, sans dépasser.
    _fit() {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const area = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        this._bin.height = Math.max(220, Math.min(440, area.height / scale - 380)) * scale;
    }

    scrollTo(actor) {
        const page = this._page;
        if (!page?.box.contains(actor))
            return;
        const [, y] = actor.get_transformed_position();
        const [, top] = page.actor.get_transformed_position();
        const delta = y < top ? y - top
            : Math.max(0, y + actor.height - top - page.actor.height);
        if (delta)
            page.adj.value += delta;
    }

    onOpen() {
        this._visible = true;
        this._fit();
        this._tick();
        this._updatePosition();
        if (this._likedStale)
            this._checkLiked();
        this._syncNotice();
        this._page.applyPending();
        // Revenir après un moment : repartir du haut, pas du milieu d'une liste.
        if (Date.now() - (this._closedAt ?? 0) > 30000)
            this._page.adj.value = 0;
        if (TABS.some(([id]) => id === this._page.key))
            this._refresh(this._page.key);
        global.stage.set_key_focus(this._entry.clutter_text);
    }

    onClose() {
        this._visible = false;
        this._closedAt = Date.now();
        this._menu.close();
        this._tick();
        this.prefetch(null);
    }

    _getPage(key) {
        if (!this._pages[key]) {
            this._pages[key] = new Page(this, key);
            this._bin.add_child(this._pages[key].actor);
        }
        return this._pages[key];
    }

    _show(page) {
        if (this._page !== page) {
            this._page?.actor.hide();
            this._page = page;
            page.applyPending();
            page.actor.opacity = 0;
            page.actor.show();
            page.actor.ease({opacity: 255, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
        const tab = this._stack.length ? this._stack[0].key : page.key;
        for (const [id, b] of Object.entries(this._tabButtons))
            this._toggleClass(b, 'active', id === tab);
    }

    _dropPage(page) {
        delete this._pages[page.key];
        if (this._page === page)
            this._page = null;
        page.actor.destroy();
    }

    _openTab(id) {
        const old = this._stack.length || !TABS.some(([t]) => t === this._page?.key)
            ? [this._page, ...this._stack].filter(p => p && !TABS.some(([t]) => t === p.key)) : [];
        this._stack = [];
        if (this._entry.text) {
            this._quiet = true;
            this._entry.text = '';
            this._quiet = false;
        }
        const again = this._page?.key === id;
        this._tab = id;
        const page = this._getPage(id);
        // Un onglet s'ouvre toujours en haut : les derniers ajouts d'abord.
        if (!again)
            page.adj.value = 0;
        else
            page.adj.ease(0, {duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._update(id, true);
        this._show(page);
        old.forEach(p => this._dropPage(p));
        this._refresh(id);
    }

    /* ---------- données vers pages ---------- */

    _onData(key) {
        // Le nom et la fiche de la playlist en cours viennent de ces données.
        this._syncContext();
        for (const [id, deps] of Object.entries(DEPENDS)) {
            if (key === 'all' || deps.includes(key))
                this._update(id);
        }
    }

    _update(id, create = false) {
        const page = this._pages[id] ?? (create ? this._getPage(id) : null);
        if (!page)
            return;
        if (id === 'queue' && this.queue.items.length) {
            this._updateQueue(page);
            return;
        }
        const blocks = this._blocks(id);
        if (blocks) {
            if (id === 'liked') {
                // Ne pas perdre les pages déjà chargées si rien n'a changé.
                const sig = JSON.stringify(blocks);
                if (sig !== page.firstSig) {
                    page.firstSig = sig;
                    page.next = this._library.data('liked').next;
                }
            }
            page.set(blocks);
        } else {
            page.set([this._errors[id] ?? {type: 'skeleton'}]);
        }
    }

    async _refresh(id) {
        if (id === 'queue')
            return;
        const keys = id === 'home' ? ['playlists', 'recent', 'liked'] : [id];
        try {
            await this._library.ready;
            if (!await this.api.connected()) {
                this._errors[id] = {
                    type: 'notice', action: 'prefs', label: 'Connecter',
                    text: 'Connecte ta bibliothèque pour voir tes playlists et lancer une recherche.',
                };
            } else {
                await Promise.all(keys.map(k => this._library.refresh(k)));
                delete this._errors[id];
                if (id === 'home')
                    this._library.refresh('suggest').catch(() => {});
            }
        } catch (e) {
            // Avec des données en cache, une panne réseau passe inaperçue.
            this._errors[id] = e.status === 401
                ? {type: 'notice', text: e.message, action: 'prefs', label: 'Reconnecter'}
                : {type: 'notice', text: e.message, action: `retry:${id}`, label: 'Réessayer'};
        }
        if (!this._gone)
            this._update(id);
    }

    _blocks(id) {
        const lib = this._library;
        const list = (data, empty, make) => data && (data.length ? make(data) : [{type: 'message', text: empty}]);
        switch (id) {
        case 'home':
            return this._homeBlocks();
        case 'playlists':
            return list(lib.data('playlists'), 'Aucune playlist', d => {
                const pins = new Set(lib.pinned.map(p => p.uri));
                // Épinglées, puis dernières écoutées, puis l'ordre de Spotify.
                const recent = lib.running.map(r => r.uri);
                const rank = p => pins.has(p.uri) ? -1
                    : recent.includes(p.uri) ? recent.indexOf(p.uri) : recent.length;
                const sorted = d.map((p, i) => [rank(p), i, p])
                    .sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => x[2]);
                return [{type: 'grid', cols: 3, items: sorted}];
            });
        case 'albums':
            return list(lib.data('albums'), 'Aucun album enregistré',
                d => [{type: 'grid', cols: 3, items: d}]);
        case 'liked': {
            const d = lib.data('liked');
            return d && [
                {type: 'banner', item: LIKED, subtitle: `${plural(d.total, 'titre')} · derniers ajouts d'abord`},
                ...d.rows.length ? [{type: 'rows', items: d.rows}] : [{type: 'message', text: 'Aucun titre liké'}],
            ];
        }
        case 'recent':
            return list(lib.data('recent')?.tracks, 'Rien d\'écouté récemment',
                d => [{type: 'rows', items: d}]);
        case 'queue':
            return [{type: 'message', text: 'La file est vide'}];
        }
        return null;
    }

    _homeBlocks() {
        const lib = this._library;
        const playlists = lib.data('playlists');
        if (!playlists)
            return null;
        const pinned = lib.pinned;
        const pins = new Set(pinned.map(p => p.uri));
        const running = lib.running.filter(r => !pins.has(r.uri));
        const fill = pinned.length ? [] : playlists.filter(p => !running.slice(0, 4).includes(p)).slice(0, 3);
        const blocks = [{type: 'tiles', items: [LIKED, ...pinned, ...fill].map(
            ({kind, uri, id, title, image, thumb, round, snapshot}) =>
                ({kind, uri, id, title, image, thumb, round, snapshot}))}];
        if (!pinned.length)
            blocks.push({type: 'hint', text: 'Clic droit sur une playlist ou un album, puis « Épingler à l\'accueil »'});
        if (running.length) {
            blocks.push({type: 'heading', text: 'Ça tourne en ce moment'},
                {type: 'grid', cols: 4, items: running.slice(0, 4)});
        }
        const recent = lib.data('recent')?.tracks;
        if (recent?.length) {
            blocks.push({type: 'heading', text: 'Écoutés récemment', action: 'tab:recent', label: 'Tout voir'},
                {type: 'rows', items: recent.slice(0, 4)});
        }
        const suggest = lib.data('suggest');
        suggest?.byArtist.forEach(({name, albums}) => blocks.push(
            {type: 'heading', text: `Parce que tu écoutes ${name}`},
            {type: 'grid', cols: 4, items: albums}));
        if (suggest?.again.length) {
            blocks.push({type: 'heading', text: 'À redécouvrir dans tes likés', action: 'suggest', label: 'Changer'},
                {type: 'rows', items: suggest.again});
        }
        return blocks;
    }

    action(name) {
        const [verb, arg] = name.split(':');
        if (verb === 'tab') {
            this._openTab(arg);
        } else if (verb === 'queue') {
            if (arg === 'reset')
                this.queue.reset();
            else
                this.queue.clearAdded();
        } else if (verb === 'suggest') {
            const page = this._page;
            this._library.refresh('suggest', true)
                .then(() => !this._gone && page.applyPending(true))
                .catch(e => !this._gone && this.toast(e.message));
        } else if (verb === 'prefs') {
            this._openPrefs();
        } else if (verb === 'start') {
            this._startPlayer();
        } else if (verb === 'retry') {
            delete this._errors[arg];
            this._update(arg);
            this._refresh(arg);
        } else if (verb === 'reopen') {
            this._loadDetail(this._page);
        }
    }

    async loadMore(page) {
        if (page.rest.length) {
            page.append(page.rest.splice(0, 50));
            return;
        }
        page.loading = true;
        try {
            const from = page.next;
            const {rows, next} = await this._library.more(from, page.row);
            if (page.gone || page.next !== from)
                return;
            page.next = next;
            page.append(rows);
        } catch (e) {
            if (!page.gone) {
                page.next = null;
                this.toast(e.message);
            }
        } finally {
            page.loading = false;
        }
    }

    /* ---------- playlist, album, artiste ---------- */

    _openDetail(row) {
        if (row.kind === 'liked') {
            this._openTab('liked');
            return;
        }
        const key = `detail:${row.uri}:${this._stack.length}`;
        this._stack.push(this._page);
        const page = this._getPage(key);
        page.row = row;
        this._show(page);
        this._loadDetail(page);
    }

    async _loadDetail(page, force = false) {
        const {row} = page;
        const sortable = row.kind === 'playlist';
        const banner = {type: 'banner', item: row, subtitle: row.subtitle, back: true};
        const fill = d => {
            page.next = d.next;
            const rows = this._library.sorted(row, d.rows);
            page.rest = rows.slice(50);
            d = {rows: rows.slice(0, 50)};
            if (sortable)
                banner.order = this._library.keepsOrder(row.uri) ? 'Ordre de la playlist' : 'Derniers ajouts d\'abord';
            page.set([banner, row.kind === 'artist'
                ? {type: 'grid', cols: 3, items: d.rows} : {type: 'rows', items: d.rows},
            ...d.rows.length ? [] : [{type: 'message', text: 'Rien à afficher'}]], {force});
        };
        const cached = this._library.detail(row);
        if (cached)
            fill(cached);
        else
            page.set([banner, {type: 'skeleton'}], {force: true});
        try {
            const d = await this._library.openDetail(row);
            if (!page.gone && d !== cached)
                fill(d);
        } catch (e) {
            if (page.gone || cached)
                return;
            // Spotify masque le contenu de ses propres playlists.
            page.set([banner, e.status === 403 || e.status === 404
                ? {type: 'notice', text: 'Spotify ne donne pas la liste de ces titres, mais tu peux lancer la lecture avec le bouton ▶.'}
                : {type: 'notice', text: e.message, action: 'reopen', label: 'Réessayer'}], {force: true});
        }
    }

    _back() {
        const page = this._page;
        const prev = this._stack.pop();
        if (!prev)
            return;
        this._show(prev);
        this._dropPage(page);
    }

    // Charger dès le survol : au clic, la liste est souvent déjà là.
    prefetch(data) {
        this._clearTimer('prefetch');
        if (data && ['playlist', 'album'].includes(data.kind) && !this._library.detail(data))
            this._timer('prefetch', 150, () => void this._library.openDetail(data).catch(() => {}));
    }

    banner({item, subtitle, back, order}, page) {
        const box = new St.BoxLayout({style_class: 'popspot-banner', x_expand: true});
        if (back)
            box.add_child(iconButton('go-previous-symbolic', 'Retour', () => this._back()));
        box.data = item;
        box.cover = coverFor(this, item, 72, 'card');
        box.add_child(box.cover);
        const text = new St.BoxLayout({orientation: VERTICAL, x_expand: true, y_align: MID});
        text.add_child(label(item.title, 'popspot-title'));
        if (subtitle)
            text.add_child(label(subtitle, 'popspot-dim'));
        if (order) {
            const sort = new St.Button({
                label: `⇅ ${order}`, style_class: 'popspot-link popspot-order', can_focus: true,
                x_align: Clutter.ActorAlign.START, accessible_name: `Changer l'ordre, actuellement : ${order}`,
            });
            sort.connect('clicked', () => {
                this._library.toggleOrder(item.uri);
                this._loadDetail(page, true);
            });
            text.add_child(sort);
        }
        box.add_child(text);
        if (item.kind === 'playlist' || item.kind === 'album') {
            const pin = iconButton('view-pin-symbolic', 'Épingler à l\'accueil', () => {
                this._toggleClass(pin, 'active', this.togglePin(item));
            });
            this._toggleClass(pin, 'active', this._library.isPinned(item.uri));
            box.add_child(pin);
        }
        box.add_child(iconButton('media-playlist-shuffle-symbolic', 'Lecture aléatoire', () => {
            this.start(item, {shuffle: true});
        }));
        // ▶ lit dans l'ordre affiché ; l'aléatoire a son propre bouton.
        box.play = iconButton('media-playback-start-symbolic', 'Tout lire',
            () => this.toggle(item, {shuffle: false}), 'round-play');
        box.add_child(box.play);
        return page._add(box);
    }

    /* ---------- file d'attente ---------- */

    _updateQueue(page) {
        // Ne pas bouger les lignes pendant un glisser.
        if (this._drag) {
            this._drag.stale = true;
            return;
        }
        const items = this.queue.items;
        const actions = [];
        if (this.queue.edited)
            actions.push({label: 'Annuler les changements', action: 'queue:reset'});
        else if (items.some(t => t.source === 'queue'))
            actions.push({label: 'Vider mes ajouts', action: 'queue:clear'});
        page.setList({type: 'heading', text: 'À suivre', actions}, items.map(t => ({
            kind: 'track', queued: true, uri: t.uri, title: t.name,
            subtitle: t.artists.join(', '), image: t.cover, duration: t.duration,
        })));
    }

    _entryFor(data) {
        return {
            uri: data.uri, type: 'track', name: data.title, artists: data.subtitle ? [data.subtitle] : [],
            cover: data.image, duration: data.duration,
        };
    }

    enqueue(data) {
        if (this.queue.add(this._entryFor(data)))
            this.toast(`Ajouté à la file : ${data.title}`);
    }

    _queueIndex(row) {
        return this._pages.queue?.items.indexOf(row) ?? -1;
    }

    removeQueued(row) {
        const i = this._queueIndex(row);
        if (i < 0 || this._drag)
            return;
        // Garder le clavier dans la liste.
        const items = this._pages.queue.items;
        const near = row.contains(global.stage.get_key_focus()) ? items[i + 1] ?? items[i - 1] : null;
        near?.get_first_child().grab_key_focus();
        this.queue.remove(i);
    }

    moveQueued(row, to) {
        const i = this._queueIndex(row);
        if (i >= 0 && !this._drag && to >= 0 && to < this.queue.items.length && to !== i)
            this.queue.move(i, to);
    }

    queueKey(row, event) {
        const key = event.get_key_symbol();
        const alt = event.get_state() & Clutter.ModifierType.MOD1_MASK;
        if (key === Clutter.KEY_Delete)
            this.removeQueued(row);
        else if (alt && key === Clutter.KEY_Up)
            this.moveQueued(row, this._queueIndex(row) - 1);
        else if (alt && key === Clutter.KEY_Down)
            this.moveQueued(row, this._queueIndex(row) + 1);
        else
            return Clutter.EVENT_PROPAGATE;
        return Clutter.EVENT_STOP;
    }

    dragBegin(row, y) {
        const page = this._pages.queue;
        const from = this._queueIndex(row);
        if (from < 0)
            return;
        const [a, b] = page.items;
        this._drag = {
            page, row, from, to: from, y, start: y, scroll: page.adj.value,
            step: b ? b.get_allocation_box().y1 - a.get_allocation_box().y1 : row.height,
        };
        row.add_style_class_name('dragging');
        // Près du bord, la liste défile toute seule.
        this._timer('drag', 16, () => {
            const d = this._drag;
            const [, top] = page.actor.get_transformed_position();
            const edge = d.y < top + 36 ? -7 : d.y > top + page.actor.height - 36 ? 7 : 0;
            if (edge) {
                page.adj.value += edge;
                this.dragMove(d.y);
            }
            return true;
        });
    }

    dragMove(y) {
        const d = this._drag;
        if (!d)
            return;
        d.y = y;
        const last = d.page.items.length - 1;
        const dy = Math.max(-d.from * d.step, Math.min((last - d.from) * d.step,
            y - d.start + d.page.adj.value - d.scroll));
        d.row.translation_y = dy;
        const to = d.from + Math.round(dy / d.step);
        if (to === d.to)
            return;
        d.to = to;
        d.page.items.forEach((row, i) => {
            if (row === d.row)
                return;
            const shift = i > d.from && i <= to ? -d.step : i < d.from && i >= to ? d.step : 0;
            if ((row._shift ?? 0) !== shift) {
                row._shift = shift;
                row.ease({translation_y: shift, duration: 130, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            }
        });
    }

    dragEnd(done) {
        const d = this._drag;
        if (!d)
            return;
        this._drag = null;
        this._clearTimer('drag');
        if (this._gone)
            return;
        d.row.remove_style_class_name('dragging');
        d.page.items.forEach(row => {
            row.remove_transition('translation-y');
            row.translation_y = 0;
            row._shift = 0;
        });
        // La file a avancé pendant le geste : retrouver le titre déplacé.
        const late = d.stale && this.queue.items[d.from]?.uri !== d.row.data.uri;
        if (done && !late && d.to !== d.from)
            this.queue.move(d.from, d.to);
        else if (d.stale)
            this._update('queue');
    }

    // Ce que joue la playlist après les titres annoncés par le lecteur.
    async _queueTail(known, last) {
        const row = this._queueRow;
        if (!row)
            return [];
        const own = this._started?.data.uri === row.uri;
        const uris = own ? [...this._started.uris]
            : row.kind === 'liked' ? await this._library.playOrder(row)
                : ['playlist', 'album'].includes(row.kind)
                    ? (await this._library.openDetail(row)).rows.filter(r => !r.disabled).map(r => r.uri) : [];
        if (!this.soloist.shuffle)
            return uris.includes(last) ? uris.slice(uris.lastIndexOf(last) + 1) : [];
        const rest = uris.filter(u => !known.has(u));
        for (let i = rest.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [rest[i], rest[j]] = [rest[j], rest[i]];
        }
        return rest;
    }

    /* ---------- clic droit ---------- */

    closeMenu() {
        const open = this._menu.isOpen;
        this._menu.close();
        return open;
    }

    async showMenu(data, page, anchor = null, source = null) {
        const lib = this._library;
        const track = data.kind === 'track';
        const current = this._playingFrom === data.uri && this.soloist.playing;
        const entries = [];
        const share = {text: 'Partager (copier le lien)', icon: 'edit-copy-symbolic', run: () => this._share(data)};

        if (!track) {
            entries.push({
                text: current ? 'Pause' : 'Lire',
                icon: current ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic',
                run: () => this.toggle(data),
            }, {text: 'Lecture aléatoire', icon: 'media-playlist-shuffle-symbolic', run: () => this.start(data, {shuffle: true})});
            if (data.kind === 'album')
                entries.push({text: 'Ajouter à la file d\'attente', icon: 'list-add-symbolic', run: () => this._queueAlbum(data)});
            if (data.kind !== 'liked') {
                entries.push(null);
                if (data.kind !== 'artist') {
                    entries.push({
                        text: lib.isPinned(data.uri) ? 'Retirer de l\'accueil' : 'Épingler à l\'accueil',
                        icon: 'view-pin-symbolic', run: () => this.togglePin(data),
                    });
                }
                entries.push(share);
            }
            this._menu.open({title: data.title, entries, anchor});
            return;
        }

        const song = data.uri.startsWith('spotify:track:');
        const build = (liked, editable) => [
            ...page ? [{text: 'Lire', icon: 'media-playback-start-symbolic', run: () => this.activate(data, page, source)}] : [],
            ...data.queued ? [
                {text: 'Jouer juste après', icon: 'go-top-symbolic', run: () => this.moveQueued(source.get_parent(), 0)},
                {text: 'Retirer de la file', icon: 'window-close-symbolic', run: () => this.removeQueued(source.get_parent())},
            ] : [
                {
                    text: 'Jouer juste après', icon: 'go-top-symbolic', run: () => {
                        if (this.queue.addNext(this._entryFor(data)))
                            this.toast(`À suivre : ${data.title}`);
                    },
                },
                {text: 'Ajouter à la file d\'attente', icon: 'list-add-symbolic', run: () => this.enqueue(data)},
            ],
            {text: 'Ajouter à une playlist', icon: 'view-list-symbolic', arrow: true, run: () => this._pickPlaylist(data)},
            {
                text: liked ? 'Retirer des titres likés' : 'Ajouter aux titres likés',
                icon: liked ? this.icons.on : this.icons.off, run: () => this._like_(data, !liked),
            },
            ...editable ? [{
                text: 'Retirer de cette playlist', icon: 'user-trash-symbolic', danger: true, arrow: true,
                run: () => this._confirmRemove(data, page),
            }] : [],
            ...song ? [null,
                {text: 'Voir l\'artiste', icon: 'avatar-default-symbolic', run: () => this._goTo(data, 'artist')},
                {text: 'Voir l\'album', icon: 'media-optical-symbolic', run: () => this._goTo(data, 'album')}] : [],
            null, share,
        ];
        // Ouvrir tout de suite ; l'état « liké » exact arrive juste après.
        const known = page?.key === 'liked' || data.uri === this._likedUri && this._liked;
        let editable = false;
        this._menu.open({title: data.title, entries: build(known, editable), anchor});
        const token = this._menuToken = {};
        try {
            const [liked, edit] = await Promise.all([
                known || this.api.isLiked(data.uri), lib.canEdit(page?.row)]);
            editable = edit;
            if (!this._gone && this._menu.isOpen && this._menuToken === token && (liked !== known || editable))
                this._menu.open({title: data.title, entries: build(liked, editable), anchor});
        } catch {
            // Hors ligne : garder le menu tel quel.
        }
    }

    _share(data) {
        const [, kind, id] = data.uri.split(':');
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, `https://open.spotify.com/${kind}/${id}`);
        this.toast('Lien copié');
    }

    async _like_(data, liked) {
        if (data.uri === this._likedUri) {
            if (liked !== this._liked)
                this._toggleLike();
            return;
        }
        await this._try(async () => {
            await this.api.setLiked(data.uri, liked);
            this._library.refresh('liked', true).catch(() => {});
            return liked ? 'Ajouté aux titres likés' : 'Retiré des titres likés';
        });
    }

    async _queueAlbum(data) {
        await this._try(async () => {
            const {rows} = await this._library.openDetail(data);
            rows.filter(r => !r.disabled).forEach(r => this.queue.add(this._entryFor(r)));
            return `Ajouté à la file : ${data.title}`;
        });
    }

    async _goTo(data, what) {
        await this._try(async () => {
            const {album, artists} = await this._library.trackLinks(data.uri);
            if (!this._gone)
                this._openDetail(what === 'album' ? album : artists[0]);
        });
    }

    async _pickPlaylist(data) {
        this._menuToken = null;
        await this._try(async () => {
            if (!await this.api.canEditPlaylists()) {
                this._askEdit();
                return;
            }
            const lists = await this._library.editablePlaylists();
            if (this._gone || !this._menu.isOpen)
                return;
            this._menu.open({
                title: 'Ajouter à…',
                entries: lists.map(p => ({
                    text: p.title, icon: 'view-list-symbolic',
                    run: () => this._try(async () => await this._library.addToPlaylist(p, data.uri)
                        ? `Ajouté à ${p.title}` : `Déjà dans ${p.title}`),
                })),
            });
        });
    }

    _confirmRemove(data, page) {
        this._menuToken = null;
        this._try(async () => {
            if (!await this.api.canEditPlaylists()) {
                this._askEdit();
                return;
            }
            if (this._gone || !this._menu.isOpen)
                return;
            this._menu.open({
                title: `Retirer « ${data.title} » ?`,
                entries: [
                    {text: 'Annuler', icon: 'go-previous-symbolic', run: () => {}},
                    {
                        text: 'Retirer de la playlist', icon: 'user-trash-symbolic', danger: true,
                        run: () => this._try(async () => {
                            await this._library.removeFromPlaylist(page.row, data.uri);
                            if (!page.gone)
                                this._loadDetail(page, true);
                            return 'Retiré de la playlist';
                        }),
                    },
                ],
            });
        });
    }

    _askEdit() {
        if (this._gone || !this._menu.isOpen)
            return;
        this._menu.open({
            title: 'Spotify doit t\'autoriser à modifier tes playlists',
            entries: [{
                text: 'Autoriser dans le navigateur', icon: 'web-browser-symbolic',
                run: () => this._authorize(),
            }, {text: 'Plus tard', icon: 'go-previous-symbolic', run: () => {}}],
        });
    }

    // Affiche le message renvoyé, ou l'erreur.
    async _try(fn) {
        try {
            const text = await fn();
            if (text && !this._gone)
                this.toast(text);
        } catch (e) {
            if (!this._gone)
                this.toast(e.message);
        }
    }

    togglePin(data) {
        if (data.kind !== 'playlist' && data.kind !== 'album')
            return false;
        const on = this._library.togglePin(data);
        this.toast(on ? `Épinglé à l'accueil : ${data.title}` : `Retiré de l'accueil : ${data.title}`);
        return on;
    }

    /* ---------- recherche ---------- */

    _onQuery() {
        const q = this._entry.text.trim();
        this._entry.secondary_icon = this._entry.text ? this._clearIcon : null;
        this._clearTimer('search');
        if (this._quiet)
            return;
        if (!q) {
            if (this._page.key === 'search' || this._stack.some(p => p.key === 'search'))
                this._openTab(this._tab);
            return;
        }
        const page = this._getPage('search');
        const old = [this._page, ...this._stack].filter(p => p.key.startsWith('detail:'));
        this._stack = [];
        this._show(page);
        old.forEach(p => this._dropPage(p));

        // Ta bibliothèque répond à chaque lettre, Spotify juste après.
        const cached = this._library.searchCached(q);
        this._fillSearch(page, q, cached);
        if (cached)
            return;
        this._timer('search', 250, () => void this._search(page, q));
    }

    async _search(page, q) {
        const current = () => !page.gone && this._entry.text.trim() === q;
        try {
            if (!await this.api.connected()) {
                if (current())
                    page.set([{type: 'notice', text: 'Connecte ta bibliothèque pour lancer une recherche.', action: 'prefs', label: 'Connecter'}], {force: true});
                return;
            }
            const result = await this._library.search(q);
            if (current())
                this._fillSearch(page, q, result);
        } catch (e) {
            if (current())
                page.set([{type: 'notice', text: e.message}], {force: true});
        }
    }

    _fillSearch(page, q, result) {
        const local = this._library.searchLocal(q);
        const mine = new Set(local.map(r => r.uri));
        const section = (text, items, type = 'rows') => items.length
            ? [{type: 'heading', text}, {type, cols: 4, items}] : [];
        const blocks = section('Dans ta bibliothèque', local);
        if (result) {
            const others = list => list.filter(r => !mine.has(r.uri));
            blocks.push(...section('Titres', result.tracks),
                ...section('Artistes', result.artists, 'grid'),
                ...section('Albums', others(result.albums), 'grid'),
                ...section('Playlists', others(result.playlists), 'grid'));
            if (!blocks.length)
                blocks.push({type: 'message', text: 'Aucun résultat'});
        } else {
            blocks.push({type: 'message', text: 'Recherche…'});
        }
        page.set(blocks, {force: true});
    }

    /* ---------- messages ---------- */

    notice({text, action, label: name}) {
        const box = new St.BoxLayout({style_class: 'popspot-notice', orientation: VERTICAL, x_expand: true});
        const l = new St.Label({text, x_align: MID});
        l.clutter_text.line_wrap = true;
        l.clutter_text.line_alignment = Pango.Alignment.CENTER;
        box.add_child(l);
        if (action) {
            const b = new St.Button({label: name, style_class: 'popspot-action', can_focus: true, x_align: MID});
            b.connect('clicked', () => this.action(action));
            box.add_child(b);
        }
        return box;
    }

    _syncNotice() {
        const s = this.soloist;
        let n = null;
        if (!s.connected) {
            n = GLib.file_test(BINARY, GLib.FileTest.EXISTS)
                ? {text: 'Le lecteur est arrêté.', action: 'start', label: 'Démarrer'}
                : {text: 'Le lecteur n\'est pas installé.', action: 'prefs', label: 'Configurer'};
        } else if (!s.loggedIn) {
            n = {text: `Dans l'appli Spotify (téléphone ou PC, même réseau), ouvre le menu des appareils et choisis « ${DEVICE_NAME} ». À faire une seule fois.`};
        }
        const key = n?.text ?? '';
        if (key === this._noticeKey)
            return;
        this._noticeKey = key;
        this._notice.child?.destroy();
        this._notice.visible = !!n;
        if (n)
            this._notice.child = this.notice(n);
    }

    _startPlayer() {
        try {
            Gio.Subprocess.new(['systemctl', '--user', 'restart', SERVICE], Gio.SubprocessFlags.NONE);
            this.toast('Démarrage… S\'il reste arrêté, vérifie la clé dans les réglages.');
        } catch (e) {
            this.toast(e.message);
        }
    }

    markCurrent(page) {
        const {track, playing} = this.soloist;
        const from = this._playingFrom;
        page.items.forEach(i => showState(i, i.data.kind === 'track'
            ? i.data.uri === track?.uri : !!track && !!from && i.data.uri === from, playing));
    }

    _markCurrent() {
        Object.values(this._pages).forEach(p => this.markCurrent(p));
    }

    /* ---------- lecture ---------- */

    // Bouton rond : pause si c'est déjà ce qui joue, sinon lancer.
    toggle(data, options = {}) {
        const current = this.soloist.track && this._playingFrom === data.uri;
        const reorder = options.shuffle !== undefined && options.shuffle !== this.soloist.shuffle;
        if (current && (this.soloist.playing || !reorder))
            this.soloist.playPause();
        else
            this.start(data, options);
    }

    async start(data, {shuffle = this.soloist.shuffle, from = null} = {}) {
        if (!this.soloist.loggedIn) {
            this.toast('Le lecteur n\'est pas encore prêt');
            return;
        }
        this.queue.reset();
        if (shuffle !== this.soloist.shuffle)
            this.soloist.setShuffle(shuffle);
        this._started = null;
        this._library.noteContext(data.uri);
        const liked = data.kind === 'liked';

        // Sans aléatoire, suivre exactement l'ordre affiché.
        if (!shuffle && (liked || data.kind === 'playlist' && !this._library.keepsOrder(data.uri))) {
            try {
                const all = await this._library.playOrder(data);
                const uris = from && !all.includes(from) ? [] : all.slice(from ? all.indexOf(from) : 0);
                if (uris.length) {
                    await this.api.playUris(DEVICE_NAME, uris);
                    this._started = {data, uris: new Set(uris)};
                    if (!this._gone)
                        this._syncContext();
                    return;
                }
            } catch (e) {
                // Playlists de Spotify au contenu masqué : lecture normale.
                console.warn(`Popspot : ordre affiché indisponible (${e.message})`);
            }
        }
        try {
            const uri = liked ? await this.api.likedUri() : data.uri;
            if (from)
                await this.api.playInContext(DEVICE_NAME, uri, from);
            else
                this.soloist.play(uri);
        } catch (e) {
            console.warn(`Popspot : lecture dans le contexte impossible (${e.message}), titre seul`);
            if (from)
                this.soloist.play(from);
            else if (!this._gone)
                this.toast(e.message);
        }
    }

    activate(data, page, button = null) {
        if (data.kind !== 'track') {
            this._openDetail(data);
            return;
        }
        if (data.queued) {
            const i = this._queueIndex(button?.get_parent());
            if (i >= 0)
                this.queue.jump(i);
            return;
        }
        const source = page.key === 'liked' ? LIKED
            : ['playlist', 'album'].includes(page.row?.kind) ? page.row : null;
        if (source) {
            this.start(source, {from: data.uri});
        } else if (!this.soloist.loggedIn) {
            this.toast('Le lecteur n\'est pas encore prêt');
            return;
        } else {
            this.queue.reset();
            this._started = null;
            this.soloist.play(data.uri);
        }
        // Montrer le choix sans attendre la réponse du lecteur.
        page.items.filter(i => i.data.kind === 'track').forEach(i => showState(i, i.data === data, false));
    }
});
