// Re-analysis queue (11 Dec 2026, Gokul): re-run presales calls listed in the Supabase table
// presales_reanalyze_queue, a few at a time, without an admin login.
//
// Why: the no-conversation rule wrongly wrote off ~418 real calls on 10-11 Dec as "network message", so they got no
// AI analysis and no Plumbline AI Call Summary in Sell.Do. The dashboard's Re-analyze button only handles TeleCMI
// calls and auto-retry does one call every 20 minutes, so such a batch had no way back.
//
// How: every REANALYZE_POLL_MS (30 s) this takes the next rows (highest priority, then oldest) while fewer than
// REANALYZE_CONCURRENCY (2) are running, downloads the recording again (MCube or TeleCMI), and runs the normal
// presales analysis, which replaces the old result. Live calls share the same Vertex queue and limits, so the
// re-run never runs ahead of them by more than REANALYZE_CONCURRENCY calls.
// To queue calls: insert into presales_reanalyze_queue(ticket_id, reason[, priority]) values (...).
// A row is tried at most 3 times; result says what happened. REANALYZE_QUEUE=off stops it.
import { supabaseAdmin } from '../config/supabase.js';
import { triggerPresalesAnalysis } from './presalesAnalysis.js';
import { storeTelecmiRecordingForAnalysis } from './telecmiRecording.js';
import { storeMcubeRecordingForAnalysis } from './mcubeRecording.js';
import { isInFlight } from './inFlight.js';

const POLL_MS = Number(process.env.REANALYZE_POLL_MS) || 30 * 1000;
const CONCURRENCY = Number(process.env.REANALYZE_CONCURRENCY) || 2;
const MAX_TRIES = 3;
// Only columns that exist on tickets: one unknown column makes the whole read fail.
const TICKET_COLS = 'id, source, status, telecmi_filename, mcube_recording_url, client_id, clientname, durationseconds, selldo_agent_name, selldo_agent_email, telecmi_lead_id, selldo_team_name';

let running = 0;
let polling = false;

async function finish(id, fields) {
    await supabaseAdmin.from('presales_reanalyze_queue').update({ ...fields, done_at: new Date().toISOString() }).eq('id', id);
}

/** Re-run one queued call. Never throws. */
export async function reanalyzeOne(row) {
    try {
        const { data: ticket, error: readError } = await supabaseAdmin.from('tickets').select(TICKET_COLS).eq('id', row.ticket_id).maybeSingle();
        if (readError) throw new Error(`ticket read failed: ${readError.message}`);
        if (!ticket) return finish(row.id, { result: 'call not found' });
        if (!['telecmi', 'mcube'].includes(ticket.source)) return finish(row.id, { result: `not a presales call (${ticket.source})` });
        if (isInFlight(ticket.id)) {
            // being analysed right now: put the row back for a later poll
            await supabaseAdmin.from('presales_reanalyze_queue').update({ started_at: null }).eq('id', row.id);
            return;
        }
        if (ticket.source === 'mcube') {
            if (!ticket.mcube_recording_url) return finish(row.id, { result: 'no MCube recording URL' });
            await storeMcubeRecordingForAnalysis(ticket.mcube_recording_url, ticket.id, true);
        } else {
            if (!ticket.telecmi_filename) return finish(row.id, { result: 'no TeleCMI filename' });
            await storeTelecmiRecordingForAnalysis(ticket.telecmi_filename, ticket.id, true);
        }
        await supabaseAdmin.from('tickets').update({ status: 'pending', analysiserror: null }).eq('id', ticket.id);
        await triggerPresalesAnalysis(ticket.id, {
            caller_number:    ticket.client_id,
            caller_name:      ticket.clientname,
            agent_name:       ticket.selldo_agent_name || null,
            agent_email:      ticket.selldo_agent_email || null,
            duration_seconds: ticket.durationseconds || null,
            lead_id:          ticket.telecmi_lead_id || null,
            team_name:        ticket.selldo_team_name || null
        });
        const { data: after } = await supabaseAdmin.from('tickets').select('status, call_authenticity').eq('id', ticket.id).maybeSingle();
        const { data: ar } = await supabaseAdmin.from('analysisresults').select('scores').eq('ticketid', ticket.id).maybeSingle();
        await finish(row.id, {
            result: after?.status === 'analyzed'
                ? `analyzed: ${after.call_authenticity ?? '?'} (${ar?.scores?.analysis_path ?? '?'})`
                : `status ${after?.status ?? '?'}`
        });
    } catch (err) {
        const tries = (row.tries || 0) + 1;
        const msg = String(err?.message || err).slice(0, 200);
        if (tries >= MAX_TRIES) await finish(row.id, { tries, result: `failed: ${msg}` });
        else await supabaseAdmin.from('presales_reanalyze_queue').update({ tries, started_at: null, result: `retry: ${msg}` }).eq('id', row.id);
        console.warn(`Re-analysis queue: ${row.ticket_id} failed (${tries}/${MAX_TRIES}): ${msg}`);
    }
}

async function poll() {
    if (polling) return;
    polling = true;
    try {
        const free = CONCURRENCY - running;
        if (free <= 0) return;
        const { data: rows, error } = await supabaseAdmin
            .from('presales_reanalyze_queue')
            .select('id, ticket_id, tries')
            .is('done_at', null)
            .is('started_at', null)
            .order('priority', { ascending: false })
            .order('requested_at', { ascending: true })
            .limit(free);
        if (error) { console.warn('Re-analysis queue: read failed:', error.message); return; }
        for (const row of rows || []) {
            // claim the row; another instance or poll that got there first wins
            const { data: claimed } = await supabaseAdmin
                .from('presales_reanalyze_queue')
                .update({ started_at: new Date().toISOString() })
                .eq('id', row.id).is('started_at', null)
                .select('id');
            if (!claimed?.length) continue;
            running++;
            reanalyzeOne(row).finally(() => { running--; });
        }
    } catch (err) {
        console.warn('Re-analysis queue: poll failed:', err.message);
    } finally {
        polling = false;
    }
}

/** Rows started by a revision that stopped (deploy, crash) are put back so they run again. */
async function releaseOrphans() {
    const cutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    await supabaseAdmin.from('presales_reanalyze_queue').update({ started_at: null })
        .is('done_at', null).lt('started_at', cutoff);
}

export function startReanalyzeQueue() {
    if (String(process.env.REANALYZE_QUEUE || 'on').toLowerCase() === 'off') {
        console.log('Re-analysis queue: off (REANALYZE_QUEUE=off)');
        return;
    }
    console.log(`Re-analysis queue: polling presales_reanalyze_queue every ${POLL_MS / 1000}s, ${CONCURRENCY} at a time`);
    setTimeout(() => {
        releaseOrphans().catch(() => {});
        poll();
        setInterval(poll, POLL_MS);
        setInterval(() => releaseOrphans().catch(() => {}), 10 * 60 * 1000);
    }, 60 * 1000);
}
