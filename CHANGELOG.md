# Changelog

## 1.0.7 (Stable) — 2026-12-21

A full-audit stable release: every feature and setting checked, playback aligned with the mobile app.

- Playback is smooth like the phone now: Auto starts at a rung that plays instantly and climbs on real evidence, instead of opening at the heaviest stream because a burst segment made the connection look ten times faster than it is. Seeking no longer freezes the video for seconds after the picture is already back.
- The quality you pick applies immediately: pick 1080p, 1440p, 4K or 8K and the video climbs onto it right away, with the audio playing through the switch, instead of waiting for the buffered cushion to play out. Seeking backwards right after picking a quality no longer fights you.
- A video no longer freezes when a stream server stops answering mid-play: the dead server is spotted in seconds and the same file continues from another server at the exact byte, so the buffered cushion, your position and your chosen quality all survive. If that cannot heal it, the player re-resolves on the full ladder by itself and resumes where it stopped instead of sitting on a frozen frame.
- Picking 4K or 8K climbs on immediately: the chosen rung's segments are fetched in one exact range request over the kept-alive connection, exactly like Lite, and the audio keeps playing through the switch.
- Playback now follows the Lite player's method exactly: the same three clients are asked in the same order with no sign-in and no token, one lightest stream per height (AV1, then VP9, then H.264) in a single ladder, AAC audio first, and segments fetched one exact range at a time with the range in the URL over a kept-alive connection. Nothing is cached to disk and the next video is never prefetched, so the playing video always has the whole connection.
- Auto starts the way Lite does: a modest seed instead of a burst-inflated guess, climbing only once a real cushion is banked and only as far as the sustained connection honestly carries, measured by a meter that one fast segment cannot fool. The buffer cushion is the same at every quality, including a manual 4K or 8K pick.
- A refused or expired stream link is swapped for fresh links instantly, at the exact byte, keeping your position and quality; a rate-limited segment is retried once the way Lite retries it before any swap.
- Shorts quality picks from another codec set apply now instead of being silently dropped.
- Minimising at 1440p, 4K or 8K pops out instantly now, like it already did at 720p: the pop-out no longer cold-fetches a huge first segment before it can play, it starts at once and climbs straight back onto the quality you chose, with the sound playing through. Returning to the main window is just as quick.
- Picture-in-picture is fixed: the pop-out no longer times out silent, parks itself, or gets killed by a stale close click landing inside the next handoff. It opens with the stream the main window already resolved, takes over once it truly holds a cushion, and returns without the long wait.
- Playback uses the same method as the mobile app now: the lightest stream at every height (AV1 before VP9 before H.264 where the machine can decode it), segment fetching over one kept-alive connection with the range in the URL, a real buffer cushion, and refused streams swapped silently - so videos start fast and keep playing without buffering, exactly like the phone.
- Default quality is Auto now, and Auto climbs only as far as the measured connection and the player size honestly allow, instead of jumping to 4K in a small window or sitting locked at 1080p forever. A quality you pick yourself still stays exactly where you put it, even through a stall, a retry or a playback-method change.
- The startup and rebuffer buffer settings in Settings actually work now, and the Network tab shows the effective buffer values for the profile you picked.
- Mini player and picture-in-picture audio glitches are fixed: the pop-out only unmutes once its audio has truly settled, returning corrects the position exactly instead of replaying seconds, the handoff no longer waits on the music player's audio element, and minimising with Background Play off really pauses.
- Signed-in Home is the server feed only, like the phone: no local recommendations mixed in after sign-in, signing in or out refreshes Home immediately, and topic chips no longer disturb the main feed's endless scrolling.
- Search keeps going: the All tab pages endlessly, filters belong to the query they were set on, music search follows the search box, hashtag links open in the app, and Explore remembers where you were and can retry a failed grid.
- Subscriptions scroll endlessly when signed in, the Shorts shelf fills, unsubscribing a channel really unsubscribes it, a failed refresh keeps your feed on screen, and new-video notifications cover the channels on your account, with a Mark all read button in the inbox.
- Playlists are honest now: server and local playlists sort and reorder in one list, descriptions save to the server instead of vanishing, adding videos never creates duplicates, a failed reorder rolls back, and Watch Later no longer appears twice.
- Shorts recover from a stall by themselves, the audio-language row appears in DASH playback, comments can be sorted in Shorts and under posts, the sound pill always leads somewhere, long sessions stay light, and arrow keys no longer throw you to the next Short while you are reading comments.
- Channel pages: the Shows tab appears, About is always reachable, mentions in posts and descriptions are tappable, post authors open their channel, polls can be voted on where the server allows it, and channel search shows Shorts, playlists and posts too.
- Every setting was checked one by one: thumbnail quality, Refresh Home on reselect and bedtime end time now do what they say, the blocked-content PIN needs the current PIN to change, the master Notifications switch really gates downloads, reminders and update checks, settings search finds SponsorBlock, scrobbling and the rest, and the About Website link goes to the YouGlideTube site.
- Backups restore everything they contain, including the taste data and subscribed channels they used to silently drop, and download folder paths stay on the machine they belong to.
- Up Next keeps adding videos as you scroll instead of waiting for a Show more tap, the HDR badge follows the stream actually playing, and the playback error screen can save its diagnostics report to a file.
- Dead and fake pieces were removed: unreachable code, settings that did nothing, and controls that only pretended to work are gone, so everything you can see in the app really works.

