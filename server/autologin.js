// Signs in to an app on the phone the way a person would: it reads the screen (uiautomator), taps through
// intro screens and permission prompts, types each saved value into the matching field, and presses the
// app's own button. Values are typed in the order the account lists them; secret values (passwords) only
// ever go into password fields, plain values only into normal text fields.
//
// Speed: taps and typing go through the already-open scrcpy control channel (`io`), waits end as soon as the
// screen stops changing, and the on-screen keyboard is switched off so every field on a screen is filled from
// a single read of the screen (reading the screen is the slow part, about 2 s).
const { shell } = require('./adb');
const { sleep } = require('./util');

const SYSTEM_PACKAGES = /^(android|com\.android\.settings|com\.android\.permissioncontroller|com\.google\.android\.permissioncontroller|com\.android\.systemui)$/;
// Buttons that move past intro, consent and welcome screens. (Not a bare "Start": in a signed-in app that can
// start something real, like a shift or a timer.)
const ADVANCE = /^(allow|ok|okay|got it|continue|i understand.*|.*continue$|i agree|agree|agree and continue|accept|accept all|accept & continue|get started|next|skip|let'?s go|proceed|understood|sign ?in|log ?in|login|i already have an account|already have an account.*)$/i;
// What a sign-in form's fields ask for (their hint, label or id).
const LOGIN_FIELD = /e-?mail|user ?name|user ?id|login|log ?in|sign ?in|phone|mobile|password|passcode|\bm?-?pin\b|organi[sz]ation|company|workspace|employee|member|account|\bcode\b|\b(staff|client|customer|student|login|member) ?id\b|^\s*id\s*$/i;
// Boxes that are never part of a sign-in: typing a saved email or password there could send it to people.
const NOT_LOGIN_FIELD = /search|message|comment|reply|caption|note|feedback|chat|write|post|describe|say something|type (a|your)/i;
// A form that creates an account rather than signing in.
const SIGN_UP = /sign ?up|create (an |your |new )?account|register|registration|join now|get an account/i;
// The app's own sign-in button or link.
const SIGN_IN_TEXT = /^(sign ?in|log ?in|login|sign me in|log me in)\b/i;
// Buttons that submit a form.
const SUBMIT = /^(sign ?in|log ?in|login|continue|next|submit|proceed|verify|done|go|enter|confirm|sign me in|log me in)$/i;
// Tabs/links that switch a sign-in screen from one-time codes to a password.
const PASSWORD_MODE = /^((log ?in|sign ?in) (with|using|via) password|use (a |your )?password( instead)?|password( log ?in| sign ?in)?|with password)$/i;
// Text that means the app rejected what was typed.
const ERROR_TEXT = /invalid|incorrect|wrong|doesn.?t match|don.?t match|not match|not found|no account|not recogni[sz]ed|failed|error|try again|unable|not valid|expired|locked|disabled/i;
// Never press these, whatever else matches.
const NEVER = /google|apple|facebook|microsoft|github|twitter|forgot|reset|otp|register|sign ?up|create|new account|show|hide|terms|privacy|policy|help|cancel|deny|don.?t|not now|no thanks|later|close|delete|remove|logout|log ?out|sign ?out/i;
// Ways from a welcome screen into the sign-in form. Looked for before any other button: a big "Get started" next to
// a small "I already have an account" usually leads to signing up instead.
const SIGN_IN_ENTRY = new RegExp(
  [
    '^(sign ?in|log ?in|login)( (with|using|via) (e-?mail|email address|phone|phone number|mobile|mobile number|password|user ?name|user ?id|account|credentials))?( (here|now|instead))?$',
    '^(continue|proceed) (with|using|via) (e-?mail|email address|phone|phone number|mobile|mobile number|password|user ?name)$',
    '^use (e-?mail|email address|phone|phone number|mobile|mobile number|password|user ?name)( instead)?$',
    '^(i )?(already )?(have an account|got an account)\\b',
    '^already (a member|registered|a user|a customer|signed up)\\b',
    '^(existing|returning) (user|customer|member|account)\\b',
  ].join('|'),
  'i',
);
// The sign-in entry may mention signing up ("Already registered? Log in"): only these stop it.
const NEVER_ENTRY = /google|apple|facebook|microsoft|github|twitter|forgot|reset|otp|terms|privacy|policy|help|cancel|delete|remove|logout|log ?out|sign ?out/i;
// Apps where browsing works without an account: where the sign-in usually lives. Tried once each, as a last resort.
const ACCOUNT_ENTRY = /^(profile|account|my account|me|you|sign ?in|log ?in|login)$/i;
// Text that only a sign-in screen has: its heading or a "forgot password" link (matched on the cleaned label)...
const SIGN_IN_HEAD = /^(welcome back|(sign|log) ?in to|login to)\b|forgot (your )?(password|pin|mpin|passcode)/i;
// ...or an invitation to sign up instead, asked as a question ("Don't have an account? Sign up", "New here?").
const SIGN_IN_PROMPT = /(don.?t|do not) have an account|\bnew (here|user|to [^?]{1,30})\?|not (a member|registered)( yet)?\?/i;
// Browsers an app may open its sign-in page in (Chrome Custom Tabs): part of the sign-in, not the app leaving.
const BROWSERS = /^(com\.android\.chrome|com\.chrome\.(beta|dev|canary)|org\.chromium\.chrome|com\.google\.android\.webview|com\.android\.browser)$/;

function parseNodes(xml) {
  const attr = (n, a) => {
    const m = n.match(new RegExp(`\\s${a}="([^"]*)"`));
    return m ? m[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#10;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>') : '';
  };
  // `uiautomator dump` uses <node> tags; the accessibility helper uses class names as tags. Both carry bounds.
  return (xml.match(/<(?!hierarchy\b)[\w.$]+ [^>]*\bbounds="[^"]*"[^>]*>/g) || []).map((n) => {
    const b = (attr(n, 'bounds').match(/\d+/g) || [0, 0, 0, 0]).map(Number);
    const cls = attr(n, 'class');
    const label = (attr(n, 'text') || attr(n, 'content-desc')).replace(/\s+/g, ' ').trim();
    return {
      cls,
      pkg: attr(n, 'package'),
      id: attr(n, 'resource-id'),
      text: attr(n, 'text'),
      label,
      clean: label.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''),
      hint: attr(n, 'hint'),
      clickable: attr(n, 'clickable') === 'true',
      scrollable: attr(n, 'scrollable') === 'true',
      enabled: attr(n, 'enabled') !== 'false',
      password: attr(n, 'password') === 'true',
      editable: /EditText|AutoCompleteTextView/.test(cls),
      x: Math.round((b[0] + b[2]) / 2),
      y: Math.round((b[1] + b[3]) / 2),
      area: Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]),
      bottom: b[3],
      bounds: attr(n, 'bounds'),
    };
  });
}

