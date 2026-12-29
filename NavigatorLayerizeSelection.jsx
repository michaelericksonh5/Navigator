/**
 * Layerize Selection (AI) — split the selected area into real Photoshop layers, in place.
 *
 * Select an area and run this; with nothing selected it uses the whole canvas. The area is flattened,
 * sent to Seedream 5.0 Pro Layerize on fal.ai, and every element it separates comes back as its own
 * named layer inside a "Layerized" group, scaled and positioned exactly over the region you selected.
 * Your existing layers are untouched underneath.
 *
 * This is the in-Photoshop counterpart to Navigator's right-click Layerize. Navigator does the same
 * work from the Finder side and writes a folder plus a PSD; this one does it without leaving the
 * document you are already working in.
 *
 * HOW IT TALKS TO THE NETWORK: ExtendScript has no HTTP, so it shells out to curl via app.system()
 * and reads the response from a temp file — the same approach as AI_Image_Edit_Update.jsx on this
 * machine. curl is pre-installed on macOS and on Windows 10 1803+.
 *
 * THE PLACEMENT TRAP: a returned layer's PNG is NOT the size of its bounding box. Layerize renders
 * each element at its own resolution — measured between 1.03x and 3.36x its box within a single
 * image — so the box is both the POSITION and the TARGET SIZE and every layer must be scaled into it.
 * Dropping each PNG in at native size puts everything 2-3x too big and overlapping.
 *
 * COORDINATES: `bounding_box.absolute` is [left, top, right, bottom] in the returned BASE image's
 * pixel space, which is not the same size as what you sent (`image_size: auto` re-renders at its own
 * resolution). So boxes are scaled by selection-size / base-size before being placed.
 *
 * COST: fal bills this endpoint by compute second at $0.00017/s (fal's own pricing API). A call runs
 * roughly 2-3 minutes, so about 2-3 cents. Photoshop is frozen while curl runs — that is unavoidable
 * in ExtendScript, which is single-threaded.
 *
 * KEY: the key entered into this script comes first (its own prefs file). Without one it falls back
 * to a FAL_KEY environment variable, then ~/.claude/settings.json -> env.FAL_KEY (present on
 * machines with the H5G plugins). If none of those has one, it asks and remembers the answer. The key is NEVER written into this file — the script is
 * meant to be passed around, and the key must not travel with it.
 *
 * TO SHARE THIS: send the .jsx on its own. The recipient runs it, is asked for a fal.ai key once,
 * and it is saved to their own machine at Folder.userData/Navigator/fal_key.txt.
 *
 * TO REPLACE THE KEY: hold Option (Alt on Windows) while starting the script, or use Connections >
 * Set key. The key entered there is used ahead of any FAL_KEY or settings.json key.
 *
 * CONNECTIONS: the dialog has a Connections button. It shows where the fal.ai key came from and
 * lets you set or forget one, and it shows whether Vertex is signed in and can start that sign-in.
 * For fal, the key entered here wins and Claude's settings.json is the backup, so a machine with the
 * H5G plugins still needs nothing. For Vertex, Claude's own sign-in is the only source.
 *
 * THE LOG: every run writes a plain-text log to Documents/Navigator Layerize Logs, and its path is
 * in the final message. It records the document's layers, exactly what was sent (including whether
 * any transparency survived the flatten), fal's raw response verbatim, and the placement arithmetic
 * for every layer. ExtendScript offers no console and no stack from the Scripts menu, so without it
 * a bad run leaves no evidence at all. Tick "Keep images in the log folder" to also save what was
 * sent and every layer that came back.
 *
 * ANALYZE (optional, High 5 only): the dialog can ask Gemini what is worth separating in this
 * particular image and offer a few named plans. That runs on the company's metered Vertex service,
 * which is a browser sign-in rather than a key — so it needs the h5g-ai-connect skill installed and
 * `node client.mjs login` done once. Without it the button explains itself and everything else works
 * exactly as before: the fal.ai key and the typed element list are all layerizing has ever needed.
 * The service URL is read from the installed client, never written here, because this file is public.
 *
 * THE GATEWAY (24 Dec 2026, DEVOP-9774): Google's Identity-Aware Proxy now stands in front of that service, so
 * Analyze sends two sign-ins: the service session (token.json) and a Google ID token (google.json). Both come from
 * ~/.h5g-ai-gen, shared by the H5G AI tools. The Google one is renewed here when it is about to end. The code is the
 * same as in AI_Image_Edit_Update.jsx 3.3.0; change both together.
 */

#target photoshop

// Never use `name`, `version` or `path` as variable names in a #target photoshop script: at global
// scope `this` is the Application, so `var name = ...` silently assigns to the read-only app.name.

// ExtendScript has NO JSON object — verified: `typeof JSON` is "undefined" in Photoshop 27.11. Same
// polyfill approach as AI_Image_Edit_Update.jsx, with control characters escaped, which that one
// misses: an unescaped newline inside a string produces JSON the server rejects.
if (typeof JSON === "undefined") {
    JSON = {
        stringify: function (v) {
            if (v === null) { return "null"; }
            if (typeof v === "undefined") { return "null"; }
            if (typeof v === "string") {
                var s = v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
                         .replace(/[\b]/g, "\\b").replace(/\f/g, "\\f").replace(/\n/g, "\\n")
                         .replace(/\r/g, "\\r").replace(/\t/g, "\\t");
                // Anything else below 0x20 is illegal raw in JSON.
                s = s.replace(/[\x00-\x1f]/g, function (c) {
                    var h = c.charCodeAt(0).toString(16);
                    return "\\u" + "0000".substring(h.length) + h;
                });
                return '"' + s + '"';
            }
            if (typeof v === "number") { return isFinite(v) ? String(v) : "null"; }
            if (typeof v === "boolean") { return v ? "true" : "false"; }
            if (v instanceof Array) {
                var a = [];
                for (var i = 0; i < v.length; i++) { a.push(JSON.stringify(v[i])); }
                return "[" + a.join(",") + "]";
            }
            var p = [];
            for (var k in v) {
                if (v.hasOwnProperty(k)) { p.push(JSON.stringify(String(k)) + ":" + JSON.stringify(v[k])); }
            }
            return "{" + p.join(",") + "}";
        },
        // eval is the only parser available without shipping a full tokeniser. The input is an HTTPS
        // response from fal, the same trust assumption the existing script makes.
        parse: function (text) {
            try { return eval("(" + text + ")"); }
            catch (e) { throw new Error("could not parse the response as JSON: " + e.message); }
        }
    };
}

var LAYERIZE_ENDPOINT = "https://fal.run/bytedance/seedream/v5/pro/layerize";
var UPLOAD_INITIATE   = "https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3";
var IS_WINDOWS = ($.os.indexOf("Windows") !== -1);

// fal's documented input limits: total pixels between 512x512 and 6000x6000, aspect ratio between
// 1/16 and 16, file no larger than 30 MB. Checked before spending a call.
var MIN_PIXELS = 262144;
var MAX_PIXELS = 36000000;
var MAX_BYTES  = 30 * 1024 * 1024;

var TEMP_FILES = [];
var PROG = null;

// ---------------------------------------------------------------- the log
//
// Every run writes one. ExtendScript gives you no console, no breakpoints and no stack when a script
// is launched from the Scripts menu, so without this the only evidence of a bad run is whatever the
// person watching can describe — and "it put white over everything" has at least four possible
// causes that all look identical on screen. The log records what was in the document, exactly what
// was sent, exactly what came back, and the placement arithmetic for every layer.
//
// It is plain text in a folder you can open, and its path is named in the final message.

var LOG = [];
var LOG_FILE = null;
var KEEP_IMAGES = false;

function logFolder() {
    var docs = Folder.myDocuments;
    var f = new Folder(docs.fsName + "/Navigator Layerize Logs");
    if (!f.exists) { f.create(); }
    return f;
}

