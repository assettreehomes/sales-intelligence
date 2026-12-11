// Presales split analysis (Dec 2026, Gokul): cut the Google bill by doing the expensive part on Claude.
//
// Old path: Gemini 2.5 Flash listens to the call AND writes the whole analysis with "thinking" on.
// In November 2026 thinking + output was ~₹26,000 of the ₹40,272 Google Cloud bill.
//
// Split path:
//   1. Gemini (Vertex, same model) only writes a timestamped transcript, thinking off.
//   2. If nobody real ever spoke, the call is marked no_conversation by rule (no AI call at all).
//   3. Otherwise Claude scores the transcript through the Supabase ai-router (app name "si-live"),
//      using the SAME live presales prompt, with a short "working from a transcript" note added.
//      Claude Haiku scores every call; Claude Sonnet re-checks the calls that matter
//      (fake, number request) and scores long calls (PRESALES_SONNET_MIN_SECONDS, default 300 s) directly.
//      The router's budget rules still apply ($5 reserve, daily cap); if Claude is not available the router
//      answers with Gemini text instead.
//   4. Any failure in the split path falls back to the old single-step Gemini audio analysis for that call.
//
// scores.analysis_path records: split-claude | split-gemini | split-rule | gemini-audio.
// PRESALES_SCORER=gemini on Cloud Run turns the split path off without a code change.
// Optional env: PRESALES_CLAUDE_MODEL, PRESALES_CLAUDE_REVIEW_MODEL, PRESALES_SONNET_MIN_SECONDS,
//               PRESALES_ROUTER_MODEL, PRESALES_ROUTER_TIMEOUT_MS.
import { supabaseAdmin } from '../config/supabase.js';

export const HAIKU = process.env.PRESALES_CLAUDE_MODEL || 'claude-haiku-5-5';
export const SONNET = process.env.PRESALES_CLAUDE_REVIEW_MODEL || 'claude-sonnet-5-5';
export const SONNET_MIN_SECONDS = Number.isFinite(Number(process.env.PRESALES_SONNET_MIN_SECONDS))
    && process.env.PRESALES_SONNET_MIN_SECONDS !== ''
    ? Number(process.env.PRESALES_SONNET_MIN_SECONDS)
    : 300;
const ROUTER_MODEL = process.env.PRESALES_ROUTER_MODEL || 'gemini-3.5-flash';
const ROUTER_TIMEOUT_MS = Number(process.env.PRESALES_ROUTER_TIMEOUT_MS) || 120000;

export function splitEnabled(env = process.env) {
    return String(env.PRESALES_SCORER || 'split').trim().toLowerCase() !== 'gemini';
}

export const TRANSCRIPT_PROMPT = `Transcribe this pre-sales phone call of a Chennai real estate company. Do not analyse, score or summarise it.

Format: one line per turn, in time order:
[m:ss] SPEAKER: words {delivery}
- [m:ss] is when the turn starts, from the start of the recording.
- SPEAKER is AGENT (the company caller), PROSPECT (the customer), or OTHER (a third person, a colleague, a recorded voice).
- Write the words exactly as spoken, in the language spoken: Tamil in Tamil script, English words in English, Tanglish as it is. Do not translate, correct or shorten.
- {delivery}: 1-4 words on how it was said when it stands out, e.g. {polite}, {rushed}, {rude}, {hesitant}, {confident}, {angry}, {laughing}, {unclear audio}. Leave it out when the delivery is ordinary.
- Every digit of a phone number becomes X (e.g. XXXXXXXXXX). Other numbers (prices, sizes, dates) stay as spoken.

Mark non-speech on its own line with the time, in square brackets: [ringing], [caller tune or music], [hold music], [voicemail greeting], [IVR or recorded voice: what it says], [network message: what it says], [silence], [line cut], [background talk].
If no real person ever speaks with the agent, the transcript is only those markers and any agent words.

First line, before the transcript: SPEAKERS: <number of distinct real people heard>
Output only the speakers line and the transcript. No headings, no notes, no markdown.`;