function parseHierarchy(xml) {
  const at = xml.indexOf('<hierarchy');
  if (at < 0) return null;
  const rotation = Number((xml.slice(at, at + 200).match(/rotation="(\d)"/) || [])[1] || 0);
  const all = parseNodes(xml.slice(at));
  // Number the text fields in document order (1-based), so the helper can find "the 2nd text field" even if the
  // keyboard has moved it. Counted before filtering, to match the helper's own XPath over the full tree.
  let ei = 0;
  for (const n of all) if (n.editable) n.ei = ++ei;
  const nodes = all.filter((n) => n.area > 0);
  return { nodes, rotation, pkg: nodes.length ? nodes[0].pkg : '' };
}

// Reads the screen: through the accessibility helper when it is running (~0.15 s), else `uiautomator dump` (~2 s).
async function readScreen(serial, a11y) {
  if (a11y && a11y.ready) {
    for (let i = 0; i < 3; i++) {
      const xml = await a11y.source().catch(() => null);
      const ui = xml && parseHierarchy(String(xml));
      if (ui && ui.nodes.length) return ui;
      await sleep(150);
    }
  }
  for (let i = 0; i < 5; i++) {
    const out = await shell(serial, 'uiautomator dump /sdcard/handset-ui.xml >/dev/null 2>&1; cat /sdcard/handset-ui.xml 2>/dev/null; rm -f /sdcard/handset-ui.xml', { timeout: 25000 }).catch(() => '');
    const ui = parseHierarchy(out);
    if (ui) return ui;
    await sleep(500); // usually "could not get idle state" while something animates
  }
  return null;
}

const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

async function typeText(serial, text) {
  // `input text` turns "%s" into a space; type in chunks so long values do not hit argument limits.
  const escaped = String(text).replace(/ /g, '%s');
  for (let i = 0; i < escaped.length; i += 80) await shell(serial, `input text ${shellQuote(escaped.slice(i, i + 80))}`, { timeout: 20000 });
}

