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
const ADVANCE = /^(allow|ok|okay|got it|continue|i understand.*|.*continue$|i agree|agree|agree and continue|accept|accept all|accept & continue|get started|next|skip|let['’]?s go|proceed|understood|sign ?in|log ?in|login|i already have an account|already have an account.*)$/i;
// What a sign-in form's fields ask for (their hint, label or id).
const LOGIN_FIELD = /e-?mail|user ?name|user ?id|login|log ?in|sign ?in|phone|mobile|password|passcode|\bm?-?pin\b|organi[sz]ation|company|workspace|employee|member|account|\bcode\b|\b(staff|client|customer|student|login|member|tenant) ?id\b|^\s*id\s*$/i;
// Boxes that are never part of a sign-in: typing a saved email or password there could send it to people.
const NOT_LOGIN_FIELD = /\b(search|message|comment|reply|caption|note|feedback|chat|write|post|describe|say something)\b|type (a|your) (message|comment|reply|note|post|caption|feedback|chat|search|question)/i;
// A form that creates an account rather than signing in.
const SIGN_UP = /\bsign[- ]?up\b|\bcreate (an |your |new )?account\b|\bregister\b|\bregistration\b|\bjoin now\b|\bget an account\b/i;
// The app's own sign-in button or link.
const SIGN_IN_TEXT = /^(sign[- ]?in|log[- ]?in|login|sign me in|log me in)\b/i;
// Buttons that submit a form.
const SUBMIT = /^(sign[- ]?in|log[- ]?in|login|continue|next|submit|proceed|verify|done|go|enter|confirm|sign me in|log me in)$/i;
// Only these count as the "next step" of a sign-in reached through Profile/Account ("Done"/"Save" do not: they
// finish editing a profile).
const STEP_BUTTON = /^(sign[- ]?in|log[- ]?in|login|continue|next|proceed|sign me in|log me in)$/i;
// Boxes that ask who the person is (not "code" or "account", which can be anything).
const LOGIN_SPECIFIC_FIELD = /e-?mail|user ?name|user ?id|login|log ?in|sign ?in|phone|mobile/i;
// Tabs/links that switch a sign-in screen from one-time codes to a password.
const PASSWORD_MODE = /^((log[- ]?in|sign[- ]?in) (with|using|via) (?:(?:e-?mail|phone|mobile) (?:and|&) )?password|use (?:a |your )?(?:e-?mail (?:and|&) )?password( instead)?|switch to password|password( log[- ]?in| sign[- ]?in)?|with password)$/i;
// Text that means the app rejected what was typed.
const ERROR_TEXT = /invalid|incorrect|wrong|doesn.?t match|don.?t match|not match|not found|no account|not recogni[sz]ed|failed|error|try again|unable|not valid|expired|locked|disabled|at least \d+ char/i;
// Never press these, whatever else matches.
// (Short words carry word edges so "Showroom login" or "Hotpot" are not blocked by "show" / "otp".)
const NEVER = /google|\bapple\b|facebook|microsoft|github|twitter|forgot|reset|\botps?\b|register|registration|sign[- ]?up|create|new account|\bshow\b|\bhide\b|terms|privacy|policy|\bhelp\b|cancel|deny|don.?t|not now|no thanks|\blater\b|\bclose\b|delete|remove|logout|log[- ]?out|sign[- ]?out/i;
// Buttons that send the form and ask the app to send a one-time code ("Get OTP", "Send code", "Login with OTP").
// Used only to send a form we filled in; never "Resend OTP" or "Didn't get the OTP?".
const SEND_CODE = /^(?:get|send|request|generate|receive)\s+(?:an?\s+|the\s+|my\s+)?(?:otp|code|sms|sms code|verification code|one[- ]?time (?:password|code|pin)|login code)$|^(?:continue|proceed|log ?in|login|sign ?in|verify)\s+(?:with|via|using)\s+(?:otp|sms|code)$|^send sms$/i;
const SEND_CODE_NEVER = /resend|didn.?t|not received|forgot|reset/i;
// Text of a screen asking for a one-time code (the step after "Get OTP").
const CODE_SCREEN = /\b(?:otp|one[- ]?time (?:password|code|pin)|verification code|security code|sms code|enter (?:the )?(?:\d[- ]digit )?code|code (?:has been |was )?sent|sent (?:you )?(?:an? |the )?(?:otp|code))\b/i;
// A field asking for a secret step of signing in: password, PIN or code.
const AUTH_STEP_FIELD = /pass(?:word|code)|\bm?-?pin\b|\botp\b|one[- ]?time|verification|\bcode\b|2fa|two[- ]?factor/i;
// Ways from a welcome screen into the sign-in form. Looked for before any other button: a big "Get started" next to
// a small "I already have an account" usually leads to signing up instead.
const SIGN_IN_ENTRY = new RegExp(
  [
    '^(sign[- ]?in|signin|log[- ]?in|login)( (with|using|via|to) (e-?mail|email address|phone|phone number|mobile|mobile number|password|user ?name|user ?id|account|your account|credentials|continue|proceed|start|explore|view|access|get started))?( (here|now|instead))?$',
    '^(go|proceed|continue|tap|click|switch|back)( here)? to (sign[- ]?in|signin|log[- ]?in|login)$',
    '^(user|member|staff|employee|customer|client|partner|merchant|vendor|admin|student|agent|account|quick) (sign[- ]?in|signin|log[- ]?in|login)$',
    '^(continue|proceed) (with|using|via|to) (e-?mail|email address|phone|phone number|mobile|mobile number|password|user ?name|sign[- ]?in|signin|log[- ]?in|login)$',
    '^use (e-?mail|email address|phone|phone number|mobile|mobile number|password|user ?name)( instead)?$',
    '^(i )?(already )?(have an account|got an account)\\b',
    '^already (a member|registered|a user|a customer|signed up)\\b',
    '^(existing|returning) (user|customer|member|account)\\b',
    '^((sign[- ]?in|log[- ]?in|login)(?:\\s*\\/\\s*|\\s+or\\s+)(sign[- ]?up|signup|register)|(sign[- ]?up|signup|register)(?:\\s*\\/\\s*|\\s+or\\s+)(sign[- ]?in|log[- ]?in|login))$',
  ].join('|'),
  'i',
);
const EXACT_SIGN_IN = /^(sign[- ]?in|signin|log[- ]?in|login)$/i;
const ANY_LOGIN_WORD = /\b(sign[- ]?in|signin|log[- ]?in|login)\b/i;
const LOGIN_FIELD_TEXT = /(?:^(?:enter|type|input|provide)\s+|(?:login|sign[- ]?in|log[- ]?in)[- ]?(?:id|code|pin|e-?mail|phone|mobile|number|user ?name|password)\b)/i;
// The sign-in entry may mention signing up ("Already registered? Log in"): only these stop it.
// ("skip", "later", "guest" and "without": "Skip login" / "Continue as guest" lead into the app WITHOUT an account.)
const NEVER_ENTRY = /\bskip|\blater\b|\bguest\b|\bwithout\b|\bmaybe\b|not now|google|apple|facebook|microsoft|github|twitter|linkedin|biometric|fingerprint|face ?id|passkey|forgot|reset|otp|terms|privacy|policy|help|support|faq|cancel|delete|remove|logout|log[- ]?out|sign[- ]?out|signout|logged[- ]?in|signed[- ]?in|\b(logging|signing)[- ]?in\b|trouble|can.?t (log|sign)|unable to (log|sign)|agree|consent/i;
// Apps where browsing works without an account: where the sign-in usually lives. Tried once each, as a last resort.
const ACCOUNT_ENTRY = /^(profile|account|my account|me|you|sign[- ]?in|log[- ]?in|login)$/i;
const PROFILE_ENTRY = /^(profile|account|my account|me|you)$/i;
const EDIT_PROFILE = /\b(edit profile|save changes|update profile|personal info|my profile|change password)\b|^save$/i;
// Text that only a sign-in screen has: its heading, a "forgot password" link, or a "Sign up or Log in" prompt...
const SIGN_IN_HEAD = /^(welcome back\b|(?:user |member |staff |admin |partner |employee |customer |account )?(?:sign[- ]?in|log[- ]?in|login)\b)|^(?:please\s+)?(?:sign[- ]?in|log[- ]?in|login)\s+(?:to|with|using|via|here|now|or)\b|\b(?:sign[- ]?in|log[- ]?in|login)\s+(?:to\s+(?:your\s+account|continue)|with\s+(?:your\s+)?(?:e-?mail|phone|mobile|password|credentials|account))|\bor\s+(?:sign[- ]?in|log[- ]?in|login)\b|forgot\s+(?:your\s+)?(?:password|passcode|m-?pin|pin|user\s*name|user\s*id|e-?mail|login)/i;
// ...or an invitation to sign up instead ("Don't have an account? Sign up", "New here?").
const SIGN_IN_PROMPT = /(?:don.?t|do not|haven.?t|never)\s+(?:got\s+|have\s+)?(?:an\s+)?account|\bno\s+account(?:\s+yet)?\b|\bnew\s+(?:(?:here|user|customer|member|to\s+[^?!.]{1,30})\s*[?]|here\s*$)|\bfirst\s+time\s+(?:here|using)\b|\bnot\s+(?:a\s+member|registered)(?:\s+yet)?\b|\bneed\s+an\s+account\b/i;
// A caption or custom-field label naming what the box asks for.
const CAPTION_FIELD = /^(?:please\s+)?(?:(?:enter|type|input|provide|use)\s+(?:your|the|a)?\s*|what(?:'s|\s+is)\s+(?:your|the)\s+|your\s+|registered\s+|work\s+|official\s+)?(?:\d+-digit\s+)?(?:e-?mail(?:\s+(?:address|id))?|user\s*name|user\s*id|login(?:\s+id)?|password|passcode|m-?pin|pin(?:\s+code)?|(?:phone|mobile)(?:\s+(?:number|no\.?))?|contact\s+(?:number|no\.?)|number\s+you\s+(?:signed\s+up|log(?:ged)?\s*in)|organi[sz]ation(?:\s+(?:code|id))?|company(?:\s+(?:code|id))?|workspace(?:\s+(?:code|id|url))?|employee(?:\s+(?:id|code))?|staff(?:\s+(?:id|code))?|client(?:\s+(?:id|code))?|member(?:\s+(?:id|code))?|tenant(?:\s+(?:id|code))?)\b/i;
const CUSTOM_INPUT_LABEL = /^(?:please\s+)?(?:(?:enter|type|input|provide)\s+(?:your|the|a)?\s*|your\s+|registered\s+|work\s+|official\s+)?(?:\d+-digit\s+)?(?:e-?mail(?:\s+(?:address|id))?|user\s*name|user\s*id|login\s*id|password|passcode|m-?pin|pin(?:\s+code)?|(?:phone|mobile|contact)(?:\s+(?:number|no\.?))?|organi[sz]ation(?:\s+(?:code|id))?|company(?:\s+(?:code|id))?|workspace(?:\s+(?:code|id|url))?|employee(?:\s+(?:id|code))?|staff(?:\s+(?:id|code))?|client(?:\s+(?:id|code))?|member(?:\s+(?:id|code))?|tenant(?:\s+(?:id|code))?)$/i;
// Browsers an app may open its sign-in page in (Chrome Custom Tabs): part of the sign-in, not the app leaving.
const BROWSERS = /^(com\.android\.chrome|com\.chrome\.(beta|dev|canary)|org\.chromium\.chrome|com\.google\.android\.webview|com\.android\.browser)$/;

const cleanText = (s) => String(s || '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
const digitsOnly = (s) => String(s || '').replace(/\D+/g, '');

function parseNodes(xml) {
  const attr = (n, a) => {
    const m = n.match(new RegExp(`\\s${a}="([^"]*)"`));
    // One pass, so "&amp;quot;" stays "&quot;" and numeric entities (line breaks, apostrophes) are read too.
    return m
      ? m[1].replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (all, e) => {
          const k = e.toLowerCase();
          if (k === 'amp') return '&';
          if (k === 'quot') return '"';
          if (k === 'apos') return "'";
          if (k === 'lt') return '<';
          if (k === 'gt') return '>';
          const code = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
          if (code === 9 || code === 10 || code === 13) return ' ';
          return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
        })
      : '';
  };
  const hMatch = xml.match(/<hierarchy\b([^>]*)>/);
  const rootW = hMatch ? Number(attr(hMatch[1], 'width')) || 1080 : 1080;
  const rootH = hMatch ? Number(attr(hMatch[1], 'height')) || 2400 : 2400;
  const screenArea = rootW * rootH;
  const nodes = [];
  const stack = [];
  const tagRe = /<(\/?)([\w.$]+)((?:\s+[\w.:-]+="[^"]*")*)\s*(\/?)>/g;
  let m;
  while ((m = tagRe.exec(xml))) {
    const [, close, tag, raw, self] = m;
    if (tag === 'hierarchy') continue;
    if (close) {
      if (stack.length) stack.pop();
      continue;
    }
    if (!/\bbounds="[^"]*"/.test(raw)) {
      if (!self) stack.push({ clickable: false, area: screenArea });
      continue;
    }
    const b = (attr(raw, 'bounds').match(/\d+/g) || [0, 0, 0, 0]).map(Number);
    const w = Math.max(0, b[2] - b[0]);
    const h = Math.max(0, b[3] - b[1]);
    const area = w * h;
    const cls = attr(raw, 'class');
    const clickable = attr(raw, 'clickable') === 'true';
    const inClickable = stack.some((a) => a.clickable && a.area < screenArea * 0.45);
    const showingHint = attr(raw, 'showing-hint') === 'true';
    const rawText = attr(raw, 'text');
    const rawDesc = attr(raw, 'content-desc');
    const text = showingHint ? '' : rawText;
    const hint = attr(raw, 'hint') || (showingHint ? rawText : '');
    const label = (text || rawDesc || hint).replace(/\s+/g, ' ').trim();
    const nativeEditable = /EditText|AutoCompleteTextView/.test(cls);
    nodes.push({
      cls,
      pkg: attr(raw, 'package'),
      id: attr(raw, 'resource-id'),
      text,
      rawDesc,
      label,
      clean: cleanText(label),
      hint,
      showingHint,
      tooltip: attr(raw, 'tooltip-text'),
      clickable,
      inClickable,
      focusable: attr(raw, 'focusable') === 'true',
      scrollable: attr(raw, 'scrollable') === 'true',
      enabled: attr(raw, 'enabled') !== 'false',
      password: attr(raw, 'password') === 'true',
      nativeEditable,
      editable: nativeEditable,
      customInput: false,
      x: Math.round((b[0] + b[2]) / 2),
      y: Math.round((b[1] + b[3]) / 2),
      w,
      h,
      b,
      area,
      bottom: b[3],
      bounds: attr(raw, 'bounds'),
    });
    if (!self) stack.push({ clickable, area });
  }
  return { nodes, screenArea };
}

function containsBox(a, b) {
  return b.b[0] >= a.b[0] && b.b[1] >= a.b[1] && b.b[2] <= a.b[2] && b.b[3] <= a.b[3] && b.area < a.area;
}

function promoteCustomInputs(all, screenArea, rememberedCustom) {
  const candidates = [];
  for (const n of all) {
    if (n.area <= 0 || !n.enabled || n.nativeEditable) continue;
    if (/Button|ImageView|ImageButton|CheckBox|RadioButton|Switch|ToggleButton|SeekBar|Spinner/i.test(n.cls)) continue;
    if (/menu|dropdown|select|picker/i.test(n.tooltip)) continue;
    if (!(n.clickable || (n.focusable && n.scrollable))) continue;
    if (n.area >= screenArea * 0.35 || n.w < 40 || n.h < 12) continue;
    const key = `${n.cls}|${n.bounds}`;
    const saved = rememberedCustom && rememberedCustom.get(key);
    const idName = n.id.replace(/^.*:id\//, '');
    const looksLikeInputId = /(?:^|_)(?:et|edt|input|field|textbox)(?:_|$)/i.test(idName);
    const blocked =
      NOT_LOGIN_FIELD.test(`${n.hint} ${n.id} ${n.clean}`) ||
      NEVER.test(n.clean) ||
      SIGN_IN_ENTRY.test(n.clean) ||
      ACCOUNT_ENTRY.test(n.clean) ||
      ADVANCE.test(n.clean) ||
      SUBMIT.test(n.clean) ||
      PASSWORD_MODE.test(n.clean) ||
      SIGN_UP.test(n.clean);
    if (blocked) continue;
    if (saved) {
      n.savedMeta = saved;
      candidates.push(n);
    } else if (CUSTOM_INPUT_LABEL.test(n.clean) || looksLikeInputId || (n.scrollable && n.clickable && LOGIN_FIELD.test(`${n.hint} ${n.label} ${idName}`))) {
      candidates.push(n);
    }
  }
  // Never pick a wrapper container if an actual input or smaller candidate sits inside it.
  const nested = all.filter((x) => x.nativeEditable);
  for (const n of candidates) {
    if (nested.some((c) => containsBox(n, c)) || candidates.some((c) => c !== n && containsBox(n, c))) continue;
    n.editable = true;
    n.customInput = true;
    if (n.savedMeta) {
      const ph = n.savedMeta.placeholder;
      n.hint = n.savedMeta.hint || ph;
      let val = n.text || n.rawDesc || '';
      if (ph && val === ph) val = '';
      else if (ph && val.startsWith(ph)) val = val.slice(ph.length).replace(/^[\s,:]+/, '');
      n.text = val;
    } else {
      n.placeholder = n.label;
      if (!n.hint) n.hint = n.label;
    }
  }
}

function parseHierarchy(xml, rememberedCustom = null) {
  const at = xml.indexOf('<hierarchy');
  if (at < 0) return null;
  const rotation = Number((xml.slice(at, at + 200).match(/rotation="(\d)"/) || [])[1] || 0);
  const { nodes: all, screenArea } = parseNodes(xml.slice(at));
  promoteCustomInputs(all, screenArea, rememberedCustom);
  // Number only native text fields in document order (1-based) so the helper's EditText XPath stays exact.
  let ei = 0;
  for (const n of all) if (n.nativeEditable) n.ei = ++ei;
  // Boxes entirely off the left/top edge are scrolled out of sight: never tapped or typed into.
  const nodes = all.filter((n) => n.area > 0 && n.b[2] > 0 && n.b[3] > 0);
  return { nodes, rotation, pkg: nodes.length ? nodes[0].pkg : '' };
}

// Reads the screen: through the accessibility helper when it is running (~0.15 s), else `uiautomator dump` (~2 s).
async function readScreen(serial, a11y, rememberedCustom = null) {
  if (a11y && a11y.ready) {
    let errors = 0;
    for (let i = 0; i < 8; i++) {
      try {
        const xml = await a11y.source();
        const ui = xml && parseHierarchy(String(xml), rememberedCustom);
        if (ui && ui.nodes.length) return ui;
      } catch {
        if (++errors >= 3) break;
      }
      await sleep(120);
    }
  }
  for (let i = 0; i < 5; i++) {
    const out = await shell(serial, 'uiautomator dump /sdcard/handset-ui.xml >/dev/null 2>&1; cat /sdcard/handset-ui.xml 2>/dev/null; rm -f /sdcard/handset-ui.xml', { timeout: 25000 }).catch(() => '');
    const ui = parseHierarchy(out, rememberedCustom);
    if (ui) return ui;
    await sleep(500); // usually "could not get idle state" while something animates
  }
  return null;
}

const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

async function typeText(serial, text, a11y) {
  // `input text` turns "%s" into a space and leaves every other "%" alone. A space is sent as "%s"; a real "%"
  // followed by the letter s goes at the end of one command, so the two are not read as a space. Chunks of 80 keep
  // long values under the argument limit, and a "%s" pair is never cut in two.
  // `input text` can only type plain ASCII: anything else (accents, emoji, other scripts) is put on the phone's
  // clipboard by the accessibility helper and pasted, when the helper is running.
  const runs = String(text).match(/[\x20-\x7e]+|[^\x20-\x7e]+/gu) || [];
  for (const run of runs) {
    if (!/^[\x20-\x7e]/.test(run)) {
      if (!a11y || !a11y.ready) continue; // nothing can type it
      await a11y.setClipboard(run);
      await shell(serial, 'input keyevent 279', { timeout: 10000 }); // KEYCODE_PASTE
      await sleep(120);
      continue;
    }
    const chars = Array.from(run);
    const parts = [];
    let cur = [];
    chars.forEach((c, i) => {
      cur.push(c === " " ? "%s" : c);
      if (cur.length >= 80 || (c === "%" && chars[i + 1] === "s")) {
        parts.push(cur.join(""));
        cur = [];
      }
    });
    if (cur.length) parts.push(cur.join(""));
    for (const part of parts) await shell(serial, `input text ${shellQuote(part)}`, { timeout: 20000 });
  }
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
    // Remember the list only when the phone really answered with this app's details. A failed or timed-out read
    // gives an empty list; keeping that would mean this app's permissions are never granted until a restart.
    if (/Package \[|Packages:/.test(dump)) permCache.set(pkg, perms);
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
// screen that clearly signs in (or a single-field Next step without Edit Profile wording) counts.
function signInMarks(ui) {
  // Signs of a sign-in screen: a non-button heading ("Log in", "Welcome back", "Sign in to…"), a "Forgot
  // password?" link, or an invitation to sign up instead ("Don't have an account? Sign up").
  const strongSignIn = ui.nodes.some(
    (n) =>
      !n.editable &&
      !/\b(sign[- ]?out|log[- ]?out|signed in|logged in)\b/i.test(n.clean) &&
      (SIGN_IN_PROMPT.test(n.label) ||
        (SIGN_IN_HEAD.test(n.clean) && (!EXACT_SIGN_IN.test(n.clean) || !(n.clickable || n.inClickable || /Button/.test(n.cls))))),
  );
  const signInMark =
    strongSignIn ||
    ui.nodes.some(
      (n) =>
        !n.editable &&
        !/\b(sign[- ]?out|log[- ]?out|signed in|logged in)\b/i.test(n.clean) &&
        SIGN_IN_TEXT.test(n.clean),
    );
  return { strongSignIn, signInMark };
}

// (Uses the marks above to decide; see the comment on strict at the top of this block.)
function looksLikeSignIn(ui, fields, strict = false) {
  const passwords = fields.filter((n) => n.password).length;
  if (passwords >= 2) return false; // password + confirm password: creating an account
  const { strongSignIn, signInMark } = signInMarks(ui);
  // Signs of a form that creates an account. Not the invitation line under a sign-in form, and not "Already…".
  const signUp = ui.nodes.some((n) => !n.editable && SIGN_UP.test(n.label) && !/already/i.test(n.label) && !SIGN_IN_PROMPT.test(n.label));
  // On a Sign-Up screen/tab with a separate "Login" tab at the top, only treat "Login" as proving a login form
  // if there is no clickable Sign-Up submit button or there is a Login submit button below the inputs.
  const lastY = fields.length ? Math.max(...fields.map((f) => f.y)) : -1;
  const signUpButton = ui.nodes.some(
    (n) => !n.editable && n.enabled && (n.clickable || n.inClickable || /Button/.test(n.cls)) && SIGN_UP.test(n.clean) && !/already/i.test(n.label) && !SIGN_IN_PROMPT.test(n.label),
  );
  const signInBelow = ui.nodes.some(
    (n) => !n.editable && n.enabled && n.y > lastY && (n.clickable || n.inClickable || /Button/.test(n.cls)) && SIGN_IN_TEXT.test(n.clean) && !NEVER.test(n.clean),
  );
  if (signUp && (!signInMark || (signUpButton && !strongSignIn && !signInBelow))) return false;
  const isEditProfile = ui.nodes.some((n) => !n.editable && EDIT_PROFILE.test(n.clean));
  if (passwords === 1) {
    // A lone box asking for the CURRENT / NEW / repeated password is a "change password" form of a signed-in
    // account, never a sign-in (unless the screen plainly says it signs in).
    const pw = fields.find((n) => n.password);
    const changing = /\b(current|old|new|confirm|repeat|re-?enter)\b/i.test(`${pw.hint} ${pw.label} ${fieldName(pw)}`);
    if (changing && !strongSignIn) return false;
    if (strict && isEditProfile && !strongSignIn) return false;
    return true;
  }
  // No password field yet: a first step (email, username, phone, organisation code…), known by what it asks for,
  // in the field itself or in a short caption above it (common in Flutter apps).
  const caption = ui.nodes.some(isFieldCaption);
  const fieldMatch = fields.some((n) => LOGIN_FIELD.test(`${n.hint} ${n.label} ${fieldName(n)}`));
  if (strict) {
    // After opening Profile/Account, a single "Email" box with "Done"/"Save" is the profile editor of a signed-in
    // user, not a sign-in. Only a screen that says it signs in, or a lone email/phone/username step with a
    // Next/Continue-type button, counts.
    if (signInMark) return true;
    if (isEditProfile) return false;
    const stepButton = findButton(ui, STEP_BUTTON) || findByText(ui, STEP_BUTTON);
    const loginSpecific = fields.some((n) => LOGIN_SPECIFIC_FIELD.test(`${n.hint} ${n.label} ${fieldName(n)}`)) || ui.nodes.some((n) => !n.editable && n.label.length < 60 && LOGIN_SPECIFIC_FIELD.test(n.clean) && isFieldCaption(n));
    return fields.length === 1 && Boolean(stepButton) && loginSpecific && (caption || fieldMatch);
  }
  return signInMark || caption || fieldMatch;
}

// A field's own name from its resource id ("com.app:id/et_email" -> "et_email"), without the package part.
const fieldName = (n) => n.id.replace(/^.*:id\//, '');
const isFieldCaption = (n) =>
  !n.editable && n.label.length < 60 && CAPTION_FIELD.test(n.clean) && (!ANY_LOGIN_WORD.test(n.clean) || LOGIN_FIELD_TEXT.test(n.clean));

const pressable = (n) => n.enabled && (n.clickable || /Button/.test(n.cls)) && n.clean && !NEVER.test(n.clean);

// Text fields the sign-in may use, top to bottom: never search, chat or comment boxes. (A filled field's label is
// its text, so only an empty field's description is looked at.)
const signInFields = (ui) =>
  // (Boxes only a few pixels big are hidden "trap" fields, never typed into.)
  ui.nodes.filter((n) => n.editable && n.enabled && !(n.nativeEditable && (n.w < 20 || n.h < 20)) && !NOT_LOGIN_FIELD.test(`${n.hint} ${n.id} ${n.text ? '' : n.label}`)).sort((a, b) => a.y - b.y);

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
  const wrapped = ui.nodes.filter((n) => ok(n) && !n.clickable && n.inClickable && n.label.length < 60);
  const inBox = ui.nodes.filter((n) => ok(n) && !n.clickable && !n.inClickable && n.label.length < 60);
  const list = own.length ? own : wrapped.length ? wrapped : inBox;
  list.sort((a, b) => b.area - a.area);
  return list[0] || null;
}
// The way into the sign-in form on this screen, if there is any "Login"/"Log in"/"Sign in" button or link anywhere.
function findSignInEntry(ui, skip = () => false, { allowNonClickable = true } = {}) {
  const ok = (n) =>
    n.enabled &&
    n.clean &&
    !n.editable &&
    n.label.length < 60 &&
    !NEVER_ENTRY.test(n.clean) &&
    !ERROR_TEXT.test(n.clean) &&
    !skip(n) &&
    (SIGN_IN_ENTRY.test(n.clean) || (ANY_LOGIN_WORD.test(n.clean) && !LOGIN_FIELD_TEXT.test(n.clean)));
  const own = ui.nodes.filter((n) => ok(n) && (n.clickable || /Button/.test(n.cls)));
  const wrapped = ui.nodes.filter((n) => ok(n) && !n.clickable && n.inClickable);
  const inBox = allowNonClickable
    ? ui.nodes.filter((n) => ok(n) && !n.clickable && !n.inClickable && n.label.length < 36 && !/[.!]$/.test(n.label.trim()))
    : [];
  const list = own.length ? own : wrapped.length ? wrapped : inBox;
  if (!list.length) return null;
  const rank = (n) => {
    if (EXACT_SIGN_IN.test(n.clean)) return 4;
    const hasSignUp = /\b(sign[- ]?up|signup|register|create)\b/i.test(n.clean);
    if (SIGN_IN_ENTRY.test(n.clean) && !hasSignUp) return 3;
    if (ANY_LOGIN_WORD.test(n.clean) && !hasSignUp) return 2;
    return 1;
  };
  list.sort((a, b) => rank(b) - rank(a) || b.area - a.area);
  return list[0];
}

// On-screen custom numeric keypad (buttons 0..9 + optional Delete), used by phone and MPIN screens without Android's keyboard.
function findKeypad(ui) {
  const digits = new Map();
  for (const n of ui.nodes) {
    if (!n.enabled || n.editable || !(n.clickable || /Button/.test(n.cls))) continue;
    if (/^[0-9]$/.test(n.clean)) {
      const prev = digits.get(n.clean);
      if (!prev || (/Button/.test(n.cls) && !/Button/.test(prev.cls))) digits.set(n.clean, n);
    }
  }
  if (digits.size !== 10) return null;
  const del = ui.nodes.find(
    (n) => n.enabled && !n.editable && (n.clickable || /Button/.test(n.cls)) && (/^(delete|backspace|del|clear|erase)$/i.test(n.clean) || /del|backspace/i.test(fieldName(n))),
  );
  return { digits, del: del || null };
}

function normalizeKeypadValue(value, ui, target) {
  let s = String(value || '').trim();
  const dial = ui.nodes.find((n) => !n.editable && /^\+\d{1,4}$/.test(n.label.trim()) && (!target || Math.abs(n.y - target.y) < 80));
  if (dial && s.startsWith(dial.label.trim())) s = s.slice(dial.label.trim().length);
  s = s.replace(/[\s()-]+/g, '');
  return /^\d+$/.test(s) ? s : null;
}

function looksLikeKeypadAuth(ui) {
  const signUp = ui.nodes.some((n) => !n.editable && SIGN_UP.test(n.label) && !/already/i.test(n.label) && !SIGN_IN_PROMPT.test(n.label));
  const signInMark = ui.nodes.some((n) => !n.editable && !/\b(sign[- ]?out|log[- ]?out|signed in|logged in)\b/i.test(n.clean) && (SIGN_IN_TEXT.test(n.clean) || SIGN_IN_HEAD.test(n.clean)));
  if (signUp && !signInMark) return null;
  const creatingPin = ui.nodes.some((n) => !n.editable && /\b(create|set|choose|confirm|new|repeat|re-?enter)\s+(?:a\s+|your\s+|new\s+)?(?:m-?pin|pin|passcode|password)\b/i.test(n.clean));
  if (creatingPin) return null;
  if (ui.nodes.some((n) => !n.editable && /\b(m-?pin|pin|passcode|password)\b/i.test(n.clean))) return 'secret';
  if (ui.nodes.some((n) => !n.editable && /\b(phone|mobile)\b/i.test(n.clean))) return 'plain';
  return null;
}

/**
 * Logged out, logged in, or can't tell? Used after restoring a saved sign-in.
 * loginTexts: labels seen on this app's sign-in screens before.
 */
// Is the app in front and on its sign-in screen right now (a password box, or the sign-in words seen there before)?
// One screen read (~0.15 s with the helper). Then a sign-in can start at once instead of clearing and reopening it.
async function onSignInScreen(serial, pkg, loginTexts = [], a11y = null) {
  if (!(a11y && a11y.ready)) return false; // only with the fast reader: a slow read would cost what it saves
  const ui = await readScreen(serial, a11y).catch(() => null);
  if (!ui || ui.pkg !== pkg) return false;
  const inputs = ui.nodes.filter((n) => n.editable);
  if (!inputs.length) return false;
  const known = new Set(loginTexts);
  const knownCount = ui.nodes.filter((n) => n.label && known.has(n.label)).length;
  if (inputs.some((n) => n.password)) {
    // A password box alone proves nothing: a signed-in app's "change/confirm password" page has one too, and so
    // does the form of a failed attempt (its password still typed in; that one must be cleared and reopened).
    if (inputs.some((n) => n.password && n.text !== '')) return false;
    if (ui.nodes.some((n) => !n.editable && EDIT_PROFILE.test(n.clean))) return false;
    if (!looksLikeSignIn(ui, signInFields(ui), true)) return false;
    return signInMarks(ui).signInMark || knownCount >= 3;
  }
  return knownCount >= 3;
}

async function looksSignedOut(serial, pkg, loginTexts = [], a11y = null) {
  const known = new Set(loginTexts);
  for (let i = 0; i < 3; i++) {
    const ui = await readScreen(serial, a11y);
    if (!ui) return null;
    if (ui.pkg && ui.pkg !== pkg && !SYSTEM_PACKAGES.test(ui.pkg)) return true; // app closed or crashed
    const inputs = ui.nodes.filter((n) => n.editable);
    if (inputs.some((n) => n.password)) return true;
    if ((inputs.length || findKeypad(ui)) && ui.nodes.filter((n) => n.label && known.has(n.label)).length >= 3) return true;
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
  const st = {
    pi: 0,
    si: 0,
    typedPlain: [],
    screen: { typed: [], submitted: false, switched: false, custom: new Map() },
    advanced: 0,
    sameAdvance: 0,
    lastAdvanceSig: '',
    lastAdvanceBtn: '',
    idle: 0,
    relaunched: 0,
    done: false,
    clearReads: 0,
    notSignIn: 0,
    focusFails: 0,
    entries: 0,
    lastEntry: null,
    deadEntries: new Set(),
    scrolls: 0,
    tried: new Set(),
    triedProfile: false,
    browserReads: 0,
    systemBacks: 0,
    inBrowser: false,
  };
  const read = () => readScreen(serial, io.a11y, st.screen.custom);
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
  // Press a button: click the element itself through the helper (no coordinates), else tap where it was.
  const press = async (node, from) => {
    if (io.click && (await io.click(node).then(() => true, () => false))) return;
    await io.hideKeyboard();
    await io.tap(node, from);
  };
  const tapKeypad = async (digits, keypad, ui, existing = '') => {
    if (existing && keypad.del) {
      for (let i = 0; i < existing.length; i++) {
        check();
        await press(keypad.del, ui);
        await sleep(30);
      }
    }
    for (const ch of digits) {
      check();
      const btn = keypad.digits.get(ch);
      if (!btn) return false;
      await press(btn, ui);
      await sleep(40);
    }
    return true;
  };
  // Fill a field: custom keypad if present on a non-EditText field, else instant fill (like a password manager), else type.
  // Returns { ok, digits?, message? }. When the field cannot be selected, nothing is typed so keys never go blind.
  const fill = async (field, value, from, password, keypad) => {
    check(); // stopped: don't type another field
    if (field.customInput) {
      st.screen.custom.set(`${field.cls}|${field.bounds}`, { placeholder: field.placeholder || field.hint || field.label, hint: field.hint || '' });
      await press(field, from);
      await sleep(150);
      if (keypad) {
        const digits = normalizeKeypadValue(value, from, field);
        if (!digits) {
          return { ok: false, message: 'This screen uses a number keypad, but the saved value contains non-digit characters. Sign in on the phone.' };
        }
        await tapKeypad(digits, keypad, from, digitsOnly(field.text));
        return { ok: true, digits };
      }
      await io.text(value);
      return { ok: true };
    }
    if (io.setText && (await io.setText(field, value).then(() => true, () => false))) return { ok: true };
    // Focus it through the helper when possible (found by its order, so a sliding keyboard can't make us miss),
    // otherwise close the keyboard and tap where the screen read says it is.
    const state = await focusField(field, from);
    if (io.fieldState && !(state && state.focused)) return { ok: false };
    if (state && state.focused) await erase(state.text.length);
    else await io.clear(); // no way to read the field: clear it the old way
    check();
    await io.text(value);
    await settleField(field, value, password);
    return { ok: true };
  };
  const plain = fields.filter((f) => !f.secret && f.value !== '');
  const secret = fields.filter((f) => f.secret && f.value !== '');
  const loginLabels = new Set();
  const uiSig = (u) => (u ? u.nodes.map((n) => `${n.clean}:${n.bounds}:${n.editable ? 1 : 0}`).join('|') : '');
  const entryKey = (n) => `${n.clean}|${n.bounds}`;
  let prefetched = null;
  // Wait after tapping an entry or next button: when the fast reader is active, grab the next screen as soon as
  // its layout stops changing instead of waiting out blinking cursors or decorative animations.
  const waitAfterTap = async (beforeUi, { maxMs = 1400, minWait = 80 } = {}) => {
    if (!(io.a11y && io.a11y.ready)) {
      await io.settle(Math.min(250, minWait), Math.min(maxMs, 1500));
      return null;
    }
    const prevSig = uiSig(beforeUi);
    await sleep(minWait);
    const t0 = Date.now();
    let settled = null;
    let lastSig = '';
    while (Date.now() - t0 < maxMs) {
      check();
      const xml = await io.a11y.source().catch(() => null);
      const next = xml ? parseHierarchy(String(xml), st.screen.custom) : null;
      if (next && next.nodes.length) {
        const sig = uiSig(next);
        if (sig !== prevSig) {
          const hasForm = signInFields(next).length > 0 || Boolean(findKeypad(next));
          const labeled = next.nodes.filter((n) => n.label).length;
          const meaningful = hasForm || labeled >= 2 || Boolean(findSignInEntry(next)) || Boolean(findButton(next, ADVANCE));
          if (sig === lastSig && meaningful) return next;
          settled = next;
          lastSig = sig;
          await sleep(hasForm ? 85 : 70);
          continue;
        }
      }
      await sleep(85);
    }
    return settled;
  };
  const isPendingLogin = (u) => {
    const head = u.nodes.find((n) => !n.editable && SIGN_IN_HEAD.test(n.clean));
    return Boolean(head && u.nodes.some((n) => n !== head && isFieldCaption(n)));
  };
  // Into the sign-in form: any "Login" / "Log in" / "Sign in" button or link on this screen ("Login", "Member Login", "I already have an account"…).
  const enterSignIn = async (ui) => {
    if (st.entries >= 6) return false;
    const curSig = uiSig(ui);
    if (st.lastEntry && st.lastEntry.sig === curSig) {
      st.deadEntries.add(`${st.lastEntry.sig}::${st.lastEntry.key}`);
    }
    const entry = findSignInEntry(ui, (n) => st.deadEntries.has(`${curSig}::${entryKey(n)}`), { allowNonClickable: !isPendingLogin(ui) });
    if (!entry) return false;
    st.entries++;
    st.idleSince = 0;
    st.lastEntry = { sig: curSig, key: entryKey(entry) };
    onStep(`Tapping “${entry.clean}”`);
    await press(entry, ui);
    const clickable = entry.clickable || entry.inClickable || /Button/.test(entry.cls);
    prefetched = await waitAfterTap(ui, { maxMs: clickable ? 1400 : 700 });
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
    prefetched = await waitAfterTap(ui, { maxMs: 1200 });
    return true;
  };
  // An app that works without an account: its sign-in is usually behind "Profile", "Account" or "Login". Each once.
  const openAccountArea = async (ui) => {
    if (st.tried.size >= 3) return false;
    const spot = findByText(ui, ACCOUNT_ENTRY, NEVER_ENTRY, (n) => st.tried.has(n.clean.toLowerCase()));
    if (!spot) return false;
    const word = spot.clean.toLowerCase();
    st.tried.add(word);
    if (PROFILE_ENTRY.test(spot.clean)) st.triedProfile = true;
    st.idleSince = 0;
    onStep(`Tapping “${spot.clean}”`);
    await press(spot, ui);
    prefetched = await waitAfterTap(ui, { maxMs: 1400 });
    return true;
  };
  const allUsed = () => st.pi >= plain.length && st.si >= secret.length;
  const check = () => {
    if (cancelled()) throw Object.assign(new Error('Sign-in was cancelled.'), { cancelled: true });
  };
  // The app's answer: error text that was not on its sign-in form before we pressed the button (so a help line
  // such as "Unable to sign in?" is not taken for one).
  const newError = (ui) =>
    ui.nodes.find((n) => !n.editable && n.label.length > 5 && n.label.length < 200 && ERROR_TEXT.test(n.label) && !loginLabels.has(n.label) && !(st.screen.before && st.screen.before.has(n.label)));
  const submitButton = (ui, y = -1) =>
    findButton(ui, SUBMIT, y) ||
    findButton(ui, SUBMIT) ||
    findByText(ui, SUBMIT, NEVER, (n) => n.y <= y) ||
    findByText(ui, SUBMIT) ||
    findByText(ui, SEND_CODE, SEND_CODE_NEVER, (n) => n.y <= y) ||
    findByText(ui, SEND_CODE, SEND_CODE_NEVER);
  // The form last sent: its fields and texts, to tell the app's next step from the same form shown again.
  const fieldKey = (n) => `${n.bounds}|${n.hint}|${fieldName(n)}|${n.password ? 1 : 0}`;
  const rememberSent = (ui, inputs) => {
    st.lastForm = { keys: new Set(inputs.map(fieldKey)), labels: new Set(ui.nodes.map((n) => n.label).filter(Boolean)) };
  };
  // After something was sent: the next step asks for what this account has no saved value for (a one-time code, or a
  // password that was not saved). Returns { what: 'code' | 'password' | 'field', field } or null.
  const askedFor = (ui, inputs) => {
    if (!st.lastForm) return null;
    const codeText = ui.nodes.some((n) => !n.editable && n.label && n.label.length < 120 && CODE_SCREEN.test(n.label) && !st.lastForm.labels.has(n.label));
    const fresh = inputs.filter((n) => n.text === '' && !st.lastForm.keys.has(fieldKey(n)));
    if (codeText && (fresh.length || !inputs.length)) return { what: 'code', field: fresh[0] || null };
    const about = (n) => `${n.hint} ${n.label} ${fieldName(n)}`;
    const field = fresh.find((n) => (n.password ? st.si >= secret.length : st.pi >= plain.length && AUTH_STEP_FIELD.test(about(n))));
    if (!field) return null;
    return { what: /\b(otp|one[- ]?time|verification|code)\b/i.test(about(field)) ? 'code' : field.password ? 'password' : 'field', field };
  };
  // Stop and leave that step to the person: its box selected, ready to type in. Not a finished sign-in (nothing saved).
  const handOver = async (ask, ui) => {
    if (ask.field) await press(ask.field, ui).catch(() => {});
    const done = st.lastForm ? 'Sent the saved details.' : 'Filled in the saved details.';
    const name = ask.field && (ask.field.hint || ask.field.label);
    const message =
      ask.what === 'code'
        ? `${done} Now type the one-time code (OTP) on the phone.`
        : `${done} This account has no saved ${ask.what === 'password' ? 'password' : name ? `“${name}”` : 'value for the next box'}: type it on the phone and continue.`;
    return { ok: false, handOver: true, message };
  };
  const resetScreen = () => {
    st.screen = { typed: [], submitted: false, switched: false, custom: new Map() };
  };
  const finishSubmit = async (uiBefore) => {
    st.screen.submitted = true;
    if (allUsed()) {
      st.done = true;
      // With the fast reader (~0.15 s a look), just keep looking: waiting for the picture to stop changing meant up to
      // 2.5 s after the home screen was already there whenever the app showed a spinner (2026-12-11).
      await (io.a11y ? sleep(150) : io.settle(500, 2500));
    } else {
      prefetched = await waitAfterTap(uiBefore, { maxMs: 1600, minWait: 180 });
    }
  };

  check(); // stopped before it began (e.g. before the retry by typing): leave the app alone
  onStep('Signing out and opening the app');
  await prepare();
  check();
  // With the fast screen reader, look again almost immediately; the sign-in screen is filled as soon as it shows.
  await (io.a11y ? io.settle(80, 350) : io.settle(350, 1800));

  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    check();
    if (!io.a11y && !prefetched) await io.hideKeyboard(); // read the screen without the keyboard, so tap positions stay valid
    const ui = prefetched || (await read());
    prefetched = null;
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
        // Back, back, back... on a system screen that never goes away would press Back until the time runs out.
        if (++st.systemBacks > 8) return { ok: false, message: 'A phone settings screen is in the way. Close it on the phone and try again.' };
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
    const keypad = findKeypad(ui);
    if (inputs.length) {
      st.clearReads = 0;
      st.idleSince = 0;
      if (st.lastForm && (st.screen.submitted || st.done)) {
        const ask = askedFor(ui, inputs);
        if (ask && !newError(ui)) return handOver(ask, ui);
      }
      // Still the screen we just submitted? Then the values we typed are still in its fields, unless it now also
      // asks for something we still have a value for (a two-step sign-in that keeps the email on screen).
      if (st.screen.submitted) {
        const typedPlain = st.screen.typed.filter((t) => !t.secret).map((t) => t.value);
        const typedDigits = st.screen.typed.filter((t) => !t.secret && t.digits).map((t) => t.digits);
        const typedSecret = st.screen.typed.some((t) => t.secret);
        const asksMore = inputs.some((n) => n.text === '' && (n.password ? st.si < secret.length : st.pi < plain.length));
        const same =
          !asksMore &&
          inputs.some((n) =>
            n.password
              ? typedSecret && n.text !== ''
              : n.text !== '' && (typedPlain.includes(n.text) || (typedDigits.length && typedDigits.includes(digitsOnly(n.text)))),
          );
        if (same) {
          // Wait for the app's answer (a slow server can take a while); give up only on an error it shows, or
          // when it has said nothing for a long time.
          const said = newError(ui);
          if (said || Date.now() - st.screen.submittedAt > ANSWER_WAIT_MS) {
            const base = st.done ? 'Still on the sign-in screen.' : 'The app did not move past this screen.';
            return { ok: false, message: said ? `${base} The app says: “${said.label}”` : `${base} The app gave no answer. Check the saved details, or finish on the phone.` };
          }
          onStep('Waiting for the app');
          await (io.a11y ? sleep(200) : io.settle(300, 1500)); // look again every ~0.35 s: the answer is seen at once
          continue;
        }
        resetScreen();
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
      if (!st.screen.typed.length && !looksLikeSignIn(ui, inputs, st.triedProfile)) {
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
        const usePassword = findByText(ui, PASSWORD_MODE, /forgot|reset/i);
        if (usePassword) {
          st.screen.switched = true;
          onStep(`Tapping “${usePassword.clean}”`);
          await press(usePassword, ui);
          prefetched = await waitAfterTap(ui, { maxMs: 1300 });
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
        const entered = await fill(target, value.value, ui, target.password, keypad);
        if (!entered.ok) {
          if (entered.message) return { ok: false, unsent: true, message: entered.message };
          missed = true; // could not select it: read the screen again and retry, never type blind
          break;
        }
        if (target.password) st.si++;
        else {
          st.pi++;
          st.typedPlain.push(value.value);
        }
        st.screen.typed.push({ value: value.value, secret: target.password, digits: entered.digits || '' });
        filled.push({ index, value: value.value, password: target.password, label: value.label, digits: entered.digits || '', customInput: target.customInput });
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
      const matchesValue = (n, f) => {
        if (!n) return false;
        if (f.password) return n.text.length === f.value.length;
        if (n.text === f.value) return true;
        if (f.digits && digitsOnly(n.text) === f.digits) return true;
        // Custom canvas-drawn input that stayed at empty placeholder after keypad taps: do not double-tap blindly.
        if (f.customInput && f.digits && n.text === '') return true;
        return false;
      };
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
        const fieldOf = (f) =>
          now.find((n) => n.nativeEditable && n.ei && n.ei === inputs[f.index].ei) ||
          now.find((n) => n.bounds === inputs[f.index].bounds) ||
          now[f.index];
        const wrong = filled.filter((f) => !matchesValue(fieldOf(f), f));
        if (!wrong.length) {
          verified = true;
          break;
        }
        if (attempt === 2) break; // still wrong after two retypes
        for (const f of wrong) {
          check();
          const field = fieldOf(f);
          if (!field) continue;
          onStep(`Retyping ${f.label.toLowerCase()}`);
          if (field.customInput) {
            const backKeypad = findKeypad(back);
            await press(field, back);
            await sleep(150);
            if (backKeypad && f.digits) await tapKeypad(f.digits, backKeypad, back, digitsOnly(field.text));
            else await io.text(f.value);
            continue;
          }
          if (io.setText && (await io.setText(field, f.value).then(() => true, () => false))) continue;
          const state = await focusField(field, back);
          if (io.fieldState ? !(state && state.focused) : false) continue; // not selected: never type blind
          await erase((state ? state.text.length : field.text.length) + (state ? 0 : 4));
          await io.text(f.value);
          await settleField(field, f.value, f.password);
        }
      }
      if (changed) {
        resetScreen();
        await io.settle(300, 1500);
        continue;
      }
      if (!verified) return { ok: false, unsent: true, message: 'The saved details could not be entered correctly, so nothing was sent. Sign in on the phone.' };
      if (!st.screen.typed.length) {
        const target = inputs.find((n) => n.text === '');
        if (target && (st.pi || st.si) && (target.password || AUTH_STEP_FIELD.test(`${target.hint} ${target.label} ${fieldName(target)}`))) {
          return handOver({ what: /\b(otp|one[- ]?time|verification|code)\b/i.test(`${target.hint} ${target.label}`) ? 'code' : target.password ? 'password' : 'field', field: target }, current);
        }
        const what = !target ? 'details that are already filled in' : target.password ? 'a password' : `“${target.hint || 'a value'}”`;
        return { ok: false, message: `The app asks for ${what}, but this account has no more saved values for that kind of field.` };
      }

      // A password box this account has no saved value for: never send the form without it (that is a failed attempt
      // on the app's real server). The person types it.
      const noPassword = st.si >= secret.length && signInFields(current).find((n) => n.password && n.text === '');
      if (noPassword) return handOver({ what: 'password', field: noPassword }, current);

      // Press the app's button (positions from a keyboard-free read). Enter only right after a password, when the
      // form has no recognisable button: anywhere else Enter can send a message or submit something else.
      const last = inputs[inputs.length - 1];
      let button = submitButton(current, last.y);
      if (!button) {
        await sleep(300);
        const recheck = await read();
        if (recheck) {
          current = recheck;
          button = submitButton(current, last.y);
        }
      }
      const lastTyped = st.screen.typed[st.screen.typed.length - 1];
      if (!button && !(lastTyped && lastTyped.secret)) {
        return { ok: false, message: 'Filled in the details, but could not find the button to continue. Press it on the phone.' };
      }
      onStep(allUsed() ? 'Signing in' : 'Continuing');
      if (typedNow && !io.setText) await sleep(120); // let the app register the last keystrokes
      check(); // Stop pressed: the details stay typed in, but nothing is sent
      st.screen.before = new Set(current.nodes.map((n) => n.label).filter(Boolean));
      st.screen.submittedAt = Date.now();
      rememberSent(current, signInFields(current));
      if (button) await press(button, current);
      else {
        await press(last, current);
        await io.key(66);
      }
      await finishSubmit(current);
      continue;
    }

    // No text fields on screen, but an on-screen keypad auth step (e.g. 4-digit MPIN/PIN dots or keypad-only phone).
    const keypadKind = keypad ? looksLikeKeypadAuth(ui) : null;
    if (keypad && st.done && keypadKind) {
      const ask = askedFor(ui, []);
      if (ask) return handOver(ask, ui);
      // Still sitting on a keypad-only auth screen (e.g. wrong MPIN): wait or report instead of counting 0..9 as signed in.
      const said = newError(ui);
      if (said) return { ok: false, message: `Still on the sign-in screen. The app says: “${said.label}”` };
      if (st.screen.submitted && Date.now() - st.screen.submittedAt <= ANSWER_WAIT_MS) {
        onStep('Waiting for the app');
        await io.settle(300, 1500);
        continue;
      }
      return { ok: false, message: 'Still on the sign-in screen. Check the saved details for this account.' };
    }
    if (keypadKind && !st.done) {
      const value = keypadKind === 'secret' ? secret[st.si] : plain[st.pi];
      if (value) {
        const digits = normalizeKeypadValue(value.value, ui, null);
        if (!digits) return { ok: false, unsent: true, message: 'This screen uses a number keypad, but the saved value contains non-digit characters. Sign in on the phone.' };
        st.clearReads = 0;
        st.idleSince = 0;
        const labels = ui.nodes.map((n) => n.label).filter(Boolean);
        labels.forEach((l) => loginLabels.add(l));
        if (onLoginScreen) await onLoginScreen(labels);
        onStep(`Entering ${value.label.toLowerCase()}`);
        st.screen.before = new Set(labels);
        await tapKeypad(digits, keypad, ui);
        if (keypadKind === 'secret') st.si++;
        else {
          st.pi++;
          st.typedPlain.push(value.value);
        }
        await sleep(300);
        const after = await read();
        const afterKeypad = after && findKeypad(after);
        const sameKeypadScreen = afterKeypad && after.nodes.some((n) => !n.editable && st.screen.before.has(n.label) && !/^[0-9]$/.test(n.clean));
        const btn = sameKeypadScreen ? submitButton(after, -1) : null;
        if (btn) {
          onStep(allUsed() ? 'Signing in' : 'Continuing');
          await press(btn, after);
        }
        st.screen.submitted = true;
        st.screen.submittedAt = Date.now();
        rememberSent(after || ui, []);
        await finishSubmit(after || ui);
        continue;
      }
    }

    // No text fields on screen.
    if (st.done) {
      // A code screen with boxes the app draws itself: the person types the code (not "signed in").
      const ask = askedFor(ui, []);
      if (ask) return handOver(ask, ui);
      // Make sure the form is really gone, not just behind a loading screen. A screen with real content counts at
      // once; a sparse one (maybe a loader) must stay for three quick looks (~1 s) with the fast reader.
      if (++st.clearReads >= (io.a11y ? 3 : 2) || ui.nodes.filter((n) => n.label).length >= 4) return { ok: true, message: '' };
      await (io.a11y ? sleep(250) : io.settle(400, 1500));
      continue;
    }
    // The way into the sign-in comes first: on a welcome screen with a big "Get started" and a small "I already
    // have an account", the small one is the sign-in.
    if (await enterSignIn(ui)) continue;
    // Never tap Next/Continue blindly via ADVANCE when the screen already shows an unfilled login form waiting for fields.
    const pendingLogin = isPendingLogin(ui);
    const screenSig = ui.nodes.map((n) => `${n.clean}:${n.bounds}`).join('|');
    const next = !pendingLogin && st.advanced < 12 ? findButton(ui, ADVANCE) || findByText(ui, ADVANCE) : null;
    if (next) {
      if (st.lastAdvanceSig === screenSig && st.lastAdvanceBtn === next.clean) st.sameAdvance++;
      else {
        st.sameAdvance = 0;
        st.lastAdvanceSig = screenSig;
        st.lastAdvanceBtn = next.clean;
      }
      if (st.sameAdvance < 2 && !newError(ui)) {
        st.idleSince = 0; // acting on a screen: restart the "waiting for the app" clock
        onStep(`Tapping “${next.clean}”`);
        st.advanced++;
        await press(next, ui);
        prefetched = await waitAfterTap(ui, { maxMs: 1300 });
        continue;
      }
    }
    if (!st.idleSince) st.idleSince = Date.now();
    // Still nothing after a moment (not a blank splash screen): look further down, then where apps that work
    // without an account keep their sign-in.
    const waitBeforeExplore = ui.nodes.filter((n) => n.label).length >= 3 ? 800 : 3000;
    if (Date.now() - st.idleSince > waitBeforeExplore && ((await scrollDown(ui)) || (await openAccountArea(ui)))) continue;
    if (Date.now() - st.idleSince > 30000) return { ok: false, message: 'Could not find a sign-in screen in this app. Sign in on the phone instead.' };
    onStep('Waiting for the app');
    await (io.a11y ? io.settle(120, 400) : io.settle(500, 1500));
  }
  return { ok: false, message: 'Signing in took too long. Finish it on the phone.' };
}

module.exports = { signIn, typeText, readScreen, looksSignedOut, onSignInScreen, grantEverything, shellQuote, keyboardShown, parseHierarchy };