function stamp() {
    var d = new Date();
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "_" +
           p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

var LOG_T0 = 0;

function logStart() {
    LOG = [];
    LOG_T0 = (new Date()).getTime();
    try { LOG_FILE = new File(logFolder().fsName + "/layerize_" + stamp() + ".txt"); }
    catch (e) { LOG_FILE = null; }
    log("Layerize Selection log");
    log("when:       " + (new Date()).toString());
    log("photoshop:  " + app.name + " " + app.version);
    log("os:         " + $.os);
    log("version:    2026-12-24 (works through the company gateway)");
    log("script:     " + (typeof $.fileName === "string" ? $.fileName : "(unknown)"));
    log("");
}

function log(line) {
    // Every line carries seconds since the run started. Without it "it feels slow" cannot be turned
    // into "the API took 103s and placement took 12s", which are entirely different problems.
    var t = ((new Date()).getTime() - LOG_T0) / 1000;
    var stamp = (t < 10 ? "  " : (t < 100 ? " " : "")) + t.toFixed(1) + "s  ";
    LOG.push(stamp + String(line));
    // Flushed on every line, not at the end: if Photoshop dies or a call never returns, the log up
    // to that point is the only thing that says where it stopped, and a log written at the end
    // would be exactly the log that never gets written.
    logFlush();
}

function logFlush() {
    if (LOG_FILE === null) { return; }
    try {
        LOG_FILE.encoding = "UTF-8";
        LOG_FILE.lineFeed = "Unix";
        LOG_FILE.open("w");
        LOG_FILE.write(LOG.join("\n") + "\n");
        LOG_FILE.close();
    } catch (e) { LOG_FILE = null; }      // a log that cannot be written must not break the run
}

/// Copy a file next to the log, so a bad image can be looked at instead of described. Only when the
/// person asked for it: layer PNGs run to several MB each.
function logKeep(f, asName) {
    if (!KEEP_IMAGES || f === null) { return; }
    try {
        var dest = new File(logFolder().fsName + "/" + stamp() + "_" + asName);
        f.copy(dest.fsName);
        log("    kept: " + dest.fsName);
    } catch (e) { log("    could not keep " + asName + ": " + e.message); }
}

/// A PNG's own header: dimensions and whether it carries alpha.
///
/// Read from the IHDR rather than asked of Photoshop, because this has to work on a file that was
/// just downloaded and never opened. Bytes 16-23 are width and height, big-endian; byte 25 is the
/// colour type, where 6 is RGBA and 4 is grey+alpha, and 0/2/3 carry no alpha at all.
function pngInfo(f) {
    try {
        if (!f || !f.exists) { return null; }
        f.encoding = "BINARY";
        f.open("r");
        var head = f.read(26);
        f.close();
        if (head.length < 26) { return null; }
        function be32(at) {
            return (head.charCodeAt(at) << 24) | (head.charCodeAt(at + 1) << 16) |
                   (head.charCodeAt(at + 2) << 8) | head.charCodeAt(at + 3);
        }
        var colourType = head.charCodeAt(25);
        return { w: be32(16), h: be32(20), colourType: colourType,
                 hasAlpha: (colourType === 4 || colourType === 6), bytes: f.length };
    } catch (e) { try { f.close(); } catch (ce) {} return null; }
}

function describePng(f) {
    var i = pngInfo(f);
    if (i === null) { return "not a readable PNG"; }
    return i.w + "x" + i.h + ", " + Math.round(i.bytes / 1024) + " KB, colour type " +
           i.colourType + (i.hasAlpha ? " (has alpha)" : " (NO alpha)");
}

/// Everything about the document that could explain a white result. Written before anything is
/// flattened, because after the flatten the evidence is gone.
function logDocument(doc) {
    log("document:   " + doc.name);
    log("  size:     " + doc.width.as("px") + " x " + doc.height.as("px") +
        "  mode=" + doc.mode + "  depth=" + doc.bitsPerChannel);
    log("  layers:   " + doc.layers.length + " at the top level");
    for (var i = 0; i < doc.layers.length; i++) {
        var L = doc.layers[i];
        var line = "    [" + i + "] " + L.name + "   " + L.typename +
                   "  visible=" + L.visible;
        try { line += "  opacity=" + Math.round(L.opacity) + "%"; } catch (e) {}
        try { line += "  blend=" + L.blendMode; } catch (e) {}
        try { if (L.isBackgroundLayer === true) { line += "  *** BACKGROUND LAYER (opaque) ***"; } } catch (e) {}
        try {
            var b = L.bounds;
            line += "  bounds=" + Math.round(b[0].as("px")) + "," + Math.round(b[1].as("px")) +
                    "," + Math.round(b[2].as("px")) + "," + Math.round(b[3].as("px"));
        } catch (e) {}
        log(line);
    }
    log("");
}

// ---------------------------------------------------------------- small helpers

function progress(msg) {
    if (PROG === null) {
        PROG = new Window("palette", "Layerize Selection", undefined);
        PROG.line = PROG.add("statictext", undefined, "");
        PROG.line.preferredSize.width = 420;
        PROG.show();
    }
    PROG.line.text = msg;
    PROG.update();
}
function progressDone() { if (PROG !== null) { PROG.close(); PROG = null; } }

function tempFile(prefix, ext) {
    var f = new File(Folder.temp.fsName + "/" + prefix + "_" + (new Date().getTime()) +
                     "_" + Math.floor(Math.random() * 100000) + "." + ext);
    TEMP_FILES.push(f);
    return f;
}
function cleanupTemp() {
    for (var i = 0; i < TEMP_FILES.length; i++) {
        try { if (TEMP_FILES[i].exists) { TEMP_FILES[i].remove(); } } catch (e) {}
    }
    TEMP_FILES = [];
}

/// Run curl and return stdout as text. stderr is folded in so a transport failure is visible rather
/// than silently empty.
function curl(args) {
    var out = tempFile("curl_out", "txt");
    var cmd = IS_WINDOWS
        ? 'cmd.exe /c "curl.exe ' + args + ' > "' + out.fsName + '" 2>&1"'
        : 'curl ' + args + ' > "' + out.fsName + '" 2>&1';
    app.system(cmd);
    if (!out.exists) { return null; }
    out.encoding = "UTF-8";
    out.open("r");
    var txt = out.read();
    out.close();
    // JSON.parse chokes on a byte-order mark.
    if (txt && txt.charCodeAt(0) === 0xFEFF) { txt = txt.substring(1); }
    return txt;
}

// ---------------------------------------------------------------- the fal.ai key
//
// Looked for in three places, in order. The key entered into this script always wins; the others
// are backups, so an H5G machine that already has one needs no setup and anyone else is asked once:
//   1. this script's own prefs file, written by the setup dialog below
//   2. a FAL_KEY environment variable
//   3. ~/.claude/settings.json -> env.FAL_KEY   (shared by the H5G plugins; absent without them)
//
// The order matters when a key goes bad: a key typed here must beat a stale one in settings.json,
// or the person has no way to replace it from Photoshop.
//
// The key is NEVER written into this .jsx. The script gets passed around; the key must not travel
// with it.

function keyPrefsFile() {
    var folder = new Folder(Folder.userData.fsName + "/Navigator");
    if (!folder.exists) { folder.create(); }
    return new File(folder.fsName + "/fal_key.txt");
}

function readStoredKey() {
    try {
        var f = keyPrefsFile();
        if (!f.exists) { return null; }
        f.encoding = "UTF-8"; f.open("r");
        var t = f.read(); f.close();
        t = String(t).replace(/^\s+|\s+$/g, "");
        return t.length ? t : null;
    } catch (e) { return null; }
}

function storeKey(k) {
    try {
        var f = keyPrefsFile();
        f.encoding = "UTF-8"; f.open("w"); f.write(k); f.close();
        return true;
    } catch (e) { return false; }
}

function readClaudeSettingsKey() {
    var home = IS_WINDOWS ? $.getenv("USERPROFILE") : $.getenv("HOME");
    if (!home) { return null; }
    var f = new File(home + "/.claude/settings.json");
    if (!f.exists) { return null; }
    try {
        f.encoding = "UTF-8"; f.open("r");
        var txt = f.read(); f.close();
        var obj = JSON.parse(txt);
        return (obj && obj.env && obj.env.FAL_KEY) ? obj.env.FAL_KEY : null;
    } catch (e) { return null; }
}

/// Ask for a key and remember it. Returns the key, or null if cancelled.
function askForKey() {
    var w = new Window("dialog", "fal.ai key needed");
    w.alignChildren = "fill";
    w.margins = 16;
    w.add("statictext", undefined, "This script uses fal.ai to separate the image into layers.");
    var how = w.add("statictext", undefined,
        "1.  Sign in at  fal.ai/dashboard/keys\n" +
        "2.  Create an API key and copy it\n" +
        "3.  Paste it below \u2014 it is saved on this computer only, in\n" +
        "     " + Folder.userData.fsName + "/Navigator/fal_key.txt\n\n" +
        "It is never written into this script, so the script is safe to share.",
        { multiline: true });
    how.preferredSize = [430, 96];
    // noecho so the key is not left on screen in a screen-share.
    var field = w.add("edittext", undefined, "", { noecho: true });
    field.preferredSize = [430, 24];
    var note = w.add("statictext", undefined,
        "At High 5 a key may already be set up \u2014 Cancel and ask, rather than making a second one.\n" +
        "To replace this key later, hold Option (Alt on Windows) while starting the script.",
        { multiline: true });
    note.preferredSize = [430, 30];
    note.graphics.font = ScriptUI.newFont(note.graphics.font.name, "italic", 10);

    var row = w.add("group"); row.alignment = "right";
    var cancel = row.add("button", undefined, "Cancel", { name: "cancel" });
    var save = row.add("button", undefined, "Save & Continue", { name: "ok" });
    var out = null;
    save.onClick = function () {
        var k = String(field.text).replace(/^\s+|\s+$/g, "");
        if (!k.length) { alert("Paste a key, or press Cancel."); return; }
        if (!storeKey(k)) { alert("Couldn't save the key \u2014 it will be used for this run only."); }
        out = k;
        w.close();
    };
    cancel.onClick = function () { out = null; w.close(); };
    w.show();
    return out;
}

/// True when Option/Alt is held as the script starts — the escape hatch for changing a stored key.
///
/// Without this the only ways out of a wrong-but-well-formed key are waiting for the server to
/// reject it or hand-editing a file in the Library, because a stored key is never questioned again.
function optionKeyHeld() {
    try { return ScriptUI.environment.keyboardState.altKey === true; } catch (e) { return false; }
}

/// The first key found, and where it came from. The one place that decides the order.
var SAVED_KEY_SOURCE = "this script's saved key";
function findFalKey() {
    var k = readStoredKey();
    if (k) { return { key: k, source: SAVED_KEY_SOURCE }; }
    k = $.getenv("FAL_KEY");
    if (k) { return { key: k, source: "the FAL_KEY environment variable" }; }
    k = readClaudeSettingsKey();
    if (k) { return { key: k, source: "Claude's settings.json" }; }
    return null;
}

/// Where the key used for this run came from; the rejection message names it.
var FAL_KEY_SOURCE = null;

/// The key, from whichever source has one. Prompts as a last resort, or on demand.
function falKey() {
    // Hold Option/Alt while launching the script to enter a different key, whatever is set now.
    if (optionKeyHeld()) {
        var replaced = askForKey();
        if (replaced !== null) { FAL_KEY_SOURCE = SAVED_KEY_SOURCE; return replaced; }
        // Cancelled out of the change dialog — carry on with what was already there.
    }
    var found = findFalKey();
    if (found !== null) { FAL_KEY_SOURCE = found.source; return found.key; }
    var typed = askForKey();
    FAL_KEY_SOURCE = (typed === null) ? null : SAVED_KEY_SOURCE;
    return typed;
}

/// Wipe a stored key that the server rejected, so the next run asks again instead of failing the
/// same way forever.
function forgetStoredKey() {
    try { var f = keyPrefsFile(); if (f.exists) { f.remove(); } } catch (e) {}
}

// ---------------------------------------------------------------- Analyze (Vertex, optional)
//
// A second, INDEPENDENT credential lives here, and the difference matters when something fails:
//
//   fal.ai  — an API key, required, does the actual layerizing.
//   Vertex  — a browser sign-in, OPTIONAL, only powers the "Analyze image" button.
//
// They fail separately and the dialog says which one is missing, because a coworker who sees
// "not signed in" next to a fal key they just pasted will otherwise assume the key is wrong.
//
// No service URL is written into this file: the repository is public. It is read from the installed
// h5g-ai-connect client, exactly as Navigator does, so a redeploy that moves the service needs no
// change here — and anyone without that client has no Vertex access to reach anyway.

var MAX_ELEMENTS = 16;   // fal returns "the base image followed by up to 16 separated layers"

function homeDir() { return IS_WINDOWS ? $.getenv("USERPROFILE") : $.getenv("HOME"); }

/// The Vertex session token, written by `node client.mjs login`. Null when not signed in.
function h5gToken() {
    try {
        var home = homeDir();
        if (!home) { return null; }
        var f = new File(home + "/.h5g-ai-gen/token.json");
        if (!f.exists) { return null; }
        f.encoding = "UTF-8"; f.open("r");
        var txt = f.read(); f.close();
        var j = JSON.parse(txt);
        return (j && j.token) ? j.token : null;
    } catch (e) { return null; }
}

// ----- Google sign-in for the gateway in front of the service (DEVOP-9774) -----
//
// ~/.h5g-ai-gen is shared by every H5G AI tool on the computer: google.json {id_token, refresh_token, saved} and
// device-client.json {client_id, client_secret}. Nothing read from them may reach the log, a message or a command
// line: curl gets it from a private temporary file (see privateCurl).
var GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

function sharedFile(name) {
    var home = homeDir();
    return home ? new File(home + "/.h5g-ai-gen/" + name) : null;
}

function readShared(name) {
    try {
        var f = sharedFile(name);
        if (!f || !f.exists) return {};
        f.encoding = "UTF-8";
        if (!f.open("r")) return {};
        var txt = f.read(); f.close();
        var value = JSON.parse(txt);
        return (value && typeof value === "object") ? value : {};
    } catch (e) {
        log("~/.h5g-ai-gen/" + name + " could not be read as JSON."); // not e: it can quote the file
        return {};
    }
}

// Write a file only its owner can read. On Windows the user's own profile and temp folders already are.
function writePrivate(file, text) {
    if (!IS_WINDOWS) app.system('umask 077; : > "' + file.fsName + '"');
    file.encoding = "UTF-8";
    file.lineFeed = "Unix";
    if (!file.open("w")) return false;
    var ok = file.write(text);
    return file.close() && ok;
}

// Seconds an ID token has left, from its own "exp" (0 when it can't be read).
function secondsLeft(token) {
    var part = String(token || "").split(".")[1];
    if (!part) return 0;
    var abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    var bits = 0, held = 0, out = "";
    for (var i = 0; i < part.length; i++) {
        var v = abc.indexOf(part.charAt(i));
        if (v < 0) break; // "=" padding
        held = ((held << 6) | v) & 0xFFFF;
        bits += 6;
        if (bits >= 8) { bits -= 8; out += String.fromCharCode((held >> bits) & 255); }
    }
    var m = /"exp"\s*:\s*(\d+)/.exec(out);
    return m ? Number(m[1]) - Math.floor(new Date().getTime() / 1000) : 0;
}

// One curl whose secrets stay out of the command line and the log. secretLines are curl config lines.
// Returns {status, gateway, body}: status 0 means no answer; gateway means Google's gateway answered,
// not the service behind it.
function privateCurl(secretLines, args) {
    var cfg = tempFile("h5g_request", "cfg");
    var head = tempFile("h5g_headers", "txt");
    var out = { status: 0, gateway: false, body: null };
    try {
        if (!writePrivate(cfg, secretLines.join("\n") + "\n")) {
            log("Could not write the temporary request file.");
            return out;
        }
        out.body = curl('-s -S -K "' + cfg.fsName + '" -D "' + head.fsName + '" ' + args);
        if (head.exists && head.open("r")) {
            var lines = head.read().split(/[\r\n]+/);
            head.close();
            // The last block counts: "100 Continue" or a network proxy's answer can come before it.
            for (var i = 0; i < lines.length; i++) {
                var m = /^HTTP\/[\d.]+\s+(\d{3})/i.exec(lines[i]);
                if (m) { out.status = Number(m[1]); out.gateway = false; }
                else if (/^x-goog-iap-generated-response\s*:\s*true/i.test(lines[i])) out.gateway = true;
            }
        }
        // The service always answers in JSON; a plain 401/403 page is the gateway's.
        if ((out.status === 401 || out.status === 403) && !/^\s*\{/.test(out.body || "")) out.gateway = true;
    } finally {
        if (cfg.exists) { cfg.remove(); }
        if (head.exists) { head.remove(); }
    }
    return out;
}

// A Google ID token for the gateway, renewed when it is about to end (renew: true renews it regardless).
// Returns {token} or {problem: "google-none" | "google-ended" | "google-unreachable"}.
function googleToken(renew) {
    var RENEW_BEFORE = 300; // seconds; Google makes them for an hour
    var saved = readShared("google.json");
    if (!renew && secondsLeft(saved.id_token) > RENEW_BEFORE) return { token: String(saved.id_token) };
    var client = readShared("device-client.json");
    if (!saved.refresh_token || !client.client_id) {
        log("Google sign-in: none on this computer that can be renewed.");
        return { problem: "google-none" };
    }
    function field(name, value) {
        return 'data-urlencode = "' + name + "=" + String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
    }
    var r = privateCurl([
        field("client_id", client.client_id), field("client_secret", client.client_secret || ""),
        field("refresh_token", saved.refresh_token), field("grant_type", "refresh_token")
    ], '--max-time 30 "' + GOOGLE_TOKEN_URL + '"');
    var reply = null;
    if (r.status === 200) { try { reply = JSON.parse(r.body); } catch (e) { reply = null; } }
    if (!reply || !reply.id_token) {
        log("Google sign-in could not be renewed (HTTP " + r.status + ").");
        return { problem: (r.status === 0 || r.status === 429 || r.status >= 500) ? "google-unreachable" : "google-ended" };
    }
    saveGoogle(reply);
    log("Google sign-in renewed.");
    return { token: String(reply.id_token) };
}

// Save a renewed sign-in for every tool: written whole beside google.json, then moved over it.
function saveGoogle(reply) {
    var target = sharedFile("google.json");
    var fresh = new File(target.parent.fsName + "/.token-" + new Date().getTime() + ".tmp");
    try {
        var next = readShared("google.json"); // read again: another tool may have written it meanwhile
        next.id_token = String(reply.id_token);
        if (reply.refresh_token) next.refresh_token = String(reply.refresh_token);
        next.saved = isoNow();
        // Without a refresh token the file would sign every tool out, so it is left as it was.
        if (next.refresh_token && writePrivate(fresh, JSON.stringify(next))) {
            app.system(IS_WINDOWS
                ? 'cmd.exe /c "move /Y "' + fresh.fsName + '" "' + target.fsName + '" >nul 2>&1"'
                : '/bin/mv -f "' + fresh.fsName + '" "' + target.fsName + '"');
        }
        if (readShared("google.json").id_token !== next.id_token) {
            log("The renewed Google sign-in could not be saved; it is used for this request only.");
        }
    } catch (e) {
        log("The renewed Google sign-in could not be saved; it is used for this request only.");
    }
    if (new File(fresh.fsName).exists) new File(fresh.fsName).remove();
}

function isoNow() {
    function p(n) { return (n < 10 ? "0" : "") + n; }
    var d = new Date();
    return d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate()) +
           "T" + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes()) + ":" + p(d.getUTCSeconds()) + "Z";
}

// One call to the service with both sign-ins. Returns {status, body, problem}; problem is null or a key of
// signInMessage. When the gateway refuses, nothing reached the service or was billed, so it is sent once more
// with a renewed Google sign-in.
function callService(session, args) {
    if (!/^[\w.\-]+$/.test(String(session))) return { status: 0, body: null, problem: "session" };
    function send(google) {
        return privateCurl(['header = "Authorization: Bearer ' + session + '"',
                                  'header = "Proxy-Authorization: Bearer ' + google + '"'], args);
    }
    var g = googleToken(false);
    if (!g.token) return { status: 0, body: null, problem: g.problem };
    var r = send(g.token);
    if (r.gateway && r.status >= 400) {
        log("The gateway refused the request (HTTP " + r.status + "); renewing the Google sign-in once.");
        g = googleToken(true);
        if (!g.token) return { status: r.status, body: r.body, problem: g.problem };
        r = send(g.token);
    }
    r.problem = (r.gateway && r.status >= 300) ? "gateway" : (r.status === 401 ? "session" : null);
    if (r.problem) log("H5G Vertex sign-in problem: " + r.problem + " (HTTP " + r.status + ")");
    return r;
}

function signInMessage(problem) {
    if (problem === "google-none") {
        return "this computer has no Google sign-in for the AI service yet. Click Connections, then Sign in to Vertex.";
    }
    if (problem === "google-ended") {
        return "this computer's Google sign-in has ended. Click Connections, then Sign in to Vertex.";
    }
    if (problem === "google-unreachable") {
        return "Google could not be reached to renew your sign-in. Check your connection and try again.";
    }
    if (problem === "gateway") {
        return "the company gateway refused your Google sign-in. Signing in again won't help: ask IT (DEVOP-9774).";
    }
    return "your AI service session has ended. Click Connections, then Sign in to Vertex.";
}

/// The metered service's URL: the env var the client honours, else scraped out of the client itself.
function h5gServiceURL() {
    var env = $.getenv("H5G_AIGEN_URL");
    if (env) { return String(env).replace(/\/+$/, ""); }
    var home = homeDir();
    if (!home) { return null; }
    var candidates = [
        home + "/.claude/skills/h5g-ai-connect/client.mjs",
        home + "/Documents/h5g-ai-connect/skills/h5g-ai-connect/client.mjs",
        home + "/Downloads/claude-plugins-main/plugins/h5g-ai-connect/skills/h5g-ai-connect/client.mjs"
    ];
    var f = null;
    for (var i = 0; i < candidates.length; i++) {
        var c = new File(candidates[i]);
        if (c.exists) { f = c; break; }
    }
    // ALL of ~/.claude/plugins, not just its cache: a plugin installed through the desktop app lands
    // under plugins/marketplaces/…, and a cache-only search missed it - the same gap that had a
    // coworker with a properly installed plugin told Vertex was unavailable.
    if (f === null) { f = findClientInPluginCache(new Folder(home + "/.claude/plugins"), 0); }
    if (f === null) { return null; }
    try {
        f.encoding = "UTF-8"; f.open("r");
        var src = f.read(); f.close();
        var at = src.indexOf("SERVICE_URL");
        if (at < 0) { return null; }
        var m = /https:\/\/[^"'\s]+/.exec(src.substring(at));
        return m ? m[0].replace(/\/+$/, "") : null;
    } catch (e) { return null; }
}

/// Plugin installs land under a versioned path, so the client has to be hunted for - under `cache`
/// for a CLI install and under `marketplaces` for a desktop-app one. Depth is capped: an unbounded
/// walk of a deep tree would hang Photoshop with no way to interrupt it.
function findClientInPluginCache(folder, depth) {
    if (depth > 8 || !folder || !folder.exists) { return null; }
    var items;
    try { items = folder.getFiles(); } catch (e) { return null; }
    for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (it instanceof File) {
            if (it.name === "client.mjs" && it.fsName.indexOf("h5g-ai-connect") !== -1) { return it; }
        } else if (it instanceof Folder) {
            var hit = findClientInPluginCache(it, depth + 1);
            if (hit !== null) { return hit; }
        }
    }
    return null;
}

