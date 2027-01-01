import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {clearRefreshToken, login, REDIRECT_URI, SpotifyApi} from './app/lib/api.js';
import {BINARY, DEVICE_NAME, PLAYER_DIR, SERVICE} from './app/lib/paths.js';

function run(argv, stdin = null) {
    return new Promise((resolve, reject) => {
        const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDIN_PIPE |
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
        proc.communicate_utf8_async(stdin, null, (p, res) => {
            try {
                const [, out] = p.communicate_utf8_finish(res);
                resolve({ok: p.get_successful(), out: (out ?? '').trim()});
            } catch (e) {
                reject(e);
            }
        });
    });
}

const button = (label, suggested = false) => new Gtk.Button({
    label, valign: Gtk.Align.CENTER, css_classes: suggested ? ['suggested-action'] : [],
});

function linkRow(title, subtitle, uri, window) {
    const row = new Adw.ActionRow({title, subtitle, activatable: true});
    row.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
    row.connect('activated', () => Gtk.show_uri(window, uri, Gdk.CURRENT_TIME));
    return row;
}

export default class PopspotPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(620, 820);
        const page = new Adw.PreferencesPage();
        window.add(page);
        const toast = title => window.add_toast(new Adw.Toast({title: GLib.markup_escape_text(title, -1)}));
        const guard = (widget, fn) => async () => {
            widget.sensitive = false;
            try {
                await fn();
            } catch (e) {
                toast(e.message);
            }
            widget.sensitive = true;
        };

        /* Lecteur */
        const player = new Adw.PreferencesGroup({
            title: '1. Lecteur',
            description: 'Spotify Soloist joue la musique en arrière-plan. Il demande une clé liée à ton compte Premium.',
        });
        page.add(player);

        const status = new Adw.ActionRow({title: 'État'});
        const restart = button('Redémarrer');
        const update = button('Mettre à jour');
        status.add_suffix(update);
        status.add_suffix(restart);
        player.add(status);
        const refresh = async () => {
            if (!GLib.file_test(BINARY, GLib.FileTest.EXISTS)) {
                status.subtitle = 'Non installé';
                return;
            }
            const {out} = await run(['systemctl', '--user', 'is-active', SERVICE]);
            status.subtitle = {
                active: 'En marche', activating: 'Démarrage…', failed: 'En erreur (clé absente ou invalide ?)',
            }[out] ?? 'Arrêté';
        };
        restart.connect('clicked', guard(restart, async () => {
            await run(['systemctl', '--user', 'reset-failed', SERVICE]);
            const {ok, out} = await run(['systemctl', '--user', 'restart', SERVICE]);
            if (!ok)
                throw new Error(out);
            await refresh();
        }));
        update.connect('clicked', guard(update, async () => {
            const {ok, out} = await run([`${this.path}/bin/popspot-update`]);
            toast(ok ? out : `Échec : ${out}`);
            await refresh();
        }));

        player.add(linkRow('Créer ma clé Soloist', 'developer.spotify.com/dashboard/soloist',
            'https://developer.spotify.com/dashboard/soloist', window));
        const key = new Adw.PasswordEntryRow({title: 'Clé Soloist', show_apply_button: true});
        key.connect('apply', guard(key, async () => {
            const value = key.text.trim();
            if (!value)
                return;
            await run(['systemctl', '--user', 'stop', SERVICE]);
            // La clé passe par l'entrée standard : jamais visible dans la liste des processus.
            const {ok, out} = await run([BINARY, 'setup-api-key', '--data-dir', PLAYER_DIR], `${value}\n`);
            if (!ok)
                throw new Error(out || 'Clé refusée');
            key.text = '';
            await run(['systemctl', '--user', 'reset-failed', SERVICE]);
            const started = await run(['systemctl', '--user', 'enable', '--now', SERVICE]);
            if (!started.ok)
                throw new Error(started.out);
            toast(`Clé enregistrée. Choisis maintenant « ${DEVICE_NAME} » dans l'appli Spotify.`);
            await refresh();
        }));
        player.add(key);
        player.add(new Adw.ActionRow({
            title: 'Associer le lecteur (une seule fois)',
            subtitle: `Dans l'appli Spotify, sur le même réseau : menu des appareils, puis « ${DEVICE_NAME} ».`,
        }));

        /* Bibliothèque */
        const library = new Adw.PreferencesGroup({
            title: '2. Recherche et bibliothèque',
            description: 'Crée une application Spotify (coche seulement « Web API »), ajoute l\'adresse de retour ci-dessous, puis colle son Client ID.',
        });
        page.add(library);
        library.add(linkRow('Créer mon application', 'developer.spotify.com/dashboard',
            'https://developer.spotify.com/dashboard', window));
        const redirect = new Adw.ActionRow({title: 'Adresse de retour (Redirect URI)', subtitle: REDIRECT_URI, subtitle_selectable: true});
        const copy = new Gtk.Button({icon_name: 'edit-copy-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Copier', css_classes: ['flat']});
        copy.connect('clicked', () => {
            window.get_clipboard().set(REDIRECT_URI);
            toast('Adresse copiée');
        });
        redirect.add_suffix(copy);
        library.add(redirect);
        const clientId = new Adw.EntryRow({title: 'Client ID'});
        settings.bind('client-id', clientId, 'text', Gio.SettingsBindFlags.DEFAULT);
        library.add(clientId);

        const account = new Adw.ActionRow({title: 'Compte'});
        const connect = button('Connecter', true);
        const disconnect = button('Déconnecter');
        account.add_suffix(disconnect);
        account.add_suffix(connect);
        library.add(account);
        const bump = () => settings.set_int('auth-serial', (settings.get_int('auth-serial') + 1) % 1000000);
        const refreshAccount = async () => {
            const api = new SpotifyApi(settings);
            const on = await api.connected();
            disconnect.visible = on;
            connect.label = on ? 'Reconnecter' : 'Connecter';
            account.subtitle = on ? 'Connecté' : 'Non connecté';
        };
        connect.connect('clicked', guard(connect, async () => {
            const id = settings.get_string('client-id').trim();
            if (!/^[0-9a-f]{32}$/i.test(id))
                throw new Error('Le Client ID doit faire 32 caractères');
            settings.set_string('client-id', id);
            account.subtitle = 'Continue dans le navigateur…';
            try {
                await login(id, closing);
                bump();
                toast('Bibliothèque connectée');
                window.present();
            } finally {
                await refreshAccount();
            }
        }));
        disconnect.connect('clicked', guard(disconnect, async () => {
            await clearRefreshToken();
            bump();
            await refreshAccount();
        }));

        /* Affichage */
        const look = new Adw.PreferencesGroup({title: 'Affichage'});
        page.add(look);
        const zones = ['left', 'center', 'right'];
        const zone = new Adw.ComboRow({
            title: 'Zone de la barre', model: Gtk.StringList.new(['Gauche', 'Centre', 'Droite']),
            selected: zones.indexOf(settings.get_string('panel-box')),
        });
        zone.connect('notify::selected', () => settings.set_string('panel-box', zones[zone.selected]));
        look.add(zone);
        const spin = (title, name, lower, upper, step) => {
            const row = new Adw.SpinRow({title, adjustment: new Gtk.Adjustment({lower, upper, step_increment: step})});
            settings.bind(name, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            look.add(row);
        };
        spin('Position dans la zone', 'panel-index', 0, 20, 1);
        const text = new Adw.SwitchRow({title: 'Afficher le titre et l\'artiste'});
        settings.bind('show-text', text, 'active', Gio.SettingsBindFlags.DEFAULT);
        look.add(text);
        spin('Largeur maximale du texte', 'text-width', 80, 600, 20);

        const closing = new Gio.Cancellable();
        const poll = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
            refresh().catch(() => {});
            return GLib.SOURCE_CONTINUE;
        });
        window.connect('close-request', () => {
            GLib.source_remove(poll);
            closing.cancel();
            return false;
        });
        refresh().catch(e => toast(e.message));
        refreshAccount().catch(e => toast(e.message));
    }
}