export const TRANSCRIPT_SECTION = `## Working from a transcript
You do not get the audio. You get a timestamped transcript of the call made from the audio:
- "[m:ss] AGENT:" / "PROSPECT:" / "OTHER:" lines are speech. {braces} describe how a line was said: use them, with the words, for politeness and confidence.
- [square brackets] are non-speech sounds ([ringing], [caller tune or music], [voicemail greeting], [IVR or recorded voice], [network message], [silence]). Use them for No Conversation and Fake Calls.
- The first line "SPEAKERS: n" is how many real people were heard; use it for speakers and speakers_detected.
- start_time_ms comes from the [m:ss] time of the line (m*60000 + s*1000). time in number_requests is that same m:ss.
- transcript_excerpt is copied from the transcript line, in its own language.`;

// Timestamps as Gemini writes them: [0:05], [00:05], [00:00:05], (0:05), 0:05 -, **[0:05]**
const TS = String.raw`[*_>\-\s]*[\[(]?(?:\d{1,2}:)?\d{1,3}:\d{2}(?:\.\d+)?[\])]?[*_]*`;
const TS_LINE = new RegExp(`^${TS}`, 'm');
// A speech line, with or without a timestamp: "[0:05] AGENT: ...", "**PROSPECT:** ...", "AGENT - ..."
const SPEECH = new RegExp(`^(?:${TS}\\s*[-–:]?\\s*)?[*_\\s]*(AGENT|PROSPECT|OTHER)[*_\\s]*[:\\-–]\\s*(.*)$`, 'i');

/**
 * A usable transcript has at least one timestamped line, or a "SPEAKERS:" line followed by at least one
 * more line (e.g. only "[IVR or recorded voice: ...]" markers written without a time).
 */
export function isValidTranscript(text) {
    if (typeof text !== 'string' || !text.trim()) return false;
    if (TS_LINE.test(text)) return true;
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    return lines.length >= 2 && /^[*_]*SPEAKERS\s*:/i.test(lines[0]);
}

/** Speech lines by speaker (timestamped or not, so a real voice is never missed). */
export function speechLines(text) {
    const out = { AGENT: [], PROSPECT: [], OTHER: [] };
    for (const raw of String(text || '').split('\n')) {
        const m = raw.match(SPEECH);
        if (m) out[m[1].toUpperCase()].push(m[2].replace(/\{[^}]*\}/g, '').replace(/[*_]+/g, '').trim());
    }
    return out;
}

// 11 Dec 2026 (Gokul): real calls were being dropped as "network message". Lead 1048142's 12:29 PM call
// (83 s MCube talk time, customer talking about the cab pickup and saying he will come) was marked
// no_conversation by this rule, so it got no AI analysis and no Plumbline AI Call Summary in Sell.Do.
// Cause: the rule only knew a call had a customer when a line matched SPEECH exactly; any other way of writing
// a turn (a label it does not read, a line with no label) looked like "nobody spoke", and when no marker word
// was found either, it fell through to 'network_message'. 10-11 Dec: 854 calls marked network_message this way
// against 69 voicemail and 107 ringing, 131 of them 60 s or longer.
// Now the rule only decides when it has positive evidence of no conversation:
//   - every line is the SPEAKERS line, a [marker] line or at most one short agent line (anything else may be
//     speech, so Claude reads it),
//   - the SPEAKERS line does not say 2 or more people,
//   - a marker names what was heard (no more 'network_message' by default).
// And a call RULE_MAX_SECONDS (45 s) or longer is never written off by rule: analyzePresalesSplit sends it to
// the Gemini audio analysis, which listens to the call itself.
export const RULE_MAX_SECONDS = Number.isFinite(Number(process.env.PRESALES_RULE_MAX_SECONDS))
    && process.env.PRESALES_RULE_MAX_SECONDS !== ''
    ? Number(process.env.PRESALES_RULE_MAX_SECONDS)
    : 45;
const SPEAKERS_LINE = /^[*_]*SPEAKERS[*_]*\s*:\s*[*_]*\s*(\d+)?/i;
const MARKER_LINE = new RegExp(`^(?:${TS}\\s*[-–:]?\\s*)?(?:[*_]*\\[[^\\]]*\\][*_]*\\s*)+$`);

/** Text of the [marker] lines only: "busy" or "ring" said by a person must not choose the skip reason. */
function markerText(text) {
    return String(text || '').split('\n').map(l => l.trim()).filter(l => MARKER_LINE.test(l)).join(' ').toLowerCase();
}