## 1.0.6 — 2026-12-02

A fixes release on top of 1.0.5.

- The top-bar refresh button actually reloads the page now, on every page: Home refetches its feed, Subscriptions rescans, the watch page reloads the video's details, comments and Up Next without restarting the playing video, and Music, Shorts, Explore and channel pages fetch fresh content instead of serving their cached copy
- Tapping a tab again fetches fresh videos every time: Home, Music, Shorts, Explore, Subscriptions and every other tab re-fetch from the server on a re-tap, instead of only scrolling back to the top or showing the same cached list
- Player video no longer dims on hover or pause: the controls scrim used to darken the whole picture whenever the controls showed, so hovering the video or pausing it made the video itself look darker; the scrim now sits only behind the control bar, and the buffering spinner no longer darkens the picture either
- Mini player, picture-in-picture and minimise-to-floating transitions are now seamless: the pop-out player warms up silently at the live position while the main window keeps playing, the swap no longer re-seeks when the pop-out is already there, and returning to the main window reuses the pop-out's resolved stream instead of resolving again, so playback keeps its exact position, speed, volume and quality with no stutter, audio drop or disappearing video
- Videos that disclose AI use now say so: "Made with AI" shows under the title on the watch page and on Shorts, and the expanded description has a "How this content was made" section with the detail and a Learn more link
- Credited songs are now a tap away from their track: tapping a song in a video's description opens the song's own page (or the music search for it when it has none), with a play button on the card to play it straight away; on Shorts, the sound pill opens a Shorts feed of reels using that sound when the sound is a track of its own, and stays plain for original audio
- HDR videos now show a small "HDR" badge in the top-left corner of the video, with "60fps" added when the stream runs at 60fps, but only on a display that can actually do HDR: it appears for a few seconds when an HDR video starts playing (and again briefly if the stream switches to HDR) and then fades away, instead of staying on screen for the whole video
- The HDR badge can be turned off: Settings → Player → Show HDR badge, on by default, hides the badge on the watch page and on Shorts when switched off
- AI Filter: Settings → Content → AI Filter, off by default, hides videos disclosed as made with AI from Home, search, Shorts, Explore, Subscriptions, Up Next and channel tabs; auto-dubbed videos are not AI and keep showing, with their own "Auto-dubbed" label under the title and in the description
- AI Filter no longer lets an AI-disclosed video flash on screen before hiding it: a feed that has never been shown waits for its disclosure check before painting (at most a second, behind the loading skeletons), so a video already checked before never appears at all; a video checked for the very first time still appears only if its check is still running after that second, and disappears the moment its answer lands
- AI Filter now covers the Subscriptions posts feed too: a community post sharing a video disclosed as made with AI is hidden the same way; text, image, poll and quiz posts carry no AI signal of their own and always stay visible
- Audio no longer goes missing while the video keeps playing: a separate audio track that was paused by a rejected play request or a seek is now restarted and realigned automatically, a stalled audio track is reloaded and then falls back to another source instead of staying silent, the DASH player always selects an audio track even when the chosen language does not match the manifest and falls back if the machine cannot decode its audio, and the equalizer never routes sound into a suspended audio context that would silence it
- Minimising into the picture-in-picture window no longer doubles, drops or delays the audio: the pop-out warms up truly silently, shadows the live position four times a second, and only becomes audible after its final seek has settled; the main window stops only once the pop-out confirms it is playing out loud, and returning works the same way in reverse
- Picture-in-picture now carries everything across exactly: position, play state, volume, mute, volume boost, playback speed, quality and the chosen audio language all survive minimising and returning, instead of some of them resetting to defaults or lagging a recent change
- If the pop-out window cannot start decoding, playback now stays in the main window instead of swapping into a silent pop-out
- Resize is smart now: Fill covers the player with the smallest centred crop and never stretches the picture, Zoom magnifies from the exact frame and video dimensions without cropping twice, and Fit, Fill and Zoom keep a perfect aspect ratio for 16:9, 4:3, vertical, ultrawide and square videos in the watch player, theater mode, full screen, mini player, pop-out window and Shorts; the chosen mode also survives minimising into picture-in-picture and returning.
- Audio stays locked to the picture: adaptive qualities now play through one shared audio/video timeline instead of a separate audio element that could drift half a second late, and the separate-element fallback that remains corrects drift far more tightly; Shorts use the same shared timeline, with quality and audio-language picks switching in place instead of reloading the reel.
- Changing quality no longer loses the audio or freezes the video: a quality pick is now a switch inside the running player rather than a full source reload, a manual pick stays at the quality chosen, and very high-bitrate rungs cap buffered memory instead of holding hundreds of megabytes that could stall playback.
- Minimising into picture-in-picture is seamless now: the pop-out shell is prepared hidden while you watch, the swap happens only once it is buffered and shadowing the live position, returning waits for the main window to buffer too, and the shell is kept warm for the next minimise instead of being rebuilt from cold every time.