// Slow but always-available input through `adb shell input` (used when no video stream is open).
function adbIo(serial) {
  return {
    tap: (n) => shell(serial, `input tap ${n.x} ${n.y}`, { timeout: 10000 }),
    text: (v) => typeText(serial, v),
    clear: () => shell(serial, 'input keycombination 113 29; input keyevent 67', { timeout: 10000 }).catch(() => {}),
    key: (code) => shell(serial, `input keyevent ${code}`, { timeout: 10000 }),
    del: (n) => shell(serial, `input keyevent ${Array(Math.max(1, n)).fill(67).join(' ')}`, { timeout: 20000 }),
    settle: (min = 300, max = 1500) => sleep(Math.min(max, Math.max(min, 900))),
    hideKeyboard: async () => {
      if (await keyboardShown(serial)) {
        await shell(serial, 'input keyevent 4', { timeout: 10000 });
        await sleep(500);
      }
    },
  };
}

async function keyboardShown(serial) {
  const out = await shell(serial, 'dumpsys input_method | grep mInputShown', { timeout: 10000 }).catch(() => '');
  return /mInputShown=true/.test(out);
}

const permCache = new Map();
// Grants every runtime permission the app requests and exempts it from battery optimisation (one shell call
// after the first time), so no permission pop-ups slow the sign-in down.
async function grantEverything(serial, pkg) {
  let perms = permCache.get(pkg);
  if (!perms) {
    const dump = await shell(serial, `dumpsys package ${shellQuote(pkg)}`, { timeout: 20000 }).catch(() => '');
    perms = new Set();
    let inRequested = false;
    for (const line of dump.split(/\r?\n/)) {
      if (/^\s*requested permissions:/.test(line)) {
        inRequested = true;
        continue;
      }
      if (inRequested) {
        const m = line.match(/^\s+([\w.]+\.permission\.[\w.]+)/);
        if (m) perms.add(m[1]);
        else if (/^\s*\S.*:\s*$/.test(line) || !line.trim()) inRequested = false;
      }
    }
    perms = [...perms].filter((p) => /^[\w.]+$/.test(p));
    permCache.set(pkg, perms);
  }
  return [...perms.map((p) => `pm grant ${pkg} ${p} 2>/dev/null`), `dumpsys deviceidle whitelist +${pkg} >/dev/null 2>&1`].join('; ');
}

function systemAllowButton(ui) {
  const find = (suffix) => ui.nodes.find((n) => n.id.endsWith(suffix) && n.enabled);
  // A generic system dialog's OK only when the dialog is about a permission: never "Clear storage?" and the like.
  const aboutPermission = ui.nodes.some((n) => /alertTitle|message/.test(n.id) && /permission|allow .* to|access to/i.test(n.label));
  return (
    find(':id/permission_allow_foreground_only_button') ||
    find(':id/permission_allow_button') ||
    find(':id/permission_allow_one_time_button') ||
    (SYSTEM_PACKAGES.test(ui.pkg) && aboutPermission ? find('android:id/button1') : null)
  );
}

// Does this screen look like a form to sign in (and not, say, a chat, a search, or a form to create an account)?
// Only such a screen is ever typed into. `fields` are the editable fields the sign-in may fill.
// strict: after opening a "Profile" or "Account" area, where a form may also edit a signed-in profile: then only a
// screen that clearly signs in counts (a password box, or sign-in wording), never just an "Email" box.
function looksLikeSignIn(ui, fields, strict = false) {
  const passwords = fields.filter((n) => n.password).length;
  if (passwords >= 2) return false; // password + confirm password: creating an account
  // Signs of a sign-in screen: its button or heading ("Log in", "Welcome back", "Sign in to…"), a "Forgot
  // password?" link, or an invitation to sign up instead ("Don't have an account? Sign up").
  const signInMark = ui.nodes.some((n) => !n.editable && (SIGN_IN_TEXT.test(n.clean) || SIGN_IN_HEAD.test(n.clean) || SIGN_IN_PROMPT.test(n.label)));
  // Signs of a form that creates an account. Not the invitation line under a sign-in form, and not "Already…".
  const signUp = ui.nodes.some((n) => !n.editable && SIGN_UP.test(n.label) && !/already/i.test(n.label) && !SIGN_IN_PROMPT.test(n.label));
  if (signUp && !signInMark) return false;
  if (passwords === 1) return true;
  if (strict) return signInMark;
  // No password field yet: a first step (email, username, phone, organisation code…), known by what it asks for,
  // in the field itself or in a short caption above it (common in Flutter apps).
  const caption = ui.nodes.some(
    (n) => !n.editable && n.label.length < 40 &&
      /^(enter (your |the )?)?(e-?mail( address| id)?|user ?name|user ?id|login id|password|m-?pin|pin|passcode|(phone|mobile)( number| no)?|organi[sz]ation( code)?|employee (id|code)|staff id)\b/i.test(n.clean),
  );
  return signInMark || caption || fields.some((n) => LOGIN_FIELD.test(`${n.hint} ${n.label} ${fieldName(n)}`));
}