/**
 * When nobody real ever spoke (only ringing / music / voicemail / IVR / network message, and at most one
 * very short agent line like "Hello?"), mark the call no_conversation without calling any AI.
 * Anything else (any prospect or other voice, the agent talking more, or any line that is not plainly a marker)
 * goes to Claude, which also decides fake calls. Returns null when in doubt.
 */
export function noConversationByRule(text) {
    const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
    const s = speechLines(text);
    if (s.PROSPECT.length || s.OTHER.length) return null;
    if (s.AGENT.length > 1) return null;
    if (s.AGENT.length === 1 && s.AGENT[0].split(/\s+/).filter(Boolean).length > 6) return null;
    for (const line of lines) {
        const sp = line.match(SPEAKERS_LINE);
        if (sp) {
            if (Number(sp[1]) >= 2) return null;
            continue;
        }
        if (SPEECH.test(line) || MARKER_LINE.test(line)) continue;
        return null; // a line we cannot read may be the customer talking
    }
    const low = markerText(text);
    const skip = /voicemail/.test(low) ? 'voicemail'
        : /ivr|recorded voice|robot/.test(low) ? 'ivr_or_robot'
        : /network message|switched off|not reachable|does not exist|busy/.test(low) ? 'network_message'
        : /music|caller tune/.test(low) ? 'music'
        : /ring/.test(low) ? 'ringing'
        : null;
    if (!skip) return null;
    const heard = { voicemail: 'a voicemail greeting', ivr_or_robot: 'a recorded or automated voice',
        network_message: 'a network message', music: 'a caller tune or music', ringing: 'only ringing' }[skip];
    return {
        summary: `No real person answered; the recording has ${heard}.`,
        overall_score: 1,
        scores: { politeness: 0, confidence: 0, interest: 'low', speakers: 1 },
        key_moments: [{ label: 'No conversation', category: 'neutral', start_time_ms: 0 }],
        objections: [],
        action_items: [],
        call_outcome: 'not_interested',
        call_authenticity: 'no_conversation',
        skip_reason: skip,
        speakers_detected: 1,
        agent_intro_name: null,
        number_requests: { detected: false, instances: [] }
    };
}

// 7 Dec 2026 (Gokul): on very short calls the split path sometimes invented a whole conversation — e.g. a 7-second
// "Good morning, welcome to Asset Tree Homes, hello" became a 2BHK pitch with a number ask at 1:00 (Plumbline
// escalation 5497768c). From 1 to 7 Dec, 1,292 of 9,052 split-claude calls had moments after the call ended and
// 39 number alerts were timed after the end. Anything timed after the call ended cannot be real, so such a transcript
// or result is rejected and the call falls back to the Gemini audio analysis.

/**
 * Latest second the call can contain; null when the length is unknown. Generous on purpose: Gemini's timestamps
 * drift on real calls (old path: median 1.2x the length when over), invented ones run ~14x. With +50% (at least
 * +10 s), 1 to 7 Dec would have caught 1,189 invented split results and all 38 fake alerts, and only 10 of 13,077
 * old-path calls.
 */
export function callEndLimit(durationSeconds) {
    const d = Number(durationSeconds);
    if (!Number.isFinite(d) || d <= 0) return null;
    return d + Math.max(10, d * 0.5);
}

