// Application Popspot : assemblée ici, chargée par ../../extension.js.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {login, SpotifyApi} from './lib/api.js';
import {CoverCache} from './lib/covers.js';
import {Library} from './lib/library.js';
import {MprisServer} from './lib/mpris.js';
import {Popup} from './lib/popup.js';
import {QueueEditor} from './lib/queue.js';
import {SoloistClient} from './lib/soloist.js';

// Nom propre à chaque version : deux versions peuvent cohabiter dans le Shell.
const gtype = name => ({GTypeName: `Popspot_${import.meta.url.match(/releases\/(\w+)\//)[1]}_${name}`});

const Indicator = GObject.registerClass(gtype('Indicator'),
class PopspotIndicator extends PanelMenu.Button {
    _init({soloist, api, queue, covers, library, settings, dir, openPrefs, authorize}) {
        super._init(0.5, 'Popspot');
        this._soloist = soloist;
        this._covers = covers;
        this._settings = settings;

        const box = new St.BoxLayout({style_class: 'popspot-panel'});
        this._icon = new St.Icon({
            icon_name: 'folder-music-symbolic', style_class: 'system-status-icon',
        });
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this._cover = new St.Widget({
            style_class: 'popspot-panel-cover', visible: false,
            width: 18 * scale, height: 18 * scale, y_align: Clutter.ActorAlign.CENTER,
        });
        this._label = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        [this._icon, this._cover, this._label].forEach(c => box.add_child(c));
        this.add_child(box);

        // Le clic du milieu ne doit pas ouvrir la fenêtre en plus.
        this._clickGesture.set_required_button(Clutter.BUTTON_PRIMARY);
        const middle = new Clutter.ClickGesture();
        middle.set_required_button(Clutter.BUTTON_MIDDLE);
        middle.connect('recognize', () => soloist.playPause());
        this.add_action(middle);

        this.popup = new Popup({
            soloist, api, queue, covers, library, dir,
            onTint: rgb => this._tint(rgb),
            authorize: () => {
                this.menu.close();
                authorize();
            },
            openPrefs: () => {
                this.menu.close();
                openPrefs();
            },
        });
        this.menu.box.add_style_class_name('popspot-menu');
        this._tint(null);
        this.menu.box.add_child(this.popup);
        this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this.popup.onOpen();
            else
                this.popup.onClose();
        });

        // Échap ferme d'abord le menu du clic droit. GNOME branche sa propre
        // capture plus tard (addToStatusArea) : celle-ci passe donc avant.
        this.menu.actor.connect('captured-event', (_a, event) => {
            if (event.type() === Clutter.EventType.KEY_PRESS &&
                event.get_key_symbol() === Clutter.KEY_Escape && this.popup.closeMenu())
                return Clutter.EVENT_STOP;
            return Clutter.EVENT_PROPAGATE;
        });

        soloist.connectObject('changed', () => this._sync(), this);
        settings.connectObject(
            'changed::show-text', () => this._sync(),
            'changed::text-width', () => this._sync(), this);
        this.connect('destroy', () => {
            this._gone = true;
            soloist.disconnectObject(this);
            settings.disconnectObject(this);
        });
        this._sync();
    }

    // Clic du milieu : lecture/pause. Molette : volume.
    vfunc_scroll_event(event) {
        const step = {
            [Clutter.ScrollDirection.UP]: 4,
            [Clutter.ScrollDirection.DOWN]: -4,
        }[event.get_scroll_direction()];
        if (!step || !this._soloist.track)
            return Clutter.EVENT_PROPAGATE;
        this._soloist.setVolume(this._soloist.volume + step);
        return Clutter.EVENT_STOP;
    }

    // Toute la fenêtre prend la couleur de la pochette, en plus sombre.
    _tint(rgb) {
        const mix = (k, add) => (rgb ?? [88, 62, 150]).map(v => Math.round(v * k + add)).join(',');
        this.menu.box.style = `background-gradient-direction: vertical;
            background-gradient-start: rgb(${mix(0.5, 14)}); background-gradient-end: rgb(${mix(0.14, 12)});`;
    }

    _sync() {
        const t = this._soloist.track;
        this._label.visible = !!t && this._settings.get_boolean('show-text');
        this._label.style = `max-width: ${this._settings.get_int('text-width')}px;`;
        this._label.text = t ? [t.name, t.artists.join(', ')].filter(Boolean).join(' • ') : '';
        this._label.opacity = this._soloist.playing ? 255 : 150;
        if (t?.cover === this._url)
            return;
        this._url = t?.cover;
        this._covers.get(this._url, 120).then(path => {
            if (this._gone || this._url !== t?.cover)
                return;
            this._cover.visible = !!path;
            this._icon.visible = !path;
            if (path)
                this._cover.style = `background-image: url("file://${path}"); background-size: cover;`;
        }).catch(() => {});
    }
});