// A field's own name from its resource id ("com.app:id/et_email" -> "et_email"), without the package part.
const fieldName = (n) => n.id.replace(/^.*:id\//, '');

const pressable = (n) => n.enabled && (n.clickable || /Button/.test(n.cls)) && n.clean && !NEVER.test(n.clean);

// Text fields the sign-in may use, top to bottom: never search, chat or comment boxes. (A filled field's label is
// its text, so only an empty field's description is looked at.)
const signInFields = (ui) =>
  ui.nodes.filter((n) => n.editable && n.enabled && !NOT_LOGIN_FIELD.test(`${n.hint} ${n.id} ${n.text ? '' : n.label}`)).sort((a, b) => a.y - b.y);

// After pressing the sign-in button, how long to wait for the app's answer while its form stays on screen.
const ANSWER_WAIT_MS = 25000;

function findButton(ui, re, below = -1) {
  const matches = ui.nodes.filter((n) => pressable(n) && !n.editable && re.test(n.clean) && n.y > below);
  // The main call-to-action is normally the biggest matching button.
  matches.sort((a, b) => b.area - a.area);
  return matches[0] || null;
}

// A button by its words even when the words sit in a text inside a tappable box (the box has no text of its own,
// common in custom buttons and bottom bars). Pressing the text taps its middle, which the box receives.
function findByText(ui, re, never = NEVER, skip = () => false) {
  const ok = (n) => n.enabled && n.clean && !n.editable && re.test(n.clean) && !never.test(n.clean) && !skip(n);
  const own = ui.nodes.filter((n) => ok(n) && (n.clickable || /Button/.test(n.cls)));
  const inBox = ui.nodes.filter((n) => ok(n) && !n.clickable && n.label.length < 60);
  const list = own.length ? own : inBox;
  list.sort((a, b) => b.area - a.area);
  return list[0] || null;
}
// The way into the sign-in form on this screen, if there is one.
const findSignInEntry = (ui) => findByText(ui, SIGN_IN_ENTRY, NEVER_ENTRY);

/**
 * Logged out, logged in, or can't tell? Used after restoring a saved sign-in.
 * loginTexts: labels seen on this app's sign-in screens before.
 */
async function looksSignedOut(serial, pkg, loginTexts = [], a11y = null) {
  const known = new Set(loginTexts);
  for (let i = 0; i < 3; i++) {
    const ui = await readScreen(serial, a11y);
    if (!ui) return null;
    if (ui.pkg && ui.pkg !== pkg && !SYSTEM_PACKAGES.test(ui.pkg)) return true; // app closed or crashed
    const inputs = ui.nodes.filter((n) => n.editable);
    if (inputs.some((n) => n.password)) return true;
    if (inputs.length && ui.nodes.filter((n) => n.label && known.has(n.label)).length >= 3) return true;
    const content = ui.nodes.filter((n) => n.label).length;
    if (content >= 3 || inputs.length) return false;
    await sleep(1200); // probably still a splash screen
  }
  return false;
}

/**
 * @param {object} o
 * @param {string} o.serial   device serial
 * @param {string} o.pkg      app package
 * @param {() => Promise<void>} o.prepare  signs the app out and opens it
 * @param {() => Promise<void>} o.launch   reopens the app if it was left
 * @param {{label:string,value:string,secret:boolean}[]} o.fields  values in the order the app asks for them
 * @param {object} [o.io]     fast input (tap/text/clear/key/settle); falls back to adb
 * @param {(step:string) => void} o.onStep  progress messages
 * @param {(labels:string[]) => void} [o.onLoginScreen]  called with the labels of each sign-in screen before typing
 * @param {() => boolean} o.cancelled
 * @returns {Promise<{ok:boolean, message:string}>}
 */
async function signIn({ serial, pkg, prepare, launch, fields, io, onStep, onLoginScreen, cancelled }) {
  io = io || adbIo(serial);
  const read = () => readScreen(serial, io.a11y);
  // Measured on a busy PC: the app can take over a second to move focus to a field and to take in typed keys.
  // Keys sent before focus moves land in the previous field (the start of a password ended up in the email), so
  // with the helper we wait until the field really has focus, and until it holds what was typed.
  // Returns the field's state ({ focused, text }) when the helper can read it, else null.
  const focusField = async (field, from) => {
    if (!(io.focus && (await io.focus(field).then(() => true, () => false)))) {
      await io.hideKeyboard();
      await io.tap(field, from);
      await sleep(250);
      return io.fieldState ? io.fieldState(field).catch(() => null) : null; // did the tap select it?
    }
    if (!io.fieldState) return void (await sleep(250));
    let state = null;
    for (let round = 0; round < 2; round++) {
      const t0 = Date.now();
      while (Date.now() - t0 < 1500) {
        state = await io.fieldState(field).catch(() => null);
        if (!state || state.focused) return state;
        await sleep(60);
      }
      await io.focus(field).catch(() => {}); // the first click did not take: click again
    }
    return state;
  };
  const settleField = async (field, value, password) => {
    if (!io.fieldState) return;
    const t0 = Date.now();
    let last = null;
    let same = 0;
    while (Date.now() - t0 < 4000) {
      const s = await io.fieldState(field).catch(() => null);
      if (!s || (password ? s.text.length === value.length : s.text === value)) return;
      same = s.text === last ? same + 1 : 0;
      if (same >= 3) return; // stopped changing: the read-back below decides whether to retype
      last = s.text;
      await sleep(120);
    }
  };
  // Remove what a field holds: go to its end and delete exactly that many characters. (Select-all + Delete does
  // not clear fields in some apps, and a blind clear could hit the previous field.)
  const erase = async (count) => {
    if (count <= 0) return;
    await io.key(123); // end of the field
    await io.del(count);
  };
  // Fill a field: instantly through the accessibility helper (like a password manager), else type into it.
  // Returns false when the field could not be selected: then nothing is typed, because the keys would land in
  // whatever box has focus (a password typed into the email box, in plain sight).
  const fill = async (field, value, from, password) => {
    check(); // stopped: don't type another field
    if (io.setText && (await io.setText(field, value).then(() => true, () => false))) return true;
    // Focus it through the helper when possible (found by its order, so a sliding keyboard can't make us miss),
    // otherwise close the keyboard and tap where the screen read says it is.
    const state = await focusField(field, from);
    if (io.fieldState && !(state && state.focused)) return false;
    if (state && state.focused) await erase(state.text.length);
    else await io.clear(); // no way to read the field: clear it the old way
    check();
    await io.text(value);
    await settleField(field, value, password);
    return true;
  };
  // Press a button: click the element itself through the helper (no coordinates), else tap where it was.
  const press = async (node, from) => {
    if (io.click && (await io.click(node).then(() => true, () => false))) return;
    await io.hideKeyboard();
    await io.tap(node, from);
  };
  const plain = fields.filter((f) => !f.secret && f.value !== '');
  const secret = fields.filter((f) => f.secret && f.value !== '');
  const loginLabels = new Set();
  const st = { pi: 0, si: 0, typedPlain: [], screen: { typed: [], submitted: false, switched: false }, advanced: 0, idle: 0, relaunched: 0, done: false, clearReads: 0, notSignIn: 0, focusFails: 0, entries: 0, scrolls: 0, tried: new Set(), browserReads: 0, inBrowser: false };
  // Into the sign-in form: a sign-in button or link on this screen ("Log in", "I already have an account"…).
  const enterSignIn = async (ui) => {
    if (st.entries >= 4) return false;
    const entry = findSignInEntry(ui);
    if (!entry) return false;
    st.entries++;
    st.idleSince = 0;
    onStep(`Tapping “${entry.clean}”`);
    await press(entry, ui);
    await io.settle(300, 2000);
    return true;
  };
  // Nothing to tap and nothing to fill: the sign-in boxes may be further down. Scroll the biggest scrolling area.
  const scrollDown = async (ui) => {
    if (st.scrolls >= 2) return false;
    const area = ui.nodes.filter((n) => n.scrollable && n.area > 0).sort((a, b) => b.area - a.area)[0];
    if (!area) return false;
    const [x1, y1, x2, y2] = (area.bounds.match(/\d+/g) || []).map(Number);
    if (!(y2 - y1 > 200)) return false;
    st.scrolls++;
    const x = Math.round((x1 + x2) / 2);
    onStep('Looking further down for the sign-in');
    const [from, to] = [Math.round(y1 + (y2 - y1) * 0.78), Math.round(y1 + (y2 - y1) * 0.3)];
    if (io.swipe) await io.swipe(x, from, x, to);
    else await shell(serial, `input swipe ${x} ${from} ${x} ${to} 350`, { timeout: 10000 }).catch(() => {});
    await io.settle(300, 1500);
    return true;
  };
  // An app that works without an account: its sign-in is usually behind "Profile", "Account" or "Login". Each once.
  const openAccountArea = async (ui) => {
    if (st.tried.size >= 3) return false;
    const spot = findByText(ui, ACCOUNT_ENTRY, NEVER_ENTRY, (n) => st.tried.has(n.clean.toLowerCase()));
    if (!spot) return false;
    st.tried.add(spot.clean.toLowerCase());
    st.idleSince = 0;
    onStep(`Tapping “${spot.clean}”`);
    await press(spot, ui);
    await io.settle(300, 2000);
    return true;
  };
  const allUsed = () => st.pi >= plain.length && st.si >= secret.length;
  const check = () => {
    if (cancelled()) throw Object.assign(new Error('Sign-in was cancelled.'), { cancelled: true });
  };
  // The app's answer: error text that was not on its sign-in form before we pressed the button (so a help line
  // such as "Unable to sign in?" is not taken for one).
  const newError = (ui) =>
    ui.nodes.find((n) => !n.editable && n.label.length > 8 && n.label.length < 200 && ERROR_TEXT.test(n.label) && !loginLabels.has(n.label) && !(st.screen.before && st.screen.before.has(n.label)));

  check(); // stopped before it began (e.g. before the retry by typing): leave the app alone
  onStep('Signing out and opening the app');
  await prepare();
  check();
  // With the fast screen reader, look again almost immediately; the sign-in screen is filled as soon as it shows.
  await (io.a11y ? io.settle(120, 800) : io.settle(400, 2500));

  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    check();
    if (!io.a11y) await io.hideKeyboard(); // read the screen without the keyboard, so tap positions stay valid
    const ui = await read();
    check();
    if (!ui) {
      await sleep(500);
      continue;
    }

    // Permission prompts and system dialogs: allow, like a tester would.
    const allow = systemAllowButton(ui);
    if (allow) {
      onStep(`Allowing: ${(ui.nodes.find((n) => /permission_message|alertTitle/.test(n.id)) || {}).text || 'permission'}`);
      await press(allow, ui);
      await io.settle(250, 1500);
      continue;
    }
    // The app opened its sign-in page in the browser (Chrome Custom Tabs): sign in there like in the app.
    if (ui.pkg && ui.pkg !== pkg && BROWSERS.test(ui.pkg) && st.browserReads++ < 60) {
      if (!st.inBrowser) onStep('Signing in on the app\x27s web page');
      st.inBrowser = true;
    } else if (ui.pkg && ui.pkg !== pkg) {
      if (SYSTEM_PACKAGES.test(ui.pkg)) {
        await io.key(4);
        await io.settle(250, 1500);
        continue;
      }
      if (st.relaunched++ >= 2) return { ok: false, message: `The app left to ${ui.pkg}. Finish signing in on the phone.` };
      await launch();
      await io.settle(400, 2500);
      continue;
    }

    const inputs = signInFields(ui);
    if (inputs.length) {
      st.clearReads = 0;
      st.idleSince = 0;
      // Still the screen we just submitted? Then the values we typed are still in its fields, unless it now also
      // asks for something we still have a value for (a two-step sign-in that keeps the email on screen).
      if (st.screen.submitted) {
        const typedPlain = st.screen.typed.filter((t) => !t.secret).map((t) => t.value);
        const typedSecret = st.screen.typed.some((t) => t.secret);
        const asksMore = inputs.some((n) => n.text === '' && (n.password ? st.si < secret.length : st.pi < plain.length));
        const same = !asksMore && inputs.some((n) => (n.password ? typedSecret && n.text !== '' : n.text !== '' && typedPlain.includes(n.text)));
        if (same) {
          // Wait for the app's answer (a slow server can take a while); give up only on an error it shows, or
          // when it has said nothing for a long time.
          const said = newError(ui);
          if (said || Date.now() - st.screen.submittedAt > ANSWER_WAIT_MS) {
            const base = st.done ? 'Still on the sign-in screen.' : 'The app did not move past this screen.';
            return { ok: false, message: said ? `${base} The app says: “${said.label}”` : `${base} The app gave no answer. Check the saved details, or finish on the phone.` };
          }
          onStep('Waiting for the app');
          await io.settle(300, 1500);
          continue;
        }
        st.screen = { typed: [], submitted: false, switched: false };
      }
      // After the last step: a screen that holds something typed earlier, or that looks like a sign-in screen we
      // already filled in (the app may clear its fields after rejecting them), means the sign-in did not work.
      if (st.done && !st.screen.typed.length) {
        const backWithValues = inputs.some((n) => n.text !== '' && st.typedPlain.includes(n.text));
        const overlap = ui.nodes.filter((n) => n.label && loginLabels.has(n.label)).length;
        if (backWithValues || overlap >= 3 || (inputs.some((n) => n.password) && overlap >= 1)) {
          const said = newError(ui);
          return { ok: false, message: `Still on the sign-in screen.${said ? ` The app says: “${said.label}”` : ' Check the saved details for this account.'}` };
        }
        // A different screen with a text field: signed in (e.g. a dashboard with a search box), unless it asks for a code.
        const wantsCode = ui.nodes.some((n) => /\b(otp|one.?time|verification code|enter (the )?code|2fa|two.?factor)\b/i.test(n.label || n.hint));
        return { ok: true, message: wantsCode ? 'Signed in, but the app now asks for a one-time code. Finish that on the phone.' : '' };
      }

      // Only ever type into a sign-in form. Anything else (the app is still signed in, a form to create an account,
      // a chat or search screen) gets no typing and no button presses: a saved email typed into a chat box and
      // sent with Enter would go to real people.
      if (!st.screen.typed.length && !looksLikeSignIn(ui, inputs, st.tried.size > 0)) {
        // Not a sign-in form (a search box on a home screen, a form to create an account), but maybe it has the
        // way in: "Log in" or "Already have an account? Log in". (Not "Profile" here: in an app that is still
        // signed in that can lead to a form to edit the profile.)
        if (await enterSignIn(ui)) continue;
        if (++st.notSignIn >= 4) {
          return { ok: false, notSignIn: true, message: 'This screen does not look like a sign-in form, so nothing was typed. If the app is still signed in, sign out in the app first, or sign in on the phone.' };
        }
        onStep('Waiting for the sign-in screen');
        await io.settle(400, 1500);
        continue;
      }
      st.notSignIn = 0;

      // A password is saved but this screen has no password field: switch to the app's password sign-in if offered
      // (e.g. "Login with Password" next to "Login with OTP").
      if (st.si < secret.length && !inputs.some((n) => n.password) && !st.screen.switched && !st.screen.typed.length) {
        const usePassword = ui.nodes.find((n) => n.enabled && n.clickable && PASSWORD_MODE.test(n.clean) && !/forgot|reset/i.test(n.clean));
        if (usePassword) {
          st.screen.switched = true;
          onStep(`Tapping “${usePassword.clean}”`);
          await press(usePassword, ui);
          await io.settle(300, 1500);
          continue;
        }
      }

      // Fill every empty field we have a value for, all from this one read (the keyboard is off, so nothing moves).
      if (!st.screen.typed.length) {
        const labels = ui.nodes.map((n) => n.label).filter(Boolean);
        labels.forEach((l) => loginLabels.add(l));
        // Waited for: it may snapshot the signed-out app, which must finish before anything is filled in.
        if (onLoginScreen) await onLoginScreen(labels);
      }
      let typedNow = 0;
      let missed = false;
      const filled = [];
      for (const [index, target] of inputs.entries()) {
        if (target.text !== '') continue;
        const value = target.password ? secret[st.si] : plain[st.pi];
        if (!value) continue;
        check();
        onStep(`Entering ${value.label.toLowerCase()}`);
        if (!(await fill(target, value.value, ui, target.password))) {
          missed = true; // could not select it: read the screen again and retry, never type blind
          break;
        }
        if (target.password) st.si++;
        else {
          st.pi++;
          st.typedPlain.push(value.value);
        }
        st.screen.typed.push({ value: value.value, secret: target.password });
        filled.push({ index, value: value.value, password: target.password, label: value.label });
        typedNow++;
      }

      if (missed) {
        if (++st.focusFails >= 3) return { ok: false, unsent: true, message: 'Could not select the boxes of the sign-in form, so nothing was typed or sent. Sign in on the phone.' };
        await io.settle(300, 1500);
        continue;
      }

      // Read the fields back before pressing anything; retype any that lost keystrokes (passwords: compare the
      // length). Nothing is sent unless every value is confirmed: a wrong value sent is a failed sign-in on the
      // app's real server, and apps lock accounts after a few.
      let current = ui;
      let verified = !filled.length;
      let changed = false;
      for (let attempt = 0; filled.length && attempt < 3; attempt++) {
        if (!io.a11y) await io.hideKeyboard();
        const back = await read();
        if (!back) break;
        const now = signInFields(back);
        if (now.length !== inputs.length) {
          changed = true; // the screen changed under us: look at it afresh
          break;
        }
        current = back;
        // Match fields by their order in the screen tree (stable even if the keyboard moved them).
        const fieldOf = (f) => now.find((n) => n.ei && n.ei === inputs[f.index].ei) || now[f.index];
        const wrong = filled.filter((f) => {
          const n = fieldOf(f);
          return f.password ? n.text.length !== f.value.length : n.text !== f.value;
        });
        if (!wrong.length) {
          verified = true;
          break;
        }
        if (attempt === 2) break; // still wrong after two retypes
        for (const f of wrong) {
          check();
          const field = fieldOf(f);
          onStep(`Retyping ${f.label.toLowerCase()}`);
          if (io.setText && (await io.setText(field, f.value).then(() => true, () => false))) continue;
          const state = await focusField(field, back);
          if (io.fieldState ? !(state && state.focused) : false) continue; // not selected: never type blind
          await erase((state ? state.text.length : field.text.length) + (state ? 0 : 4));
          await io.text(f.value);
          await settleField(field, f.value, f.password);
        }
      }
      if (changed) {
        st.screen = { typed: [], submitted: false, switched: false };
        await io.settle(300, 1500);
        continue;
      }
      if (!verified) return { ok: false, unsent: true, message: 'The saved details could not be entered correctly, so nothing was sent. Sign in on the phone.' };
      if (!st.screen.typed.length) {
        const target = inputs.find((n) => n.text === '');
        const what = !target ? 'details that are already filled in' : target.password ? 'a password' : `“${target.hint || 'a value'}”`;
        return { ok: false, message: `The app asks for ${what}, but this account has no more saved values for that kind of field.` };
      }

      // Press the app's button (positions from a keyboard-free read). Enter only right after a password, when the
      // form has no recognisable button: anywhere else Enter can send a message or submit something else.
      const last = inputs[inputs.length - 1];
      const button = findButton(current, SUBMIT, last.y) || findButton(current, SUBMIT);
      const lastTyped = st.screen.typed[st.screen.typed.length - 1];
      if (!button && !(lastTyped && lastTyped.secret)) {
        return { ok: false, message: 'Filled in the details, but could not find the button to continue. Press it on the phone.' };
      }
      onStep(allUsed() ? 'Signing in' : 'Continuing');
      if (typedNow && !io.setText) await sleep(120); // let the app register the last keystrokes
      check(); // Stop pressed: the details stay typed in, but nothing is sent
      st.screen.before = new Set(current.nodes.map((n) => n.label).filter(Boolean));
      st.screen.submittedAt = Date.now();
      if (button) await press(button, current);
      else {
        await press(last, current);
        await io.key(66);
      }
      st.screen.submitted = true;
      if (allUsed()) st.done = true;
      await io.settle(700, 4000);
      continue;
    }

    // No text fields on screen.
    if (st.done) {
      // Make sure the form is really gone, not just behind a loading screen.
      if (++st.clearReads >= 2 || ui.nodes.filter((n) => n.label).length >= 4) return { ok: true, message: '' };
      await io.settle(400, 1500);
      continue;
    }
    // The way into the sign-in comes first: on a welcome screen with a big "Get started" and a small "I already
    // have an account", the small one is the sign-in.
    if (await enterSignIn(ui)) continue;
    const next = st.advanced < 12 ? findButton(ui, ADVANCE) || findByText(ui, ADVANCE) : null;
    if (next) {
      st.idleSince = 0; // acting on a screen: restart the "waiting for the app" clock
      onStep(`Tapping “${next.clean}”`);
      st.advanced++;
      await press(next, ui);
      await io.settle(300, 2000);
      continue;
    }
    if (!st.idleSince) st.idleSince = Date.now();
    // Still nothing after a few seconds (not just a splash screen): look further down, then where apps that work
    // without an account keep their sign-in.
    if (Date.now() - st.idleSince > 3000 && ((await scrollDown(ui)) || (await openAccountArea(ui)))) continue;
    if (Date.now() - st.idleSince > 30000) return { ok: false, message: 'Could not find a sign-in screen in this app. Sign in on the phone instead.' };
    onStep('Waiting for the app');
    await (io.a11y ? io.settle(120, 400) : io.settle(500, 1500));
  }
  return { ok: false, message: 'Signing in took too long. Finish it on the phone.' };
}

module.exports = { signIn, typeText, readScreen, looksSignedOut, grantEverything, shellQuote, keyboardShown, parseHierarchy };