## 1.0.5 — 2026-12-01

A parity release matching the Android app (1.1.6).

- Hashtags now work everywhere: a #tag in a video description, a comment, a reply or a post opens search for that tag, even when the page sent no tap target for it
- Comment activity notifications: replies and likes on your comments (on videos and on channel posts) notify in the system tray and the in-app inbox, and tapping opens the comment itself; off by default, turn it on in Settings → Notifications → Comment Activity; arrives on the periodic background check while the app is open and you are signed in, not instantly
- Playback method is now a client choice: Auto, VisionOS, iOS Producer, Android VR, Kids, SABR or TV, from the player settings menu or Settings → Quality; a pick plays only through that client, with no fallback; the old transport picks (DASH, SABR, HLS, Direct) now mean Auto
- Glass theme fixed: the glass theme actually turns the window translucent now, with the frosted Mica surface on Windows; before, an opaque background painted over the transparent window, so selecting glass changed nothing at all
- Glass theme now matches the Android app's navigation pill: the frosted bars use the pill's faint tint over the blur and its hairline outline rim, with no saturation boost or drop shadow, so the theme reads as glass instead of a solid bar
- What's new after an update: the app shows what changed once after an update
- Signed-out Home is warmer: it greets you by the time of day and offers a Discover chip that opens Explore
- Edit your own comments: your comments now offer Edit in the options menu, with the text pre-filled, for top-level comments and replies alike
- Video cards and background circles like the Android app: video cards now have the filled surface, shadow and press motion, with a scrim under the duration and badges for cleaned titles and set reminders; six faint circles drift slowly behind every screen, freezing on full-screen surfaces and turning off with battery saver
- Festival backgrounds like the Android app: pick a festival in Settings → Appearance → Animated backgrounds and its shapes drift over the circles; Diwali diyas with flickering flames and rising embers, Holi colours, snowflakes at Christmas and twenty-seven more; freezing on full-screen surfaces and turning off with battery saver
- Player resize finally works: Fill stretches the video to fill the frame and Zoom magnifies the video 2x and crops it through the frame, so it visibly changes the picture on any video instead of looking identical to Fit; the resize setting also reaches the mini player now, which used to force Fit; before, the player shrank its frame to the video's own shape, so Fit, Fill and Zoom all rendered identically, and full screen forced Fit no matter what you picked
- Hover dim is now a choice, off by default: hovering a video no longer darkens its thumbnail, and a new Settings → Appearance toggle brings the old hover dim back for anyone who wants it
- The top-bar refresh button actually reloads the page now: Home refetches its feed and Subscriptions rescans, instead of both serving their cached content so the button appeared to do nothing
- Bot wall fallback rebuilt: when every fast client is walled, the app tries the Kids client, then a SABR session driven by a genuine token minted from a real YouTube page (homepage challenge first, tv_config as backup), then TV; and only re-rolls the visitor identity when every client hit a wall
- Web clients are never asked without a PO token anymore, the token is stamped onto the DASH manifest URL as well as the format URLs, and a player response for a different video is demoted instead of playing the wrong video
- Live WEB client version: the WEB version is refreshed from the site and cached for 6 hours (pinned version as fallback), VISIONOS requests carry a fresh request token, and after a bot wall the retry opens new connections on the other address family
- Self-healing after updates: the app now clears stale playback state itself when you update — a fresh visitor identity and cleared caches — so playback stays fast without needing a reinstall