export default class App {
    constructor(extension) {
        this._ext = extension;
    }

    enable() {
        this._settings = this._ext.getSettings();
        this._soloist = new SoloistClient();
        this._api = new SpotifyApi(this._settings);
        this._queue = new QueueEditor(this._soloist, this._api);
        this._covers = new CoverCache();
        this._library = new Library(this._api, this._settings);
        this._mpris = new MprisServer(this._soloist, () => this._indicator?.menu.open());
        this._addIndicator();

        this._settings.connectObject(
            'changed::panel-box', () => this._addIndicator(),
            'changed::panel-index', () => this._addIndicator(),
            'changed::auth-serial', () => {
                this._api.reset();
                this._library.clear();
            }, this);
        Main.sessionMode.connectObject('updated', () => this._syncSession(), this);
    }

    _addIndicator() {
        this._indicator?.destroy();
        this._indicator = new Indicator({
            soloist: this._soloist,
            api: this._api,
            queue: this._queue,
            covers: this._covers,
            library: this._library,
            settings: this._settings,
            dir: this._ext.path,
            openPrefs: () => this._ext.openPreferences(),
            authorize: () => this._authorize(),
        });
        Main.panel.addToStatusArea(this._ext.uuid, this._indicator,
            this._settings.get_int('panel-index'), this._settings.get_string('panel-box'));
        this._keepActivitiesFirst();
        Main.panel._leftBox.disconnectObject(this);
        Main.panel._leftBox.connectObject('child-added', () => this._keepActivitiesFirst(), this);
        this._syncSession();
    }

    // Au déverrouillage, GNOME remet l'indicateur des bureaux après les icônes
    // restées en place, dont celle-ci : le ramener tout à gauche.
    _keepActivitiesFirst() {
        const box = Main.panel._leftBox;
        const activities = Main.panel.statusArea.activities?.container;
        if (activities?.get_parent() === box && box.get_first_child() !== activities)
            box.set_child_at_index(activities, 0);
    }

    // Nouvelle autorisation Spotify, dans le navigateur.
    async _authorize() {
        this._login?.cancel();
        const cancellable = this._login = new Gio.Cancellable();
        try {
            await login(this._settings.get_string('client-id'), cancellable);
            if (this._login !== cancellable)
                return;
            this._settings.set_int('auth-serial', (this._settings.get_int('auth-serial') + 1) % 1000000);
            Main.notify('Popspot', 'C\'est autorisé : tu peux modifier tes playlists.');
        } catch (e) {
            if (!cancellable.is_cancelled())
                Main.notify('Popspot', `Autorisation impossible : ${e.message}`);
        }
    }

    // Écran verrouillé : garder MPRIS, masquer la recherche et la bibliothèque.
    _syncSession() {
        const unlocked = !Main.sessionMode.isLocked;
        if (!unlocked)
            this._indicator.menu.close();
        this._indicator.container.visible = unlocked;
    }

    disable() {
        Main.panel._leftBox.disconnectObject(this);
        this._login?.cancel();
        this._login = null;
        Main.sessionMode.disconnectObject(this);
        this._settings.disconnectObject(this);
        this._indicator.destroy();
        this._indicator = null;
        this._queue.destroy();
        this._queue = null;
        this._mpris.destroy();
        this._mpris = null;
        this._soloist.destroy();
        this._soloist = null;
        this._library.destroy();
        this._library = null;
        this._api.destroy();
        this._api = null;
        this._covers.destroy();
        this._covers = null;
        this._settings = null;
    }
}
