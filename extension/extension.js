// Chargeur : le code vit dans releases/<n>/, désigné par le lien « app ».
// Chaque version a sa propre adresse, donc désactiver puis réactiver
// l'extension suffit à appliquer une mise à jour, sans rouvrir la session.
import Gio from 'gi://Gio';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

export default class PopspotExtension extends Extension {
    enable() {
        const run = this._run = {};
        const release = Gio.File.new_for_path(`${this.path}/app`)
            .query_info('standard::symlink-target', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
            .get_symlink_target();
        import(`file://${this.path}/${release}/main.js`).then(module => {
            if (this._run !== run)
                return;
            this._app = new module.default(this);
            this._app.enable();
        }).catch(e => console.error(`Popspot : ${e.message}\n${e.stack}`));
    }

    disable() {
        this._run = null;
        this._app?.disable();
        this._app = null;
    }
}