## 1.0.4 — 2026-11-27

A features release on top of 1.0.3.

- Playback method selector: pick how a video is played — Auto, DASH, SABR, HLS or Direct — from the player settings menu or Settings → Quality; a pick moves that method to the front and the rest stay as fallback
- Read further ahead: a new toggle in Settings → Network that lets the player buffer up to 120 seconds of the top quality, so heavy videos keep playing through network dips instead of stalling

## 1.0.3 — 2026-11-26

A fixes-only release on top of 1.0.2.

- Channel page crash fixed: opening any channel — for example from Subscriptions — no longer crashes with React error #310
- Subscribed channels now appear in the Subscriptions list at once (and unsubscribing removes them at once) instead of waiting for a feed refresh
- The subscription list is now complete: it comes from the guide (every channel the account follows) instead of the feed's sample; the feed's channels stay as the fallback

## 1.0.2 — 2026-11-26

A fixes-only release on top of 1.0.1.

- Videos that YouTube refuses on the fast clients now start faster: kids and label videos that say "This video is not available" used to wait through one slow web session after another before the TV fallback served them — the app now races the web playback session against the TV fallback, so a working web session still wins in about a second and a failing one no longer holds up the fallback (ported from the Android app)
- Diagnostics now log how many stream formats were dropped while solving signatures, so the next log names the cause instead of showing 0 formats with no reason

## 1.0.1 — 2026-11-23

A fixes-only release on top of 1.0.0.