/// Same brief Navigator gives the model, and for the same reasons.
///
/// Two earlier versions failed instructively. The first ordered elements "back to front (background
/// first)" and spent four of ten slots on sky, mountains, lake and boat hull — scenery layerize
/// hands back in the base for free. The second fixed that but kept fixed COUNTS per tier, so an
/// image with three genuinely useful pieces got padded to reach the number. Usefulness is not a
/// quantity, it is a purpose, so the model proposes named JOBS instead.
var PLAN_SYSTEM_PROMPT =
    "You plan how to split a flat 2D image into layers for a game-art pipeline.\n\n" +
    "HOW THE TOOL WORKS, and why it constrains you:\n" +
    "- It returns a BASE image plus AT MOST 16 named elements.\n" +
    "- Anything you do NOT name stays merged in the base, and the base is kept as the bottom\n" +
    "  layer. So the leftover background is ALWAYS returned \u2014 you never need to name it just to\n" +
    "  keep it.\n" +
    "- Name a background ONLY when it is a distinct designed plate someone would reuse or replace\n" +
    "  on its own (a symbol's backdrop, a parallax band), NOT when it is ambient scenery sitting\n" +
    "  behind UI.\n\n" +
    "Propose 1-4 DIFFERENT ways to split THIS image, each aimed at a real job someone would do:\n" +
    " - structure: the reusable compositional pieces (backdrop / frame / subject / UI chrome)\n" +
    " - extract:   lift the interactive or foreground items off a scene, leaving the scene whole\n" +
    " - animate:   split ONE subject into moving parts (limbs, jaw, fins, held objects)\n" +
    " - parallax:  split a background plate into depth bands\n" +
    " - inventory: one layer per repeated item in a sheet or grid\n" +
    "Only propose options that make sense for what you actually see. ONE option is a perfectly\n" +
    "good answer.\n\n" +
    "PICK ONE LEVEL PER THING inside any single option. Never list a container and its own parts\n" +
    "together \u2014 \"ornate frame with corner gems\" and \"top left corner gem\" cannot both be layers,\n" +
    "because the gems are inside the frame. The same goes for a subject: either the whole dragon\n" +
    "as one layer, or its head, jaw, claw and tail as several, never both.\n\n" +
    "RULES:\n" +
    "- NEVER pad a list to reach a number. Return only elements that genuinely earn their own\n" +
    "  layer. Three good elements beat eight with filler. Do not invent sub-parts nobody asked\n" +
    "  for.\n" +
    "- Order elements MOST VALUABLE FIRST; the list is truncated at 16.\n" +
    "- If a job would need more than 16 elements, still give the best 16 and set \"warning\".\n\n" +
    "Return STRICT JSON only, no prose, no markdown fence:\n" +
    "{\n" +
    "  \"kind\": \"<what this image is, short>\",\n" +
    "  \"options\": [\n" +
    "    {\"label\": \"<3-5 words>\", \"job\": \"structure|extract|animate|parallax|inventory\",\n" +
    "     \"why\": \"<one short line>\", \"elements\": [{\"name\": \"...\", \"detail\": \"\"}],\n" +
    "     \"warning\": \"<optional, else empty>\"}\n" +
    "  ]\n" +
    "}\n" +
    "Order options best-first for this image.";

/// The brief for "Spine animation (2.5D)". It follows the decomposition rules of the
/// spine-2-0-skills flat-image-to-spine workflow: parts are chosen by how they MOVE, and every part
/// carries a sentence telling layerize where it is, what to leave out and what hidden area to paint
/// in, because layerize only completes covered areas when it is told to.
var PLAN_SPINE_PROMPT =
    "You plan how to split a flat 2D game-art image into layers that a Spine animator will rig\n" +
    "for 2.5D animation: idle, land and win loops with head turns, blinks, breathing, jaw and\n" +
    "limb swings, hair, cloth and flame sway, and glow pulses.\n\n" +
    "HOW THE SPLITTING TOOL WORKS:\n" +
    "- It returns a BASE image plus AT MOST 16 named parts. Anything not named stays in the\n" +
    "  base, which is the bottom layer and is always returned.\n" +
    "- It paints in areas hidden behind a part ONLY when told to. Each part's detail must say\n" +
    "  what to complete, or the animator gets holes when parts move.\n\n" +
    "CHOOSE PARTS BY MOTION, NOT BY ANATOMY:\n" +
    "- A part gets its own layer only when it must move, rotate, deform, hide or change stacking\n" +
    "  order differently from what it touches. Things that always move together stay together.\n" +
    "- Cut where the part pivots (neck, jaw hinge, shoulder, elbow, tail root, tassel cord) and\n" +
    "  ask for a little overlap past the joint so it does not gap when rotated.\n" +
    "- Left and right are always separate parts. Near and far limbs (in front of the body or\n" +
    "  behind it) are separate parts, named near/far.\n" +
    "- Faces: for a head that should turn or emote, separate each eye, the brows, the mouth or\n" +
    "  jaw, and keep the face itself with those areas painted in as plain surface underneath.\n" +
    "- Hair, manes, whiskers, beards, capes, ribbons, tassels, tails, fins and flames: separate\n" +
    "  the pieces that should sway; split a long one into root and tip only if it bends.\n" +
    "- Glows, rays, auras and loose flames floating beside the subject: their own FX layers, so\n" +
    "  they can pulse or hide. NOT highlights or glints painted onto a surface: they cannot be\n" +
    "  lifted off and come back empty; the animator adds shine in Spine instead.\n" +
    "- A held or attached prop (weapon, coin, gem, pot lid) is separate from what holds it.\n" +
    "- Rigid decoration that never moves on its own (a gem set in a medallion or armour,\n" +
    "  patterns, engraving) stays with its surface, even for a gleam: lifting it leaves a hole\n" +
    "  the tool does not reliably fill. A fixed frame or backing is one layer, or stays in the base.\n" +
    "- A rigid object (fan, drum, ingot) needs few parts: only what swings, opens or glows.\n" +
    "- If the image is a scene rather than one subject, plan depth bands and moving props.\n\n" +
    "PICK ONE LEVEL PER THING: never list a part together with its own sub-parts.\n\n" +
    "SPEND THE 16 ON MOTION: face features and jaw first, then limbs and props, then secondary\n" +
    "sway, then FX. NEVER pad: three parts that move beat ten that don't. If the subject needs\n" +
    "more than 16, give the best 16 and say what was left out in warning.\n\n" +
    "EACH PART:\n" +
    "- name: short English, with side and depth explicit (left eye, far arm upper, tail tip).\n" +
    "- detail: ONE sentence another tool will follow without seeing your reasoning: what it looks\n" +
    "  like and where it is in the picture, what NOT to include, and which hidden area to paint\n" +
    "  in. Example: \"the lower jaw with its teeth at the bottom of the open mouth, not the upper\n" +
    "  teeth or tongue; paint in the inside of the mouth behind it\".\n\n" +
    "Propose 1-3 options, best first: usually a full rig, plus a lighter rig with fewer parts\n" +
    "only if that is genuinely useful. For each: label (3-5 words), job (full rig, light rig,\n" +
    "face only, FX only, parallax), why (one line naming the motions it enables), elements, and\n" +
    "warning (empty if none). kind is what the image is, in a few words.";

/// Which brief Analyze uses. Remembered between runs, like the element list.
var PURPOSES = [
    { label: "General",                prompt: PLAN_SYSTEM_PROMPT, spine: false },
    { label: "Spine animation (2.5D)", prompt: PLAN_SPINE_PROMPT,  spine: true }
];
function purposePrefsFile() {
    return new File(Folder.userData.fsName + "/NavigatorLayerizePurpose.txt");
}
function loadPurpose() {
    try {
        var f = purposePrefsFile();
        if (!f.exists) { return 0; }
        f.encoding = "UTF-8"; f.open("r"); var t = f.read(); f.close();
        var i = parseInt(t, 10);
        return (i >= 0 && i < PURPOSES.length) ? i : 0;
    } catch (e) { return 0; }
}
function rememberPurpose(i) {
    try { var f = purposePrefsFile(); f.encoding = "UTF-8"; f.open("w"); f.write(String(i)); f.close(); } catch (e) {}
}

/// Gemini 3.8 Flash with thinking at HIGH: the planner is a reasoning task (what moves, where it
/// pivots, what is hidden), and HIGH costs cents. The model id and levels are Google's
/// ("gemini-3.8-flash"; low/medium/high, MEDIUM default, MINIMAL refused); the service forwards
/// thinking_level as generationConfig.thinkingConfig.thinkingLevel and checks the level per model.
/// No temperature: Google's 3.8 guide says to remove the sampling parameters.
var PLAN_MODEL = "gemini-3.8-flash";
var PLAN_THINKING = "HIGH";

/// Forces the reply into the plan's shape (Vertex Schema, sent as response_schema), so a plan is
/// never lost to prose or a markdown fence. parsePlan still tolerates both, for safety.
var PLAN_SCHEMA = {
    type: "OBJECT",
    properties: {
        kind: { type: "STRING" },
        options: { type: "ARRAY", items: { type: "OBJECT", properties: {
            label: { type: "STRING" }, job: { type: "STRING" }, why: { type: "STRING" },
            warning: { type: "STRING" },
            elements: { type: "ARRAY", items: { type: "OBJECT", properties: {
                name: { type: "STRING" }, detail: { type: "STRING" } },
                required: ["name", "detail"] } } },
            required: ["label", "job", "why", "elements", "warning"] } }
    },
    required: ["kind", "options"]
};

// ---------------------------------------------------------------- Connections
//
// Both credentials get one place you can open on purpose, rather than only being asked when
// something is already missing. There was previously no way at all to sign in to Vertex, and the
// only way to change a fal key was a keyboard trick nobody would find.
//
// For fal, the key set here comes first and Claude's settings.json is only the backup, so a bad key
// in settings.json can always be overridden from this dialog.

/// Where node lives.
///
/// Asking a shell is NOT good enough, which was proved the hard way. A Photoshop launched from the
/// Dock gets launchd's environment, and in a clean environment on this very machine `command -v
/// node` finds nothing in login bash, login zsh OR interactive zsh — because node is managed by nvm
/// and nvm is not initialised in any rc file. The first version of this reported "Node.js isn't
/// installed" on a machine running node 26, and it looked correct in testing only because that
/// Photoshop had inherited a developer shell's PATH.
///
/// So the version managers' own directories are searched directly, which is what Navigator's Swift
/// side already does. The shell is asked last, for machines where the rc files DO set it up.
function resolveNode() {
    var home = homeDir();
    var candidates = [];

    if (IS_WINDOWS) {
        candidates.push("C:\\Program Files\\nodejs\\node.exe");
        candidates.push("C:\\Program Files (x86)\\nodejs\\node.exe");
        if (home) { candidates.push(home + "\\AppData\\Roaming\\npm\\node.exe"); }
    } else {
        candidates.push("/opt/homebrew/bin/node");     // Apple silicon Homebrew
        candidates.push("/usr/local/bin/node");        // Intel Homebrew, and the .pkg installer
        candidates.push("/usr/bin/node");
        candidates.push("/opt/local/bin/node");        // MacPorts
        if (home) {
            candidates.push(home + "/.volta/bin/node");
            candidates.push(home + "/.local/bin/node");
            candidates.push(home + "/n/bin/node");
        }
    }

    // Version managers keep every release in its own directory, newest is not last alphabetically,
    // and a plain string sort puts v9 above v26. Compared numerically, component by component.
    if (home) {
        var roots = [
            { dir: home + "/.nvm/versions/node",                                  bin: "/bin/node" },
            { dir: home + "/Library/Application Support/fnm/node-versions",        bin: "/installation/bin/node" },
            { dir: home + "/.local/share/fnm/node-versions",                      bin: "/installation/bin/node" },
            { dir: home + "/.asdf/installs/nodejs",                                bin: "/bin/node" }
        ];
        for (var r = 0; r < roots.length; r++) {
            var found = newestNodeIn(roots[r].dir, roots[r].bin);
            if (found !== null) { candidates.push(found); }
        }
    }

    for (var i = 0; i < candidates.length; i++) {
        if (new File(candidates[i]).exists) { return candidates[i]; }
    }

    // Last resort: a shell that may have the version manager wired into its startup files.
    var shells = IS_WINDOWS
        ? ['cmd.exe /c "where node"']
        : ['/bin/zsh -lc "command -v node"', '/bin/bash -lc "command -v node"',
           '/bin/zsh -ic "command -v node"', '/bin/bash -ic "command -v node"'];
    for (var s = 0; s < shells.length; s++) {
        var out = tempFile("nodepath", "txt");
        app.system(shells[s] + ' > "' + out.fsName + '" 2>/dev/null');
        if (!out.exists) { continue; }
        out.open("r"); var t = out.read(); out.close();
        // An interactive shell can print noise ("no job control in this shell") before the answer,
        // so every line is considered rather than just the first.
        var lines = String(t).split(/[\r\n]+/);
        for (var L = 0; L < lines.length; L++) {
            var p = lines[L].replace(/^\s+|\s+$/g, "");
            if (p.length && new File(p).exists) { return p; }
        }
    }
    return null;
}

/// The highest-numbered node under a version manager's directory, or null.
function newestNodeIn(dir, binSuffix) {
    var f = new Folder(dir);
    if (!f.exists) { return null; }
    var items;
    try { items = f.getFiles(); } catch (e) { return null; }
    var bestPath = null, bestParts = null;
    for (var i = 0; i < items.length; i++) {
        if (!(items[i] instanceof Folder)) { continue; }
        var exe = new File(items[i].fsName + binSuffix);
        if (!exe.exists) { continue; }
        var parts = versionParts(items[i].name);
        if (bestParts === null || compareVersions(parts, bestParts) > 0) {
            bestParts = parts; bestPath = exe.fsName;
        }
    }
    return bestPath;
}

function versionParts(s) {
    var m = String(s).replace(/^v/i, "").split(".");
    var out = [];
    for (var i = 0; i < 3; i++) {
        var n = parseInt(m[i], 10);
        out.push(isNaN(n) ? 0 : n);
    }
    return out;
}

function compareVersions(a, b) {
    for (var i = 0; i < 3; i++) {
        if (a[i] !== b[i]) { return a[i] > b[i] ? 1 : -1; }
    }
    return 0;
}

/// The h5g-ai-connect client, which owns the Vertex sign-in. Null when the skill isn't installed.
function resolveH5GClient() {
    var home = homeDir();
    if (!home) { return null; }
    var candidates = [
        home + "/.claude/skills/h5g-ai-connect/client.mjs",
        home + "/Documents/h5g-ai-connect/skills/h5g-ai-connect/client.mjs",
        home + "/Downloads/claude-plugins-main/plugins/h5g-ai-connect/skills/h5g-ai-connect/client.mjs"
    ];
    for (var i = 0; i < candidates.length; i++) {
        var c = new File(candidates[i]);
        if (c.exists) { return c; }
    }
    return findClientInPluginCache(new Folder(home + "/.claude/plugins/cache"), 0);
}

/// Which source the fal key came from, without revealing the key itself.
function falKeySource() {
    var found = findFalKey();
    return (found === null) ? null : found.source;
}