function toSeconds(stamp) {
    const parts = String(stamp ?? '').trim().split(':').map(Number);
    if (parts.length < 2 || parts.length > 3 || parts.some(n => !Number.isFinite(n))) return NaN;
    return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** Second of the last timestamp in a transcript (0 when it has none). */
export function lastTranscriptSecond(text) {
    let last = 0;
    for (const raw of String(text || '').split('\n')) {
        const m = raw.match(/^[*_>\-\s]*[\[(]?((?:\d{1,2}:)?\d{1,3}:\d{2})(?:\.\d+)?[\])]?/);
        if (m) { const sec = toSeconds(m[1]); if (Number.isFinite(sec) && sec > last) last = sec; }
    }
    return last;
}

function momentSecond(item) {
    const ms = Number(item?.start_time_ms);
    if (Number.isFinite(ms) && ms > 0) return ms / 1000;
    const sec = toSeconds(item?.time);
    return Number.isFinite(sec) ? sec : 0;
}

/** Why a transcript cannot belong to a call of this length, or null when it fits. */
export function transcriptPastEnd(text, durationSeconds) {
    const limit = callEndLimit(durationSeconds);
    if (limit === null) return null;
    const last = lastTranscriptSecond(text);
    return last > limit ? `transcript runs to ${last}s but the call is ${Number(durationSeconds)}s` : null;
}

/** Why an analysis cannot belong to a call of this length (a moment or number ask after the end), or null. */
export function analysisPastEnd(analysis, durationSeconds) {
    const limit = callEndLimit(durationSeconds);
    if (limit === null || !analysis) return null;
    const asks = Array.isArray(analysis.number_requests?.instances) ? analysis.number_requests.instances : [];
    const moments = Array.isArray(analysis.key_moments) ? analysis.key_moments : [];
    const ask = Math.max(0, ...asks.map(momentSecond));
    if (ask > limit) return `number ask at ${Math.round(ask)}s but the call is ${Number(durationSeconds)}s`;
    const moment = Math.max(0, ...moments.map(momentSecond));
    if (moment > limit) return `key moment at ${Math.round(moment)}s but the call is ${Number(durationSeconds)}s`;
    return null;
}

/** Number asks timed after the call ended are dropped on every path (they cannot have happened on this call). */
export function dropAsksPastEnd(numberRequests, durationSeconds) {
    const instances = Array.isArray(numberRequests?.instances) ? numberRequests.instances : [];
    const limit = callEndLimit(durationSeconds);
    if (limit === null) return numberRequests;
    const kept = instances.filter(inst => momentSecond(inst) <= limit);
    if (kept.length === instances.length) return numberRequests;
    return { ...numberRequests, detected: kept.length > 0, instances: kept };
}

/** The live presales prompt, told it is reading a transcript, with the transcript at the end. */
export function buildScoringPrompt(livePrompt, transcript) {
    return `${livePrompt}\n\n${TRANSCRIPT_SECTION}\n\n## Transcript\n${transcript}`;
}

/** Calls whose Haiku result is re-checked by Sonnet: they trigger HR alerts or count against the agent. */
export function needsReview(analysis) {
    if (!analysis) return false;
    if (analysis.call_authenticity === 'fake') return true;
    return Array.isArray(analysis.number_requests?.instances) && analysis.number_requests.instances.length > 0;
}

/** First-pass model for a call. */
export function firstModel(durationSeconds) {
    return Number(durationSeconds) >= SONNET_MIN_SECONDS ? SONNET : HAIKU;
}

let keyCache = { v: '', at: 0 };
async function companyGeminiKey() {
    if (keyCache.v && Date.now() - keyCache.at < 300000) return keyCache.v;
    const { data, error } = await supabaseAdmin.rpc('plumbline_secret_get', { p_name: 'gemini_key' });
    if (error || typeof data !== 'string' || !data) throw new Error(`company Gemini key unavailable: ${error?.message || 'empty'}`);
    keyCache = { v: data, at: Date.now() };
    return data;
}

/**
 * Score a transcript through the ai-router. Returns { analysis, provider, model }.
 * validate: validatePresalesAnalysis (passed in to avoid a circular import).
 */
export async function scoreViaRouter(prompt, claudeModel, schema, validate) {
    const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
    if (!base) throw new Error('SUPABASE_URL not set');
    const url = `${base}/functions/v1/ai-router/app/si-live/v1beta/models/${ROUTER_MODEL}:generateContent`;
    const r = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(ROUTER_TIMEOUT_MS),
        headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': await companyGeminiKey(),
            'x-ai-claude-model': claudeModel
        },
        body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: {
                temperature: 0.1,
                maxOutputTokens: 8192,
                responseMimeType: 'application/json',
                responseSchema: schema,
                // only used if the router has to answer with Gemini (Claude unavailable): keep that cheap too
                thinkingConfig: { thinkingLevel: 'minimal' }
            }
        })
    });
    const provider = r.headers.get('x-ai-provider') || 'unknown';
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) throw new Error(`ai-router HTTP ${r.status}: ${String(j?.error?.message ?? '').slice(0, 160)}`);
    const text = (j.candidates?.[0]?.content?.parts ?? []).filter(p => !p.thought).map(p => p.text ?? '').join('');
    if (!text) throw new Error(`ai-router empty answer (${provider}, ${j.candidates?.[0]?.finishReason ?? 'no candidate'})`);
    return { analysis: validate(JSON.parse(text)), provider, model: provider === 'claude' ? (j.modelVersion || claudeModel) : ROUTER_MODEL };
}
