import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import Pango from 'gi://Pango';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';

import {OrcaClient, isCancelled} from './orcaClient.js';
import {fetchTodayTokens, formatTokens} from './usageClient.js';

const POLL_S = 2;
const POLL_FALLBACK_S = 5;
const POLL_OFFLINE_S = 10;
const FRESH_DONE_MS = 30 * 60 * 1000;
const HIDE_DONE_MS = 12 * 60 * 60 * 1000;
const DESKTOP_ID = 'stably-orca.desktop';
const TITLE_MAX = 48;
const MAX_ROWS = 20;
const DIM = 115;
const USAGE_REFRESH_S = 15;
const USAGE_MIN_GAP_MS = 5000;
const SPIN_MS = 700;
const DELTA_HOLD_MS = 2500;

const PILL_KINDS = ['needs', 'done', 'working'];
const ROW_ORDER = {needs: 0, done: 1, working: 2, stale: 3};

function classify(agent, now) {
    switch (agent.state) {
    case 'blocked':
    case 'waiting':
        return 'needs';
    case 'working':
        return 'working';
    case 'done': {
        const age = now - (agent.updatedAt ?? 0);
        if (age < FRESH_DONE_MS)
            return 'done';
        return age < HIDE_DONE_MS ? 'stale' : null;
    }
    default:
        return null;
    }
}

