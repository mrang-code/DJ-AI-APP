# Auto DJ (first prototype)

A web page that signs in to Spotify, lets you pick one of your playlists, scans every song
to find its chorus and its tempo, key and energy, puts the songs in a DJ-style order, and then
plays the best part of each one, fading out of one and into the next.

## Why there's no "API key"

Spotify doesn't hand out a single key for personal data. Instead:

1. You register a small "app" on Spotify's developer site. That gives you a **Client ID**,
   which is a public name tag for the app, not a password.
2. When you click **Sign in with Spotify**, Spotify asks *you* whether this app may see your
   playlists and control playback. That's OAuth. Spotify then gives the page a short-lived
   access token. No secret is stored anywhere (this uses the PKCE flow, made for browser apps).

## What you need

- **Spotify Premium.** Spotify requires it both to own a developer app and to play music inside a web page.
- A desktop browser (Chrome, Edge or Firefox work best).
- Python 3 (already on most Macs) to serve the page locally.

## Setup (about 5 minutes)

1. Go to https://developer.spotify.com/dashboard, sign in, and click **Create app**.
   - Name/description: anything, e.g. "Auto DJ".
   - Redirect URI: `http://127.0.0.1:8888/`  (exactly this, including the final slash. Spotify no longer accepts `localhost`.)
   - Tick **Web API** and **Web Playback SDK**.
2. Open the app's **Settings** and copy the **Client ID**.
   If you use the hosted version, use its address instead, e.g. `https://dj-ai-app.pages.dev/` (you can add both).
3. To run it on your own computer instead, in a terminal from this folder, run:
   ```
   python3 -m http.server 8888 --bind 127.0.0.1
   ```
4. Open **http://127.0.0.1:8888/** in your browser, paste the Client ID, and sign in.
5. Pick a playlist you own, set clip length and fade, and press **Start**.

## How it works

**1. Scan (when you pick a playlist).** For every song the app asks two free outside services:
- **LRCLIB** (lrclib.net) for time-stamped lyrics. The app looks for the longest run of lyric lines that repeats; that's almost always the chorus, and the timestamps say exactly when it starts.
- **ReccoBeats** (reccobeats.com) for tempo (BPM), musical key and energy, looked up by the Spotify song id.

Results are saved in your browser, so a playlist you've scanned before loads instantly. LRCLIB asks browser apps to stay under about 45 requests a minute, so a first scan takes roughly 1.5 seconds per song. You can press Start any time; songs not scanned yet fall back to a guess.

**2. Order ("Smart").** Songs are chained so each step is a good DJ transition:
- **Key:** neighbours on the Camelot wheel (the DJ "harmonic mixing" chart) score best, clashing keys worst.
- **Tempo:** close BPMs score best; half or double time (90 and 180) counts as close.
- **Energy shape:** the set starts mid-low, builds to a peak about 70% of the way through, then eases off.
It builds a first order greedily, then keeps reversing stretches of it whenever that lowers the total "awkwardness" score (a 2-opt search). Songs with no data go at the end. You can switch to playlist order or shuffle.

**3. Play.** For each song: jump to about 1.5s before the chorus, play a whole number of 8-bar phrases (worked out from the tempo, closest to your clip length), then transition so the fade straddles the phrase boundary. Without tempo data it ends on a lyric line boundary instead.

**4. Transitions ("Beat-timed transitions", on by default).** Each change is timed in beats of the outgoing song and picked from how well the two songs fit:
- **blend** (keys and tempos match): 8 beats out, 4 beats in
- **fade** (decent match): 4 beats out, 2 in
- **drop** (next song is much more energetic): 2-beat fade out, next song comes in almost at full volume
- **cut** (keys or tempos clash): 1 beat out, fast in, because a clean cut sounds better than a muddy fade
Fades use an equal-power curve, and the next song is requested while the last one is still fading, to hide Spotify's start-up delay. "Max fade" caps every fade. Turn the option off for plain fades of exactly "Max fade".

**Where the start point comes from, best first:** your own pick (buttons on the deck, remembered per song) → the chorus from lyrics → a **guess** of one third into the song (used for instrumentals and songs LRCLIB doesn't know).

## What the mixing can and can't do (technical limits)

Can: find the best part, order songs so keys, tempos, energy and mood flow, time transitions to the beat and to phrase boundaries, and pick a transition style per pair.

Can't, with one Spotify account in a browser:
- **Overlap two songs.** One Spotify account plays one stream at a time; starting a second player stops the first. A true overlapping crossfade would need a second Premium account driving a second "deck". That's possible to build as an experiment.
- **Beat-match by changing speed or pitch.** Spotify's audio is encrypted inside its player. The app can't touch the audio itself, only play, seek and set volume.
- **Line up exact beats.** There's no beat-position data, so timing comes from tempo plus lyric timestamps, which is close but not sample-accurate.

## Spotify account limits

- **Only your own playlists.** Since Feb 2026 Spotify only lets apps read the songs of playlists you own or collaborate on. Others show as "(not yours)". Copy one into a new playlist of your own to use it.
- **Up to 5 users.** A new developer app in Spotify's "development mode" can only be used by its owner plus up to 5 people you add in the dashboard.
- **Premium** is needed to play music in the browser.

## Open questions

- Spotify's terms clearly ban overlapping/mixing tracks. Whether jumping into the middle of a song and fading it is fine is **not confirmed**.
- ReccoBeats and LRCLIB are free community services with no guarantees. If either is down, the app still plays, just with guesses and playlist order.
- ReccoBeats' public docs and its live API describe the lookup slightly differently; the app uses the form a published open-source client uses. **Untested against the live service from a browser.**

## Files

- `index.html` — page layout
- `style.css` — looks
- `app.js` — sign-in, playlists, and the DJ engine
- `analyze.js` — lyrics lookup and chorus finding, tempo/key lookup, and the ordering algorithm