/// Open the Vertex sign-in in a Terminal window, because the flow is a browser round trip that
/// needs a live console — Photoshop cannot host it, and a silent app.system would leave the person
/// staring at nothing while a browser tab waits for them somewhere behind Photoshop.
function startVertexSignIn() {
    var node = resolveNode();
    if (node === null) {
        return "Couldn't find Node.js, which the Vertex sign-in needs. If it is installed, run\n" +
               "  node " + (resolveH5GClient() === null ? "<client.mjs>" : resolveH5GClient().fsName) +
               " login\nin a Terminal yourself, then click Re-check. Layerizing does not use Vertex.";
    }
    var client = resolveH5GClient();
    if (client === null) {
        return "The h5g-ai-connect skill isn't on this Mac, so there's nothing to sign in to. " +
               "Analyze is a High 5 extra; everything else works with just a fal.ai key.";
    }
    // Run DETACHED, with the output captured to a file.
    //
    // The first version opened a Terminal window and made the person click Re-check afterwards,
    // which is a rotten way to ask for a sign-in: Photoshop looks frozen while Terminal launches,
    // and nothing updates until you remember to press a button. Backgrounding with a trailing "&"
    // was measured returning in ~0.8s against 3.05s for the same command in the foreground, so the
    // dialog stays alive, and the window's own activate event does the re-check when you come back
    // from the browser. The output file is what makes a silent failure diagnosable.
    SIGNIN_OUTPUT = null;
    try {
        var out = new File(logFolder().fsName + "/vertex_signin_" + stamp() + ".txt");
        if (IS_WINDOWS) {
            app.system('start "" /b cmd /c ""' + node + '" "' + client.fsName +
                       '" login > "' + out.fsName + '" 2>&1"');
        } else {
            app.system('nohup "' + node + '" "' + client.fsName + '" login' +
                       ' > "' + out.fsName + '" 2>&1 &');
        }
        SIGNIN_OUTPUT = out;
    } catch (e) { return "Couldn't start the sign-in: " + e.message; }
    return null;
}

var SIGNIN_OUTPUT = null;

/// The last meaningful line the sign-in printed, so a failure is not silent.
function signInTail() {
    if (SIGNIN_OUTPUT === null || !SIGNIN_OUTPUT.exists) { return null; }
    try {
        SIGNIN_OUTPUT.encoding = "UTF-8";
        SIGNIN_OUTPUT.open("r");
        var t = SIGNIN_OUTPUT.read();
        SIGNIN_OUTPUT.close();
        var lines = String(t).split(/[\r\n]+/);
        for (var i = lines.length - 1; i >= 0; i--) {
            var L = lines[i].replace(/^\s+|\s+$/g, "");
            if (L.length) { return L.length > 120 ? L.substring(0, 120) + "\u2026" : L; }
        }
    } catch (e) {}
    return null;
}

/// The connections panel: what is configured, and how to change it.
function showConnections() {
    var w = new Window("dialog", "Layerize Connections");
    w.alignChildren = "fill";
    w.margins = 16;

    var falPanel = w.add("panel", undefined, "fal.ai  \u2014  required, does the layerizing");
    falPanel.alignChildren = "fill";
    falPanel.margins = 12;
    var falStatus = falPanel.add("statictext", undefined, "", { truncate: "middle" });
    falStatus.preferredSize.width = 440;
    var falRow = falPanel.add("group");
    var setKey = falRow.add("button", undefined, "Set key\u2026");
    var forgetKey = falRow.add("button", undefined, "Forget saved key");

    var vxPanel = w.add("panel", undefined, "Vertex  \u2014  optional, only powers Analyze image");
    vxPanel.alignChildren = "fill";
    vxPanel.margins = 12;
    // 62px, because a multiline statictext does not grow to fit and these messages run to three
    // lines at 440 wide - the first version cut off mid-sentence.
    var vxStatus = vxPanel.add("statictext", undefined, "", { multiline: true });
    vxStatus.preferredSize = [440, 62];
    var vxRow = vxPanel.add("group");
    var signIn = vxRow.add("button", undefined, "Sign in to Vertex\u2026");
    var recheck = vxRow.add("button", undefined, "Re-check");

    function refresh() {
        var src = falKeySource();
        falStatus.text = (src === null) ? "No key set \u2014 layerizing cannot run without one."
                                        : "Key found in " + src + ".";
        forgetKey.enabled = (readStoredKey() !== null);

        var tok = h5gToken(), url = h5gServiceURL();
        if (tok !== null && url !== null && !readShared("google.json").refresh_token) {
            vxStatus.text = "Your AI service session is saved, but this computer has no Google sign-in for the\n" +
                            "company gateway yet. Click Sign in to Vertex.";
        } else if (tok !== null && url !== null) {
            waitingForSignIn = false;
            vxStatus.text = "Both sign-ins are saved. Re-check asks the service whether they work.";
        } else if (resolveH5GClient() === null) {
            vxStatus.text = "The h5g-ai-connect skill isn't installed, so Analyze is unavailable.\n" +
                            "Everything else works with just a fal.ai key.";
        } else if (tok === null) {
            var tail = signInTail();
            vxStatus.text = (tail === null)
                ? "Not signed in. Sign in once and it lasts about 30 days."
                : "Not signed in yet. The sign-in said:\n" + tail;
        } else {
            vxStatus.text = "Signed in, but the service address couldn't be read from the\n" +
                            "installed client. Analyze is unavailable; layerizing is unaffected.";
        }
        signIn.enabled = (resolveH5GClient() !== null);
    }
    refresh();

    setKey.onClick = function () { if (askForKey() !== null) { refresh(); } };
    forgetKey.onClick = function () { forgetStoredKey(); refresh(); };
    var waitingForSignIn = false;
    signIn.onClick = function () {
        var err = startVertexSignIn();
        if (err !== null) { vxStatus.text = err; return; }
        waitingForSignIn = true;
        vxStatus.text = "Pick your @high5games.com account in the browser.\n" +
                        "This updates by itself when you come back to Photoshop.";
    };
    recheck.onClick = function () {
        refresh();
        var tok = h5gToken(), url = h5gServiceURL(), j = null;
        if (tok === null || url === null) { return; }
        var r = callService(tok, '--max-time 20 "' + url + '/v1/me"');
        try { j = JSON.parse(r.body); } catch (e) { j = null; }
        vxStatus.text = (r.status === 200 && j && j.email) ? "Working, signed in as " + j.email + ". Analyze is available."
                      : (r.problem ? "Not working: " + signInMessage(r.problem)
                                   : "The AI service did not answer (" + (r.status ? "HTTP " + r.status : "no connection") + ").");
    };
    // Coming back from the browser re-checks on its own; Re-check stays as a manual fallback.
    w.onActivate = function () { if (waitingForSignIn) { refresh(); } };

    var foot = w.add("group");
    foot.alignment = "right";
    foot.add("button", undefined, "Done", { name: "ok" });
    w.show();
}

/// Record the credential situation in the log, without ever writing a key or token into it.
function logConnections() {
    log("connections:");
    var src = falKeySource();
    log("  fal.ai key:   " + (src === null ? "NOT SET" : "found in " + src));
    var home = homeDir();
    log("  home dir:     " + (home ? home : "*** $.getenv could not resolve it ***"));
    var client = resolveH5GClient();
    log("  h5g client:   " + (client === null ? "not installed" : client.fsName));
    var node = resolveNode();
    log("  node:         " + (node === null ? "NOT FOUND" : node));
    log("  PATH:         " + ($.getenv("PATH") || "(empty)"));
    log("  vertex token: " + (h5gToken() === null ? "not signed in" : "present"));
    log("  google:       " + (readShared("google.json").refresh_token ? "present" : "not signed in"));
    var url = h5gServiceURL();
    log("  service url:  " + (url === null ? "could not be resolved" : "resolved"));
    log("  analyze:      " + ((h5gToken() !== null && url !== null) ? "available" : "unavailable"));
    log("");
}

/// A gateway hiccup, not a real refusal — worth retrying rather than reporting. Observed live: the
/// vision endpoint answered `HTTP 502: {"error":"Vertex 502: <!DOCTYPE html>…` mid-session.
function isTransientError(msg) {
    var e = String(msg).toLowerCase();
    var marks = ["http 502", "http 503", "http 504", "http 429", "timed out", "timeout",
                 "connection was lost", "network connection", "bad gateway", "temporarily unavailable"];
    for (var i = 0; i < marks.length; i++) { if (e.indexOf(marks[i]) !== -1) { return true; } }
    return false;
}

/// Something a person can read in one line of status. The service wraps upstream failures in JSON
/// containing a whole HTML error page.
function friendlyError(msg) {
    if (isTransientError(msg)) { return "the AI service is busy \u2014 try Analyze again in a moment"; }
    var s = String(msg);
    var cut = s.indexOf("<!DOCTYPE");
    if (cut < 0) { cut = s.indexOf("<html"); }
    if (cut >= 0) { s = s.substring(0, cut); }
    s = s.replace(/^[\s{}"\\:,]+|[\s{}"\\:,]+$/g, "");
    return s.length > 140 ? s.substring(0, 140) + "\u2026" : s;
}

/// Parse the model's reply into { kind, options:[{label,job,why,elements,warning}] }.
/// Tolerates a ```json fence and surrounding prose, because "STRICT JSON only" is an instruction,
/// not a guarantee.
function parsePlan(reply, spine) {
    var s = String(reply);
    var a = s.indexOf("{"), b = s.lastIndexOf("}");
    if (a < 0 || b <= a) { return null; }
    var obj;
    try { obj = JSON.parse(s.substring(a, b + 1)); } catch (e) { return null; }
    if (!obj || !obj.options || !obj.options.length) { return null; }
    function str(o, k) { return (o && typeof o[k] === "string") ? o[k].replace(/^\s+|\s+$/g, "") : ""; }
    var options = [];
    for (var i = 0; i < obj.options.length; i++) {
        var o = obj.options[i];
        var els = [];
        var raw = (o && o.elements instanceof Array) ? o.elements : [];
        for (var j = 0; j < raw.length; j++) {
            var t = "";
            if (typeof raw[j] === "string") {
                t = raw[j];
            } else if (raw[j] && typeof raw[j].name === "string") {
                t = raw[j].name.replace(/^\s+|\s+$/g, "");
                var d = (typeof raw[j].detail === "string") ? raw[j].detail.replace(/^\s+|\s+$/g, "") : "";
                if (spine && t.length && d.length) { t = t + " \u2014 " + d; }
            }
            t = t.replace(/^\s+|\s+$/g, "");
            if (t.length) { els.push(t); }
        }
        if (!els.length) { continue; }          // an option that separates nothing is noise
        options.push({ label: str(o, "label"), job: str(o, "job"), why: str(o, "why"),
                       elements: els, warning: str(o, "warning") });
    }
    if (!options.length) { return null; }
    return { kind: str(obj, "kind"), options: options };
}

/// What the popup shows. Counts the BASE: naming N elements yields N+1 layers, because everything
/// unnamed comes back merged as the bottom layer. Reporting "2 layers" for a run that produced
/// three made it look like the background had been missed, when the background was layer one.
function optionTitle(o) {
    return (o.label.length ? o.label : o.job) + "  (" + (o.elements.length + 1) + " layers)";
}

/// Turn element names into the instruction sent to fal as `prompt`.
///
/// "background" is dropped: it is the base image, which layerize returns anyway, so asking for it
/// wastes one of the 16 slots. Returns { text, dropped }.
function instructionFor(names, spine) {
    var usable = [], seen = {};
    for (var i = 0; i < names.length; i++) {
        var n = String(names[i]).replace(/^\s+|\s+$/g, "");
        // Dedupe and drop "background" by the NAME, not the whole "name \u2014 detail" line.
        var lower = n.split(" \u2014 ")[0].toLowerCase();
        if (!n.length || lower === "background") { continue; }
        if (seen[lower]) { continue; }          // appending a second proposal repeats names
        seen[lower] = true;
        usable.push(n);
    }
    var kept = usable.slice(0, MAX_ELEMENTS);
    var dropped = usable.slice(MAX_ELEMENTS);
    if (!kept.length) { return { text: "", dropped: dropped }; }
    if (spine) {
        return { text: SPINE_INSTRUCTION + "\n- " + kept.join("\n- "), dropped: dropped };
    }
    return { text: "Separate these elements out from the image as individual layers: " +
                   kept.join(", "), dropped: dropped };
}

/// The lead-in for a Spine split. Layerize paints in hidden areas only when asked, and a rig
/// with holes behind every moving part is the most common reason a split has to be redone.
var SPINE_INSTRUCTION =
    "Separate each of these parts into its own transparent layer for animation rigging. " +
    "Where another part covers it, paint in the hidden area so every part is complete and " +
    "nothing shows a hole when parts move, including the surface under each removed part. " +
    "Keep each part's original outline, colours, detail and position; add nothing new.";

/// Recover element names from an instruction this script produced, so a second proposal can be
/// appended to a first. Anything typed freehand that isn't in that shape is treated as one item,
/// which keeps the person's words rather than discarding them.
function elementsInInstruction(text) {
    var t = String(text).replace(/^\s+|\s+$/g, "");
    if (!t.length) { return []; }
    // Either line break: ScriptUI's multiline field and ExtendScript files on a Mac use \r.
    if (/[\r\n]- /.test(t)) {
        var lines = t.split(/\r?\n|\r/), items = [];
        for (var k = 0; k < lines.length; k++) {
            var m = lines[k].replace(/^\s+|\s+$/g, "");
            if (m.indexOf("- ") === 0 && m.length > 2) { items.push(m.substring(2)); }
        }
        return items;
    }
    var marker = "individual layers:";
    var at = t.indexOf(marker);
    if (at >= 0) { t = t.substring(at + marker.length); }
    var parts = t.split(",");
    var out = [];
    for (var i = 0; i < parts.length; i++) {
        var p = parts[i].replace(/^\s+|\s+$/g, "");
        if (p.length) { out.push(p); }
    }
    return out;
}

/// Ask Gemini what is worth separating. Returns { plan, cost, error } — `plan` null on failure.
function requestPlan(pngFile, purpose) {
    var token = h5gToken();
    if (!token) {
        return { plan: null, cost: 0,
                 error: "not signed in to Vertex \u2014 run  node client.mjs login  from the " +
                        "h5g-ai-connect skill" };
    }
    var base = h5gServiceURL();
    if (!base) {
        return { plan: null, cost: 0,
                 error: "the h5g-ai-connect client isn't installed on this Mac, so there is no " +
                        "service to ask" };
    }
    var google = googleToken(false);      // before the image is encoded, so it stops early
    if (!google.token) {
        log("analyze not sent: " + google.problem);
        return { plan: null, cost: 0, error: signInMessage(google.problem) };
    }
    var b64 = base64Of(pngFile);
    if (b64 === null) { return { plan: null, cost: 0, error: "could not encode the image" }; }

    // Written in pieces rather than via JSON.stringify: the payload carries a megabyte of base64,
    // and running the polyfill's five escape passes over it is pure waste — base64 has no character
    // that needs escaping.
    var payload = tempFile("vision_payload", "json");
    payload.encoding = "UTF-8";
    payload.open("w");
    payload.write('{"prompt":' + JSON.stringify("Plan how to split this image into layers.") +
                  ',"system_prompt":' + JSON.stringify(purpose.prompt) +
                  ',"model":' + JSON.stringify(PLAN_MODEL) +
                  ',"thinking_level":' + JSON.stringify(PLAN_THINKING) +
                  ',"response_schema":' + JSON.stringify(PLAN_SCHEMA) +
                  ',"input_images":[{"mime":"image/png","base64":"');
    payload.write(b64);
    payload.write('"}]}');
    payload.close();

    // 120s and two tries: HIGH thinking adds time before the answer starts, and Photoshop is
    // frozen for the duration with no way to cancel, so not longer than that.
    log("analyze: asking " + base + "/v1/vision  (" + Math.round(b64.length / 1024) + " KB of base64)" +
        "  purpose: " + purpose.label + "  model: " + PLAN_MODEL + "  thinking: " + PLAN_THINKING);
    var lastError = "no response";
    for (var attempt = 0; attempt < 2; attempt++) {
        var reply = callService(token, '--max-time 120 -X POST ' +
                        '-H "Content-Type: application/json" "' + base + '/v1/vision" ' +
                        '-d @"' + payload.fsName + '"');
        if (reply.problem) {
            return { plan: null, cost: 0, error: signInMessage(reply.problem) };
        }
        var resp = reply.body;
        if (resp) {
            var j = null;
            try { j = JSON.parse(resp); } catch (e) { j = null; }
            if (j && typeof j.text === "string") {
                var plan = parsePlan(j.text, purpose.spine);
                if (plan !== null) {
                    log("analyze ok: " + plan.options.length + " option(s), cost $" + (j.cost_usd || 0) +
                        ", model " + (j.model || "?") + ", thought tokens " + (j.thought_tokens || 0));
                    return { plan: plan, cost: (j.cost_usd || 0), error: null };
                }
                // Logged verbatim: this is what a refusal looks like, and on a blank or near-blank
                // image the model answers in prose because there is genuinely nothing to plan.
                log("analyze got a reply that was not a plan: " + String(j.text).substring(0, 400));
                lastError = "the planner's answer wasn't in the expected shape";
                break;      // a malformed answer is not a transport problem; retrying re-spends
            }
            lastError = (j && j.error) ? String(j.error) : String(resp).substring(0, 300);
        } else {
            lastError = "curl produced no output at all";
        }
        if (!isTransientError(lastError)) { break; }
        log("analyze attempt " + (attempt + 1) + " failed, retrying: " + lastError);
        $.sleep(1500);
    }
    // Logged on EVERY failing path. The first version only logged success and retries, so an Analyze
    // that failed outright left no trace whatsoever - which is exactly what happened when it was
    // reported as "doing nothing", and the log could not answer it.
    log("analyze FAILED: " + String(lastError).substring(0, 600));
    return { plan: null, cost: 0, error: friendlyError(lastError) };
}

