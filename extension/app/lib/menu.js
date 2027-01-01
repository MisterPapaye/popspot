// Menu du clic droit, dessiné par-dessus la page en cours.
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import St from 'gi://St';

const {CENTER: MID, START} = Clutter.ActorAlign;
const WIDTH = 264;
const MARGIN = 6;

export class ContextMenu {
    constructor(parent) {
        this.actor = new St.Widget({
            layout_manager: new Clutter.BinLayout(), visible: false, x_expand: true, y_expand: true,
        });
        // Cliquer à côté ferme le menu.
        const back = new St.Button({
            style_class: 'popspot-overlay', x_expand: true, y_expand: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.TWO | St.ButtonMask.THREE,
            accessible_name: 'Fermer le menu',
        });
        back.connect('clicked', () => this.close());
        this.actor.add_child(back);
        this.actor.connect('key-press-event', (_a, event) => this._onKey(event));
        this.actor.connect('destroy', () => (this._gone = true));
        this._parent = parent;
        parent.add_child(this.actor);
    }

    get isOpen() {
        return this.actor.visible;
    }

    // entries : {text, icon, run, arrow, danger, keep} ou null pour un trait.
    open({title, entries, anchor = null, focus = null}) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        if (!this.isOpen) {
            this._focus = focus ?? global.stage.get_key_focus();
            this._point = this._locate(anchor);
        }
        this._card?.destroy();
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        if (title) {
            const l = new St.Label({text: title, style_class: 'popspot-menu-title'});
            l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            box.add_child(l);
        }
        entries.forEach(e => box.add_child(e ? this._item(e)
            : new St.Widget({style_class: 'popspot-menu-line', x_expand: true})));
        this._card = new St.ScrollView({
            style_class: 'popspot-menu-card', child: box,
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.EXTERNAL,
            x_align: START, y_align: START, width: WIDTH * scale,
        });
        this.actor.add_child(this._card);
        this._parent.set_child_above_sibling(this.actor, null);
        this.actor.show();

        const [, natural] = this._card.get_preferred_height(WIDTH * scale);
        const {width, height} = this._parent;
        const h = Math.min(natural, height - 2 * MARGIN);
        this._card.height = h;
        const clamp = (v, max) => Math.round(Math.max(MARGIN, Math.min(v, max - MARGIN)));
        this._card.margin_left = clamp(this._point[0], width - WIDTH * scale);
        this._card.margin_top = clamp(this._point[1], height - h);
        this._card.opacity = 0;
        this._card.ease({opacity: 255, duration: 110, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._card.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
    }

    _locate(anchor) {
        let [x, y] = global.get_pointer();
        if (anchor) {
            [x, y] = anchor.get_transformed_position();
            x += 40;
            y += anchor.height / 2;
        }
        const [px, py] = this._parent.get_transformed_position();
        return [x - px, y - py];
    }

    _item({text, icon, run, arrow, danger, keep}) {
        const box = new St.BoxLayout({style_class: 'popspot-menu-row', x_expand: true});
        box.add_child(new St.Icon({
            ...typeof icon === 'string' ? {icon_name: icon} : {gicon: icon}, icon_size: 16, y_align: MID,
        }));
        const l = new St.Label({text, x_expand: true, y_align: MID});
        l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(l);
        if (arrow)
            box.add_child(new St.Icon({icon_name: 'go-next-symbolic', icon_size: 14, y_align: MID}));
        const b = new St.Button({
            child: box, can_focus: true, x_expand: true, accessible_name: text,
            style_class: `popspot-menu-item ${danger ? 'danger' : ''}`,
        });
        b.connect('clicked', () => {
            if (!keep && !arrow)
                this.close();
            run();
        });
        b.connect('key-focus-in', () => {
            const adj = this._card?.vadjustment;
            const a = b.get_allocation_box();
            if (adj && a.y1 < adj.value)
                adj.value = a.y1;
            else if (adj && a.y2 > adj.value + adj.page_size)
                adj.value = a.y2 - adj.page_size;
        });
        return b;
    }

    _onKey(event) {
        const key = event.get_key_symbol();
        const dir = {[Clutter.KEY_Down]: St.DirectionType.TAB_FORWARD, [Clutter.KEY_Up]: St.DirectionType.TAB_BACKWARD}[key];
        if (dir === undefined)
            return Clutter.EVENT_PROPAGATE;
        this._card.navigate_focus(global.stage.get_key_focus(), dir, true);
        return Clutter.EVENT_STOP;
    }

    close() {
        if (this._gone || !this.isOpen)
            return;
        this.actor.hide();
        this._card?.destroy();
        this._card = null;
        if (this._focus?.mapped)
            global.stage.set_key_focus(this._focus);
        this._focus = null;
    }
}
