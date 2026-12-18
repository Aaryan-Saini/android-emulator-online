<div align="center">

<img src="public/assets/favicon.svg" width="64" height="64" alt="">

# Android Emulator Online

**Run any Android app (APK) in your browser, on a real Android phone.**

Drop an APK on the page and use it on a fresh Android 15 phone right in your browser: tap, swipe, type, sign in as any role with one click.<br>
Free and self-hosted. It runs on your own computer, and you can share it with others when you want to.

[Quick start](#quick-start) · [Features](#features) · [How it compares](#how-it-compares) · [Using it](#using-it) · [FAQ](#faq)

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/phone-dark.webp">
  <img src="docs/phone-light.webp" alt="An Android phone running Wikipedia in the browser in dark mode, with test accounts to sign in as on the left and the phone's buttons on the right" width="100%">
</picture>

</div>

<br>

## Why

Trying an Android app is clumsy. You sideload an APK onto a phone you have to find, install Android Studio, or pay a cloud service by the minute. Android Emulator Online turns your computer into a small device lab: drop the app on the page, and it opens on a real Android phone in your browser, with a clean phone every time and every test login one click away.

## Features

### Feels like a real phone

- Real Android 15 on a Pixel 7 screen. Tap, swipe, fling, long-press and pinch, with Android's own gestures.
- Smooth scrolling with a mouse wheel or trackpad: the wheel drives a virtual finger instead of jumping in steps, and frames are shown at an even pace.
- Type on your keyboard in any layout, including characters made with AltGr (`@`, `€`, `{`). Copy and paste works both ways between your computer and the phone.
- Rotate, take full-resolution screenshots (copied to the clipboard as well, ready to paste), refresh a stuck or black picture without touching the app, restart or clear the app, go full screen.

### Built for testing apps with several roles

- **One-click test accounts.** Save a login for each role (Admin, Front desk, Guest…) and switch between them with one click.
- **Automatic sign-in.** It fills the sign-in form and presses the app's own button, signing the app out first only when another account is signed in. It taps through intro and permission screens, only types into a real sign-in form, checks every value before pressing anything, and notices the home screen (or a "wrong password") within a third of a second. **Stop** halts it at once.
- **Fast switching.** After the first sign-in, switching back to an account restores it in about 2 to 3 seconds.
- **Paste a list of accounts.** One per line, `name, username, password`, or rows copied from a spreadsheet. **Export** and **Import** move them between computers, and closing the tab with unsaved accounts writes them to your Downloads folder, so nothing typed is lost.
- **Two phones side by side** on one page, each with its own account: test a customer and an admin talking to each other.
- Drag accounts to reorder them, and export or import them as a file.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/two-phones-dark.webp">
    <img src="docs/two-phones-light.webp" alt="Two phones side by side on one page, each with its own app menu, phone menu and a close button in its corner" width="100%">
  </picture>
</p>

### Every screen in one menu

- **Phone or tablet, portrait or landscape.** Tablet gives the phone a common 10-inch screen (800 × 1280), so apps show their tablet layout. Rotation is instant (no animation), and if the app itself only allows one orientation, the page says so.
- **Remembered.** The kind of phone, screen and orientation you pick last are what your next phones open with, already in that shape before the app opens, also when you pick them while the app is still loading. **Make default** next to Standard or Light sets the kind for browsers on this computer that have not picked one yet.
- **Standard or Light phone.** A Light phone uses about 2.5 GB of memory instead of about 4 GB and opens apps faster. Both run apps built only for ARM phones.
- **New phone** opens the app on another phone in a new tab; **Two phones side by side** puts a second phone next to this one.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/phone-menu-dark.webp">
    <img src="docs/phone-menu-light.webp" alt="The Phone menu: kind of phone (Standard or Light), screen (Phone or Tablet, Portrait or Landscape), New phone, Two phones side by side and Copy link" width="440">
  </picture>
</p>

### A calm page around the phone

- **Light and dark mode**, following your system until you pick one with the switch in the header.
- **The background takes on your app's colour**, read from its icon: a teal app gets a teal glow, a red app a red one.
- **Four colour palettes** to choose from (see [Colours](#colours)).
- The phone glides from the home page into its own page when you open an app.
- **Light on your computer.** Nothing on the page moves while a phone is streaming: no animations, no blur over the video, and the home page weighs a few hundred kilobytes.

### Light on the computer that runs it

- A frozen spare of each kind of phone (Standard and Light) is kept ready, with your three most recently used apps already installed. Opening one of those apps is then only waking the phone and starting the app: about 3 seconds. The spares use no CPU while they wait.
- Phones nobody is watching are frozen (0% CPU). A crashed phone is replaced on its own, with the app reinstalled.
- Open as many phones as your memory holds. Phones and sessions survive a server restart.

## Who it's for

- **Developers** trying a build on a clean phone without reaching for a device or Android Studio.
- **QA and testers** checking each role of an app without juggling logins or devices.
- **Agencies and freelancers** showing clients a work-in-progress build with just a link.
- **Product, design and support teams** who need to see the app as a user sees it.

## How it compares

| | Android Emulator Online | Appetize | Android Studio emulator | BrowserStack App Live |
| --- | --- | --- | --- | --- |
| Runs on | Your own computer or server | Their cloud | Your computer | Their cloud |
| Cost | Free | Paid plans, small free tier | Free | Paid, free trial |
| Use it in a browser | Yes | Yes | No | Yes |
| Share a link to the app | Yes, when you choose to | Yes | No | Team accounts |
| One-click test accounts per role | Yes | No | No | No |
| Your app and logins stay on your machine | Yes | No | Yes | No |
| iOS apps | No | Yes | No | Yes |
| Real physical devices | No, emulators | No, emulators | No, emulators | Yes |

## Quick start

You need Node.js 18+ and hardware virtualization switched on. Nothing else: setup downloads the Android parts itself (no Android Studio needed). [Full requirements](#requirements).

```bash
git clone https://github.com/Aaryan-Saini/android-emulator-online.git
cd android-emulator-online
npm install       # installs packages and puts a shortcut on your desktop
npm run live      # first time: downloads and builds the Standard and Light phones, then opens http://localhost:3000
```

The first start downloads about 3 GB from Google (adb, the emulator and the Android images of both phones) and builds the phones; on a 80 Mbit/s connection that is about 5 minutes of downloading and 15 minutes in all. The Standard phone is built while the Light phone's image is still downloading, and an interrupted download continues where it stopped. On a computer with less than 12 GB of memory, setup builds only the Light phone: about 1.3 GB and a few minutes (`npm run setup -- --full` adds the Standard phone later, which apps built only for ARM phones need there). To only set up, without starting: `npm run setup` (add `--no-light` for the Standard phone only).

From then on, just open **Android Emulator Online** on your desktop: it starts everything (running setup first if it hasn't been done yet) and opens the page. Drop an APK on the page, or click the phone to choose one, and it opens on a phone.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/home-dark.webp">
  <img src="docs/home-light.webp" alt="The home page: Run any Android app in your browser, with a box to drop an APK and an Android phone beside it" width="100%">
</picture>

The desktop shortcut is added right after `npm install` (and checked again during `npm run setup`): a Windows shortcut, a `.command` file on macOS, or an app-menu and desktop launcher on Linux. Deleted it? `npm run shortcut` makes it again, and `npm run setup -- --no-shortcut` skips it during setup. `npm run live -- status` shows whether it's running and how many phones are on, and `npm run live -- stop` stops it and every phone. Prefer to watch the log in this terminal? Use `npm start` instead.

Each person who clones this runs their own copy. Uploaded apps, saved accounts and phone data stay in `data/` on your computer and are never committed.

## Requirements

| | Minimum | Recommended |
| --- | --- | --- |
| CPU | 4 cores with virtualization (Intel VT-x or AMD-V) | 6 cores or more |
| Memory | 8 GB: one Light phone at a time (setup builds only the Light phone) | 16 GB or more |
| Disk | 20 GB free (both kinds of phone) | An SSD |
| System | Windows 10/11, Linux with KVM, or macOS | |
| Browser | A current Chrome, Edge, Firefox or Safari | Chrome or Edge |

- **Virtualization** must be switched on. Windows: enable it in the BIOS, then *Windows Features → Windows Hypervisor Platform*. Linux: KVM (`/dev/kvm`). macOS: nothing to do.
- **Android SDK**: nothing to install. Setup downloads what is missing straight from Google's Android SDK repository (platform-tools, the emulator, build-tools and the Android 15 images: about 3 GB) into the usual SDK folder, or uses the one Android Studio already installed (`ANDROID_HOME` if set). Linux needs `unzip`.
- No graphics card is needed: phones are drawn on the CPU.

## Performance

Measured on an Intel i5-9500 (6 cores) with 32 GB of RAM, no GPU acceleration, one phone in use:

| | Standard phone | Light phone |
| --- | --- | --- |
| Memory per phone | 3.9 GB | 2.5 GB |
| App start (a Flutter app) | about 2 s | about 1.1 s |
| Open a recently used app (spare ready, app installed in advance) | | about 3 s |
| Open a new upload (spare ready; install starts as the upload finishes) | | about 7 s for an 80 MB app |
| Switch to an account signed in before | about 4 s | |
| Scrolling a list, typical frame | about 22 ms | |
| Phone nobody is watching | 0% CPU, frozen | 0% CPU, frozen |

Two phones busy at the same time on 6 cores roughly triples frame times. By default you can open as many phones as memory holds; for the smoothest single phone, set `MAX_DEVICES=1`.

## How it works

```mermaid
flowchart LR
  B["Your browser"] -- "touch, keys, clipboard" --> S["Server on your computer"]
  S -- "adb" --> P["Android phone<br/>(emulator)"]
  P -- "H.264 video" --> S
  S -- "WebSocket" --> B
```

- **Phones** are Android emulators that start read-only from one clean snapshot, so every session gets the same fresh phone and nothing is kept. Each phone is walled off from your computer: apps on it can reach the internet, but not the emulator controls, this server or other phones.
- **Video** comes from [scrcpy](https://github.com/Genymobile/scrcpy) on the phone and is decoded in the browser with WebCodecs. Each browser gets exactly the size it shows, and late frames are dropped so lag never builds up.
- **The Light phone draws every app.** It is Google's test-device image, which switches off drawing for ordinary Android screens to save CPU; the phones switch it back on, so the on-screen keyboard and apps not drawn with their own engine show too.
- **Sign-in, PIN and OTP screens show** instead of going black. Android hides screens an app marks as secure from any capture, and Android 15 also hides password and code boxes while the screen is captured. The phones turn the second off, and they use a slightly changed scrcpy-server (`vendor/scrcpy-server-v5.0.1-secure`, changes in the `.patch` next to it) that captures through a secure display, which these root test phones are allowed to make. If Android ever refuses, it captures the normal way. A screenshot of such a screen, which Android hands back black, saves the live picture instead.
- **Sign-in** reads the screen through Android's accessibility layer and fills fields the way a password manager does, checking each value before pressing the button.
- **Apps draw through ANGLE** inside the phone (OpenGL ES turned into Vulkan), which avoids a software renderer that crashed phones and makes apps smoother.

## Using it

| Action | How |
| --- | --- |
| Tap, swipe, fling | Click, or click and drag |
| Scroll | Mouse wheel or trackpad |
| Pinch | Hold `Ctrl` and drag |
| Back | Right-click or `Esc` |
| Home | Middle-click, or the buttons beside the phone |
| Type | Just type. `Ctrl+V` pastes into the phone, and text copied on the phone lands on your clipboard |
| Move around the page | `Tab` and the arrow keys work the header and menus; everywhere else they go to the phone |

**Test accounts.** Click **Add account** beside the phone, give it a name, a username and a password, then switch roles with one click. **Manage accounts** edits them all at once. Accounts can be changed on the computer this runs on, or in the browser that uploaded the app; anyone else only gets the one-click list and never sees a password.

**The Phone menu.** Every phone option sits in one menu in the header, next to **End session**: Standard or Light (with **Make default**, so new phones open as that kind), Phone or Tablet, Portrait or Landscape, New phone, Two phones side by side and Copy link. **End session** asks for a second click, so a slip never loses your phone. A small Active or Inactive mark in the middle of the header shows whether your keys go to the phone, and messages appear just above the phone.

**Two phones side by side.** Each phone has its own account and its own app: click a phone's app name to show another app from your history on it. The **×** in a phone's corner closes that phone and carries on with the other one as a single phone, without restarting it.

**Your apps.** Every app you open is listed on the home page and below the phone, most recent first. Scroll down on the phone page to switch apps. **Remove** takes an app off the list for good: it stays off even if you open it again, in every browser on this computer, and spare phones stop installing it in advance. The app itself is kept under "Removed apps" (folded away below the list), where **Put back** returns it.

**Tidy.** After every phone closes, its temporary disk files and other leftovers are removed. Your apps, accounts and saved sign-ins are kept.

**Several phones at once.** Each app you open, and each extra tab while the first is still open, gets its own phone, as many as your computer's memory holds. Reopening a tab you just closed continues that phone.

### Colours

The sun/moon switch in the header flips between light and dark mode; until you use it, the page follows your system. There are four palettes, each with a light and a dark version. Open any page with `?palette=` to switch, and your browser remembers it:

| Palette | Look | Try it |
| --- | --- | --- |
| Ember (default) | Warm charcoal or warm paper, tangerine accent | `http://localhost:3000/?palette=ember` |
| Cobalt | Cool graphite, electric blue | `http://localhost:3000/?palette=cobalt` |
| Tide | Deep navy, coral | `http://localhost:3000/?palette=tide` |
| Volt | Near-black, lime | `http://localhost:3000/?palette=volt` |

The background glow follows the app you are using, so each app's page feels like its own.

## Share it beyond your computer

By default it only opens on the computer that runs it, so nobody else on your Wi-Fi can use your phones. To let others in, set `HOST=0.0.0.0`. Browsers only decode video on `https://` pages (or `localhost`), so other people also need an HTTPS address. The quickest way:

```bash
cloudflared tunnel --url http://localhost:3000
```

For a permanent setup, put it behind a TLS reverse proxy (Caddy, nginx) with WebSocket support and set `TRUST_PROXY=1`. Anyone with the address can upload an app and get a phone with internet access, so put a login in front of a public address. For many phones at once, run it on a Linux server with KVM.

## FAQ

**Is it really free?**
Yes. It runs on your own computer or server, so there is no per-minute billing.

**Can it run iOS apps?**
No. iOS apps can only run in Apple's simulator on a Mac.

**Do I need a graphics card?**
No. Phones are drawn on the CPU, which is why a few fast cores matter more than a GPU.

**Can people on other devices use it?**
Only if you open it to them: see [Share it beyond your computer](#share-it-beyond-your-computer). Their device only needs a modern browser; all the work happens on the computer that runs this.

**Is my data safe?**
Uploaded apps and saved accounts stay in `data/` on your computer. Every phone is wiped when its session ends, apps on a phone cannot reach your computer, and only you see account passwords.

**Does the phone have the Play Store?**
No. Phones use Google's *Google APIs* image, so apps that use Google sign-in, Maps or notifications work, but there is no Play Store.

**How many phones can I run?**
As many as your memory holds: about 4 GB per Standard phone and 3 GB per Light phone, with an eighth of your memory (at most 2 GB) kept free for Windows. The first phone always starts if the computer has the memory for one at all, so an 8 GB computer runs one phone (Windows moves idle programs out of memory to make room); computers under 12 GB open Light phones unless you pick Standard. On 32 GB that is about 7 Standard phones. A new phone waits only when the next one would not fit. CPU is the other limit: phones busy at the same moment slow each other down (on 6 cores, two at once roughly triples frame times), while phones you are not using are frozen or idle.

**Can I upload an `.aab`?**
Convert it to an APK or a universal `.apks` with bundletool first. `.apk`, `.apks` and `.xapk` work directly.

**Does it have sound?**
Not yet.

<details>
<summary><b>Troubleshooting</b></summary>
<br>

- **The app says it is offline.** Phones go online through your computer's internet. Standard phones use mobile data and Light phones use Wi-Fi, and a phone that wakes from a freeze is only handed back once its internet works. If it persists, end the session and open the app again.
- **Phones are slow.** Check that virtualization is on, run one phone at a time (`MAX_DEVICES=1`), and close heavy programs. On Windows, run `scripts\defender-exclusions.ps1` once as administrator so Defender stops scanning every file the emulator touches.
- **One app screen is black, the rest shows.** The app marks that screen as secure. The phones show such screens, but only with `vendor/scrcpy-server-v5.0.1-secure`; check that the file is there and that `SCRCPY_SERVER` is not set to another file.
- **The phone screen stays black in another browser.** It is not on `https://` or `localhost`, so the browser will not decode video. Use the tunnel above.
- **A phone crashed.** The session moves to a fresh phone with the same app on its own, and the crash is written to `data/logs/crashes.log`. On Windows, `scripts\enable-crash-dumps.ps1` (as administrator, once) also records where it crashed.
- **Setup fails to boot a phone.** Virtualization is usually off, or the Android 15 image is missing. `npm run setup -- --force` tries again from scratch.
- **"Preparing this kind of phone again".** Phones start from a saved start-up state, and it only runs under the virtual machine driver it was made with. After Windows switches between its own hypervisor and Google's AEHD driver (or that state goes missing), every start would fail, so the server notices and makes it again by itself: about 4 minutes, once, and the waiting app then opens. This also carries on across a server restart. Why a phone failed to start is in `data/logs/server.log`, and everything the emulator printed in `data/logs/phones/`.

</details>

<details>
<summary><b>All settings</b></summary>
<br>

Put them in `data/settings.json` (it stays on your computer), for example `{ "MAX_DEVICES": 1 }`, or set them as environment variables. Then restart.

| Setting | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | Web address port. If another program already uses it, the desktop shortcut and `npm run live` start on the next free port and open that instead |
| `HOST` | `127.0.0.1` | Who can open it: only this computer. `0.0.0.0` opens it to your network (anyone on the same Wi-Fi) |
| `MAX_DEVICES` | `0` | Phones that may run at once. `0` = as many as memory allows |
| `MEMORY_RESERVE_MB` | an eighth of memory, at most `2048` | Memory left free for Windows and other programs when `MAX_DEVICES` is `0` (the first phone may always start) |
| `WARM_DEVICES` | `1` | Spare phones kept ready of the kind used last (frozen while they wait, see `FREEZE_SPARE`) |
| `SPARE_EVERY_KIND` | `true` | Also keep one frozen spare of every other kind, so switching between Standard and Light doesn't start a phone from scratch |
| `PREINSTALL_APPS` | `3` | Most recently used apps each spare installs before it is frozen. `0` = off |
| `DEFAULT_PHONE` | `standard` (`light` under 12 GB) | Kind of phone you get unless you choose |
| `SESSION_MINUTES` | `0` | Maximum session length. `0` means no limit |
| `IDLE_SECONDS` | `120` | Shut a phone down this long after its tab closes |
| `PAUSE_HIDDEN_SECONDS` | `60` | A phone whose tab is in the background keeps running this long, then its video stops and it is frozen |
| `MAX_SESSIONS_PER_IP` | `2` | Phones per visitor through a shared address (no limit on the computer it runs on) |
| `MAX_UPLOAD_MB` | `1024` | Largest upload |
| `VIDEO_MAX_SIZE` / `VIDEO_MIN_SIZE` | `1024` / `640` | Stream size limits (long edge, px). `720` is smoother on slower machines |
| `VIDEO_BITRATE` | `8000000` | Video bitrate |
| `GRANT_PERMISSIONS` | `false` | Grant every permission at install, skipping permission prompts |
| `FAST_FILL` | `true` | Fill sign-in fields instantly, falling back to typing |
| `LOCAL_ADMIN` | `true` | Anyone on the computer this runs on can manage every app's accounts |
| `GUEST_ANGLE` | `true` | Apps draw through ANGLE inside the phone |
| `PHONE_WIFI` | `false` | Standard phones go online over mobile data, which stays connected after a phone wakes up |
| `KEEP_PHONES_ON_RESTART` | `true` | Phones and sessions survive a server restart |
| `TRUST_PROXY` | unset | Set when behind a reverse proxy |
| `ANDROID_HOME` | auto | Android SDK location |

</details>

<details>
<summary><b>Phone setup and Light phones</b></summary>
<br>

- `npm run live` runs the server in its own minimized window (on Windows; elsewhere in the background, logging to `data/logs/server.log`), so it keeps going after the terminal closes. `npm start` runs it in the current terminal instead. Both restart the server if it stops, and phones keep running across restarts. `npm run live -- stop` stops everything (or `Ctrl+C` on `npm start`, then `npm run stop-phones`).
- `npm run setup -- --force` rebuilds the phone snapshot. Phones are 464×1024 (the largest size the video is ever sent at) with the same app layout as a Pixel 7, 3 GB of memory and 3 cores, drawn in software. Options: `--gpu=host` (use your graphics card instead: can be faster, but less tested), `--screen=WxH@dpi`, `--ram=MB`, `--cores=N`, `--api=LEVEL`, `--tag=IMAGE`, `--avd=NAME` (build a separate profile while phones are running), `--no-switch`, `--no-light`, `--no-arm`, `--no-shortcut`.
- **Light phones** (Google's slim ATD test image) are built by `npm run setup` right after the Standard phone (their image downloads while the Standard phone is built), so the Phone menu offers Standard and Light. `npm run setup -- --no-light` skips it; running `npm run setup` again later adds it.
- **ARM apps on the Light phone.** Google's ATD image can't run apps whose code is built only for ARM phones (for example a Flutter app built with `--target-platform android-arm64`); the Standard phone can, through Google's ARM translation. Setup copies that translation from the Standard phone into a new Light image (`system-images/android-35/google_atd_arm/x86_64` in your SDK), so both phones run ARM apps. Light phones built before this: run `npm run light-arm` once (about 6 minutes, your current Light phone keeps working meanwhile), then restart. `--no-arm` on setup skips it. If a Light phone ever can't run an app's code, the app opens on a Standard phone instead and the page says why.

</details>

<details>
<summary><b>Project layout</b></summary>
<br>

```text
server/index.js      web server, routes, WebSocket
server/pool.js       phones: start, hand out, freeze, wake, replace, wall off from the computer
server/winctl.js     freezes and wakes phone processes on Windows in milliseconds
server/sessions.js   one phone session: install (or find it installed in advance), launch, stream, sign in, screen size
server/autologin.js  reads the screen and fills sign-in forms
server/scrcpy.js     video stream and touch/keyboard input
server/apk.js        reads app name, icon and package from uploads
server/store.js      uploaded apps and their test accounts (data/apps/)
server/crashinfo.js  explains phone crashes
public/              home page (index.html), phone page (app.html), two phones (duo.html)
public/assets/       styles, scripts and self-hosted fonts
scripts/             setup, live/stop, desktop shortcut, ARM translation for the Light phone
vendor/              scrcpy-server (plus the secure-screen build and its patch), accessibility helper, test photos
```

</details>

<br>

<sub>Built on [scrcpy](https://github.com/Genymobile/scrcpy) (Apache 2.0; `vendor/scrcpy-server-v5.0.1-secure` is scrcpy-server 5.0.1 changed as described in `vendor/scrcpy-server-v5.0.1-secure.patch`) and the [Appium UiAutomator2 server](https://github.com/appium/appium-uiautomator2-server) (Apache 2.0). Fonts: [Bricolage Grotesque](https://github.com/ateliertriay/bricolage) and [Instrument Sans](https://github.com/Instrument/instrument-sans) (SIL Open Font License, see `public/assets/fonts/`). Test photos are public domain (CC0, see `vendor/test-media/CREDITS.md`). The screenshots show [Fossify Gallery](https://github.com/FossifyOrg/Gallery). Appetize, BrowserStack and Android Studio are trademarks of their owners.</sub>