// The line that must be in EVERY prompt: without it fal returns names and descriptions in Chinese,
// and the layer names come straight from them. Never replaced by what the user types, only prepended.
var BASE_PROMPT = "Return name and description in english.";

/// Remembered between runs so a repeat is one Return away. A plain text file in the user's data
/// folder — Photoshop's own putCustomOptions needs an ActionDescriptor for no benefit here.
function promptPrefsFile() {
    return new File(Folder.userData.fsName + "/NavigatorLayerizeElements.txt");
}
function loadRememberedElements() {
    try {
        var f = promptPrefsFile();
        if (!f.exists) { return ""; }
        f.encoding = "UTF-8"; f.open("r");
        var t = f.read(); f.close();
        return t;
    } catch (e) { return ""; }
}
function rememberElements(t) {
    try {
        var f = promptPrefsFile();
        f.encoding = "UTF-8"; f.open("w"); f.write(t); f.close();
    } catch (e) {}
}

/// Ask what to separate. Returns the full prompt to send, or null if cancelled.
///
/// fal documents `prompt` as "instructions describing which elements to separate". Empty, the model
/// picks out "the major elements" — three or four blobs for a single character. Naming the parts is
/// what yields per-limb layers, left and right as separate ones.
/// `thumbFile` is a small flattened PNG of the same region, used only by Analyze. Pass null to get
/// the typed-only dialog.
function askElements(thumbFile) {
    var w = new Window("dialog", "Layerize Selection");
    w.alignChildren = "fill";
    w.margins = 16;

    w.add("statictext", undefined, "What should be separated into layers?");
    // Lines are kept under ~66 characters and the height matches the line count. A multiline
    // statictext does NOT grow to fit: at 460px the first draft wrapped onto a fifth line and the
    // example was simply cut off the bottom, which a screenshot caught and reading the code did not.
    var hint = w.add("statictext", undefined,
        "Optional \u2014 naming the parts gives better layers than a blank box.\n" +
        "e.g.  Separate guns, triggers, hands, and arms out from image\n" +
        "Or click Analyze image\u2026 for plans built from this picture.",
        { multiline: true });
    hint.preferredSize = [460, 58];

    // --- Purpose: which brief Analyze uses ----------------------------------------------------
    var prow = w.add("group");
    prow.add("statictext", undefined, "Analyze for:");
    var purposePick = prow.add("dropdownlist", undefined, []);
    for (var pi = 0; pi < PURPOSES.length; pi++) { purposePick.add("item", PURPOSES[pi].label); }
    purposePick.selection = loadPurpose();
    purposePick.helpTip = "Spine animation plans parts by how they move and asks for hidden areas to be painted in";
    purposePick.onChange = function () {
        if (purposePick.selection !== null) { rememberPurpose(purposePick.selection.index); }
    };
    function currentPurpose() {
        return PURPOSES[purposePick.selection === null ? 0 : purposePick.selection.index];
    }

    // --- Analyze row: look at the image and propose plans ---------------------------------------
    var arow = w.add("group");
    arow.alignment = "fill";
    var analyze = arow.add("button", undefined, "Analyze image\u2026");
    analyze.preferredSize.width = 116;
    var picker = arow.add("dropdownlist", undefined, []);
    picker.preferredSize.width = 250;
    picker.enabled = false;
    var addBtn = arow.add("button", undefined, "\uff0b");
    addBtn.preferredSize.width = 34;
    addBtn.helpTip = "Add this proposal's elements to the list below, instead of replacing it";
    addBtn.enabled = false;

    var status = w.add("statictext", undefined, "", { truncate: "middle" });
    status.preferredSize.width = 460;
    status.graphics.font = ScriptUI.newFont(status.graphics.font.name, "italic", 10);

    var field = w.add("edittext", undefined, loadRememberedElements(), { multiline: true });
    field.preferredSize = [460, 140];   // a Spine plan is one part per line

    var foot = w.add("statictext", undefined,
        "\u201c" + BASE_PROMPT + "\u201d is always sent, so names come back in English.");
    foot.graphics.font = ScriptUI.newFont(foot.graphics.font.name, "italic", 10);

    var row = w.add("group");
    row.alignment = "fill";
    var conn = row.add("button", undefined, "Connections\u2026");
    conn.preferredSize.width = 116;
    conn.helpTip = "Set the fal.ai key, or sign in to Vertex for Analyze";
    var keep = row.add("checkbox", undefined, "Keep images in the log folder");
    keep.helpTip = "Saves what was sent and every layer that came back, for working out a bad result";
    var spacer = row.add("group");
    spacer.alignment = "fill";
    var cancel = row.add("button", undefined, "Cancel", { name: "cancel" });
    var ok = row.add("button", undefined, "Layerize", { name: "ok" });

    // Analyze is optional and uses a DIFFERENT credential from the rest of the script, so when it is
    // unavailable it says exactly which one is missing. A coworker who has just pasted a fal key and
    // then sees a dead button will otherwise conclude the key was wrong.
    var plan = null;
    function refreshAnalyze() {
        if (thumbFile === null || thumbFile === undefined) {
            analyze.enabled = false;
            status.text = "Analyze needs the flattened area, which isn't available here \u2014 type the elements.";
        } else if (h5gToken() === null) {
            analyze.enabled = false;
            status.text = "Analyze needs a Vertex sign-in \u2014 click Connections. Your fal.ai key is unrelated.";
        } else if (h5gServiceURL() === null) {
            analyze.enabled = false;
            status.text = "Analyze needs the h5g-ai-connect skill installed. Typing the elements works without it.";
        } else {
            analyze.enabled = true;
            status.text = "";
        }
    }
    refreshAnalyze();

    // The thumbnail is the same flatten that will be sent, so its alpha answers "will this go up
    // as a cutout or as an opaque picture" BEFORE two or three minutes are spent finding out.
    // Reported, not blocked: a scene or a photo legitimately has no transparency.
    if (thumbFile !== null && thumbFile !== undefined) {
        var ti = pngInfo(thumbFile);
        if (ti !== null && ti.hasAlpha === false) {
            status.text = "Note: this area has no transparency, so it goes up as a flat picture. " +
                          "That is normal for a scene; for a cutout, check for a visible layer or " +
                          "artboard background underneath.";
        }
    }

    conn.onClick = function () { showConnections(); refreshAnalyze(); };
    keep.onClick = function () { KEEP_IMAGES = (keep.value === true); };

    function showOption(index, append) {
        if (plan === null || index < 0 || index >= plan.options.length) { return; }
        var o = plan.options[index];
        var names = append ? elementsInInstruction(field.text).concat(o.elements) : o.elements;
        var built = instructionFor(names, plan.spine === true);
        field.text = built.text;
        var note = o.why;
        if (o.warning.length) { note = note.length ? note + " \u2014 " + o.warning : o.warning; }
        if (built.dropped.length) {
            note = (note.length ? note + " \u2014 " : "") + "over the " + MAX_ELEMENTS +
                   "-element limit, dropped: " + built.dropped.join(", ");
        }
        status.text = note;
    }

    analyze.onClick = function () {
        analyze.enabled = false;
        // Says it will freeze, because it will: the curl below blocks Photoshop's only thread and
        // no repaint can happen until it returns. Silence here reads as a hung script.
        status.text = "Looking at the image\u2026 Photoshop will be unresponsive for up to two minutes.";
        // Photoshop is single-threaded, so the window cannot repaint while curl runs. Force the one
        // update that matters before blocking, or the button just appears to do nothing for 10s.
        status.update();
        w.update();
        // Everything below is wrapped, because ScriptUI SWALLOWS an exception thrown inside an
        // onClick handler: the handler simply stops, and what is left on screen is a disabled
        // button next to "Looking at the image..." forever, with no error anywhere. That exact
        // dead end was reported, and a stuck button is indistinguishable from a hung network call.
        try {
            var purpose = currentPurpose();
            var r = requestPlan(thumbFile, purpose);
            if (r.plan === null) { status.text = "Analyze failed: " + r.error; return; }
            plan = r.plan;
            plan.spine = purpose.spine;     // so a later purpose change can't reformat this plan
            picker.removeAll();
            for (var i = 0; i < plan.options.length; i++) { picker.add("item", optionTitle(plan.options[i])); }
            picker.enabled = true;
            addBtn.enabled = true;
            picker.selection = 0;       // fires onChange, which fills the field
            if (plan.kind.length) { status.text = plan.kind + " \u2014 " + status.text; }
        } catch (e) {
            log("ANALYZE THREW: " + describe(e));
            status.text = "Analyze failed: " + describe(e) +
                          (LOG_FILE === null ? "" : " (see the log)");
        } finally {
            // Re-enabled no matter what, so a second attempt is always possible.
            analyze.enabled = true;
        }
    };
    picker.onChange = function () {
        if (picker.selection !== null) { showOption(picker.selection.index, false); }
    };
    addBtn.onClick = function () {
        if (picker.selection !== null) { showOption(picker.selection.index, true); }
    };

    var result = null;
    ok.onClick = function () {
        var t = String(field.text).replace(/^\s+|\s+$/g, "");
        rememberElements(t);
        // Someone pasting the whole prompt back in shouldn't get the base line twice.
        if (t.length === 0) { result = BASE_PROMPT; }
        else if (t.indexOf(BASE_PROMPT) === 0) { result = t; }
        else { result = BASE_PROMPT + "\n" + t; }
        w.close();
    };
    cancel.onClick = function () { result = null; w.close(); };
    w.show();
    return result;
}

function describe(e) {
    if (!e) { return "unknown error"; }
    var m = e.message ? String(e.message) : String(e);
    if (e.line) { m += " (jsx line " + e.line + ")"; }
    return m;
}

// ---------------------------------------------------------------- the work

/// Put the document's view back on the colour composite.
///
/// THE WHITE OVERLAY BUG. `doc.channels.add()` does not just add a channel: Photoshop makes the new
/// alpha channel the ACTIVE one, and the document stops showing the artwork and starts showing that
/// channel - white where the selection is, black where it is not. It looks exactly like a huge white
/// plate has been dropped over the picture, and it is not a layer, which is why looking through the
/// Layers panel for a white layer finds nothing.
///
/// This was mine, and recent. The selection used to be stashed immediately before the network call,
/// so the mask view existed only during the wait; restructuring the run to give Analyze a thumbnail
/// moved the stash ahead of the dialog, and the mask became the first thing you see and stayed up.
///
/// Worth being precise about what it did NOT do: the flattened image is unaffected. The bytes sent
/// to fal were compared with the mask channel active and with the composite active and are
/// byte-identical, max channel difference 0. Nothing was ever wrong with the upload - only with what
/// Photoshop was showing.
function showComposite(doc) {
    try { doc.activeChannels = doc.componentChannels; } catch (e) {}
}

/// Flatten the given rect of the document to a temp PNG, downsampling only if fal's pixel ceiling
/// demands it. Pass `maxDim` to cap the long edge as well — the Analyze thumbnail does, since a
/// vision read only needs enough resolution to make out the subject. Returns { file, w, h }.
function exportRegion(doc, x1, y1, x2, y2, maxDim) {
    var cropDoc = null;
    try {
        // Merged copy of everything visible, exactly like AI_Image_Edit_Update does: duplicate the
        // whole document, then crop, so adjustment layers and blend modes are honoured.
        cropDoc = doc.duplicate("layerize_temp", true);
        cropDoc.crop([x1, y1, x2, y2]);

        var w = cropDoc.width.as("px"), h = cropDoc.height.as("px");
        if (w * h > MAX_PIXELS) {
            var ratio = Math.sqrt(MAX_PIXELS / (w * h));
            cropDoc.resizeImage(UnitValue(Math.floor(w * ratio), "px"),
                                UnitValue(Math.floor(h * ratio), "px"), null, ResampleMethod.BICUBICSHARPER);
            w = cropDoc.width.as("px"); h = cropDoc.height.as("px");
        }
        if (maxDim && Math.max(w, h) > maxDim) {
            var s = maxDim / Math.max(w, h);
            cropDoc.resizeImage(UnitValue(Math.max(1, Math.round(w * s)), "px"),
                                UnitValue(Math.max(1, Math.round(h * s)), "px"), null, ResampleMethod.BICUBICSHARPER);
            w = cropDoc.width.as("px"); h = cropDoc.height.as("px");
        }

        log("  merged copy: " + w + "x" + h + ", layers in the copy=" + cropDoc.layers.length +
            ", bottom isBackgroundLayer=" +
            (cropDoc.layers[cropDoc.layers.length - 1].isBackgroundLayer === true));
        var f = tempFile("layerize_in", "png");
        var opts = new PNGSaveOptions();
        opts.compression = 6;
        cropDoc.saveAs(f, opts, true, Extension.LOWERCASE);
        cropDoc.close(SaveOptions.DONOTSAVECHANGES);
        cropDoc = null;
        return { file: f, w: w, h: h };
    } finally {
        if (cropDoc !== null) { try { cropDoc.close(SaveOptions.DONOTSAVECHANGES); } catch (e) {} }
        // duplicate() made the copy active; make sure the real document is frontmost again, because
        // every later placement asserts that and Photoshop refuses activeLayer otherwise.
        try { app.activeDocument = doc; } catch (e) {}
    }
}

/// Upload to fal's CDN and return the URL. Inlining as base64 inflates the body by ~4/3 and a 20 MB
/// image reliably lost the connection before the request landed, so uploading is the primary path.
/// Returns null on failure and the caller falls back to a data URI.
function uploadToFal(f, key) {
    // The initiate body goes in a temp file rather than inline: single-quoting a JSON literal on the
    // command line works in sh but cmd.exe passes the quotes through literally.
    var initBody = tempFile("upload_init", "json");
    initBody.encoding = "UTF-8";
    initBody.open("w");
    initBody.write(JSON.stringify({ content_type: "image/png", file_name: "layerize.png" }));
    initBody.close();

    var resp = curl('-s -S -X POST -H "Authorization: Key ' + key + '" ' +
                    '-H "Content-Type: application/json" "' + UPLOAD_INITIATE + '" ' +
                    '-d @"' + initBody.fsName + '"');
    if (!resp) { return null; }
    var j;
    try { j = JSON.parse(resp); } catch (e) { return null; }
    if (!j || !j.upload_url || !j.file_url) { return null; }

    // The PUT goes to a pre-signed URL and must NOT carry the API key. Body is discarded to a temp
    // file rather than /dev/null, which does not exist on Windows.
    var sink = tempFile("upload_put", "txt");
    var code = curl('-s -o "' + sink.fsName + '" -w "%{http_code}" -X PUT ' +
                    '-H "Content-Type: image/png" --data-binary @"' + f.fsName + '" "' +
                    j.upload_url + '"');
    if (!code || String(code).replace(/[\r\n]/g, "").indexOf("200") !== 0) {
        log("  upload PUT did not return 200: " + String(code).substring(0, 80));
        return null;
    }
    return j.file_url;
}

