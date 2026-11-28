import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const TIMEOUT_S = 20;
const UNITS = [['', 1], ['K', 1e3], ['M', 1e6], ['B', 1e9], ['T', 1e12]];

export class UsageError extends Error {}

export function formatTokens(n) {
    let i = 0;
    while (i < UNITS.length - 1 && n >= UNITS[i + 1][1] * 0.9995)
        i++;
    const [suffix, size] = UNITS[i];
    if (i === 0)
        return String(Math.round(n));
    const v = n / size;
    const digits = v < 9.995 ? 2 : v < 99.95 ? 1 : 0;
    return `${v.toFixed(digits)}${suffix}`;
}

export async function fetchTodayTokens(cancellable, {
    binary = GLib.find_program_in_path('ccusage'),
    day = GLib.DateTime.new_now_local().format('%Y%m%d'),
    timeoutS = TIMEOUT_S,
} = {}) {
    if (!binary)
        throw new UsageError('ccusage not found in PATH');
    const launcher = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
    });
    launcher.setenv('CCUSAGE_TELEMETRY_DISABLED', '1', true);
    launcher.setenv('DO_NOT_TRACK', '1', true);
    launcher.setenv('NO_COLOR', '1', true);
    const proc = launcher.spawnv(
        [binary, 'daily', '--json', '--offline', '--since', day, '--until', day]);

    let timedOut = false;
    let timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeoutS, () => {
        timer = 0;
        timedOut = true;
        proc.force_exit();
        return GLib.SOURCE_REMOVE;
    });
    let stdout;
    try {
        [stdout] = await proc.communicate_utf8_async(null, cancellable);
    } catch (e) {
        proc.force_exit();
        throw e;
    } finally {
        if (timer)
            GLib.source_remove(timer);
    }
    if (timedOut)
        throw new UsageError(`ccusage timed out after ${timeoutS}s`);
    if (!proc.get_successful())
        throw new UsageError(`ccusage exited with status ${proc.get_exit_status()}`);

    let data;
    try {
        data = JSON.parse(stdout);
    } catch {
        throw new UsageError('ccusage returned non-JSON output');
    }
    const tokens = data?.totals?.totalTokens;
    if (!Number.isFinite(tokens))
        throw new UsageError('ccusage output has no totals.totalTokens');
    return {day, tokens};
}