function formatAge(ms) {
    const m = Math.floor(ms / 60000);
    if (m < 1)
        return 'now';
    if (m < 60)
        return `${m}m`;
    const h = Math.floor(m / 60);
    return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

function truncate(text, max) {
    const flat = (text ?? '').replace(/\s+/g, ' ').trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function activateOrca(pid) {
    const app = Shell.AppSystem.get_default().lookup_app(DESKTOP_ID);
    const windows = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null);
    const win = (pid && windows.find(w => w.get_pid() === pid)) || app?.get_windows()[0];
    if (win)
        Main.activateWindow(win);
    else
        app?.activate();
}

const AgentRow = GObject.registerClass(
class AgentRow extends PopupMenu.PopupBaseMenuItem {
    _init(entry, now) {
        super._init({style_class: 'orca-row'});
        const {agent, kind} = entry;

        this.add_child(new St.Widget({
            style_class: `orca-dot orca-${kind}`,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const workspace = new St.Label({
            text: agent.workspace || agent.repo || 'workspace',
            style_class: 'orca-row-workspace',
        });
        const title = new St.Label({
            text: truncate(agent.title || agent.agent, TITLE_MAX),
            style_class: 'orca-row-title',
            opacity: 170,
        });
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        text.add_child(workspace);
        text.add_child(title);
        this.add_child(text);

        this._age = new St.Label({
            style_class: 'orca-row-age',
            y_align: Clutter.ActorAlign.CENTER,
            opacity: 170,
        });
        this.add_child(this._age);
        this.setAge(agent, now);

        if (kind === 'stale')
            [workspace, title, this._age].forEach(a => (a.opacity = DIM));
    }

    setAge(agent, now) {
        this._age.text = `${agent.state} · ${formatAge(now - (agent.updatedAt ?? now))}`;
    }
});

const SPINNER_IDLE = 110;

const UsageRow = GObject.registerClass({
    Signals: {'refresh': {}},
}, class UsageRow extends PopupMenu.PopupBaseMenuItem {
    _init() {
        super._init({style_class: 'orca-usage'});
        this._busy = false;
        this._spinning = false;
        this._pending = null;
        this._shown = null;
        this._deltaTimer = 0;
        this._destroyed = false;

        this._spinner = new St.Icon({
            icon_name: 'view-refresh-symbolic',
            style_class: 'orca-usage-spinner',
            opacity: SPINNER_IDLE,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._caption = new St.Label({
            text: 'Tokens today',
            style_class: 'orca-usage-caption',
            opacity: 170,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._delta = new St.Label({
            style_class: 'orca-usage-delta',
            opacity: 0,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._value = new St.Label({
            text: '—',
            style_class: 'orca-usage-value',
            y_align: Clutter.ActorAlign.CENTER,
        });
        [this._spinner, this._caption, this._delta, this._value].forEach(a => this.add_child(a));

        // A parent's notify::mapped fires before its children map, and ease() on an unmapped actor completes synchronously.
        this._spinner.connect('notify::mapped', () => this._maybeSpin());
        this.connect('destroy', () => {
            this._destroyed = true;
            if (this._deltaTimer)
                GLib.source_remove(this._deltaTimer);
            this._deltaTimer = 0;
        });
    }

    get busy() {
        return this._busy;
    }

    activate(_event) {
        this.emit('refresh');
    }

    start() {
        this._busy = true;
        this._pending = null;
        this._spinner.ease({opacity: 255, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._maybeSpin();
    }

    finish(result) {
        this._busy = false;
        this._pending = result;
        if (!this._spinning)
            this._settle();
    }

    _canAnimate(actor) {
        return actor.mapped && St.Settings.get().enable_animations;
    }

    _canMove(actor) {
        return this._canAnimate(actor) && St.Settings.get().reducedMotion !== St.ReducedMotion.REDUCE;
    }

    _maybeSpin() {
        if (this._busy && !this._spinning && this._canMove(this._spinner))
            this._spinTurn();
    }

    _spinTurn() {
        this._spinning = true;
        this._spinner.rotation_angle_z = 0;
        this._spinner.ease({
            rotation_angle_z: 360,
            duration: SPIN_MS,
            mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
            onStopped: finished => {
                if (this._destroyed)
                    return;
                if (finished && this._busy && this._canMove(this._spinner)) {
                    this._spinTurn();
                    return;
                }
                this._spinning = false;
                this._spinner.rotation_angle_z = 0;
                if (!this._busy)
                    this._settle();
            },
        });
    }

    _settle() {
        this._spinner.ease({opacity: SPINNER_IDLE, duration: 250, mode: Clutter.AnimationMode.EASE_IN_QUAD});
        const result = this._pending;
        this._pending = null;
        if (result.error) {
            if (this._deltaTimer)
                GLib.source_remove(this._deltaTimer);
            this._deltaTimer = 0;
            this._delta.remove_all_transitions();
            this._delta.opacity = 0;
            this._caption.text = 'Tokens today · ccusage failed';
            this._value.text = '—';
            return;
        }
        const prev = this._shown;
        this._shown = result;
        this._caption.text = 'Tokens today';
        this._value.text = formatTokens(result.tokens);
        if (!this._canAnimate(this._value))
            return;
        const move = this._canMove(this._value);
        this._value.remove_all_transitions();
        this._value.set({opacity: 0, translation_y: move ? 8 : 0});
        this._value.ease({
            opacity: 255,
            translation_y: 0,
            duration: 380,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        const delta = prev?.day === result.day ? result.tokens - prev.tokens : 0;
        if (delta > 0)
            this._flashDelta(delta, move);
    }

    _flashDelta(delta, move) {
        if (this._deltaTimer)
            GLib.source_remove(this._deltaTimer);
        this._delta.text = `+${formatTokens(delta)}`;
        this._delta.remove_all_transitions();
        this._delta.set({opacity: 0, translation_x: move ? 6 : 0});
        this._delta.ease({
            opacity: 255,
            translation_x: 0,
            duration: 300,
            delay: 120,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        this._deltaTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DELTA_HOLD_MS, () => {
            this._deltaTimer = 0;
            this._delta.ease({opacity: 0, duration: 700, mode: Clutter.AnimationMode.EASE_IN_QUAD});
            return GLib.SOURCE_REMOVE;
        });
    }
});

const OrcaIndicator = GObject.registerClass(
class OrcaIndicator extends PanelMenu.Button {
    _init(onJump, onOpen) {
        super._init(0.5, 'Orca Status');
        this._onJump = onJump;
        this._onOpen = onOpen;
        this._entries = [];
        this._truncated = false;
        this._status = 'offline';
        this._needs = 0;
        this._rowsSignature = null;
        this._rowItems = [];

        this._box = new St.BoxLayout({
            style_class: 'orca-status-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._box);

        this._pills = {};
        for (const kind of PILL_KINDS) {
            const dot = new St.Widget({
                style_class: `orca-dot orca-${kind}`,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const label = new St.Label({
                style_class: 'orca-count',
                y_align: Clutter.ActorAlign.CENTER,
            });
            const pill = new St.BoxLayout({style_class: 'orca-pill', visible: false});
            pill.add_child(dot);
            pill.add_child(label);
            this._box.add_child(pill);
            this._pills[kind] = {pill, dot, label};
        }
        // Clutter skips eases on unmapped actors (e.g. panel hidden by a fullscreen window).
        this._pills.needs.dot.connect('notify::mapped', () => this._syncPulse());

        this._placeholder = new St.Widget({
            style_class: 'orca-dot orca-offline',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._box.add_child(this._placeholder);

        this._header = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._header.label.add_style_class_name('orca-menu-header');
        this.menu.addMenuItem(this._header);
        this._rows = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._rows);
        this._scroll = new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
        });
        this.menu.box.replace_child(this._rows.actor, this._scroll);
        this._scroll.child = this._rows.actor;
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.usage = new UsageRow();
        this.menu.addMenuItem(this.usage);
        const open = new PopupMenu.PopupMenuItem('Open Orca');
        open.connect('activate', () => this._onOpen());
        this.menu.addMenuItem(open);

        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen)
                this._syncRows();
        });

        this.setOffline();
    }

    setOffline(failed = false) {
        this._status = failed ? 'error' : 'offline';
        this._entries = [];
        this._truncated = false;
        this._render({needs: 0, done: 0, working: 0, stale: 0});
    }

    update(agents, truncated = false) {
        const now = Date.now();
        this._status = 'online';
        this._truncated = truncated;
        this._entries = agents
            .map(agent => ({agent, kind: classify(agent, now)}))
            .filter(e => e.kind)
            .sort((a, b) => ROW_ORDER[a.kind] - ROW_ORDER[b.kind] ||
                (b.agent.updatedAt ?? 0) - (a.agent.updatedAt ?? 0));
        const counts = {needs: 0, done: 0, working: 0, stale: 0};
        for (const e of this._entries)
            counts[e.kind]++;
        this._render(counts);
    }

    _render(counts) {
        const showStale = counts.done === 0 && counts.stale > 0;
        for (const kind of PILL_KINDS) {
            const {pill, label} = this._pills[kind];
            const n = kind === 'done' && showStale ? counts.stale : counts[kind];
            pill.visible = n > 0;
            label.text = String(n);
            pill.opacity = kind === 'done' && showStale ? DIM : 255;
        }

        const anyPill = PILL_KINDS.some(k => this._pills[k].pill.visible);
        this._placeholder.visible = !anyPill;
        this._placeholder.style_class =
            `orca-dot ${this._status === 'online' ? 'orca-idle' : 'orca-offline'}`;

        this._needs = counts.needs;
        this._syncPulse();
        this._header.label.text = this._headerText(counts);
        if (this.menu.isOpen)
            this._syncRows();
    }

    _headerText(counts) {
        if (this._status === 'offline')
            return 'Orca isn’t running';
        if (this._status === 'error')
            return 'Can’t read Orca status';
        const parts = [];
        if (counts.needs)
            parts.push(`${counts.needs} need${counts.needs === 1 ? 's' : ''} you`);
        if (counts.done)
            parts.push(`${counts.done} done`);
        if (counts.working)
            parts.push(`${counts.working} working`);
        if (counts.stale)
            parts.push(`${counts.stale} older`);
        if (this._truncated)
            parts.push('partial list');
        return parts.length ? parts.join(' · ') : 'No active agents';
    }

    _syncRows() {
        const now = Date.now();
        const shown = this._entries.slice(0, MAX_ROWS);
        const hidden = this._entries.length - shown.length;
        const signature = JSON.stringify([hidden, shown.map(({agent, kind}) => [
            agent.paneKey, agent.orcaSessionId, kind, agent.state, agent.workspace, agent.title,
        ])]);
        if (signature === this._rowsSignature) {
            this._rowItems.forEach((row, i) => row.setAge(shown[i].agent, now));
            return;
        }
        this._rowsSignature = signature;
        this._rows.removeAll();
        this._rowItems = shown.map(entry => {
            const row = new AgentRow(entry, now);
            row.connect('activate', () => this._onJump(entry.agent));
            row.connect('key-focus-in', () => ensureActorVisibleInScrollView(this._scroll, row));
            this._rows.addMenuItem(row);
            return row;
        });
        if (hidden > 0) {
            const more = new PopupMenu.PopupMenuItem(`${hidden} more in Orca…`);
            more.connect('activate', () => this._onOpen());
            this._rows.addMenuItem(more);
        }
    }

    _syncPulse() {
        const {dot} = this._pills.needs;
        const want = this._needs > 0 && dot.mapped && St.Settings.get().enable_animations;
        if (want === (dot.get_transition('opacity') !== null))
            return;
        dot.remove_all_transitions();
        dot.opacity = 255;
        if (want) {
            dot.ease({
                opacity: 90,
                duration: 900,
                mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                repeatCount: -1,
                autoReverse: true,
            });
        }
    }

    destroy() {
        this._pills.needs.dot.remove_all_transitions();
        super.destroy();
    }
});

class Monitor {
    constructor(uuid) {
        this._cancellable = new Gio.Cancellable();
        this._client = new OrcaClient(this._cancellable);
        this._timeoutId = 0;
        this._usageTimerId = 0;
        this._usageAt = -Infinity;
        this._lastErrors = {};
        this._indicator = new OrcaIndicator(
            agent => this._jump(agent),
            () => activateOrca(this._client.pid));
        this._indicator.menu.connect('open-state-changed', (_menu, isOpen) => this._onMenuToggled(isOpen));
        this._indicator.usage.connect('refresh', () => this._refreshUsage());
        Main.panel.addToStatusArea(uuid, this._indicator);
        this._tick();
    }

    _schedule(seconds) {
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._timeoutId = 0;
            this._tick();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _tick() {
        let result = null;
        let error = null;
        try {
            result = await this._client.listAgents();
        } catch (e) {
            error = e;
        }
        if (this._cancellable.is_cancelled() || (error && isCancelled(error)))
            return;

        try {
            if (error) {
                const offline = error instanceof GLib.Error;
                if (!offline)
                    this._logOnce('poll', error);
                this._indicator.setOffline(!offline);
            } else {
                this._lastErrors.poll = null;
                this._indicator.update(result.agents, result.truncated);
            }
        } catch (e) {
            this._logOnce('poll', e);
        }

        let next = POLL_S;
        if (error)
            next = POLL_OFFLINE_S;
        else if (this._client.inFallback)
            next = POLL_FALLBACK_S;
        this._schedule(next);
    }

    _logOnce(slot, e) {
        const key = `${e.constructor.name}: ${e.message}`;
        if (key === this._lastErrors[slot])
            return;
        this._lastErrors[slot] = key;
        console.warn(`[orca-status] ${key}`);
    }

    _onMenuToggled(isOpen) {
        if (this._usageTimerId) {
            GLib.source_remove(this._usageTimerId);
            this._usageTimerId = 0;
        }
        if (!isOpen)
            return;
        if (GLib.get_monotonic_time() - this._usageAt >= USAGE_MIN_GAP_MS * 1000)
            this._refreshUsage();
        this._usageTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, USAGE_REFRESH_S, () => {
            this._refreshUsage();
            return GLib.SOURCE_CONTINUE;
        });
    }

    async _refreshUsage() {
        const row = this._indicator.usage;
        if (row.busy)
            return;
        this._usageAt = GLib.get_monotonic_time();
        row.start();
        let result;
        try {
            result = await fetchTodayTokens(this._cancellable);
            this._lastErrors.usage = null;
        } catch (e) {
            if (this._cancellable.is_cancelled() || isCancelled(e))
                return;
            this._logOnce('usage', e);
            result = {error: true};
        }
        if (!this._cancellable.is_cancelled())
            row.finish(result);
    }

    async _jump(agent) {
        try {
            if (agent.paneKey)
                await this._client.focusPane(agent.paneKey, agent.worktreeId);
        } catch (e) {
            if (this._cancellable.is_cancelled() || isCancelled(e))
                return;
            console.warn(`[orca-status] focus failed: ${e.message}`);
        }
        activateOrca(this._client.pid);
    }

    destroy() {
        this._cancellable.cancel();
        for (const id of [this._timeoutId, this._usageTimerId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._timeoutId = this._usageTimerId = 0;
        this._indicator.destroy();
        this._indicator = null;
    }
}

export default class OrcaStatusExtension extends Extension {
    enable() {
        this._monitor = new Monitor(this.uuid);
    }

    disable() {
        this._monitor?.destroy();
        this._monitor = null;
    }
}