/// Raw base64 of a file, via the platform's own encoder — ExtendScript has none.
function base64Of(f) {
    var b64 = tempFile("layerize_b64", "txt");
    var cmd = IS_WINDOWS
        ? 'cmd.exe /c "certutil -encodehex -f "' + f.fsName + '" "' + b64.fsName + '" 0x40000001"'
        : 'base64 -i "' + f.fsName + '" -o "' + b64.fsName + '"';
    app.system(cmd);
    if (!b64.exists) { return null; }
    b64.open("r");
    var s = b64.read();
    b64.close();
    return s.replace(/[\r\n]/g, "");
}

function base64DataURI(f) {
    var s = base64Of(f);
    return (s === null) ? null : "data:image/png;base64," + s;
}

/// fal's own verdict, from the `msg` field only.
///
/// Classifying on the whole body is a trap Navigator already fell into: fal echoes the request back
/// inside `"input"`, so `enable_safety_checker` puts the word "safety" in EVERY error, which made a
/// retry check treat every refusal as a safety rejection and skip retrying entirely.
function falMessage(body) {
    var m = /"msg"\s*:\s*"(([^"\\]|\\.)*)"/.exec(String(body));
    if (m) { return m[0]; }
    var at = String(body).search(/"input"\s*:/);
    return at > 0 ? String(body).substring(0, at) : String(body);
}

/// Whether a refusal is one a second identical call could get past.
///
/// Measured by Navigator: five images byte-for-byte comparable at the same size and tier, three
/// decomposed fine and two were refused, and one of those was accepted on a byte-identical retry.
/// So "could not be processed for layer decomposition" is the model declining THIS PICTURE, and it
/// is sometimes transient. A size complaint or a safety verdict never is.
function worthRetryingLayerize(body) {
    var b = falMessage(body).toLowerCase();
    if (b.indexOf("safety") >= 0 || b.indexOf("nsfw") >= 0 || b.indexOf("flagged") >= 0) { return false; }
    if (b.indexOf("image_size") >= 0 || b.indexOf("too small") >= 0 ||
        b.indexOf("too large") >= 0) { return false; }
    return b.indexOf("could not be processed for layer decomposition") >= 0;
}

/// The tier ladder: `auto` (the documented default), `auto` again for a transient refusal, then ONE
/// explicit tier as a last resort. Empirical, from Navigator: a 632x791 image refused at auto_1K was
/// accepted at auto_1.5K, so a stubborn image wants MORE output resolution, not less.
function sizeLadder(w, h) {
    return ["auto", "auto", (w * h >= 1536 * 1536) ? "auto_2K" : "auto_1.5K"];
}

/// Ask fal to decompose the image, retrying a refusal that retrying can fix.
/// Returns { layers, seconds, attempts, tier }.
function requestLayerize(imageRef, key, promptText, w, h) {
    var ladder = sizeLadder(w || 0, h || 0);
    var seconds = 0, attempts = 0, lastError = null;
    for (var rung = 0; rung < ladder.length; rung++) {
        attempts++;
        var t0 = new Date().getTime();
        var r = layerizeOnce(imageRef, key, promptText, ladder[rung]);
        seconds += (new Date().getTime() - t0) / 1000;
        if (r.layers !== null) {
            log("layerize ok on attempt " + attempts + " at " + ladder[rung] +
                " after " + Math.round(seconds) + "s");
            return { layers: r.layers, seconds: seconds, attempts: attempts, tier: ladder[rung] };
        }
        lastError = r.error;
        if (r.fatal || !worthRetryingLayerize(r.body)) { break; }
        log("layerize refused on attempt " + attempts + " at " + ladder[rung] +
            ", retrying: " + String(lastError).substring(0, 160));
        progress("fal declined that one \u2014 trying again (attempt " + (attempts + 1) + " of " +
                 ladder.length + ")\u2026");
    }
    throw new Error(lastError === null ? "fal returned no layers" : lastError);
}

/// One call. Returns { layers, error, body, fatal } - never throws for a server refusal, so the
/// ladder above can decide whether another attempt is worth the money.
function layerizeOnce(imageRef, key, promptText, tier) {
    var payload = tempFile("layerize_payload", "json");
    payload.encoding = "UTF-8";
    payload.open("w");
    // Names come back in Chinese unless the prompt asks otherwise, and the layer names depend on it.
    payload.write(JSON.stringify({
        image_url: imageRef,
        image_size: tier,
        prompt: promptText,
        enhance_prompt_mode: "standard"
    }));
    payload.close();

    log("");
    log("--- request to fal ---");
    log("endpoint:   " + LAYERIZE_ENDPOINT);
    // The ACTUAL tier, not a hardcoded one: on a ladder retry the log would otherwise claim "auto"
    // while auto_1.5K went out, which is precisely the sort of thing a log exists to prevent.
    log("image_size: " + tier + "      enhance_prompt_mode: standard      (both from fal's schema)");
    log("prompt:     " + promptText.replace(/\n/g, "\n            "));
    log("");
    var resp = curl('-s -S -X POST -H "Authorization: Key ' + key + '" ' +
                    '-H "Content-Type: application/json" -H "Accept: application/json" ' +
                    '"' + LAYERIZE_ENDPOINT + '" -d @"' + payload.fsName + '"');
    if (!resp) {
        return { layers: null, error: "no response from fal (is curl available?)", body: "", fatal: true };
    }
    // The whole reply, verbatim. It is metadata and URLs, a few KB, and it is the ONLY record of
    // what fal decided - including whether it handed back a full-canvas backdrop as an element.
    log("--- raw response from fal (" + tier + ") ---");
    log(String(resp));
    log("--- end of response ---");
    log("");
    var j;
    try { j = JSON.parse(resp); } catch (e) {
        return { layers: null, body: String(resp), fatal: true,
                 error: "fal returned something that isn't JSON: " + resp.substring(0, 200) };
    }
    if (j.detail) {
        // fal reports refusals under `detail`, sometimes as an array of field errors.
        var d = j.detail;
        var msg = (d instanceof Array && d.length && d[0].msg) ? d[0].msg : String(d);
        // A rejected key must not be kept, or every future run fails the same way with no way out.
        if (/unauthor|forbidden|invalid.*key|authentication/i.test(msg)) {
            if (FAL_KEY_SOURCE === SAVED_KEY_SOURCE) {
                forgetStoredKey();
                return { layers: null, body: String(resp), fatal: true,
                         error: msg + "\n\nfal rejected this script's saved key, so it has been " +
                                "forgotten. Run the script again to enter a different one." };
            }
            // Not ours to delete. A key entered here is used ahead of it, so point at that.
            return { layers: null, body: String(resp), fatal: true,
                     error: msg + "\n\nfal rejected the key from " + (FAL_KEY_SOURCE || "this computer") + ". " +
                            "Click Connections > Set key (or run the script again holding " +
                            "Option, or Alt on Windows) and paste a working key. A key entered " +
                            "there is used ahead of any other key." };
        }
        return { layers: null, body: String(resp), fatal: false, error: explainRefusal(msg) };
    }
    if (!j.layers || !j.layers.length) {
        return { layers: null, body: String(resp), fatal: false, error: "fal returned no layers" };
    }
    return { layers: j.layers, error: null, body: String(resp), fatal: false };
}

/// Turn fal's refusal into something that points at the real fix.
///
/// The distinction that matters, and that Navigator learned from a real batch: the model declining a
/// particular picture is NOT a parameter fault. Five images identical in size and tier, three
/// decomposed and two were refused - so telling someone to change the size sends them looking in
/// exactly the wrong place.
function explainRefusal(msg) {
    var m = String(msg);
    if (/could not be processed for layer decomposition/i.test(m)) {
        return m + "\n\nThat is the model declining this particular picture, not a problem with " +
               "its size or format \u2014 images identical in size succeed alongside it. It was " +
               "retried automatically. If it keeps failing, this is a picture the model will not split.";
    }
    if (/image_size|resolution|too small|too large/i.test(m)) {
        return m + "\n\nThat is about the size sent. Try selecting a larger or smaller area.";
    }
    if (/balance|locked|billing|credit/i.test(m)) {
        return m + "\n\nThe fal.ai account behind this key has no credit left. Top it up at " +
               "fal.ai/dashboard/billing, or use the team key (Connections > Set key).";
    }
    if (/safety|nsfw|flagged/i.test(m)) {
        return m + "\n\nfal's safety checker refused this image; retrying will not change it.";
    }
    return m;
}

function downloadTo(url, f) {
    curl('-s -S -L -o "' + f.fsName + '" "' + url + '"');
    // A PNG is 0x89 'P' 'N' 'G'. A zero-byte or HTML error body must not be treated as an image —
    // an empty download once got written, counted and recorded as a real layer.
    if (!f.exists || f.length < 100) { return false; }
    f.encoding = "BINARY";
    f.open("r");
    var sig = f.read(4);
    f.close();
    return sig.charCodeAt(0) === 0x89 && sig.substring(1) === "PNG";
}

// ---------------------------------------------------------------- coverage, and repairing it
//
// fal guarantees NOTHING about coverage, and it varies run to run: Navigator measured the same
// prompt on the same image leaving 1.14% of the artwork in no layer on one run and 7.64% on another,
// where the bad roll had lost a whole frame rail. Without this the script just took whatever came
// back.
//
// Measuring is done BY PHOTOSHOP rather than by walking pixels: ExtendScript cannot touch a bitmap
// directly at any usable speed, but stored selections are 8-bit masks and channel arithmetic over
// them is exactly this calculation. Source transparency goes in one channel, the union of every
// placed layer goes in another, and the gap is the first minus the second.

var COVERAGE_REPAIR_THRESHOLD = 0.05;   // only when the decomposition is UNAMBIGUOUSLY broken
var COVERAGE_MAX_REPAIRS = 2;
var COVERAGE_MIN_TRANSPARENT = 0.02;    // below this the input is a scene, not a cutout

/// Load a layer's own transparency as the selection. There is no DOM call for this, so it goes
/// through Action Manager - the standard "channel -> transparencyEnum" set.
function loadTransparency(doc, layer) {
    doc.activeLayer = layer;
    var d = new ActionDescriptor();
    var r = new ActionReference();
    r.putProperty(stringIDToTypeID("channel"), stringIDToTypeID("selection"));
    d.putReference(stringIDToTypeID("null"), r);
    var r2 = new ActionReference();
    r2.putEnumerated(stringIDToTypeID("channel"), stringIDToTypeID("channel"),
                     stringIDToTypeID("transparencyEnum"));
    d.putReference(stringIDToTypeID("to"), r2);
    executeAction(stringIDToTypeID("set"), d, DialogModes.NO);
}

/// Pixels in a stored-selection channel that are more than half selected.
///
/// The histogram is 256 bins of pixel counts, so this is a sum rather than a scan. Half is the same
/// cut Navigator uses on the source side (alpha > 128); antialiased edges land below it and are
/// counted as neither present nor missing, which is what they are.
function channelPixelCount(channel) {
    var h = channel.histogram, n = 0;
    for (var i = 129; i < 256; i++) { n += h[i]; }
    return n;
}

/// How much of the source no layer covers.
///
/// Returns { fraction, gap: [l, t, r, b] in source pixels, srcPixels } or null when the question
/// does not apply - a source with no real transparency is a scene, whose background is SUPPOSED to
/// stay unseparated, and measuring it would report an enormous intentional gap.
function measureCoverage(sourceFile, doc, group, offsetX, offsetY, selW, selH) {
    if (group === null) { return null; }
    var m = null, result = null;
    try {
        var t0 = (new Date()).getTime();
        m = openOrCleanUp(sourceFile);
        // The exported source may have been downsampled for fal's pixel ceiling; the placed layers
        // are in document pixels. Bringing the source back to the selection's own size makes the
        // group line up with a plain translate and no scaling anywhere.
        if (m.width.as("px") !== selW || m.height.as("px") !== selH) {
            m.resizeImage(UnitValue(selW, "px"), UnitValue(selH, "px"), null, ResampleMethod.BILINEAR);
        }
        var srcW = m.width.as("px"), srcH = m.height.as("px");
        var base = m.artLayers[0];
        // An opaque PNG opens as a Background layer, which has no transparency to load.
        if (base.isBackgroundLayer) {
            log("coverage: the source is fully opaque (a scene) - not measured");
            return null;
        }

        loadTransparency(m, base);
        var srcCh = m.channels.add();
        srcCh.name = "src";
        var srcPixels = 0;
        try {
            m.selection.store(srcCh);
            srcPixels = channelPixelCount(srcCh);
        } catch (noOpaque) {
            log("coverage: the source has no opaque pixels at all");
            return null;
        }
        var total = srcW * srcH;
        if (srcPixels <= 0) { log("coverage: the source has no opaque pixels"); return null; }
        if ((total - srcPixels) < total * COVERAGE_MIN_TRANSPARENT) {
            log("coverage: the source is " +
                Math.round((total - srcPixels) / total * 1000) / 10 + "% transparent, under the " +
                Math.round(COVERAGE_MIN_TRANSPARENT * 100) + "% cutout bar - not measured");
            return null;
        }

        // The layers are ALREADY placed in the document, so the group is copied across rather than
        // rebuilt. Rebuilding meant opening every layer PNG a second time - eight extra document
        // opens of files up to 6 MB on a real run, for pixels Photoshop already had. A cross-document
        // group duplicate was measured at 71 ms.
        var copied = null;
        try {
            // The SAME trap as the white overlay, in a different costume: channels.add() above made
            // an alpha channel the active one in the measuring document, and with a non-composite
            // channel active Photoshop will not accept layers into that document - the duplicate is
            // simply ignored, no error raised. Hand the view back first.
            showComposite(m);
            app.activeDocument = doc;
            var before = m.layerSets.length;
            // LayerSet.duplicate returns NOTHING when the target is another document - it copies the
            // group across quite happily and hands back undefined. Verifying the probe by looking at
            // the target document hid that; the arrival is looked up here rather than assumed.
            group.duplicate(m, ElementPlacement.PLACEATBEGINNING);
            app.activeDocument = m;
            // The RETURN VALUE is not used. It is neither the new set nor null - it came back
            // truthy but with no artLayers, so both "trust it" and "fall back when falsy" were
            // wrong. The measuring document starts with no groups at all, so the one that is there
            // afterwards is the one that arrived.
            for (var q = 0; q < m.layerSets.length; q++) {
                if (m.layerSets[q].name === group.name) { copied = m.layerSets[q]; break; }
            }
            if (copied === null && m.layerSets.length > before) { copied = m.layerSets[0]; }
            log("coverage: copied the placed group across (" + before + " -> " +
                m.layerSets.length + " group(s) in the measuring document)");
        } catch (de) {
            log("coverage: could not copy the placed layers across - " + describe(de));
            return null;
        }
        if (!copied) { log("coverage: the placed layers did not arrive in the measuring document"); return null; }
        app.activeDocument = m;
        // Merging needs the set to be the ACTIVE layer, and a set holding exactly one layer needs no
        // merge at all - asking for one throws "The command Merge Layers is not currently available",
        // which a single-element result hit immediately.
        var merged = null;
        try { m.activeLayer = copied; } catch (se) {}
        if (copied.artLayers.length === 1 && copied.layerSets.length === 0) {
            merged = copied.artLayers[0];
        } else {
            merged = copied.merge();
        }
        // The group sits at the selection's offset in the document; the source starts at 0,0.
        if (offsetX !== 0 || offsetY !== 0) { merged.translate(-offsetX, -offsetY); }
        loadTransparency(m, merged);
        var covCh = m.channels.add();
        covCh.name = "cov";
        try { m.selection.store(covCh); }
        catch (noCover) { log("coverage: the placed layers covered nothing at all"); }

        // src MINUS cov, in the mask arithmetic Photoshop already does.
        m.selection.load(srcCh, SelectionType.REPLACE);
        m.selection.load(covCh, SelectionType.DIMINISH);
        var gapCh = m.channels.add();
        gapCh.name = "gap";
        var gapPixels = 0;
        // Storing an EMPTY selection throws "The command Set is not currently available", and an
        // empty gap is not an error - it is the good case, every opaque pixel covered. A synthetic
        // source with both of its squares covered hit this and reported the whole measurement as
        // failed, which would have silently disabled repair on exactly the runs that went well.
        try {
            m.selection.store(gapCh);
            gapPixels = channelPixelCount(gapCh);
        } catch (nothingLeft) {
            gapPixels = 0;
        }
        var fraction = gapPixels / srcPixels;

        var gap = [0, 0, 0, 0];
        if (gapPixels > 0) {
            // Contract then expand - a morphological OPEN. Navigator takes the largest connected
            // cluster for the same reason: the bounding box of EVERY stray gap pixel spanned 98.3%
            // of one canvas, which says "the element occupying the whole image is missing" and is no
            // hint at all. Scattered specks are antialiasing seams along the cuts; a genuinely
            // missing element is one solid blob. Contracting deletes the seams outright, and if
            // nothing survives, there was nothing worth a repair call.
            try {
                m.selection.load(gapCh, SelectionType.REPLACE);
                m.selection.contract(4);
                m.selection.expand(4);
                var b = m.selection.bounds;      // throws when the selection emptied
                gap = [Math.round(b[0].as("px")), Math.round(b[1].as("px")),
                       Math.round(b[2].as("px")), Math.round(b[3].as("px"))];
            } catch (noBlob) {
                log("coverage: the gap is only thin seams, no solid region - no repair worth making");
                gap = [0, 0, 0, 0];
            }
        }
        result = { fraction: fraction, gap: gap, srcPixels: srcPixels, w: srcW, h: srcH };
        log("coverage: " + (Math.round(fraction * 10000) / 100) + "% uncovered" +
            (gap[2] > gap[0] ? "  largest gap " + gap.join(",") : "") +
            "  (measured in " + (((new Date()).getTime() - t0) / 1000).toFixed(1) + "s)");
    } catch (e) {
        log("coverage: measurement failed, carrying on without it - " + describe(e));
        result = null;
    } finally {
        try { if (m !== null) { m.close(SaveOptions.DONOTSAVECHANGES); } } catch (ce) {}
    }
    return result;
}