- The "7 months ago" Preview box is gone from Settings → Appearance: it only showed sample dates and was not useful; the Date & Time Display settings themselves are unchanged
- Liking a comment now moves the count: the like only highlighted before, because the liked-count text was never shown; the same fix covers replies
- Replying to a comment now shows the reply under it at once: the reply was reaching the server but never appeared until the comments were reloaded; liking a reply works now too
- Video like and dislike no longer send a stale token from another video (fast navigation could attach the previous video's token and the server refused it); signed out, tapping like or dislike now opens Google sign-in instead of pretending the like landed locally
- Volume slider in the narrow player: in the normal watch view the volume button only muted before — tapping it now opens a small slider above the bar, and the wide player keeps the hover slider
- "Resolving stream" is fixed for good: the playback token was never minted because the code read the wrong call on YouTube's homepage and failed the whole page, so streams fell back to a legacy token YouTube refused a few seconds in; videos that need the fallback now play through
- Diagnostics now log every like, dislike, comment like and reply call, so the next log shows exactly whether an action reached the server or stopped in the app

## 1.0.0 — 2026-11-21

The first desktop release — the YouGlideTube Android app, on the desktop.

- Google sign-in, the Android way: sign in on Google's own page in a window inside the app, and the home feed reloads signed-in; a cookie-paste option is there if Google refuses the in-app window
- Your account, on the server: subscriptions, watch history and Watch Later now come from your Google account, not just the device — subscribe from any card, clear your server history, save to Watch Later and it saves on the server
- Multiple accounts: add more than one Google account and switch between them from Settings → Google account
- Home feed is fully YouTube's now: the feed comes from YouTube's own home browse, signed-in or anonymous, with YouTube's chips — the fixed searches are only a fallback
- Watch history syncs with your YouTube account: videos watched in YouGlideTube Desktop appear in YouTube history on every device, and the other way round — Clear All and Delete remove videos from your server history too, and they stay gone after refresh
- Music, the Android way: Listen Again, On Repeat, Speed Dial, Quick Picks, Daily Discover, Daily Mixes and Similar To shelves, a pitch slider, and endless radio
- The Android look: the Android logo, the Android onboarding, and glass top bar, sidebar, player controls and mini player
- Notifications: a bell with an unread badge and an inbox grouped as New, Today, Yesterday, Last 7 days and Earlier, with a check interval you choose
- Downloads: quality and format choice, multi-audio downloads, subtitles, a lyrics file and tags
- Download a clip: pick a start and end time and download just that part, for video and audio downloads
- Search history is saved separately for video and music searches
- Voice search in video and music search: tap the mic and speak to search, where the device supports it
- Music recognition: hold the mic to a song and the app identifies it, then plays it or searches for it
- The Android launch intro: the logo ring and tagline animate when the app opens, skipped when battery saver is on
- Battery saver in Settings: animations, glass and previews off — the fastest, lightest app
- Settings are grouped the Android way, with a System theme in Appearance that follows your OS, and the sidebar's Library section is now called Library
- The app's local engines are gone: the desktop app works from Google and YouTube servers like the Android app does — no on-device recommendation, music or sync engines, no local profiles
- Imports from YouGlideTube backups, Google Takeout, NewPipe, LibreTube, FreeTube and OPML
- Small on Linux: the optimized `.deb` is 21.73 MiB, about 56 MB installed

### Fixed in the re-tagged 1.0.0 build (2026-11-21)

- Sign-in now captures cookies from youtube.com only — the first build could capture a Google-only session, so the app looked signed in while YouTube did not recognise it and subscriptions, history, like, comment and subscribe all failed. Sign out and sign in once after installing this build to replace the stored session
- Top-bar avatar now opens the account menu (account info, switch/add account, Google account settings, sign out); the account row shows the real account name instead of a generic "Google account"
- Subscriptions and watch history now load from the Google account; the "Import subscriptions" option is removed
- Like/dislike are now confirmed on the account with the counts updating, and a comment composer is added under videos; subscribing works from videos, Shorts and comments
- The Next button now plays the next video
- Clip downloads fetch only the clip's segments instead of the whole video first
- Playlists live on the account now: create, delete and rename playlists, add and remove videos, Liked videos read from the server list, saving to Watch Later from the playlist menu saves on the server, and removing from Liked unlikes on the server
- Chapter Loop really loops; changing quality in Shorts keeps position and Shorts has its own persisted playback speed
- Closing the notifications bell no longer marks everything read; the bell refreshes on open with a manual refresh button; pausing a queued download shows Resume; community posts can be liked; downloads show a storage meter with per-type limits; the Data tab shows the real history count
- Cancelling Add account no longer leaves the sign-in screen stuck, and closing the sign-in dialog cancels the login window
- The cookie sign-in option is gone entirely: sign-in is WebView-only, like the Android app; the sign-in dialog now opens centred on the screen from anywhere, including the top-right avatar, instead of getting trapped in the top bar with the Google button cut off
- A posted comment no longer shows a false "Couldn't post the comment" error — the list refreshes and the comment appears, and a genuine failure names its own cause
- "Save logs" in Diagnostics now saves the .log file, which the backend used to reject
- A music track that fails to load now shows an error instead of silently skipping, and music streams get the same fresh-link fallback as video when Google refuses a link
- "Resolving stream" now times out after 60 seconds with an error and a Retry button instead of spinning forever; the player-script fetch is bounded too
- Like and dislike: the count now moves even without Return YouTube Dislike data, dislike always reaches the server, and like sends the button's own params so the server accepts it; failure toasts name the real error
- Videos resolve much faster now: sign-in auth is no longer sent to clients that do not support login (YouTube used to reject the first attempt twice on every video, wasting about 10 seconds), and the playback token is now minted the Android way, so streams no longer die a few seconds in; if a stream still fails mid-playback, the app first tries the already-loaded stream instead of resolving the whole video again
- Comments now have Reply, including replies to replies in nested threads, and Delete on your own comments (Watch, Shorts and community posts)
- Watch: playback speed up to 4x with presets and a slider, a visible Loop control, live-chat send and delete, per-video SponsorBlock off, description like-count and chapter/transcript shortcuts, and clearer errors with a sign-in action
- Home, Search and Music: guest banner, "I want more like this" and inline card feedback, pull-to-refresh on Home and Music home, Purchased search filter, and music tab refresh
- Shorts: saving a Short now saves to server Watch Later when signed in, channel and subscriptions queue sources, a top bar with a back button, load-error retry, the real sound title with a spinning disc, all three UI modes, and a per-Shorts ambient toggle
- Library, Subscriptions and Downloads: multi-audio downloads now put all languages in one file like Android, the notifications inbox is capped at 100, history merges by time like Android, history-pause freezes the server list, the library splits into video/music playlists and liked videos/music, playlist compact toggle, unsubscribe Undo, hide-watched on for the subscriptions feed, and remove-all-incomplete
- Settings: in-app updates now point at the published release, a new Integrations tab, background-play setting, watch-history auto-delete and retention, a Shorts settings cluster, feed/Shorts preview and thumbnail quality, comments preview, notification types, codec fallback, start-paused, and many small rows matching the Android app
- Not in this build: Cast/DLNA and Skip silence — both need whole subsystems the desktop does not have yet

### Fixed in the re-tagged 1.0.0 build (2026-11-23)

- The sidebar now scrolls: Downloads, Local Media, Settings and Extensions below Likes were unreachable because the rail never got a height to scroll in
- Comment delete is fixed: the delete action was sent in the wrong shape and rejected before it ever reached the server; a real failure now names its own cause
- Comment like and dislike are new on desktop: they did not exist at all — like and dislike now work on comments and replies, with the count moving
- "Sign in to comment" now opens the Google sign-in dialog — tapping it used to do nothing; after signing in you land back at the comment box, ready to type
- Video dislike is fixed for real: the old dislike only removed a like and never recorded one; dislike now sends the dislike button's own params to the server, the count moves, and un-disliking reaches the server too
- The watch action row no longer wraps into a ragged staircase: Subscribe, Share, Save, Download and Note now sit in one scrollable row and nothing is cut off
- The top bar has a Refresh button next to back/forward: it reloads the current page without going Home, and the Subscriptions feed refreshes for real instead of showing its cache
- Voice search works on Windows now: the mic uses Windows' own speech recognizer — the browser speech feature the app used to rely on does not exist in the desktop webview
- Player layout: the video time no longer climbs over the autoplay switch at narrow widths, and the player now uses the full width — the watch page no longer reserves 240px on the left for a sidebar that is not shown there
- The "Try YouTube Premium free" card is gone from Up Next and every other feed: it was a fake video item with a non-video id, and tapping it sent the player a bad id; such items are filtered out at the parser, and the player refuses bad ids
- Glass theme: Settings → Appearance now has a Glass theme toggle — it was missing entirely; on Windows 11 the window uses native Mica, so the sidebar, top bar and player bar turn frosted glass with the desktop showing through; battery saver still turns glass solid