/// Worth spending another two-minute call on?
///
/// The bar is set where the evidence is unambiguous. Navigator measured a 1.91% run repairing to
/// 1.07% (helped) and a 1.06% run repairing to 1.06% (gained nothing and cost 139 seconds) - two
/// adjacent points with opposite outcomes, so a threshold tuned between them would be fitting a
/// story to noise. The 7.64% run that lost a whole frame rail and repaired to 1.64% is the clear
/// case. Everything below is reported and left alone.
function needsRepair(fraction, gap) {
    return fraction > COVERAGE_REPAIR_THRESHOLD && gap[2] > gap[0] && gap[3] > gap[1];
}

/// The targeted retry prompt. fal accepts `<bbox>left top right bottom</bbox>` in per-mille, and
/// this exact form recovered a top frame rail that two unprompted runs both lost.
///
/// The user's own element instruction is threaded back in deliberately: a repair is a whole fresh
/// decomposition, and dropping it would hand back a set that no longer separates what was asked for.
function repairPromptFor(gap, w, h, userPrompt) {
    if (w <= 0 || h <= 0) { return null; }
    var l = Math.max(0, Math.min(1000, Math.round(gap[0] * 1000 / w)));
    var t = Math.max(0, Math.min(1000, Math.round(gap[1] * 1000 / h)));
    var r = Math.max(0, Math.min(1000, Math.round(gap[2] * 1000 / w)));
    var b = Math.max(0, Math.min(1000, Math.round(gap[3] * 1000 / h)));
    if (r <= l || b <= t) { return null; }
    // A hint covering the whole picture is not a hint. Navigator hit exactly this and it is why the
    // gap box is the biggest solid region rather than the extent of every stray pixel.
    if ((r - l) > 900 && (b - t) > 900) { return null; }
    return userPrompt + "\nThe region <bbox>" + l + " " + t + " " + r + " " + b + "</bbox> was left " +
           "out of the previous decomposition - return the element occupying it as its own separate layer.";
}

/// Did the repair keep what was actually asked for?
///
/// Coverage alone is the wrong test. A repair is a fresh decomposition and can cover MORE while
/// having separated different things - ask for "gold frame, leaping bass, water splash" and get back
/// a tighter-covering set that merged the fish into the background. Adopting that on coverage would
/// throw the request away and log it as an improvement.
///
/// Matching is loose on purpose, because fal renames freely ("leaping bass" comes back as "Jumping
/// largemouth bass"): a requested name counts as kept when a returned name shares a word of four or
/// more letters with it. Short words are ignored - "the", "and", "left" match anything.
function repairKeptRequested(requested, returned) {
    var wanted = [];
    for (var i = 0; i < requested.length; i++) {
        var t = String(requested[i]).replace(/^\s+|\s+$/g, "");
        if (t.length && t.toLowerCase() !== "background") { wanted.push(t); }
    }
    if (!wanted.length) { return true; }        // nothing specific was asked for

    function keywords(s) {
        var parts = String(s).toLowerCase().split(/[^a-z0-9]+/), out = {};
        for (var k = 0; k < parts.length; k++) { if (parts[k].length >= 4) { out[parts[k]] = true; } }
        return out;
    }
    var returnedWords = {};
    for (var r = 0; r < returned.length; r++) {
        var kw = keywords(returned[r]);
        for (var w in kw) { if (kw.hasOwnProperty(w)) { returnedWords[w] = true; } }
    }
    var kept = 0;
    for (var q = 0; q < wanted.length; q++) {
        var k2 = keywords(wanted[q]), any = false, empty = true;
        for (var w2 in k2) {
            if (!k2.hasOwnProperty(w2)) { continue; }
            empty = false;
            if (returnedWords[w2]) { any = true; break; }
        }
        // A request with no distinctive word cannot be checked; do not punish the repair for it.
        if (empty || any) { kept++; }
    }
    // Losing more than a third of what was asked for is a DIFFERENT result, not a better one.
    // Integer arithmetic on purpose: two-of-three is 0.6666... and would fail a `>= 0.67` test.
    return kept * 3 >= wanted.length * 2;
}

// ===== SHARED WITH THE OTHER NAVIGATOR JSX — keep byte-identical (checked by rebuild.sh) =====
/// Open a file, cleaning up after Photoshop when it opens the document but fails the call that
/// returns it, and retrying once.
///
/// This is real observed behaviour, not a hypothetical. app.open throws "The command Get is not
/// currently available" while the document IS open — NavigatorRemoveBG.jsx hit the same thing and
/// once found nine hidden copies stacked up. Here it cascaded: four assembly retries left four
/// orphaned documents, after which even a known-good file would no longer open, so one flaky call
/// turned into a Photoshop that had to be cleaned out by hand.
///
/// The orphan is matched by FULL PATH, never by name — a document of the user's that merely shares
/// a filename must not be closed.
function openOrCleanUp(file) {
    for (var attempt = 0; attempt < 2; attempt++) {
        try {
            return app.open(file);
        } catch (e) {
            var target = file.fsName;
            for (var i = app.documents.length - 1; i >= 0; i--) {
                var full = null;
                try { full = app.documents[i].fullName ? app.documents[i].fullName.fsName : null; } catch (fe) {}
                if (full === target) {
                    try { app.documents[i].close(SaveOptions.DONOTSAVECHANGES); } catch (ce) {}
                    break;
                }
            }
            if (attempt === 1) { throw e; }
            $.sleep(400);          // the refusal is usually transient; give it a moment
        }
    }
}
// ===== END SHARED =====

/// Split fal's reply into the base (z 0, no bounding box) and the real elements.
///
/// The base defines the coordinate space every box is measured in. It is used to read the canvas
/// size but NEVER inserted: your own artwork is already in the document underneath, and for a
/// transparent input the base is only a blank plate anyway.
function splitResponse(layers) {
    var base = null, elements = [];
    for (var i = 0; i < layers.length; i++) {
        var L = layers[i];
        var hasBox = (L.bounding_box && L.bounding_box.absolute && L.bounding_box.absolute.length === 4);
        if (!hasBox && base === null) { base = L; } else if (hasBox) { elements.push(L); }
        log("  returned [" + i + "] z=" + (typeof L.z_index === "undefined" ? "?" : L.z_index) +
            "  " + (L.name || "(unnamed)") +
            (hasBox ? "  box=" + L.bounding_box.absolute.join(",")
                    : "  NO BOX -> treated as the base" +
                      (base === L ? " (kept for measuring, never inserted)"
                                  : " -> DISCARDED, a second box-less entry")));
    }
    log("");
    return { base: base, elements: elements };
}

/// Download every element. Returns { set: [{e, file}], failed: [names] }.
///
/// ONE curl for the whole set. curl takes repeated `-o file url` pairs and reuses the connection
/// across them, where a call each meant a process spawn and a fresh TLS handshake per layer - eight
/// of both on a real run. The result of each is still checked individually.
function downloadSet(elements) {
    var set = [], failed = [], args = "-s -S -L", planned = [];
    for (var m = 0; m < elements.length; m++) {
        var e = elements[m];
        if (!e.image || !e.image.url) {
            failed.push((e.name || ("layer " + (m + 1))) + " (no url)");
            continue;
        }
        var lf = tempFile("layerize_layer_" + m + "_" + Math.floor(Math.random() * 9999), "png");
        args += ' -o "' + lf.fsName + '" "' + e.image.url + '"';
        planned.push({ e: e, file: lf });
    }
    if (!planned.length) { return { set: set, failed: failed }; }
    var t0 = (new Date()).getTime();
    curl(args);
    var bytes = 0;
    for (var k = 0; k < planned.length; k++) {
        if (isPlausiblePNG(planned[k].file)) {
            bytes += planned[k].file.length;
            set.push(planned[k]);
        } else {
            log("  " + (planned[k].e.name || "(unnamed)") + ": DOWNLOAD FAILED  " + planned[k].e.image.url);
            failed.push((planned[k].e.name || "a layer") + " (download failed)");
        }
    }
    log("downloaded " + set.length + " of " + planned.length + " layers, " +
        Math.round(bytes / 1048576 * 10) / 10 + " MB in one curl, " +
        (((new Date()).getTime() - t0) / 1000).toFixed(1) + "s");
    return { set: set, failed: failed };
}

/// A real PNG with real bytes in it. A zero-byte or HTML error body must never be counted as a
/// layer - an empty download once got written, counted and recorded as one.
function isPlausiblePNG(f) {
    if (!f.exists || f.length < 100) { return false; }
    try {
        f.encoding = "BINARY";
        f.open("r");
        var sig = f.read(4);
        f.close();
        return sig.charCodeAt(0) === 0x89 && sig.substring(1) === "PNG";
    } catch (e) { try { f.close(); } catch (ce) {} return false; }
}

/// Place a downloaded set into a new named group. Returns { group, placed, failed, fullCanvas }.
///
/// Separate from run() because a coverage repair places a SECOND set and has to be able to throw one
/// of the two away: the repair lands in its own group, and whichever loses is removed.
function placeSet(doc, groupName, downloaded, canvasW, canvasH, scaleX, scaleY, offsetX, offsetY, promptText) {
    var elements = [];
    for (var i = 0; i < downloaded.set.length; i++) { elements.push(downloaded.set[i].e); }
    elements.sort(function (a, b) { return (a.z_index || 0) - (b.z_index || 0); });
    function fileOf(e) {
        for (var k = 0; k < downloaded.set.length; k++) {
            if (downloaded.set[k].e === e) { return downloaded.set[k].file; }
        }
        return null;
    }

    // The script never inserts fal's base, but fal sometimes hands the same backdrop back as a NAMED
    // element with a bounding box, and then it is placed like anything else. Because the group sits
    // above the document, a whole-area layer like that hides the artwork underneath.
    //
    // Only layers NOBODY ASKED FOR are mentioned. The first version flagged everything whole-area,
    // and a live run on a slot symbol duly accused "outer square frame" and "inner circular frame"
    // of being fal's invention - both named in the request, and both legitimately spanning the
    // image, because that is what a frame does.
    var requestedNames = elementsInInstruction(promptText);
    function wasAskedFor(nm) {
        var want = String(nm).toLowerCase().replace(/^\s+|\s+$/g, "");
        if (!want.length) { return false; }
        for (var q = 0; q < requestedNames.length; q++) {
            var r = String(requestedNames[q]).toLowerCase();
            if (r === want || r.indexOf(want) >= 0 || want.indexOf(r) >= 0) { return true; }
        }
        return false;
    }

    var group = doc.layerSets.add();
    group.name = groupName;
    var placed = 0, failed = [], fullCanvas = [];
    var t0 = (new Date()).getTime();
    for (var m = 0; m < elements.length; m++) {
        var e = elements[m];
        var bx = e.bounding_box.absolute;
        var isFull = ((bx[2] - bx[0]) >= canvasW * 0.98 && (bx[3] - bx[1]) >= canvasH * 0.98 &&
                      !wasAskedFor(e.name || ""));
        if (isFull) { fullCanvas.push(e.name || ("layer " + (m + 1))); }
        progress("Placing layer " + (m + 1) + " of " + elements.length +
                 (e.name ? " \u2014 " + e.name : "") + "\u2026");
        var lf = fileOf(e);
        if (lf === null) { failed.push((e.name || ("layer " + (m + 1))) + " (no downloaded file)"); continue; }
        log("  layer " + (m + 1) + " " + (e.name || "(unnamed)") +
            "\n      png:   " + describePng(lf) +
            "\n      box:   " + bx.join(",") + "   in a " + canvasW + "x" + canvasH + " canvas" +
            "\n      onto:  " + Math.round((bx[2] - bx[0]) * scaleX) + "x" +
            Math.round((bx[3] - bx[1]) * scaleY) + " at " +
            Math.round(offsetX + bx[0] * scaleX) + "," + Math.round(offsetY + bx[1] * scaleY) +
            (isFull ? "\n      *** covers the whole area ***" : ""));
        logKeep(lf, "layer" + (m + 1) + "_" + String(e.name || "unnamed").replace(/[^A-Za-z0-9]+/g, "_") + ".png");
        try {
            var placedLayer = placeLayer(doc, group, lf, bx, scaleX, scaleY, offsetX, offsetY, e.name);
            try {
                var pb = placedLayer.bounds;
                log("      final: " + Math.round(pb[2].as("px") - pb[0].as("px")) + "x" +
                    Math.round(pb[3].as("px") - pb[1].as("px")) + " at " +
                    Math.round(pb[0].as("px")) + "," + Math.round(pb[1].as("px")));
            } catch (be) {}
            placed++;
        } catch (pe) {
            log("      PLACEMENT FAILED: " + describe(pe));
            failed.push((e.name || ("layer " + (m + 1))) + " \u2014 " + describe(pe));
        }
    }
    log("placed " + placed + ' layer(s) into "' + groupName + '" in ' +
        (((new Date()).getTime() - t0) / 1000).toFixed(1) + "s");
    for (var f = 0; f < downloaded.failed.length; f++) { failed.push(downloaded.failed[f]); }
    return { group: group, placed: placed, failed: failed, fullCanvas: fullCanvas };
}

/// Place one layer PNG into `doc`, scaled from base-image space into the target rect.
function placeLayer(doc, group, f, box, scaleX, scaleY, offsetX, offsetY, layerName) {
    var srcDoc = openOrCleanUp(f);
    var placed = null;
    try {
        var src = srcDoc.artLayers[0];
        // An opaque PNG opens as a Background layer, which cannot be renamed, moved or duplicated.
        if (src.isBackgroundLayer) { src.isBackgroundLayer = false; }
        placed = src.duplicate(doc, ElementPlacement.PLACEATBEGINNING);
    } finally {
        try { srcDoc.close(SaveOptions.DONOTSAVECHANGES); } catch (e) {}
        try { app.activeDocument = doc; } catch (e) {}
    }
    // Only once `doc` is frontmost again: Photoshop rejects activeLayer on a document that is not
    // the frontmost one with "requires that the target document is the frontmost document".
    doc.activeLayer = placed;
    if (layerName) { placed.name = layerName; }
    placed.move(group, ElementPlacement.PLACEATBEGINNING);

    var targetW = (box[2] - box[0]) * scaleX;
    var targetH = (box[3] - box[1]) * scaleY;
    if (targetW < 1 || targetH < 1) { return placed; }

    var b0 = placed.bounds;
    var curW = b0[2].as("px") - b0[0].as("px");
    var curH = b0[3].as("px") - b0[1].as("px");
    if (curW > 0 && curH > 0) {
        placed.resize(targetW / curW * 100, targetH / curH * 100, AnchorPosition.TOPLEFT);
    }
    // Measured from the actual post-resize bounds rather than assumed.
    var b1 = placed.bounds;
    placed.translate(offsetX + box[0] * scaleX - b1[0].as("px"),
                     offsetY + box[1] * scaleY - b1[1].as("px"));
    return placed;
}

function run() {
    if (app.documents.length === 0) { alert("Open a document first."); return; }
    var doc = app.activeDocument;
    logStart();

    var priorUnits = app.preferences.rulerUnits;
    app.preferences.rulerUnits = Units.PIXELS;
    var priorDialogs = app.displayDialogs;
    app.displayDialogs = DialogModes.NO;
    var priorInterp = app.preferences.interpolation;
    // Every layer is scaled into its box, usually downwards, so this is the difference between a
    // sharp result and a mushy one. ArtLayer.resize has no interpolation argument.
    app.preferences.interpolation = ResampleMethod.BICUBICSHARPER;

    // Declared out here so the finally block can always put the selection back, including on the
    // path where the dialog is cancelled after the marching ants have been stashed away.
    var savedSelection = null;

    try {
        logDocument(doc);
        logConnections();

        // Prompts for a key if none is configured; null means the user cancelled that dialog.
        var key = falKey();
        if (!key) { log("no fal.ai key - the person cancelled the key dialog"); return; }

        // Selection if there is one, otherwise the whole canvas.
        var x1 = 0, y1 = 0, x2 = doc.width.as("px"), y2 = doc.height.as("px");
        var usedSelection = false;
        try {
            var sb = doc.selection.bounds;      // throws when nothing is selected
            x1 = Math.round(sb[0].as("px")); y1 = Math.round(sb[1].as("px"));
            x2 = Math.round(sb[2].as("px")); y2 = Math.round(sb[3].as("px"));
            usedSelection = true;
        } catch (noSel) {}

        var selW = x2 - x1, selH = y2 - y1;
        if (selW < 4 || selH < 4) { alert("That selection is too small to layerize."); return; }
        if (selW * selH < MIN_PIXELS) {
            alert("Too small for Layerize.\n\nIt needs at least " + MIN_PIXELS +
                  " total pixels (about 512x512); this area is " + selW + "x" + selH + ".");
            return;
        }
        var aspect = selW / selH;
        if (aspect > 16 || aspect < 1 / 16) {
            alert("That area's aspect ratio (" + aspect.toFixed(2) +
                  ":1) is outside what Layerize accepts (1/16 to 16).");
            return;
        }

        progress("Flattening " + selW + "x" + selH + (usedSelection ? " selection" : " canvas") + "\u2026");
        // Deselect so the duplicate/crop is not itself clipped by the marching ants.
        if (usedSelection) {
            savedSelection = doc.channels.add();
            savedSelection.name = "Layerize_Selection";
            doc.selection.store(savedSelection);
            doc.selection.deselect();
            try { savedSelection.visible = false; } catch (ve) {}
            showComposite(doc);
            log("stashed the selection in a temp alpha channel; view returned to " +
                doc.activeChannels.length + " component channel(s)");
        }

        // A small flatten first, purely so Analyze has something to look at. It is the cheap half of
        // the work — the full-resolution export is left until after the dialog is accepted, so
        // cancelling still costs nothing worth noticing.
        var thumb = null;
        try { thumb = exportRegion(doc, x1, y1, x2, y2, 768).file; } catch (te) { thumb = null; }

        progressDone();
        var promptText = askElements(thumb);
        if (promptText === null) { log("the person cancelled the element dialog"); return; }

        progress("Flattening " + selW + "x" + selH + "\u2026");
        var exported = exportRegion(doc, x1, y1, x2, y2);
        log("sent to fal: " + describePng(exported.file));
        logKeep(exported.file, "sent_to_fal.png");
        if (exported.file.length > MAX_BYTES) {
            throw new Error("the flattened area is " + Math.round(exported.file.length / 1048576) +
                            " MB, over fal's 30 MB limit \u2014 select a smaller area");
        }

        // Recorded before the upload so the final message can say what was actually sent. "It added
        // white over everything" is impossible to act on; "what we sent was fully opaque" points
        // straight at a visible layer in the document, and its opposite clears the export entirely.
        var sentAlpha = pngInfo(exported.file);
        sentAlpha = (sentAlpha === null) ? null : sentAlpha.hasAlpha;

        progress("Uploading " + Math.round(exported.file.length / 1048576 * 10) / 10 + " MB\u2026");
        var imageRef = uploadToFal(exported.file, key);
        if (imageRef === null) {
            progress("Upload failed \u2014 inlining instead\u2026");
            imageRef = base64DataURI(exported.file);
            if (imageRef === null) { throw new Error("could not upload or encode the image"); }
        }

        progress("Layerizing \u2014 this takes 2-3 minutes and Photoshop will be unresponsive\u2026");
        var got = requestLayerize(imageRef, key, promptText, selW, selH);
        var split = splitResponse(got.layers);
        var baseEntry = split.base, elements = split.elements;
        if (!elements.length) { throw new Error("fal separated nothing out of that area"); }

        var canvasW = 0, canvasH = 0;
        if (baseEntry !== null && baseEntry.image && baseEntry.image.url) {
            progress("Reading the returned canvas size\u2026");
            // Only the first 64 bytes are wanted: a PNG's width and height live in the IHDR at bytes
            // 16-23. The base for one real run was 4.7 MB, and it was being downloaded in full and
            // then OPENED as a Photoshop document purely to read two numbers.
            var headFile = tempFile("layerize_base_head", "png");
            var head = null;
            curl('-s -S -r 0-63 -o "' + headFile.fsName + '" "' + baseEntry.image.url + '"');
            head = pngInfo(headFile);
            if (head === null) {
                // The CDN ignored the range request, or handed back something else. Fall back to the
                // whole file rather than give up - still no document open.
                var baseFile = tempFile("layerize_base", "png");
                if (downloadTo(baseEntry.image.url, baseFile)) { head = pngInfo(baseFile); }
            }
            if (head !== null) {
                canvasW = head.w; canvasH = head.h;
                log("base canvas " + canvasW + "x" + canvasH + " read from the PNG header");
            }
        }
        if (canvasW <= 0 || canvasH <= 0) {
            // No base to measure: recover the canvas from the per-mille boxes, which describe the
            // same rectangles as `absolute` in thousandths of the base's size.
            var maxR = 0, maxB = 0, nW = 0, nH = 0, estW = 0, estH = 0;
            for (var k = 0; k < elements.length; k++) {
                var bb = elements[k].bounding_box;
                var a = bb.absolute, n = bb.normalized;
                if (a[2] > maxR) { maxR = a[2]; }
                if (a[3] > maxB) { maxB = a[3]; }
                if (n && n.length === 4) {
                    if (n[2] > nW) { nW = n[2]; estW = a[2] * 1000 / n[2]; }
                    if (n[3] > nH) { nH = n[3]; estH = a[3] * 1000 / n[3]; }
                }
            }
            canvasW = Math.max(maxR, Math.round(estW));
            canvasH = Math.max(maxB, Math.round(estH));
        }
        if (canvasW <= 0 || canvasH <= 0) { throw new Error("could not work out the returned canvas size"); }

        // Boxes are in the returned base's pixel space; the region on the canvas may be a different
        // size, so everything is scaled by region / base.
        var scaleX = selW / canvasW, scaleY = selH / canvasH;

        // --- download, place, then measure; repair only if it is unambiguously broken --------
        //
        // Placing FIRST and measuring from what landed is what makes this affordable. Measuring
        // beforehand meant opening every layer PNG a second time - eight extra document opens of
        // files up to 6 MB - to rebuild a composite Photoshop was about to build anyway. A repair
        // goes into its own group, so a repair that turns out worse is deleted instead of having
        // destroyed a good result.
        progress("Downloading " + elements.length + " layers\u2026");
        var first = downloadSet(elements);
        if (!first.set.length) {
            throw new Error("none of the returned layers could be downloaded:\n\u2022 " +
                            first.failed.join("\n\u2022 "));
        }

        try { app.activeDocument = doc; } catch (ae) {}
        var placement = placeSet(doc, "Layerized", first, canvasW, canvasH, scaleX, scaleY, x1, y1,
                                 promptText);
        var chosen = first, group = placement.group;
        var placed = placement.placed, failed = placement.failed;
        var fullCanvasElements = placement.fullCanvas;

        var coverageNote = "";
        var current = measureCoverage(exported.file, doc, group, x1, y1, selW, selH);
        if (current !== null) {
            var firstFraction = current.fraction;
            var repairs = 0;
            while (needsRepair(current.fraction, current.gap) && repairs < COVERAGE_MAX_REPAIRS) {
                var rp = repairPromptFor(current.gap, current.w, current.h, promptText);
                if (rp === null) { log("coverage: no usable region to point at - not repairing"); break; }
                repairs++;
                progress("Missing " + Math.round(current.fraction * 100) + "% \u2014 asking again for " +
                         "the gap (repair " + repairs + " of " + COVERAGE_MAX_REPAIRS + ")\u2026");
                log("coverage: repair " + repairs + " targeting " + current.gap.join(","));
                var rr = null;
                try { rr = requestLayerize(imageRef, key, rp, selW, selH); }
                catch (re) { log("coverage: repair " + repairs + " call failed - " + describe(re)); break; }
                got.seconds += rr.seconds;
                got.attempts += rr.attempts;
                var rsplit = splitResponse(rr.layers);
                if (!rsplit.elements.length) { log("coverage: repair " + repairs + " separated nothing"); break; }
                progress("Downloading " + rsplit.elements.length + " repaired layers\u2026");
                var candidate = downloadSet(rsplit.elements);
                if (!candidate.set.length) { log("coverage: repair " + repairs + " downloaded nothing"); break; }

                try { app.activeDocument = doc; } catch (ae2) {}
                var rplace = placeSet(doc, "Layerized (repair " + repairs + ")", candidate,
                                      canvasW, canvasH, scaleX, scaleY, x1, y1, promptText);
                var next = measureCoverage(exported.file, doc, rplace.group, x1, y1, selW, selH);

                // STRICTLY better only. The same prompt measured 1.14% and 7.25% on one image, so a
                // repair that merely ties must not replace what we have.
                var better = (next !== null && next.fraction < current.fraction);
                var returnedNames = [];
                for (var rn = 0; rn < candidate.set.length; rn++) {
                    returnedNames.push(candidate.set[rn].e.name || "");
                }
                // A repair is a fresh decomposition: it can cover more while having separated
                // DIFFERENT things, which would throw the request away and look like an improvement.
                var keptAsked = repairKeptRequested(elementsInInstruction(promptText), returnedNames);
                if (!better || !keptAsked) {
                    log("coverage: repair " + repairs + " rejected (" +
                        (!better ? "no better: " + (next === null ? "not measurable"
                                                                  : Math.round(next.fraction * 10000) / 100 + "%")
                                 : "lost requested elements") + ") - keeping what we had");
                    try { app.activeDocument = doc; rplace.group.remove(); } catch (dre) {}
                    break;
                }
                log("coverage: repair " + repairs + " adopted, " +
                    Math.round(current.fraction * 10000) / 100 + "% -> " +
                    Math.round(next.fraction * 10000) / 100 + "%");
                try { app.activeDocument = doc; group.remove(); } catch (dre2) {}
                group = rplace.group;
                group.name = "Layerized";
                chosen = candidate;
                placed = rplace.placed;
                failed = rplace.failed;
                fullCanvasElements = rplace.fullCanvas;
                current = next;
            }
            var pct = Math.round(current.fraction * 10000) / 100;
            coverageNote = (pct < 0.5)
                ? "Every part of the artwork ended up in a layer"
                : pct + "% of the artwork ended up in no layer, so it is not separately movable " +
                  "\u2014 it is still there in your original underneath";
            if (current.fraction < firstFraction) {
                coverageNote += " (down from " + Math.round(firstFraction * 10000) / 100 + "% after " +
                                repairs + " repair" + (repairs === 1 ? "" : "s") + ")";
            }
        }
        try { app.activeDocument = doc; } catch (ae3) {}

        progressDone();
        var msg = "Added " + placed + " layer" + (placed === 1 ? "" : "s") + " in the \u201cLayerized\u201d group.";
        if (failed.length) { msg += "\n\n" + failed.length + " could not be placed:\n\u2022 " + failed.join("\n\u2022 "); }
        if (placed === 0) { msg = "Nothing could be placed.\n\n\u2022 " + failed.join("\n\u2022 "); }
        // Billed per COMPUTE second at $0.00017; wall time is all a script can see and includes
        // queueing, so this is an upper bound and is shown as one. Same figure the right-click gives.
        msg += "\n\n" + (got.attempts > 1 ? got.attempts + " calls, " : "") +
               Math.round(got.seconds) + "s, up to $" +
               (Math.round(got.seconds * 0.00017 * 1000) / 1000) + ".";
        if (coverageNote.length) { msg += "\n\n" + coverageNote + "."; }
        msg += "\n\nSent " + selW + "x" + selH + ", " +
               (sentAlpha === false
                   ? "fully opaque \u2014 nothing in that area was transparent, so a visible layer was " +
                     "covering it. Hide it and run again if you meant to send a cutout."
                   : "transparency intact.");
        if (LOG_FILE !== null) { msg += "\n\nLog: " + LOG_FILE.fsName; }
        if (fullCanvasElements.length) {
            msg += "\n\nCovering the whole area, and not something you asked for: " +
                   fullCanvasElements.join(", ") + ". Delete it if it hides your artwork.";
        }
        alert(msg);
    } catch (e) {
        progressDone();
        log("");
        log("FAILED: " + describe(e));
        alert("Layerize failed:\n\n" + describe(e) +
              (LOG_FILE === null ? "" : "\n\nLog: " + LOG_FILE.fsName));
    } finally {
        progressDone();
        if (savedSelection !== null) {
            try { doc.selection.load(savedSelection); savedSelection.remove(); } catch (se) {}
            // Removing the channel does not reliably hand the view back either.
            showComposite(doc);
        }
        cleanupTemp();
        app.preferences.interpolation = priorInterp;
        app.preferences.rulerUnits = priorUnits;
        app.displayDialogs = priorDialogs;
    }
}

run();
